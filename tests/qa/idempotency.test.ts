import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { bearer, payOrder, placeOrder, type QaActor } from './helpers';

const app = createApp({ evalHook: true });
const cluster = { lat: 28.7, lng: 77.4 };
let customer: QaActor;
let otherCustomer: QaActor;
let restaurant: QaActor;

beforeAll(async () => {
  await migrate();
  const actors = await request(app)
    .post('/api/eval/actors')
    .send({ riders: 0, restaurants: 1, customers: 2, near: cluster, rider_capacity: 1 })
    .expect(201);
  [customer, otherCustomer] = actors.body.customers;
  [restaurant] = actors.body.restaurants;
});

afterAll(async () => {
  await redis.quit();
  await pool.end();
});

describe('QA Phase 3: Idempotent Order Creation (M2)', () => {
  it('IDEM-01: duplicate request with same key returns same order and sets Idempotent-Replayed', async () => {
    const key = `qa-idem-${randomUUID()}`;
    const first = await placeOrder(app, customer, restaurant.id, cluster, undefined, key).expect(201);
    await payOrder(app, first.body.id as string, 300).expect(200);

    const replay = await placeOrder(app, customer, restaurant.id, cluster, undefined, key).expect(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.status).toBe('PLACED'); // Creation response replayed
    expect(replay.headers['idempotent-replayed']).toBe('true');

    const count = await pool.query('SELECT count(*)::int AS c FROM orders WHERE id = $1', [first.body.id]);
    expect(count.rows[0].c).toBe(1);
  });

  it('IDEM-02: same payload with different Idempotency-Key creates distinct orders', async () => {
    const a = await placeOrder(app, customer, restaurant.id, cluster, undefined, `qa-a-${randomUUID()}`).expect(201);
    const b = await placeOrder(app, customer, restaurant.id, cluster, undefined, `qa-b-${randomUUID()}`).expect(201);
    expect(a.body.id).not.toBe(b.body.id);
  });

  it('IDEM-03: missing Idempotency-Key is currently accepted (documents optional-header behavior)', async () => {
    const body = { restaurantId: restaurant.id, deliveryLocation: cluster, items: [{ name: 'Tea', quantity: 1, price: 20 }] };
    const a = await request(app).post('/api/orders').set(bearer(customer.token)).send(body).expect(201);
    const b = await request(app).post('/api/orders').set(bearer(customer.token)).send(body).expect(201);
    expect(a.body.id).not.toBe(b.body.id);
  });

  it('IDEM-04: 10 concurrent requests with identical key create strictly 1 order', async () => {
    const key = `qa-conc-${randomUUID()}`;
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => placeOrder(app, customer, restaurant.id, cluster, undefined, key)),
    );
    expect(responses.every((r) => r.status === 201)).toBe(true);
    const uniqueIds = new Set(responses.map((r) => r.body.id as string));
    expect(uniqueIds.size).toBe(1);
  });

  it('IDEM-05: reusing same key with different body returns 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const key = `qa-mismatch-${randomUUID()}`;
    await placeOrder(app, customer, restaurant.id, cluster, [{ name: 'A', quantity: 1, price: 100 }], key).expect(201);
    const mismatch = await placeOrder(app, customer, restaurant.id, cluster, [{ name: 'B', quantity: 1, price: 200 }], key).expect(422);
    expect(mismatch.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('IDEM-06: same key used by different customers is isolated per user', async () => {
    const key = `qa-shared-${randomUUID()}`;
    const a = await placeOrder(app, customer, restaurant.id, cluster, undefined, key).expect(201);
    const b = await placeOrder(app, otherCustomer, restaurant.id, cluster, undefined, key).expect(201);
    expect(a.body.id).not.toBe(b.body.id);
  });
});
