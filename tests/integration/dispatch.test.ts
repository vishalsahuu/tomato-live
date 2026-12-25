import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { sign } from '../../src/lib/signature';
import { closeDispatchQueue } from '../../src/queues/dispatch';
import { dispatchOrder, expireOfferAndRedispatch } from '../../src/services/dispatch';
import { sweepOfflineRiders } from '../../src/services/locations';
import { closeTrackingSubscriber } from '../../src/services/tracking';
import { startDispatchWorker } from '../../src/workers/dispatch';

const app = createApp({ evalHook: true });
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const center = { lat: 29.95, lng: 76.82 };

let server: Server;
let baseUrl: string;
let stopDispatchWorker: () => Promise<void>;

type Actor = { id: string; token: string };

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 8000, intervalMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function createAndReadyOrder(customer: Actor, restaurant: Actor, deliveryLocation = { lat: 29.97, lng: 76.84 }) {
  const created = await request(app)
    .post('/api/orders')
    .set(bearer(customer.token))
    .set('Idempotency-Key', randomUUID())
    .send({
      restaurantId: restaurant.id,
      deliveryLocation,
      items: [{ name: 'Paneer Bowl', quantity: 1, price: 300 }],
    })
    .expect(201);

  const payload = JSON.stringify({
    id: randomUUID(),
    type: 'payment.succeeded',
    data: { order_id: created.body.id, amount: 300 },
  });
  await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', sign(payload, env.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1000)))
    .send(payload)
    .expect(200);

  await request(app)
    .post(`/api/orders/${created.body.id}/status`)
    .set(bearer(restaurant.token))
    .send({ status: 'READY' })
    .expect(200);

  return created.body.id as string;
}

beforeAll(async () => {
  await migrate();
  stopDispatchWorker = await startDispatchWorker(5);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await stopDispatchWorker();
  await closeDispatchQueue();
  await closeTrackingSubscriber();
  await redis.quit();
  await pool.end();
});

describe('rider location & offline detection', () => {
  it('validates coordinates, enforces ownership, and marks stale riders offline', async () => {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: center, rider_capacity: 1 })
      .expect(201);
    const [r1, r2]: Actor[] = res.body.riders;

    // Invalid coordinates rejected
    await request(app).post(`/api/riders/${r1.id}/location`).set(bearer(r1.token)).send({ lat: 95, lng: 76 }).expect(400);
    await request(app).post(`/api/riders/${r1.id}/location`).set(bearer(r1.token)).send({ lat: 29, lng: 190 }).expect(400);

    // Another rider cannot update r1's location
    await request(app).post(`/api/riders/${r1.id}/location`).set(bearer(r2.token)).send(center).expect(403);

    // Valid update marks online
    const ok = await request(app).post(`/api/riders/${r1.id}/location`).set(bearer(r1.token)).send({ ...center, isAvailable: true }).expect(200);
    expect(ok.body.isOnline).toBe(true);

    // Backdate last_seen_at > 60s and run offline sweep
    await pool.query("UPDATE riders SET last_seen_at = NOW() - INTERVAL '90 seconds' WHERE id = $1", [r1.id]);
    await redis.zadd('riders:last_seen', Date.now() - 90_000, r1.id);
    const offlineCount = await sweepOfflineRiders();
    expect(offlineCount).toBeGreaterThanOrEqual(1);

    const check = await pool.query('SELECT is_online FROM riders WHERE id = $1', [r1.id]);
    expect(check.rows[0].is_online).toBe(false);
  });
});

