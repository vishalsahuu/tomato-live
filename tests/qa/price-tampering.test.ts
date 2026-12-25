import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { bearer, payOrder, type QaActor } from './helpers';

const app = createApp({ evalHook: true });
const cluster = { lat: 28.62, lng: 77.22 };
let customer: QaActor;
let restaurant: QaActor;

beforeAll(async () => {
  await migrate();
  const actors = await request(app)
    .post('/api/eval/actors')
    .send({ riders: 0, restaurants: 1, customers: 1, near: cluster, rider_capacity: 2 })
    .expect(201);
  [customer] = actors.body.customers;
  [restaurant] = actors.body.restaurants;

  // Seed authoritative server-side menu pricing for this restaurant.
  await pool.query(
    `INSERT INTO menu_items (restaurant_id, name, unit_price, is_active)
     VALUES ($1, 'Royal Thali', 350, true), ($1, 'Masala Chai', 40, true)
     ON CONFLICT DO NOTHING`,
    [restaurant.id],
  );
});

afterAll(async () => {
  await redis.quit();
  await pool.end();
});

describe('QA Gap Audit: Price Tampering, Duplicate Payment Flag & Idempotency Restart', () => {
  it('PRICE-01: rejects client-supplied price tampering against server menu_items', async () => {
    const tampered = await request(app)
      .post('/api/orders')
      .set(bearer(customer.token))
      .set('Idempotency-Key', `tamper-${randomUUID()}`)
      .send({
        restaurantId: restaurant.id,
        deliveryLocation: cluster,
        items: [{ name: 'royal thali', quantity: 2, price: 1 }], // case-insensitive tampered price
      })
      .expect(422);
    expect(tampered.body.error.code).toBe('PRICE_MISMATCH');

    const count = await pool.query('SELECT count(*)::int AS c FROM orders WHERE restaurant_id = $1', [restaurant.id]);
    expect(count.rows[0].c).toBe(0);
  });

  it('PRICE-02: rejects client-supplied total field and calculates total from DB prices', async () => {
    await request(app)
      .post('/api/orders')
      .set(bearer(customer.token))
      .send({
        restaurantId: restaurant.id,
        deliveryLocation: cluster,
        total: 1,
        items: [{ name: 'Royal Thali', quantity: 2, price: 350 }],
      })
      .expect(400);

    const ok = await request(app)
      .post('/api/orders')
      .set(bearer(customer.token))
      .set('Idempotency-Key', `price-ok-${randomUUID()}`)
      .send({
        restaurantId: restaurant.id,
        deliveryLocation: cluster,
        items: [
          { name: 'Royal Thali', quantity: 2, price: 350 },
          { name: 'Masala Chai', quantity: 3, price: 40 },
        ],
      })
      .expect(201);
    expect(ok.body.total).toBe(820);

    // Webhook with tampered amount fails against persisted order total.
    await payOrder(app, ok.body.id as string, 100).expect(422);
    await payOrder(app, ok.body.id as string, 820).expect(200);
  });

  it('PAY-DUP-NEW-EVT: flags second payment.succeeded with a different event_id for refund review', async () => {
    const order = await request(app)
      .post('/api/orders')
      .set(bearer(customer.token))
      .set('Idempotency-Key', `dup-pay-${randomUUID()}`)
      .send({
        restaurantId: restaurant.id,
        deliveryLocation: cluster,
        items: [{ name: 'Royal Thali', quantity: 1, price: 350 }],
      })
      .expect(201);
    const orderId = order.body.id as string;

    await payOrder(app, orderId, 350, `evt-a-${randomUUID()}`).expect(200);
    const second = await payOrder(app, orderId, 350, `evt-b-${randomUUID()}`).expect(200);
    expect(second.body.duplicatePayment).toBe(true);
    expect(second.body.ignored).toBe(true);

    const history = await pool.query(
      "SELECT note FROM order_status_history WHERE order_id = $1 AND note ILIKE '%refund review%'",
      [orderId],
    );
    expect(history.rows.length).toBe(1);

    const payments = await pool.query('SELECT count(*)::int AS c FROM payments WHERE order_id = $1', [orderId]);
    expect(payments.rows[0].c).toBe(1);
  });

  it('IDEM-RESTART: fresh Express app instance replays persisted Idempotency-Key after restart', async () => {
    const key = `restart-${randomUUID()}`;
    const first = await request(app)
      .post('/api/orders')
      .set(bearer(customer.token))
      .set('Idempotency-Key', key)
      .send({
        restaurantId: restaurant.id,
        deliveryLocation: cluster,
        items: [{ name: 'Masala Chai', quantity: 2, price: 40 }],
      })
      .expect(201);

    // Simulate process restart with a brand-new Express application instance sharing PostgreSQL.
    const restartedApp = createApp({ evalHook: true });
    const replay = await request(restartedApp)
      .post('/api/orders')
      .set(bearer(customer.token))
      .set('Idempotency-Key', key)
      .send({
        restaurantId: restaurant.id,
        deliveryLocation: cluster,
        items: [{ name: 'Masala Chai', quantity: 2, price: 40 }],
      })
      .expect(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.headers['idempotent-replayed']).toBe('true');
  });
});
