import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { env } from '../../src/config/env';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { sign } from '../../src/lib/signature';

export type QaActor = { id: string; token: string };
export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

export async function moveRestaurant(restaurantId: string, coords: { lat: number; lng: number }) {
  await pool.query(
    'UPDATE restaurants SET location = ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography WHERE id = $3',
    [coords.lng, coords.lat, restaurantId],
  );
  await redis.del(`restaurant:loc:${restaurantId}`);
}

export async function createAdmin(app: Express): Promise<QaActor> {
  const email = `qa-admin-${randomUUID()}@test.dev`;
  const res = await request(app)
    .post('/api/auth/register/customer')
    .send({ email, password: 'password123', name: 'QA Admin' })
    .expect(201);
  await pool.query("UPDATE users SET role = 'ADMIN' WHERE email = $1", [email]);
  return { id: res.body.id as string, token: res.body.token as string };
}

export function signWebhook(body: string, secret = env.PAYMENT_WEBHOOK_SECRET, t = Math.floor(Date.now() / 1000)) {
  return sign(body, secret, t);
}

export function payOrder(app: Express, orderId: string, amount = 300, eventId: string = randomUUID()) {
  const payload = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  return request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhook(payload))
    .send(payload);
}

export function placeOrder(
  app: Express,
  customer: QaActor,
  restaurantId: string,
  deliveryLocation = { lat: 29.97, lng: 76.84 },
  items = [{ name: 'QA Thali', quantity: 1, price: 300 }],
  key: string = randomUUID(),
) {
  return request(app)
    .post('/api/orders')
    .set(bearer(customer.token))
    .set('Idempotency-Key', key)
    .send({ restaurantId, deliveryLocation, items });
}

export async function createAndReadyOrder(
  app: Express,
  customer: QaActor,
  restaurant: QaActor,
  deliveryLocation: { lat: number; lng: number },
  price = 300,
): Promise<string> {
  const created = await placeOrder(
    app,
    customer,
    restaurant.id,
    deliveryLocation,
    [{ name: 'QA Meal', quantity: 1, price }],
  ).expect(201);
  const orderId = created.body.id as string;
  await payOrder(app, orderId, price).expect(200);
  await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set(bearer(restaurant.token))
    .send({ status: 'READY' })
    .expect(200);
  return orderId;
}
