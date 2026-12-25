import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { placeOrder, signWebhook, type QaActor } from './helpers';

const app = createApp({ evalHook: true });
const cluster = { lat: 28.8, lng: 77.5 };
let customer: QaActor;
let restaurant: QaActor;

beforeAll(async () => {
  await migrate();
  const actors = await request(app)
    .post('/api/eval/actors')
    .send({ riders: 0, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
    .expect(201);
  [customer] = actors.body.customers;
  [restaurant] = actors.body.restaurants;
});

afterAll(async () => {
  await redis.quit();
  await pool.end();
});

const sendRaw = (raw: string, signature?: string) => {
  const req = request(app).post('/api/payments/webhook').set('Content-Type', 'application/json');
  if (signature !== undefined) req.set('X-Signature', signature);
  return req.send(raw);
};

describe('QA Phase 7: Payment Webhook Security & Idempotency (M6)', () => {
  it('PAY-01..06: verifies valid signature and rejects missing, invalid, wrong secret, modified body, and expired timestamp', async () => {
    const created = await placeOrder(app, customer, restaurant.id, cluster).expect(201);
    const orderId = created.body.id as string;
    const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: orderId, amount: 300 } });
    const now = Math.floor(Date.now() / 1000);

    // 2. Missing X-Signature
    const missing = await sendRaw(raw).expect(401);
    expect(missing.body.error.code).toBe('SIGNATURE_MALFORMED');

    // 3. Invalid signature
    const invalid = await sendRaw(raw, `t=${now},v1=${'f'.repeat(64)}`).expect(401);
    expect(invalid.body.error.code).toBe('SIGNATURE_MISMATCH');

    // 4. Wrong secret
    const wrongSecret = await sendRaw(raw, signWebhook(raw, 'wrong_webhook_secret_key', now)).expect(401);
    expect(wrongSecret.body.error.code).toBe('SIGNATURE_MISMATCH');

    // 5. Modified body after signing (whitespace change breaks raw-body HMAC!)
    const sigForOriginal = signWebhook(raw, env.PAYMENT_WEBHOOK_SECRET, now);
    const modified = await sendRaw(`${raw} `, sigForOriginal).expect(401);
    expect(modified.body.error.code).toBe('SIGNATURE_MISMATCH');

    // 6. Expired timestamp (replay outside tolerance)
    const stale = await sendRaw(raw, signWebhook(raw, env.PAYMENT_WEBHOOK_SECRET, now - (env.WEBHOOK_TOLERANCE_SECONDS + 10))).expect(401);
    expect(stale.body.error.code).toBe('SIGNATURE_STALE');

    // Order must still be PLACED after all forged attempts
    const checkBefore = await pool.query('SELECT status FROM orders WHERE id = $1', [orderId]);
    expect(checkBefore.rows[0].status).toBe('PLACED');

    // 1. Valid HMAC signature succeeds and accepts order
    await sendRaw(raw, sigForOriginal).expect(200);
    const checkAfter = await pool.query('SELECT status FROM orders WHERE id = $1', [orderId]);
    expect(checkAfter.rows[0].status).toBe('ACCEPTED');
  });

  it('PAY-07..13: handles replay, duplicate event ID, wrong amount, unknown order, other order, invalid type, payment.failed, and concurrent duplicates', async () => {
    const o1 = (await placeOrder(app, customer, restaurant.id, cluster).expect(201)).body.id as string;
    const o2 = (await placeOrder(app, customer, restaurant.id, cluster, [{ name: 'Big', quantity: 1, price: 900 }]).expect(201)).body.id as string;

    // 9. Incorrect amount rejected (422) and order stays PLACED
    const badAmt = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: o1, amount: 299 } });
    await sendRaw(badAmt, signWebhook(badAmt)).expect(422);
    expect((await pool.query('SELECT status FROM orders WHERE id = $1', [o1])).rows[0].status).toBe('PLACED');

    // 10. Unknown order ID rejected (404)
    const unknown = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: randomUUID(), amount: 300 } });
    await sendRaw(unknown, signWebhook(unknown)).expect(404);

    // 11. Amount from o1 sent for o2 rejected (422)
    const wrongOrderAmt = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: o2, amount: 300 } });
    await sendRaw(wrongOrderAmt, signWebhook(wrongOrderAmt)).expect(422);

    // 12. Invalid/unhandled event type ignored safely
    const otherType = JSON.stringify({ id: randomUUID(), type: 'refund.created', data: { order_id: o1 } });
    const otherRes = await sendRaw(otherType, signWebhook(otherType)).expect(200);
    expect(otherRes.body.ignored).toBe(true);

    // payment.failed with valid order_id records last_payment_error and NEVER accepts order
    const failId = `fail-${randomUUID()}`;
    const failPayload = JSON.stringify({ id: failId, type: 'payment.failed', data: { order_id: o1, amount: 300 } });
    await sendRaw(failPayload, signWebhook(failPayload)).expect(200);
    const failedRow = await pool.query('SELECT status, last_payment_error FROM orders WHERE id = $1', [o1]);
    expect(failedRow.rows[0].status).toBe('PLACED');
    expect(failedRow.rows[0].last_payment_error).toBe(`payment.failed:${failId}`);

    // 7, 8, 13. Concurrent duplicate webhook requests process strictly once
    const dupId = `dup-${randomUUID()}`;
    const okPayload = JSON.stringify({ id: dupId, type: 'payment.succeeded', data: { order_id: o1, amount: 300 } });
    const sig = signWebhook(okPayload);
    const results = await Promise.all(Array.from({ length: 5 }, () => sendRaw(okPayload, sig)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.duplicate === true)).toHaveLength(4);

    const payCount = await pool.query('SELECT count(*)::int AS c FROM payments WHERE order_id = $1', [o1]);
    expect(payCount.rows[0].c).toBe(1);
  });
});
