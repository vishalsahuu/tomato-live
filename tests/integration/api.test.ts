import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { sign } from '../../src/lib/signature';

const app = createApp({ evalHook: true });
const near = { lat: 29.9695, lng: 76.8783 };
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
type Actor = { id: string; token: string };
let customer: Actor, other: Actor, restaurant: Actor, rider: Actor;

const orderBody = () => ({ restaurantId: restaurant.id, deliveryLocation: near, items: [{ name: 'Thali', quantity: 2, price: 250 }] });
const placeOrder = (key: string = randomUUID()) =>
  request(app).post('/api/orders').set(bearer(customer.token)).set('Idempotency-Key', key).send(orderBody());
const setStatus = (id: string, actor: Actor, status: string) =>
  request(app).post(`/api/orders/${id}/status`).set(bearer(actor.token)).send({ status });
const read = (id: string) => request(app).get(`/api/orders/${id}`).set(bearer(customer.token));
const event = (orderId: string, amount = 500, id: string = randomUUID()) =>
  JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
const webhook = (body: string, signature = sign(body, env.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1000))) =>
  request(app).post('/api/payments/webhook').set('Content-Type', 'application/json').set('X-Signature', signature).send(body);

beforeAll(async () => {
  await migrate();
  const res = await request(app).post('/api/eval/actors')
    .send({ riders: 1, restaurants: 1, customers: 2, near, rider_capacity: 2 }).expect(201);
  [customer, other] = res.body.customers;
  [restaurant] = res.body.restaurants;
  [rider] = res.body.riders;
  expect(res.body.riders[0].capacity).toBe(2);
});
afterAll(async () => {
  await redis.quit();
  await pool.end();
});