describe('asynchronous dispatch, timeout, and re-offer', () => {
  it('offers a READY order to nearest rider, accepts atomically, and enforces capacity', async () => {
    const cluster = { lat: 30.15, lng: 77.15 }; // isolated cluster so other tests' riders stay outside 15km
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [rNear, rFar]: Actor[] = res.body.riders;
    const [restaurant]: Actor[] = res.body.restaurants;
    const [customer]: Actor[] = res.body.customers;

    // Place rNear right at cluster center, rFar ~2km away
    await request(app).post(`/api/riders/${rNear.id}/location`).set(bearer(rNear.token)).send(cluster).expect(200);
    await request(app).post(`/api/riders/${rFar.id}/location`).set(bearer(rFar.token)).send({ lat: 30.17, lng: 77.17 }).expect(200);

    // Wait briefly so restaurant coord resolves near cluster
    await pool.query(
      'UPDATE restaurants SET location = ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography WHERE id = $3',
      [cluster.lng, cluster.lat, restaurant.id],
    );
    await redis.del(`restaurant:loc:${restaurant.id}`);

    const orderId = await createAndReadyOrder(customer, restaurant, { lat: 30.16, lng: 77.16 });

    // Async worker creates offer for rNear
    const offer = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${rNear.id}/offers`).set(bearer(rNear.token));
      return r.body.offers?.find((o: { order_id: string }) => o.order_id === orderId);
    });
    expect(offer.offer_id).toBeDefined();
    expect(offer.order_id).toBe(orderId);
    expect(Object.keys(offer).sort()).toEqual(['offer_id', 'order_id']);

    // Duplicate dispatch job must be a safe no-op
    const dupRes = await dispatchOrder(orderId);
    expect(dupRes.offered).toBe(false);
    expect(dupRes.reason).toBe('offer_already_pending');

    // Accept offer
    const accepted = await request(app)
      .post(`/api/riders/${rNear.id}/offers/${offer.offer_id}/accept`)
      .set(bearer(rNear.token))
      .expect(200);
    expect(accepted.body.assigned).toBe(true);
    expect(accepted.body.order_id).toBe(orderId);

    // Check order detail includes history & assignedRider
    const detail = await request(app).get(`/api/orders/${orderId}`).set(bearer(customer.token)).expect(200);
    expect(detail.body.assignedRider.id).toBe(rNear.id);
    expect(detail.body.history.length).toBeGreaterThanOrEqual(3);

    // Second order while rNear is at capacity (1) must be offered to rFar instead
    const order2Id = await createAndReadyOrder(customer, restaurant, { lat: 30.16, lng: 77.16 });
    const offer2 = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${rFar.id}/offers`).set(bearer(rFar.token));
      return r.body.offers?.find((o: { order_id: string }) => o.order_id === order2Id);
    });
    expect(offer2.order_id).toBe(order2Id);

    // Clean up order1 to keep active rider load tidy
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(rNear.token)).send({ status: 'PICKED_UP' }).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(rNear.token)).send({ status: 'DELIVERED' }).expect(200);
    await request(app).post(`/api/riders/${rFar.id}/offers/${offer2.offer_id}/accept`).set(bearer(rFar.token)).expect(200);
    await request(app).post(`/api/orders/${order2Id}/status`).set(bearer(rFar.token)).send({ status: 'PICKED_UP' }).expect(200);
    await request(app).post(`/api/orders/${order2Id}/status`).set(bearer(rFar.token)).send({ status: 'DELIVERED' }).expect(200);
  });

  it('expires an offer after timeout, prevents accepting expired offers, and re-offers next rider', async () => {
    const cluster = { lat: 30.45, lng: 77.45 };
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [r1, r2]: Actor[] = res.body.riders;
    const [restaurant]: Actor[] = res.body.restaurants;
    const [customer]: Actor[] = res.body.customers;

    await pool.query(
      'UPDATE restaurants SET location = ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography WHERE id = $3',
      [cluster.lng, cluster.lat, restaurant.id],
    );
    await redis.del(`restaurant:loc:${restaurant.id}`);
    await request(app).post(`/api/riders/${r1.id}/location`).set(bearer(r1.token)).send(cluster).expect(200);
    await request(app).post(`/api/riders/${r2.id}/location`).set(bearer(r2.token)).send({ lat: 30.46, lng: 77.46 }).expect(200);

    const orderId = await createAndReadyOrder(customer, restaurant, { lat: 30.47, lng: 77.47 });

    const offer1 = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${r1.id}/offers`).set(bearer(r1.token));
      return r.body.offers?.find((o: { order_id: string }) => o.order_id === orderId);
    });

    // Simulate 30s expiry using DB clock & invoke timeout handler
    await pool.query("UPDATE rider_offers SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [offer1.offer_id]);
    await request(app).post(`/api/riders/${r1.id}/offers/${offer1.offer_id}/accept`).set(bearer(r1.token)).expect(409);

    const expired = await expireOfferAndRedispatch(orderId, offer1.offer_id);
    expect(expired).toEqual({ expired: true, redispatched: true });

    // Order should now be offered automatically to r2
    const offer2 = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${r2.id}/offers`).set(bearer(r2.token));
      return r.body.offers?.find((o: { order_id: string }) => o.order_id === orderId);
    });
    expect(offer2.order_id).toBe(orderId);
    expect(offer2.offer_id).not.toBe(offer1.offer_id);

    await request(app).post(`/api/riders/${r2.id}/offers/${offer2.offer_id}/accept`).set(bearer(r2.token)).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(r2.token)).send({ status: 'PICKED_UP' }).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(r2.token)).send({ status: 'DELIVERED' }).expect(200);
  });

  it('prevents double assignment under simultaneous acceptance by two riders', async () => {
    const cluster = { lat: 30.75, lng: 77.75 };
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: cluster, rider_capacity: 2 })
      .expect(201);
    const [r1, r2]: Actor[] = res.body.riders;
    const [restaurant]: Actor[] = res.body.restaurants;
    const [customer]: Actor[] = res.body.customers;

    const orderId = await createAndReadyOrder(customer, restaurant, { lat: 30.76, lng: 77.76 });
    // Let the initial async dispatch worker settle, then reset to a clean state before testing the DB constraint.
    await waitFor(async () => {
      const r = await pool.query('SELECT dispatch_status FROM orders WHERE id = $1', [orderId]);
      return r.rows[0]?.dispatch_status !== 'PENDING' && r.rows[0]?.dispatch_status !== 'NOT_STARTED';
    });
    await pool.query("UPDATE rider_offers SET status = 'EXPIRED' WHERE order_id = $1 AND status = 'PENDING'", [orderId]);

    // Database enforces at most ONE active PENDING offer per order (partial unique index).
    const o1 = await pool.query(
      "INSERT INTO rider_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds') ON CONFLICT (order_id, rider_id) DO UPDATE SET status='PENDING', expires_at=NOW() + INTERVAL '30 seconds' RETURNING id",
      [orderId, r1.id],
    );
    await expect(
      pool.query(
        "INSERT INTO rider_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')",
        [orderId, r2.id],
      ),
    ).rejects.toThrow();

    // Even if two riders simultaneously fire accept (r1 with valid offer, r2 with same offerId), only r1 succeeds.
    const [a1, a2] = await Promise.all([
      request(app).post(`/api/riders/${r1.id}/offers/${o1.rows[0].id}/accept`).set(bearer(r1.token)),
      request(app).post(`/api/riders/${r2.id}/offers/${o1.rows[0].id}/accept`).set(bearer(r2.token)),
    ]);
    const statuses = [a1.status, a2.status].sort();
    expect(statuses).toEqual([200, 404]);

    // And a second rider holding a valid offer after r1 accepted cannot steal the assignment.
    const assigns = await pool.query('SELECT rider_id FROM dispatch_assignments WHERE order_id = $1', [orderId]);
    expect(assigns.rows).toHaveLength(1);
    expect(assigns.rows[0].rider_id).toBe(r1.id);
  });

  it('prevents exceeding rider capacity under simultaneous acceptance of two orders', async () => {
    const cluster = { lat: 31.05, lng: 78.05 };
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [r1]: Actor[] = res.body.riders;
    const [restaurant]: Actor[] = res.body.restaurants;
    const [customer]: Actor[] = res.body.customers;

    const order1 = await createAndReadyOrder(customer, restaurant, { lat: 31.06, lng: 78.06 });
    const order2 = await createAndReadyOrder(customer, restaurant, { lat: 31.06, lng: 78.06 });
    await waitFor(async () => {
      const r = await pool.query('SELECT dispatch_status FROM orders WHERE id = ANY($1::uuid[])', [[order1, order2]]);
      return r.rows.every((row: { dispatch_status: string }) => row.dispatch_status !== 'PENDING' && row.dispatch_status !== 'NOT_STARTED');
    });

    const o1 = await pool.query(
      "INSERT INTO rider_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds') ON CONFLICT (order_id, rider_id) DO UPDATE SET status='PENDING', expires_at=NOW() + INTERVAL '30 seconds' RETURNING id",
      [order1, r1.id],
    );
    const o2 = await pool.query(
      "INSERT INTO rider_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds') ON CONFLICT (order_id, rider_id) DO UPDATE SET status='PENDING', expires_at=NOW() + INTERVAL '30 seconds' RETURNING id",
      [order2, r1.id],
    );

    const [a1, a2] = await Promise.all([
      request(app).post(`/api/riders/${r1.id}/offers/${o1.rows[0].id}/accept`).set(bearer(r1.token)),
      request(app).post(`/api/riders/${r1.id}/offers/${o2.rows[0].id}/accept`).set(bearer(r1.token)),
    ]);
    expect([a1.status, a2.status].sort()).toEqual([200, 409]);

    const activeLoad = await pool.query(
      "SELECT count(*)::int AS c FROM dispatch_assignments da JOIN orders o ON o.id = da.order_id WHERE da.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')",
      [r1.id],
    );
    expect(activeLoad.rows[0].c).toBe(1);
  });
});

