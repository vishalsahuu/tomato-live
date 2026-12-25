import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { closeDispatchQueue } from '../../src/queues/dispatch';
import { findNearestRiderIds, getRiderLocation, sweepOfflineRiders } from '../../src/services/locations';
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

describe('QA Phase 4: Rider Locations, GEO Search & 60s Offline Detection (M3)', () => {
  it('LOC-01..05: accepts valid GPS, rejects invalid lat/lng, handles repeated updates without corruption', async () => {
    const cluster = { lat: 42.0, lng: 82.0 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [rider]: QaActor[] = actors.body.riders;

    // 1. Valid coordinates
    const ok = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat: 42.001, lng: 82.002, isAvailable: true })
      .expect(200);
    expect(ok.body.isOnline).toBe(true);
    expect(ok.body.location).toEqual({ lat: 42.001, lng: 82.002 });

    // 2. Invalid latitude
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send({ lat: -91, lng: 82 }).expect(400);
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send({ lat: 90.01, lng: 82 }).expect(400);

    // 3. Invalid longitude
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send({ lat: 42, lng: 180.1 }).expect(400);
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send({ lat: 42, lng: -181 }).expect(400);

    // Invalid updates must NOT corrupt previous valid coordinates
    const afterBad = await getRiderLocation(rider.id);
    expect(afterBad?.lat).toBeCloseTo(42.001, 4);
    expect(afterBad?.lng).toBeCloseTo(82.002, 4);

    // 4. Repeated sequential updates persist latest coordinates cleanly
    for (let i = 1; i <= 5; i++) {
      await request(app)
        .post(`/api/riders/${rider.id}/location`)
        .set(bearer(rider.token))
        .send({ lat: 42.001 + i * 0.001, lng: 82.002 + i * 0.001 })
        .expect(200);
    }
    const latest = await getRiderLocation(rider.id);
    expect(latest?.lat).toBeCloseTo(42.006, 4);
    expect(latest?.lng).toBeCloseTo(82.007, 4);
  });

  it('LOC-06..09: marks silent rider offline after 60s, excludes from offers, and allows reconnect', async () => {
    const cluster = { lat: 43.5, lng: 83.5 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [rider]: QaActor[] = actors.body.riders;
    const [restaurant]: QaActor[] = actors.body.restaurants;
    const [customer]: QaActor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send({ ...cluster, isAvailable: true }).expect(200);

    // Simulate >60s silence in both PostgreSQL and Redis heartbeat index
    await pool.query("UPDATE riders SET last_seen_at = NOW() - INTERVAL '65 seconds' WHERE id = $1", [rider.id]);
    await redis.zadd('riders:last_seen', Date.now() - 65_000, rider.id);

    const swept = await sweepOfflineRiders();
    expect(swept).toBeGreaterThanOrEqual(1);

    const dbRow = await pool.query('SELECT is_online FROM riders WHERE id = $1', [rider.id]);
    expect(dbRow.rows[0].is_online).toBe(false);

    // GEO lookup must not return offline rider
    const nearby = await findNearestRiderIds(cluster, 15, 20);
    expect(nearby.some((n) => n.riderId === rider.id)).toBe(false);

    // Order becoming READY must NOT be offered to offline rider
    const orderId = await createAndReadyOrder(app, customer, restaurant, { lat: 43.51, lng: 83.51 });
    await waitFor(async () => {
      const r = await pool.query('SELECT dispatch_status FROM orders WHERE id = $1', [orderId]);
      return r.rows[0]?.dispatch_status === 'NO_RIDER_AVAILABLE';
    });
    const offersWhileOffline = await request(app).get(`/api/riders/${rider.id}/offers`).set(bearer(rider.token)).expect(200);
    expect(offersWhileOffline.body.offers).toHaveLength(0);

    // Rider reconnects via new GPS ping and becomes online & discoverable again
    const reconn = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ ...cluster, isAvailable: true })
      .expect(200);
    expect(reconn.body.isOnline).toBe(true);
    expect(reconn.body.isAvailable).toBe(true);

    const nearbyAfter = await findNearestRiderIds(cluster, 15, 20);
    expect(nearbyAfter.some((n) => n.riderId === rider.id)).toBe(true);
  });
});
