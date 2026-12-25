import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { closeDispatchQueue } from '../../src/queues/dispatch';
import { sweepDispatchRecovery } from '../../src/services/dispatch';
import { startDispatchWorker } from '../../src/workers/dispatch';
import { bearer, createAndReadyOrder, moveRestaurant, waitFor, type QaActor } from './helpers';

const app = createApp({ evalHook: true });
let stopWorker: () => Promise<void>;

beforeAll(async () => {
  await migrate();
  stopWorker = await startDispatchWorker(5);
});

afterAll(async () => {
  await stopWorker();
  await closeDispatchQueue();
  await redis.quit();
  await pool.end();
});

describe('QA Phase 5: Dispatch Scenarios A, B, F, G (M4)', () => {
  it('DISP-A: selects the single nearest rider out of 10 positioned at different distances', async () => {
    const cluster = { lat: 45.0, lng: 85.0 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 10, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const riders: QaActor[] = actors.body.riders;
    const [restaurant]: QaActor[] = actors.body.restaurants;
    const [customer]: QaActor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    // Rider index 7 is placed closest (~50m), everyone else 1km..9km away.
    for (let i = 0; i < riders.length; i++) {
      const offset = i === 7 ? 0.0005 : 0.01 * (i + 1);
      await request(app)
        .post(`/api/riders/${riders[i].id}/location`)
        .set(bearer(riders[i].token))
        .send({ lat: cluster.lat + offset, lng: cluster.lng + offset, isAvailable: true })
        .expect(200);
    }

    const orderId = await createAndReadyOrder(app, customer, restaurant, { lat: cluster.lat + 0.02, lng: cluster.lng + 0.02 });
    const nearestOffer = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${riders[7].id}/offers`).set(bearer(riders[7].token));
      return (r.body.offers as { offer_id: string; order_id: string }[]).find((o) => o.order_id === orderId) ?? null;
    });
    expect(nearestOffer.order_id).toBe(orderId);

    // Ensure no other rider holds an offer for this order.
    const count = await pool.query('SELECT count(*)::int AS c FROM rider_offers WHERE order_id = $1 AND status = $2', [orderId, 'PENDING']);
    expect(count.rows[0].c).toBe(1);

    await request(app).post(`/api/riders/${riders[7].id}/offers/${nearestOffer.offer_id}/accept`).set(bearer(riders[7].token)).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(riders[7].token)).send({ status: 'PICKED_UP' }).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(riders[7].token)).send({ status: 'DELIVERED' }).expect(200);
  });

  it('DISP-B: rejects offer explicitly and immediately re-dispatches to the next rider', async () => {
    const cluster = { lat: 46.5, lng: 86.5 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [r1, r2]: QaActor[] = actors.body.riders;
    const [restaurant]: QaActor[] = actors.body.restaurants;
    const [customer]: QaActor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    await request(app).post(`/api/riders/${r1.id}/location`).set(bearer(r1.token)).send(cluster).expect(200);
    await request(app).post(`/api/riders/${r2.id}/location`).set(bearer(r2.token)).send({ lat: cluster.lat + 0.01, lng: cluster.lng + 0.01 }).expect(200);

    const orderId = await createAndReadyOrder(app, customer, restaurant, { lat: cluster.lat + 0.02, lng: cluster.lng + 0.02 });
    const offer1 = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${r1.id}/offers`).set(bearer(r1.token));
      return (r.body.offers as { offer_id: string; order_id: string }[]).find((o) => o.order_id === orderId) ?? null;
    });

    const rejected = await request(app).post(`/api/riders/${r1.id}/offers/${offer1.offer_id}/reject`).set(bearer(r1.token)).expect(200);
    expect(rejected.body.rejected).toBe(true);

    // Cross-rider offer access check
    await request(app).get(`/api/riders/${r1.id}/offers`).set(bearer(r2.token)).expect(403);

    const offer2 = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${r2.id}/offers`).set(bearer(r2.token));
      return (r.body.offers as { offer_id: string; order_id: string }[]).find((o) => o.order_id === orderId) ?? null;
    });
    expect(offer2.offer_id).not.toBe(offer1.offer_id);

    await request(app).post(`/api/riders/${r2.id}/offers/${offer2.offer_id}/accept`).set(bearer(r2.token)).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(r2.token)).send({ status: 'PICKED_UP' }).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(r2.token)).send({ status: 'DELIVERED' }).expect(200);
  });

  it('DISP-F & G: recovers stuck READY order via sweepDispatchRecovery when a rider later comes online', async () => {
    const cluster = { lat: 48.0, lng: 88.0 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [rider]: QaActor[] = actors.body.riders;
    const [restaurant]: QaActor[] = actors.body.restaurants;
    const [customer]: QaActor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    // Rider starts unavailable -> order enters NO_RIDER_AVAILABLE
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send({ ...cluster, isAvailable: false }).expect(200);

    const orderId = await createAndReadyOrder(app, customer, restaurant, { lat: cluster.lat + 0.01, lng: cluster.lng + 0.01 });
    await waitFor(async () => {
      const r = await pool.query('SELECT dispatch_status FROM orders WHERE id = $1', [orderId]);
      return r.rows[0]?.dispatch_status === 'NO_RIDER_AVAILABLE';
    });

    // Rider comes back online & maintenance recovery sweep runs
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send({ ...cluster, isAvailable: true }).expect(200);
    const recovery = await sweepDispatchRecovery();
    expect(recovery.requeuedOrders).toBeGreaterThanOrEqual(1);

    const recoveredOffer = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${rider.id}/offers`).set(bearer(rider.token));
      return (r.body.offers as { offer_id: string; order_id: string }[]).find((o) => o.order_id === orderId) ?? null;
    });
    expect(recoveredOffer.order_id).toBe(orderId);

    // Also verify overdue PENDING offer recovery (simulates lost delayed timeout job)
    await pool.query("UPDATE rider_offers SET expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $1", [recoveredOffer.offer_id]);
    const expireSweep = await sweepDispatchRecovery();
    expect(expireSweep.expiredOffers).toBeGreaterThanOrEqual(1);

    const offerRow = await pool.query('SELECT status FROM rider_offers WHERE id = $1', [recoveredOffer.offer_id]);
    expect(offerRow.rows[0].status).toBe('EXPIRED');
  });
});