describe('auth', () => {
  it('registers every public role, logs in and rejects duplicates', async () => {
    for (const [role, extra] of [['customer', {}], ['restaurant', { location: near }], ['rider', {}]] as const) {
      const body = { email: `${randomUUID()}@test.dev`, password: 'password123', name: 'A', ...extra };
      await request(app).post(`/api/auth/register/${role}`).send(body).expect(201);
      await request(app).post(`/api/auth/register/${role}`).send(body).expect(409);
      await request(app).post('/api/auth/login').send({ email: body.email, password: body.password }).expect(200);
      await request(app).post('/api/auth/login').send({ email: body.email, password: 'wrong-password' }).expect(401);
    }
  });
  it('enforces authentication, roles and ownership', async () => {
    await request(app).post('/api/orders').send(orderBody()).expect(401);
    await request(app).post('/api/orders').set(bearer(restaurant.token)).send(orderBody()).expect(403);
    const { body } = await placeOrder();
    await request(app).get(`/api/orders/${body.id}`).set(bearer(other.token)).expect(404);
    await request(app).get(`/api/orders/${body.id}`).set(bearer(rider.token)).expect(404);
  });
  it('rejects invalid input', async () => {
    await request(app).post('/api/orders').set(bearer(customer.token)).send({ items: [] }).expect(400);
    await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{').expect(400);
    await request(app).get('/api/orders/%E0%A4%A').set(bearer(customer.token)).expect(400);
  });
});

describe('orders', () => {
  it('creates an order and returns the same one for a repeated key', async () => {
    const key = randomUUID();
    const [a, b] = await Promise.all([placeOrder(key), placeOrder(key)]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body).toMatchObject({ status: 'PLACED', total: 500 });
    expect(b.body.id).toBe(a.body.id);
    await placeOrder(key).send({ ...orderBody(), items: [{ name: 'Tea', quantity: 1, price: 10 }] }).expect(422);
  });
  it('requires payment, then follows the state machine', async () => {
    const { body } = await placeOrder();
    await setStatus(body.id, restaurant, 'ACCEPTED').expect(409);
    await setStatus(body.id, restaurant, 'DELIVERED').expect(409);
    await webhook(event(body.id)).expect(200);
    await setStatus(body.id, restaurant, 'READY').expect(200);
    await setStatus(body.id, restaurant, 'PICKED_UP').expect(403);
    await setStatus(body.id, restaurant, 'ACCEPTED').expect(409);
    // Dispatch arrives in Phase 2, so assign the rider directly.
    await pool.query('INSERT INTO dispatch_assignments (order_id, rider_id) VALUES ($1, $2)', [body.id, rider.id]);
    await setStatus(body.id, rider, 'PICKED_UP').expect(200);
    await setStatus(body.id, rider, 'DELIVERED').expect(200);
  });
  it('allows a customer to cancel before payment', async () => {
    const { body } = await placeOrder();
    await setStatus(body.id, customer, 'CANCELLED').expect(200);
    await webhook(event(body.id)).expect(200);
    expect((await read(body.id)).body.status).toBe('CANCELLED');
  });
});

describe('payment webhook', () => {
  it('accepts once and ignores duplicates', async () => {
    const { body } = await placeOrder();
    const payload = event(body.id);
    const results = await Promise.all([webhook(payload), webhook(payload)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(results.filter((r) => r.body.duplicate)).toHaveLength(1);
    expect((await read(body.id)).body.status).toBe('ACCEPTED');
  });
  it('rejects bad signatures, stale replays and wrong amounts without accepting', async () => {
    const { body } = await placeOrder();
    const payload = event(body.id);
    await webhook(payload, `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`).expect(401);
    await webhook(payload, sign(payload, env.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600)).expect(401);
    await webhook(event(body.id, 499)).expect(422);
    expect((await read(body.id)).body.status).toBe('PLACED');
  });
});

describe('evaluation hook', () => {
  it('returns exactly the specified fields, counts and working tokens', async () => {
    const { body } = await request(app).post('/api/eval/actors')
      .send({ riders: 10, restaurants: 5, customers: 10, near, rider_capacity: 2 }).expect(201);
    expect(Object.keys(body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect([body.riders.length, body.restaurants.length, body.customers.length]).toEqual([10, 5, 10]);
    for (const r of body.riders) expect(Object.keys(r).sort()).toEqual(['capacity', 'id', 'token']);
    for (const a of [...body.restaurants, ...body.customers]) expect(Object.keys(a).sort()).toEqual(['id', 'token']);
    await request(app).post('/api/orders').set(bearer(body.customers[0].token))
      .send({ ...orderBody(), restaurantId: body.restaurants[0].id }).expect(201);
  });
  it('is absent when disabled', async () => {
    await request(createApp({ evalHook: false })).post('/api/eval/actors').send({}).expect(404);
  });
});

const signNow = (body: string) => sign(body, env.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1000));
const paymentStatus = async (orderId: string) =>
  (await pool.query('SELECT status FROM payments WHERE order_id = $1', [orderId])).rows.map((r) => r.status);

async function admin(): Promise<Actor> {
  const email = `${randomUUID()}@test.dev`;
  const { body } = await request(app).post('/api/auth/register/customer')
    .send({ email, password: 'password123', name: 'Admin' }).expect(201);
  // No public endpoint creates admins. The role is read from the database on every request.
  await pool.query("UPDATE users SET role = 'ADMIN' WHERE email = $1", [email]);
  return { id: body.id, token: body.token };
}

describe('documentation and health', () => {
  it('serves Swagger UI, its bootstrap script and the OpenAPI document', async () => {
    const page = await request(app).get('/docs').expect(200).expect('Content-Type', /html/);
    expect(page.headers['content-security-policy']).toContain('cdn.jsdelivr.net');
    await request(app).get('/docs/init.js').expect(200).expect('Content-Type', /javascript/);
    const spec = await request(app).get('/docs/openapi.json').expect(200);
    expect(spec.body.openapi).toBe('3.0.3');
  });
  it('reports healthy services', async () => {
    const res = await request(app).get('/health').expect(200);
    expect(res.body).toEqual({ status: 'ok', postgres: 'up', redis: 'up' });
  });
});

describe('idempotency', () => {
  it('replays the creation response after the order has moved on', async () => {
    const key = randomUUID();
    const first = await placeOrder(key).expect(201);
    await webhook(event(first.body.id)).expect(200);
    const replay = await placeOrder(key).expect(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
  });
  it('scopes keys to the user', async () => {
    const key = randomUUID();
    const a = await placeOrder(key).expect(201);
    const b = await request(app).post('/api/orders').set(bearer(other.token)).set('Idempotency-Key', key)
      .send(orderBody()).expect(201);
    expect(b.body.id).not.toBe(a.body.id);
  });
  it('does not consume a key when creation fails', async () => {
    const key = randomUUID();
    await request(app).post('/api/orders').set(bearer(customer.token)).set('Idempotency-Key', key)
      .send({ ...orderBody(), restaurantId: randomUUID() }).expect(404);
    await placeOrder(key).expect(201);
  });
});

describe('webhook edge cases', () => {
  it('rejects a missing signature, bad JSON, bad amounts, NUL and unknown orders', async () => {
    const { body } = await placeOrder();
    const unsigned = await request(app).post('/api/payments/webhook').send(event(body.id)).expect(401);
    expect(unsigned.body.error.code).toBe('SIGNATURE_MALFORMED');
    await webhook('{').expect(400);
    for (const amount of [0, -500, 500.5]) await webhook(event(body.id, amount)).expect(400);
    await webhook(event(body.id, 501)).expect(422);
    await webhook(JSON.stringify({ id: randomUUID(), type: 'other', data: { note: 'a\0b' } })).expect(400);
    await webhook(event(randomUUID())).expect(404);
    expect((await read(body.id)).body.status).toBe('PLACED');
    expect(await paymentStatus(body.id)).toEqual([]);
  });
  it('lets a rejected event id be retried, then records a single payment', async () => {
    const { body } = await placeOrder();
    const id = randomUUID();
    await webhook(event(body.id, 499, id)).expect(422);
    const accepted = await webhook(event(body.id, 500, id)).expect(200);
    expect(accepted.body).toEqual({ received: true });
    const second = await webhook(event(body.id)).expect(200);
    expect(second.body.ignored).toBe(true);
    expect(await paymentStatus(body.id)).toEqual(['SUCCEEDED']);
  });
  it('ignores other event types', async () => {
    const payload = JSON.stringify({ id: randomUUID(), type: 'payment.failed' });
    const res = await webhook(payload, signNow(payload)).expect(200);
    expect(res.body.ignored).toBe(true);
  });
});

describe('cancellation and admin transitions', () => {
  it('marks a paid cancellation for refund and keeps it final', async () => {
    const { body } = await placeOrder();
    await webhook(event(body.id)).expect(200);
    await setStatus(body.id, customer, 'CANCELLED').expect(403);
    await setStatus(body.id, restaurant, 'CANCELLED').expect(200);
    await setStatus(body.id, restaurant, 'READY').expect(409);
    expect(await paymentStatus(body.id)).toEqual(['REFUND_PENDING']);
  });
  it('marks a payment for a cancelled order for refund', async () => {
    const { body } = await placeOrder();
    await setStatus(body.id, customer, 'CANCELLED').expect(200);
    await webhook(event(body.id)).expect(200);
    expect(await paymentStatus(body.id)).toEqual(['REFUND_PENDING']);
  });
  it('lets only an admin cancel a READY order', async () => {
    const boss = await admin();
    const { body } = await placeOrder();
    await webhook(event(body.id)).expect(200);
    await setStatus(body.id, restaurant, 'READY').expect(200);
    await setStatus(body.id, restaurant, 'CANCELLED').expect(403);
    await setStatus(body.id, boss, 'CANCELLED').expect(200);
    expect(await paymentStatus(body.id)).toEqual(['REFUND_PENDING']);
  });
});
