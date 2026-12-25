import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { closeDispatchQueue } from '../../src/queues/dispatch';
import { dispatchOrder } from '../../src/services/dispatch';
import { startDispatchWorker } from '../../src/workers/dispatch';
import { bearer, createAndReadyOrder, moveRestaurant, waitFor, type QaActor } from './helpers';

const app = createApp({ evalHook: true });
let stopWorker: () => Promise<void>;

beforeAll(async () => {
  await migrate();
  stopWorker = await startDispatchWorker(10);
});

afterAll(async () => {
  await stopWorker();
  await closeDispatchQueue();
  await redis.quit();
  await pool.end();
});

describe('QA Phase 5: Dispatch Concurrency & Race Safety (M4)', () => {
  it('RACE-01: DB partial unique index blocks duplicate PENDING offers for the same order', async () => {
    const cluster = { lat: 49.5, lng: 89.5 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: cluster, rider_capacity: 2 })
      .expect(201);
    const [r1, r2]: QaActor[] = actors.body.riders;
    const [restaurant]: QaActor[] = actors.body.restaurants;
    const [customer]: QaActor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    await request(app).post(`/api/riders/${r1.id}/location`).set(bearer(r1.token)).send({ ...cluster, isAvailable: false }).expect(200);
    await request(app).post(`/api/riders/${r2.id}/location`).set(bearer(r2.token)).send({ ...cluster, isAvailable: false }).expect(200);

    const orderId = await createAndReadyOrder(app, customer, restaurant, { lat: cluster.lat + 0.01, lng: cluster.lng + 0.01 });
    await waitFor(async () => {
      const r = await pool.query('SELECT dispatch_status FROM orders WHERE id = $1', [orderId]);
      return r.rows[0]?.dispatch_status === 'NO_RIDER_AVAILABLE';
    });

    await pool.query(
      "INSERT INTO rider_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')",
      [orderId, r1.id],
    );
    await expect(
      pool.query(
        "INSERT INTO rider_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')",
        [orderId, r2.id],
      ),
    ).rejects.toThrow();
  });

  it('RACE-02: 10 parallel dispatchOrder calls for the same READY order create strictly 1 offer', async () => {
    const cluster = { lat: 51.0, lng: 91.0 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 5, restaurants: 1, customers: 1, near: cluster, rider_capacity: 2 })
      .expect(201);
    const riders: QaActor[] = actors.body.riders;
    const [restaurant]: QaActor[] = actors.body.restaurants;
    const [customer]: QaActor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    for (const r of riders) {
      await request(app).post(`/api/riders/${r.id}/location`).set(bearer(r.token)).send(cluster).expect(200);
    }

    const orderId = await createAndReadyOrder(app, customer, restaurant, { lat: cluster.lat + 0.01, lng: cluster.lng + 0.01 });
    const results = await Promise.all(Array.from({ length: 10 }, () => dispatchOrder(orderId)));

    // Wait briefly for queue worker too
    await new Promise((r) => setTimeout(r, 300));
    const pending = await pool.query("SELECT count(*)::int AS c FROM rider_offers WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    expect(pending.rows[0].c).toBe(1);
    expect(results.filter((r) => r.offered).length).toBeLessThanOrEqual(1);
  });

  it('RACE-03: capacity 2 rider receiving 3 concurrent accepts assigns exactly 2 and rejects 1 with RIDER_AT_CAPACITY', async () => {
    const cluster = { lat: 52.5, lng: 92.5 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: cluster, rider_capacity: 2 })
      .expect(201);
    const [rider]: QaActor[] = actors.body.riders;
    const [restaurant]: QaActor[] = actors.body.restaurants;
    const [customer]: QaActor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send({ ...cluster, isAvailable: false }).expect(200);

    const orderIds = [
      await createAndReadyOrder(app, customer, restaurant, { lat: cluster.lat + 0.01, lng: cluster.lng + 0.01 }),
      await createAndReadyOrder(app, customer, restaurant, { lat: cluster.lat + 0.01, lng: cluster.lng + 0.01 }),
      await createAndReadyOrder(app, customer, restaurant, { lat: cluster.lat + 0.01, lng: cluster.lng + 0.01 }),
    ];
    await waitFor(async () => {
      const r = await pool.query('SELECT dispatch_status FROM orders WHERE id = ANY($1::uuid[])', [orderIds]);
      return r.rows.every((row: { dispatch_status: string }) => row.dispatch_status === 'NO_RIDER_AVAILABLE');
    });

    const offerIds: string[] = [];
    for (const id of orderIds) {
      const ins = await pool.query(
        "INSERT INTO rider_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds') RETURNING id",
        [id, rider.id],
      );
      offerIds.push(ins.rows[0].id as string);
    }

    const res = await Promise.all(
      offerIds.map((oid) => request(app).post(`/api/riders/${rider.id}/offers/${oid}/accept`).set(bearer(rider.token))),
    );
    expect(res.map((r) => r.status).sort()).toEqual([200, 200, 409]);
    expect(res.find((r) => r.status === 409)?.body.error.code).toBe('RIDER_AT_CAPACITY');

    const active = await pool.query(
      "SELECT count(*)::int AS c FROM dispatch_assignments da JOIN orders o ON o.id = da.order_id WHERE da.rider_id = $1 AND o.status IN ('READY','PICKED_UP')",
      [rider.id],
    );
    expect(active.rows[0].c).toBe(2);
  });

  it('RACE-04: 25 concurrent READY orders across 10 riders (cap 3) yield zero duplicates and zero over-capacity', async () => {
    const cluster = { lat: 54.0, lng: 94.0 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 10, restaurants: 2, customers: 5, near: cluster, rider_capacity: 3 })
      .expect(201);
    const riders: QaActor[] = actors.body.riders;
    const restaurants: QaActor[] = actors.body.restaurants;
    const customers: QaActor[] = actors.body.customers;

    await Promise.all(restaurants.map((r) => moveRestaurant(r.id, cluster)));
    await Promise.all(riders.map((r) => request(app).post(`/api/riders/${r.id}/location`).set(bearer(r.token)).send(cluster)));

    const orderIds = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        createAndReadyOrder(app, customers[i % customers.length], restaurants[i % restaurants.length], {
          lat: cluster.lat + 0.01,
          lng: cluster.lng + 0.01,
        }),
      ),
    );

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await Promise.all(
        riders.map(async (r) => {
          const offers = await request(app).get(`/api/riders/${r.id}/offers`).set(bearer(r.token));
          const list = (offers.body.offers ?? []) as { offer_id: string }[];
          await Promise.all(
            list.map((o) => request(app).post(`/api/riders/${r.id}/offers/${o.offer_id}/accept`).set(bearer(r.token))),
          );
        }),
      );
      const done = await pool.query('SELECT count(*)::int AS c FROM dispatch_assignments WHERE order_id = ANY($1::uuid[])', [orderIds]);
      if (Number(done.rows[0].c) === orderIds.length) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    const dup = await pool.query(
      'SELECT order_id FROM dispatch_assignments WHERE order_id = ANY($1::uuid[]) GROUP BY order_id HAVING count(*) > 1',
      [orderIds],
    );
    const overCap = await pool.query(
      `SELECT r.id FROM riders r JOIN dispatch_assignments da ON da.rider_id = r.id JOIN orders o ON o.id = da.order_id
       WHERE r.id = ANY($1::uuid[]) AND o.status IN ('READY','PICKED_UP') GROUP BY r.id, r.capacity HAVING count(*) > r.capacity`,
      [riders.map((r) => r.id)],
    );
    const assigned = await pool.query('SELECT count(*)::int AS c FROM dispatch_assignments WHERE order_id = ANY($1::uuid[])', [orderIds]);

    expect(dup.rows).toHaveLength(0);
    expect(overCap.rows).toHaveLength(0);
    expect(assigned.rows[0].c).toBe(25);
  });
});
