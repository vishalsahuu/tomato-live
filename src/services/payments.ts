import { eq } from 'drizzle-orm';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { db } from '../db/client';
import { orders, payments, webhookEvents } from '../db/schema';
import { AppError } from '../lib/errors';
import { containsNul } from '../lib/json';
import { verifySignature } from '../lib/signature';
import { findPayment, lockOrder, recordHistory } from '../repositories/orders';
import { paymentData, webhookEvent } from '../validators/schemas';
import { publishOrderEvent } from './tracking';

export async function processWebhook(signature: string | undefined, rawBody: Buffer) {
  const verdict = verifySignature(signature, rawBody, env.PAYMENT_WEBHOOK_SECRET, env.WEBHOOK_TOLERANCE_SECONDS);
  if (verdict !== 'OK') throw new AppError(401, `SIGNATURE_${verdict}`, 'Webhook signature rejected');

  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Malformed JSON');
  }
  if (containsNul(json)) throw new AppError(400, 'BAD_REQUEST', 'Payload must not contain NUL characters');
  const event = webhookEvent.parse(json);

  // Any thrown error rolls back the event row, so the provider can retry.
  const outcome = await db.transaction(async (tx) => {
    const fresh = await tx.insert(webhookEvents)
      .values({ eventId: event.id, type: event.type, payload: json })
      .onConflictDoNothing({ target: webhookEvents.eventId })
      .returning({ id: webhookEvents.id });
    if (fresh.length === 0) return { received: true, duplicate: true as const };

    if (event.type === 'payment.failed') {
      const parsed = paymentData.safeParse(event.data);
      if (parsed.success) {
        const order = await lockOrder(tx, parsed.data.order_id);
        if (order && order.status === 'PLACED') {
          await tx
            .update(orders)
            .set({ lastPaymentError: `payment.failed:${event.id}`, updatedAt: new Date() })
            .where(eq(orders.id, order.id));
          await recordHistory(tx, {
            orderId: order.id,
            fromStatus: 'PLACED',
            toStatus: 'PLACED',
            actorRole: 'PAYMENT',
            note: `Payment failed (event ${event.id})`,
          });
        }
      }
      return { received: true, ignored: true as const };
    }

    if (event.type !== 'payment.succeeded') return { received: true, ignored: true as const };

    const data = paymentData.parse(event.data);
    const order = await lockOrder(tx, data.order_id);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.total !== data.amount) throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount does not match order total');
    if (await findPayment(tx, order.id)) {
      logger.warn({ orderId: order.id, eventId: event.id }, 'duplicate payment.succeeded received with new event_id; refund review needed');
      await recordHistory(tx, {
        orderId: order.id,
        fromStatus: order.status,
        toStatus: order.status,
        actorRole: 'PAYMENT',
        note: `Duplicate payment.succeeded flagged for refund review (event ${event.id})`,
      });
      return { received: true, ignored: true as const, duplicatePayment: true as const };
    }

    const payable = order.status === 'PLACED';
    const now = new Date();
    await tx.insert(payments).values({
      orderId: order.id,
      eventId: event.id,
      amount: data.amount,
      // Money for a cancelled order must be returned, not dropped.
      status: payable ? 'SUCCEEDED' : 'REFUND_PENDING',
      updatedAt: now,
    });
    if (payable) {
      await tx
        .update(orders)
        .set({ status: 'ACCEPTED', acceptedAt: now, lastPaymentError: null, updatedAt: now })
        .where(eq(orders.id, order.id));
      await recordHistory(tx, {
        orderId: order.id,
        fromStatus: 'PLACED',
        toStatus: 'ACCEPTED',
        actorRole: 'PAYMENT',
        note: `Payment verified (event ${event.id})`,
      });
      return { received: true, acceptedOrderId: order.id };
    }
    return { received: true };
  });

  if ('acceptedOrderId' in outcome && outcome.acceptedOrderId) {
    await publishOrderEvent(outcome.acceptedOrderId, 'order.status', {
      orderId: outcome.acceptedOrderId,
      status: 'ACCEPTED',
      paymentStatus: 'SUCCEEDED',
    });
    return { received: true };
  }
  return outcome;
}
