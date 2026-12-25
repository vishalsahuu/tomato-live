import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { bearer, createAdmin, placeOrder, type QaActor } from './helpers';

const app = createApp({ evalHook: true });
const cluster = { lat: 28.5, lng: 77.2 };
let customer1: QaActor;
let customer2: QaActor;
let restaurant1: QaActor;
let restaurant2: QaActor;
let rider1: QaActor;
let admin: QaActor;

beforeAll(async () => {
  await migrate();
  const actors = await request(app)
    .post('/api/eval/actors')
    .send({ riders: 1, restaurants: 2, customers: 2, near: cluster, rider_capacity: 2 })
    .expect(201);
  [customer1, customer2] = actors.body.customers;
  [restaurant1, restaurant2] = actors.body.restaurants;
  [rider1] = actors.body.riders;
  admin = await createAdmin(app);
});

afterAll(async () => {
  await redis.quit();
  await pool.end();
});

function expectErrorShape(body: { error?: { code?: unknown; message?: unknown } }) {
  expect(body.error).toBeDefined();
  expect(typeof body.error?.code).toBe('string');
  expect(typeof body.error?.message).toBe('string');
}

describe('QA Phase 2: Authentication, Authorization & Input Validation (M1)', () => {
  it('M1-01..05: validates valid, missing, invalid, expired, and tampered JWTs', async () => {
    const order = await placeOrder(app, customer1, restaurant1.id, cluster).expect(201);

    // 1. Valid JWT
    await request(app).get(`/api/orders/${order.body.id}`).set(bearer(customer1.token)).expect(200);

    // 2. Missing token
    const missing = await request(app).get(`/api/orders/${order.body.id}`).expect(401);
    expectErrorShape(missing.body);
    expect(missing.body.error.code).toBe('UNAUTHENTICATED');

    // 3. Invalid JWT string
    const invalid = await request(app).get(`/api/orders/${order.body.id}`).set(bearer('not-a-jwt')).expect(401);
    expectErrorShape(invalid.body);

    // 4. Expired JWT
    const userRes = await pool.query('SELECT user_id FROM customers WHERE id = $1', [customer1.id]);
    const expiredToken = jwt.sign({}, env.JWT_SECRET, {
      algorithm: 'HS256',
      subject: userRes.rows[0].user_id as string,
      expiresIn: -10,
    });
    const expired = await request(app).get(`/api/orders/${order.body.id}`).set(bearer(expiredToken)).expect(401);
    expectErrorShape(expired.body);

    // 5. Tampered JWT (wrong secret)
    const tamperedToken = jwt.sign({}, `${env.JWT_SECRET}_tampered`, {
      algorithm: 'HS256',
      subject: userRes.rows[0].user_id as string,
      expiresIn: '1h',
    });
    const tampered = await request(app).get(`/api/orders/${order.body.id}`).set(bearer(tamperedToken)).expect(401);
    expectErrorShape(tampered.body);
  });

  it('M1-06..10: enforces strict role-based & ownership access across all 4 roles', async () => {
    const order1 = await placeOrder(app, customer1, restaurant1.id, cluster).expect(201);
    const orderId = order1.body.id as string;

    // 6. Customer accessing rider-only endpoints
    const custLoc = await request(app).post(`/api/riders/${rider1.id}/location`).set(bearer(customer1.token)).send(cluster).expect(403);
    expectErrorShape(custLoc.body);
    const custOffers = await request(app).get(`/api/riders/${rider1.id}/offers`).set(bearer(customer1.token)).expect(403);
    expectErrorShape(custOffers.body);

    // 7. Rider trying admin-only actions (e.g. cancelling a PLACED order belonging to someone else, or updating arbitrary status)
    const riderOrder = await request(app).get(`/api/orders/${orderId}`).set(bearer(rider1.token)).expect(404);
    expectErrorShape(riderOrder.body);
    const riderCancel = await request(app).post(`/api/orders/${orderId}/status`).set(bearer(rider1.token)).send({ status: 'CANCELLED' }).expect(404);
    expectErrorShape(riderCancel.body);

    // 8. Restaurant 2 accessing Restaurant 1's order
    const crossRest = await request(app).get(`/api/orders/${orderId}`).set(bearer(restaurant2.token)).expect(404);
    expectErrorShape(crossRest.body);

    // 9. Customer 2 accessing Customer 1's order
    const crossCust = await request(app).get(`/api/orders/${orderId}`).set(bearer(customer2.token)).expect(404);
    expectErrorShape(crossCust.body);

    // 10. Unauthorized order status updates
    const restCreateOrder = await request(app)
      .post('/api/orders')
      .set(bearer(restaurant1.token))
      .send({ restaurantId: restaurant1.id, deliveryLocation: cluster, items: [{ name: 'X', quantity: 1, price: 100 }] })
      .expect(403);
    expectErrorShape(restCreateOrder.body);

    // Admin can access any order
    await request(app).get(`/api/orders/${orderId}`).set(bearer(admin.token)).expect(200);
  });

  it('M1-11..14: rejects invalid bodies, missing fields, invalid UUIDs, and SQL injection attempts cleanly', async () => {
    // 11. Invalid body types & unknown fields
    const badBody = await request(app)
      .post('/api/orders')
      .set(bearer(customer1.token))
      .send({ restaurantId: restaurant1.id, deliveryLocation: cluster, items: [{ name: 'X', quantity: 1, price: 10 }], total: 1 })
      .expect(400);
    expectErrorShape(badBody.body);

    // 12. Missing required fields
    const missingFields = await request(app).post('/api/auth/register/customer').send({ email: 'incomplete@test.dev' }).expect(400);
    expectErrorShape(missingFields.body);

    // 13. Invalid UUID parameter
    const badUuid = await request(app).get('/api/orders/not-a-uuid').set(bearer(customer1.token)).expect(400);
    expectErrorShape(badUuid.body);

    // 14. SQL injection attempts
    const sqliId = "' OR 1=1 --";
    const sqliParam = await request(app).get(`/api/orders/${encodeURIComponent(sqliId)}`).set(bearer(customer1.token)).expect(400);
    expectErrorShape(sqliParam.body);

    const sqliLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: "' OR '1'='1", password: 'password123' })
      .expect(400);
    expectErrorShape(sqliLogin.body);

    // SQLi inside valid text field must be stored harmlessly and never break DB or leak rows
    const sqliOrder = await placeOrder(
      app,
      customer1,
      restaurant1.id,
      cluster,
      [{ name: "Biryani'); DROP TABLE orders; --", quantity: 1, price: 200 }],
    ).expect(201);
    const check = await request(app).get(`/api/orders/${sqliOrder.body.id}`).set(bearer(customer1.token)).expect(200);
    expect(check.body.items[0].name).toBe("Biryani'); DROP TABLE orders; --");
  });

  it('M1-15: blocks deactivated users immediately and prevents privilege escalation on register', async () => {
    const email = `qa-deact-${randomUUID()}@test.dev`;
    const reg = await request(app)
      .post('/api/auth/register/customer')
      .send({ email, password: 'password123', name: 'Temp User' })
      .expect(201);
    expect(reg.body.role).toBe('CUSTOMER');

    // Attempt privilege escalation via extra role field must be rejected by Zod .strict()
    await request(app)
      .post('/api/auth/register/customer')
      .send({ email: `esc-${randomUUID()}@test.dev`, password: 'password123', name: 'Hack', role: 'ADMIN' })
      .expect(400);

    // Deactivating user in DB revokes JWT immediately
    await pool.query('UPDATE users SET is_active = false WHERE email = $1', [email]);
    const revoked = await request(app)
      .post('/api/orders')
      .set(bearer(reg.body.token))
      .send({ restaurantId: restaurant1.id, deliveryLocation: cluster, items: [{ name: 'Tea', quantity: 1, price: 10 }] })
      .expect(401);
    expectErrorShape(revoked.body);
  });

  it('M1-16: enforces auth rate limiting (429) on burst requests', async () => {
    // Default RATE_LIMIT_MAX=100/min on /api/auth/* routes
    const total = env.RATE_LIMIT_MAX + 5;
    const statuses: number[] = [];
    const reqs = Array.from({ length: total }, () =>
      request(app).post('/api/auth/login').send({ email: 'missing@test.dev', password: 'wrong' }),
    );
    const responses = await Promise.all(reqs);
    for (const r of responses) statuses.push(r.status);
    expect(statuses.some((s) => s === 429)).toBe(true);
  });
});