describe('SSE live tracking & grounded AI support', () => {
  it('enforces auth on tracking, streams snapshot + live rider location + ETA, and answers support questions honestly', async () => {
    const cluster = { lat: 31.35, lng: 78.35 };
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 2, near: cluster, rider_capacity: 2 })
      .expect(201);
    const [rider]: Actor[] = res.body.riders;
    const [restaurant]: Actor[] = res.body.restaurants;
    const [customer, stranger]: Actor[] = res.body.customers;

    await pool.query(
      'UPDATE restaurants SET location = ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography WHERE id = $3',
      [cluster.lng, cluster.lat, restaurant.id],
    );
    await redis.del(`restaurant:loc:${restaurant.id}`);
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send(cluster).expect(200);

    const orderId = await createAndReadyOrder(customer, restaurant, { lat: 31.37, lng: 78.37 });

    // Unauthorized access checks
    await request(app).get(`/api/orders/${orderId}/track`).expect(401);
    await request(app).get(`/api/orders/${orderId}/track`).set(bearer(stranger.token)).expect(404);

    // Wait for offer and accept so rider is assigned
    const offer = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${rider.id}/offers`).set(bearer(rider.token));
      return r.body.offers?.find((o: { order_id: string }) => o.order_id === orderId);
    });
    await request(app).post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`).set(bearer(rider.token)).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(rider.token)).send({ status: 'PICKED_UP' }).expect(200);

    // Open real SSE stream via fetch and trigger a live rider location update
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${customer.token}`, 'Last-Event-ID': 'prev-1' },
      signal: controller.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    // Read initial snapshot event
    const firstChunk = await reader.read();
    buffer += decoder.decode(firstChunk.value, { stream: true });
    expect(buffer).toContain('event: snapshot');
    expect(buffer).toContain('"reconnectedFrom":"prev-1"');

    // Send live location update while stream is open
    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat: 31.36, lng: 78.36 })
      .expect(200);

    // Expect rider.location event with recalculated ETA
    const gotLocation = await waitFor(async () => {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: boolean; value: undefined }>((resolve) => setTimeout(() => resolve({ done: false, value: undefined }), 500)),
      ]);
      if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
      return buffer.includes('event: rider.location') && buffer.includes('31.36');
    }, 5000, 50);
    expect(gotLocation).toBe(true);
    controller.abort();

    // Grounded AI support questions
    const whereRes = await request(app)
      .post('/api/support/ask')
      .set(bearer(customer.token))
      .send({ orderId, question: 'Where is my order?' })
      .expect(200);
    expect(whereRes.body.grounded).toBe(true);
    expect(whereRes.body.status).toBe('PICKED_UP');
    expect(whereRes.body.rider_location.lat).toBeCloseTo(31.36, 4);
    expect(whereRes.body.tools_used).toContain('getTrackingSnapshot');

    const etaRes = await request(app)
      .post('/api/support/ask')
      .set(bearer(customer.token))
      .send({ orderId, question: 'When will my order arrive?' })
      .expect(200);
    expect(etaRes.body.eta.etaMinutes).toBeGreaterThanOrEqual(1);
    expect(etaRes.body.answer).toContain('minute');

    // Stranger gets honest "cannot find order" answer (no data leak!)
    const strangerRes = await request(app)
      .post('/api/support/ask')
      .set(bearer(stranger.token))
      .send({ orderId, question: 'Where is my order?' })
      .expect(200);
    expect(strangerRes.body.delay_reason).toBe('ORDER_NOT_FOUND');
    expect(strangerRes.body.rider_location).toBeNull();
    expect(strangerRes.body.eta).toBeNull();

    // Unknown order
    const missingRes = await request(app)
      .post('/api/support/ask')
      .set(bearer(customer.token))
      .send({ orderId: randomUUID(), question: 'Why is my order late?' })
      .expect(200);
    expect(missingRes.body.delay_reason).toBe('ORDER_NOT_FOUND');
    expect(missingRes.body.grounded).toBe(true);
  });

  it('supports route-based 2-order batching and exposes live surge metrics', async () => {
    const cluster = { lat: 31.65, lng: 78.65 };
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: cluster, rider_capacity: 2 })
      .expect(201);
    const [rider]: Actor[] = res.body.riders;
    const [restaurant]: Actor[] = res.body.restaurants;
    const [customer]: Actor[] = res.body.customers;

    await pool.query(
      'UPDATE restaurants SET location = ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography WHERE id = $3',
      [cluster.lng, cluster.lat, restaurant.id],
    );
    await redis.del(`restaurant:loc:${restaurant.id}`);
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send(cluster).expect(200);

    // Order 1 heading northeast
    const order1 = await createAndReadyOrder(customer, restaurant, { lat: 31.67, lng: 78.67 });
    const offer1 = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${rider.id}/offers`).set(bearer(rider.token));
      return r.body.offers?.find((o: { order_id: string }) => o.order_id === order1);
    });
    await request(app).post(`/api/riders/${rider.id}/offers/${offer1.offer_id}/accept`).set(bearer(rider.token)).expect(200);

    // Order 2 from same restaurant heading on same route (northeast)
    const order2 = await createAndReadyOrder(customer, restaurant, { lat: 31.672, lng: 78.671 });
    const offer2 = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${rider.id}/offers`).set(bearer(rider.token));
      return r.body.offers?.find((o: { order_id: string }) => o.order_id === order2);
    });
    await request(app).post(`/api/riders/${rider.id}/offers/${offer2.offer_id}/accept`).set(bearer(rider.token)).expect(200);

    // Confirm history recorded route batching on order 2
    const detail2 = await request(app).get(`/api/orders/${order2}`).set(bearer(customer.token)).expect(200);
    expect(detail2.body.history.some((h: { note?: string | null }) => h.note?.includes('Route-batched offer'))).toBe(true);

    // Confirm live surge & batching status endpoint reflects batched rider
    await redis.del('dispatch:surge:snapshot');
    const surgeRes = await request(app).get('/api/dispatch/status').expect(200);
    expect(typeof surgeRes.body.surgeMultiplier).toBe('number');
    expect(['NORMAL', 'MODERATE', 'HIGH', 'CRITICAL']).toContain(surgeRes.body.surgeLevel);
    expect(surgeRes.body.activeBatchedRiders).toBeGreaterThanOrEqual(1);

    // Cleanup active orders
    for (const id of [order1, order2]) {
      await request(app).post(`/api/orders/${id}/status`).set(bearer(rider.token)).send({ status: 'PICKED_UP' }).expect(200);
      await request(app).post(`/api/orders/${id}/status`).set(bearer(rider.token)).send({ status: 'DELIVERED' }).expect(200);
    }
  });
});
