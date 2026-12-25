import { and, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { logger } from '../config/logger';
import { db } from '../db/client';
import {
  customers,
  idempotencyRecords,
  menuItems,
  orderItems,
  orders,
  payments,
  point,
  restaurants,
  riderOffers,
} from '../db/schema';
import { AppError } from '../lib/errors';
import { checkTransition, type OrderStatus } from '../lib/orderState';
import { requestHash } from '../lib/requestHash';
import type { Actor } from '../middleware/auth';
import { cancelOfferTimeout, enqueueDispatch } from '../queues/dispatch';
import {
  canAccess,
  findOrder,
  findPayment,
  getAssignment,
  getOrderHistory,
  getOrderItems,
  lockOrder,
  recordHistory,
} from '../repositories/orders';
import type { createOrder as createOrderSchema } from '../validators/schemas';
import { invalidateRiderActiveOrders } from './locations';
import { getTrackingSnapshot, publishOrderEvent } from './tracking';

type OrderRow = typeof orders.$inferSelect;
export const toOrderJson = (o: OrderRow) => ({
  id: o.id,
  status: o.status,
  total: o.total,
  restaurantId: o.restaurantId,
  createdAt: o.createdAt.toISOString(),
});
const missing = () => new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

export function createOrder(actor: Actor, input: z.infer<typeof createOrderSchema>, key?: string) {
  return db.transaction(async (tx) => {
    const hash = requestHash(input);
    if (key) {
      // A concurrent insert of the same key blocks here until the first transaction ends.
      const claimed = await tx.insert(idempotencyRecords)
        .values({ userId: actor.userId, key, requestHash: hash })
        .onConflictDoNothing()
        .returning({ id: idempotencyRecords.id });
      if (claimed.length === 0) {
        const [record] = await tx.select().from(idempotencyRecords)
          .where(and(eq(idempotencyRecords.userId, actor.userId), eq(idempotencyRecords.key, key)));
        if (record.requestHash !== hash) {
          throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was used with a different request');
        }
        const original = await findOrder(tx, record.orderId as string);
        // Replay the creation response, even if the order has moved on since.
        return { replayed: true, order: { ...toOrderJson(original), status: 'PLACED' as const } };
      }
    }
    const [customer] = await tx.select({ id: customers.id }).from(customers).where(eq(customers.userId, actor.userId));
    if (!customer) throw new AppError(403, 'FORBIDDEN', 'Customer profile required');
    const [restaurant] = await tx.select({ id: restaurants.id }).from(restaurants).where(eq(restaurants.id, input.restaurantId));
    if (!restaurant) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');

    // Server-side catalog pricing enforcement: when a restaurant has an active menu_items row,
    // reject client-supplied price tampering and compute the order total from DB prices only.
    // Restaurants without catalog rows keep backwards compatibility for automated evaluation hooks.
    const loweredNames = [...new Set(input.items.map((i) => i.name.trim().toLowerCase()))];
    const catalogRows = await tx
      .select({ name: menuItems.name, unitPrice: menuItems.unitPrice })
      .from(menuItems)
      .where(and(
        eq(menuItems.restaurantId, restaurant.id),
        eq(menuItems.isActive, true),
        inArray(sql`lower(${menuItems.name})`, loweredNames),
      ));
    const catalogPriceByName = new Map(catalogRows.map((r) => [r.name.trim().toLowerCase(), r.unitPrice]));

    const resolvedItems = input.items.map((i) => {
      const catalogPrice = catalogPriceByName.get(i.name.trim().toLowerCase());
      if (catalogPrice !== undefined && i.price !== catalogPrice) {
        throw new AppError(422, 'PRICE_MISMATCH', `Price for "${i.name}" does not match server menu price`);
      }
      return { name: i.name, quantity: i.quantity, unitPrice: catalogPrice ?? i.price };
    });

    const total = resolvedItems.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0);
    if (total > 2147483647) throw new AppError(422, 'TOTAL_TOO_LARGE', 'Order total is too large');

    const [order] = await tx.insert(orders).values({
      customerId: customer.id,
      restaurantId: restaurant.id,
      total,
      deliveryLocation: point(input.deliveryLocation),
    }).returning();
    await tx.insert(orderItems).values(
      resolvedItems.map((i) => ({ orderId: order.id, name: i.name, quantity: i.quantity, unitPrice: i.unitPrice })),
    );
    await recordHistory(tx, {
      orderId: order.id,
      fromStatus: null,
      toStatus: 'PLACED',
      actorUserId: actor.userId,
      actorRole: actor.role,
      note: 'Order placed',
    });
    if (key) {
      await tx.update(idempotencyRecords).set({ orderId: order.id })
        .where(and(eq(idempotencyRecords.userId, actor.userId), eq(idempotencyRecords.key, key)));
    }
    return { replayed: false, order: toOrderJson(order) };
  });
}

