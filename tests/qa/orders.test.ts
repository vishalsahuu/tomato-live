import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { bearer, createAdmin, payOrder, placeOrder, type QaActor } from './helpers';

const app = createApp({ evalHook: true });
const cluster = { lat: 28.6, lng: 77.3 };
let customer: QaActor;
let otherCustomer: QaActor;
let restaurant: QaActor;
let rider: QaActor;
let admin: QaActor;

beforeAll(async () => {
  await migrate();
  const actors = await request(app)
    .post('/api/eval/actors')
    .send({ riders: 1, restaurants: 1, customers: 2, near: cluster, rider_capacity: 2 })
    .expect(201);
  [customer, otherCustomer] = actors.body.customers;
  [restaurant] = actors.body.restaurants;
  [rider] = actors.body.riders;
  admin = await createAdmin(app);
});

afterAll(async () => {
  await redis.quit();
  await pool.end();
});

describe('QA Phase 3: Order State Machine & Payment Gate (M2)', () => {
  it('M2-01..12: walks full lifecycle, checks order retrieval after every step, and rejects illegal transitions', async () => {
    const created = await placeOrder(
      app,
      customer,
      restaurant.id,
      cluster,
      [
        { name: 'Thali', quantity: 2, price: 250 },
        { name: 'Lassi', quantity: 3, price: 50 },
      ],
    ).expect(201);
    const orderId = created.body.id as string;
    expect(created.body.status).toBe('PLACED');
    expect(created.body.total).toBe(650);

    // Payment gate: unpaid order cannot move PLACED -> ACCEPTED even by ADMIN
    const unpaidRest = await request(app).post(`/api/orders/${orderId}/status`).set(bearer(restaurant.token)).send({ status: 'ACCEPTED' }).expect(409);
    expect(unpaidRest.body.error.code).toBe('PAYMENT_REQUIRED');
    const unpaidAdmin = await request(app).post(`/api/orders/${orderId}/status`).set(bearer(admin.token)).send({ status: 'ACCEPTED' }).expect(409);
    expect(unpaidAdmin.body.error.code).toBe('PAYMENT_REQUIRED');

    // Illegal PLACED -> DELIVERED
    const skipDeliver = await request(app).post(`/api/orders/${orderId}/status`).set(bearer(admin.token)).send({ status: 'DELIVERED' }).expect(409);
    expect(skipDeliver.body.error.code).toBe('ILLEGAL_TRANSITION');

    // Payment moves PLACED -> ACCEPTED
    await payOrder(app, orderId, 650).expect(200);
    let view = await request(app).get(`/api/orders/${orderId}`).set(bearer(customer.token)).expect(200);
    expect(view.body.status).toBe('ACCEPTED');
    expect(view.body.total).toBe(650);
    expect(view.body.paymentStatus).toBe('SUCCEEDED');

    // Illegal ACCEPTED -> PICKED_UP
    const skipPickup = await request(app).post(`/api/orders/${orderId}/status`).set(bearer(admin.token)).send({ status: 'PICKED_UP' }).expect(409);
    expect(skipPickup.body.error.code).toBe('ILLEGAL_TRANSITION');

    // Repeated status update ACCEPTED -> ACCEPTED
    const repeatAccept = await request(app).post(`/api/orders/${orderId}/status`).set(bearer(restaurant.token)).send({ status: 'ACCEPTED' }).expect(409);
    expect(repeatAccept.body.error.code).toBe('ILLEGAL_TRANSITION');

    // Invalid cancellation: customer cannot cancel after ACCEPTED
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(customer.token)).send({ status: 'CANCELLED' }).expect(403);

    // Move ACCEPTED -> READY
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(restaurant.token)).send({ status: 'READY' }).expect(200);
    view = await request(app).get(`/api/orders/${orderId}`).set(bearer(customer.token)).expect(200);
    expect(view.body.status).toBe('READY');

    // Assign rider directly for state-machine verification
    await pool.query('INSERT INTO dispatch_assignments (order_id, rider_id) VALUES ($1, $2)', [orderId, rider.id]);

    // Move READY -> PICKED_UP
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(rider.token)).send({ status: 'PICKED_UP' }).expect(200);
    view = await request(app).get(`/api/orders/${orderId}`).set(bearer(customer.token)).expect(200);
    expect(view.body.status).toBe('PICKED_UP');

    // Cancellation after pickup is rejected (even for ADMIN)
    const cancelPicked = await request(app).post(`/api/orders/${orderId}/status`).set(bearer(admin.token)).send({ status: 'CANCELLED' }).expect(409);
    expect(cancelPicked.body.error.code).toBe('ILLEGAL_TRANSITION');

    // Move PICKED_UP -> DELIVERED
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(rider.token)).send({ status: 'DELIVERED' }).expect(200);
    view = await request(app).get(`/api/orders/${orderId}`).set(bearer(customer.token)).expect(200);
    expect(view.body.status).toBe('DELIVERED');
    expect(view.body.timestamps.deliveredAt).toBeTruthy();
    expect(view.body.history.length).toBeGreaterThanOrEqual(5);

    // Repeated DELIVERED -> DELIVERED rejected
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(admin.token)).send({ status: 'DELIVERED' }).expect(409);

    // Other customer cannot view order
    await request(app).get(`/api/orders/${orderId}`).set(bearer(otherCustomer.token)).expect(404);
  });

  it('M2-13: cancels paid order cleanly and marks payment REFUND_PENDING', async () => {
    const created = await placeOrder(app, customer, restaurant.id, cluster, [{ name: 'Wrap', quantity: 1, price: 180 }], randomUUID()).expect(201);
    const orderId = created.body.id as string;
    await payOrder(app, orderId, 180).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(restaurant.token)).send({ status: 'CANCELLED' }).expect(200);

    const view = await request(app).get(`/api/orders/${orderId}`).set(bearer(customer.token)).expect(200);
    expect(view.body.status).toBe('CANCELLED');
    expect(view.body.paymentStatus).toBe('REFUND_PENDING');
    expect(view.body.timestamps.cancelledAt).toBeTruthy();
  });
});