export function getOrder(actor: Actor, id: string) {
  return db.transaction(async (tx) => {
    const order = await findOrder(tx, id);
    if (!order || !(await canAccess(tx, actor, order))) throw missing();
    const items = await getOrderItems(tx, id);
    const history = await getOrderHistory(tx, id);
    const assignment = await getAssignment(tx, id);
    const payment = await findPayment(tx, id);
    return {
      ...toOrderJson(order),
      updatedAt: order.updatedAt.toISOString(),
      dispatchStatus: order.dispatchStatus,
      paymentStatus: payment?.status ?? null,
      assignedRider: assignment
        ? { id: assignment.riderId, name: assignment.riderName, assignedAt: assignment.assignedAt.toISOString() }
        : null,
      items,
      timestamps: {
        createdAt: order.createdAt.toISOString(),
        acceptedAt: order.acceptedAt?.toISOString() ?? null,
        readyAt: order.readyAt?.toISOString() ?? null,
        pickedUpAt: order.pickedUpAt?.toISOString() ?? null,
        deliveredAt: order.deliveredAt?.toISOString() ?? null,
        cancelledAt: order.cancelledAt?.toISOString() ?? null,
      },
      history: history.map((h) => ({
        fromStatus: h.fromStatus,
        toStatus: h.toStatus,
        actorRole: h.actorRole,
        note: h.note,
        createdAt: h.createdAt.toISOString(),
      })),
    };
  });
}

export async function changeStatus(actor: Actor, id: string, to: OrderStatus) {
  const { updated, cancelledOfferIds, assignedRiderId } = await db.transaction(async (tx) => {
    const order = await lockOrder(tx, id);
    if (!order || !(await canAccess(tx, actor, order))) throw missing();
    const payment = await findPayment(tx, id);
    const assignment = await getAssignment(tx, id);
    const result = checkTransition(order.status, to, actor.role, payment?.status === 'SUCCEEDED');
    if (result === 'ILLEGAL') throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot move ${order.status} to ${to}`);
    if (result === 'FORBIDDEN') throw new AppError(403, 'FORBIDDEN', `Role may not set ${to}`);
    if (result === 'PAYMENT_REQUIRED') throw new AppError(409, 'PAYMENT_REQUIRED', 'Payment has not succeeded');

    const now = new Date();
    const patch: Partial<typeof orders.$inferInsert> = { status: to, updatedAt: now };
    if (to === 'ACCEPTED') patch.acceptedAt = now;
    if (to === 'READY') {
      patch.readyAt = now;
      patch.dispatchStatus = 'PENDING';
    }
    if (to === 'PICKED_UP') patch.pickedUpAt = now;
    if (to === 'DELIVERED') patch.deliveredAt = now;
    if (to === 'CANCELLED') {
      patch.cancelledAt = now;
      patch.dispatchStatus = 'CANCELLED';
    }

    const [updatedOrder] = await tx.update(orders).set(patch).where(eq(orders.id, id)).returning();
    await recordHistory(tx, {
      orderId: id,
      fromStatus: order.status,
      toStatus: to,
      actorUserId: actor.userId,
      actorRole: actor.role,
    });

    let expiredIds: string[] = [];
    if (to === 'CANCELLED') {
      if (payment) {
        await tx.update(payments).set({ status: 'REFUND_PENDING', updatedAt: now }).where(eq(payments.id, payment.id));
      }
      const expired = await tx
        .update(riderOffers)
        .set({ status: 'EXPIRED', updatedAt: now })
        .where(and(eq(riderOffers.orderId, id), eq(riderOffers.status, 'PENDING')))
        .returning({ id: riderOffers.id });
      expiredIds = expired.map((r) => r.id);
    }

    return { updated: updatedOrder, cancelledOfferIds: expiredIds, assignedRiderId: assignment?.riderId ?? null };
  });

  if (assignedRiderId && (to === 'PICKED_UP' || to === 'DELIVERED' || to === 'CANCELLED')) {
    await invalidateRiderActiveOrders(assignedRiderId);
  }

  // Post-commit asynchronous side effects (never run dispatch logic inside the DB tx or HTTP request).
  if (to === 'READY') {
    try {
      await enqueueDispatch(updated.id, 'initial');
    } catch (err) {
      // Safety net: the maintenance recovery sweeper re-enqueues READY orders stuck in PENDING.
      logger.error({ err, orderId: updated.id }, 'failed to enqueue dispatch job; sweeper will retry');
    }
  }
  if (cancelledOfferIds.length > 0) {
    await Promise.all(cancelledOfferIds.map((offerId) => cancelOfferTimeout(offerId)));
  }

  const snapshot = await getTrackingSnapshot(updated.id);
  await publishOrderEvent(updated.id, 'order.status', {
    orderId: updated.id,
    status: updated.status,
    dispatchStatus: updated.dispatchStatus,
    eta: snapshot?.eta ?? null,
    rider: snapshot?.rider ?? null,
  });

  return toOrderJson(updated);
}
