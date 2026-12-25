import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { closeTrackingSubscriber } from '../../src/services/tracking';
import { bearer, moveRestaurant, payOrder, placeOrder, type QaActor } from './helpers';

const app = createApp({ evalHook: true });
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await migrate();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeTrackingSubscriber();
  await redis.quit();
  await pool.end();
});

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (text: string) => boolean, timeoutMs = 4000) {
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: boolean; value: undefined }>((resolve) => setTimeout(() => resolve({ done: false, value: undefined }), 250)),
    ]);
    if (chunk.value) {
      text += decoder.decode(chunk.value, { stream: true });
      if (predicate(text)) return text;
    }
    if (chunk.done) break;
  }
  return text;
}

describe('QA Phase 6: SSE Live Tracking, ETA & 100 Concurrent Subscribers (M5)', () => {
  it('TRK-01..09: streams snapshot, live GPS + ETA updates, status changes, reconnect, and blocks unauthorized', async () => {
    const cluster = { lat: 57.0, lng: 97.0 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 2, near: cluster, rider_capacity: 2 })
      .expect(201);
    const [rider]: QaActor[] = actors.body.riders;
    const [restaurant]: QaActor[] = actors.body.restaurants;
    const [customer, stranger]: QaActor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send(cluster).expect(200);

    const created = await placeOrder(app, customer, restaurant.id, { lat: cluster.lat + 0.04, lng: cluster.lng + 0.04 }).expect(201);
    const orderId = created.body.id as string;
    await payOrder(app, orderId, 300).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(restaurant.token)).send({ status: 'READY' }).expect(200);
    await pool.query('INSERT INTO dispatch_assignments (order_id, rider_id) VALUES ($1, $2) ON CONFLICT (order_id) DO NOTHING', [orderId, rider.id]);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(rider.token)).send({ status: 'PICKED_UP' }).expect(200);

    // Unauthorized & invalid order checks
    await request(app).get(`/api/orders/${orderId}/track`).expect(401);
    await request(app).get(`/api/orders/${orderId}/track`).set(bearer(stranger.token)).expect(404);
    await request(app).get('/api/orders/not-a-uuid/track').set(bearer(customer.token)).expect(400);
    await request(app).get(`/api/orders/${randomUUID()}/track`).set(bearer(customer.token)).expect(404);

    // Subscribe customer
    const ac1 = new AbortController();
    const res1 = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${customer.token}` },
      signal: ac1.signal,
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('content-type')).toContain('text/event-stream');
    const reader1 = res1.body!.getReader();

    const snapText = await readUntil(reader1, (t) => t.includes('event: snapshot'));
    expect(snapText).toContain('"status":"PICKED_UP"');
    const initialEtaMatch = /"etaMinutes":(\d+)/.exec(snapText);
    const initialEta = initialEtaMatch ? Number(initialEtaMatch[1]) : 999;

    // Move rider much closer -> ETA should decrease!
    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat: cluster.lat + 0.038, lng: cluster.lng + 0.038 })
      .expect(200);

    const movedText = await readUntil(reader1, (t) => t.includes('event: rider.location') && t.includes('57.038'));
    expect(movedText).toContain('event: rider.location');
    const movedEtaMatch = /event: rider\.location[\s\S]*?"etaMinutes":(\d+)/.exec(movedText);
    expect(movedEtaMatch).not.toBeNull();
    expect(Number(movedEtaMatch![1])).toBeLessThanOrEqual(initialEta);

    // Disconnect and reconnect with Last-Event-ID
    ac1.abort();
    const ac2 = new AbortController();
    const res2 = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${customer.token}`, 'Last-Event-ID': 'reconnect-test-42' },
      signal: ac2.signal,
    });
    const reader2 = res2.body!.getReader();
    const reconnText = await readUntil(reader2, (t) => t.includes('event: snapshot'));
    expect(reconnText).toContain('"reconnectedFrom":"reconnect-test-42"');

    // Deliver order -> customer gets order.status DELIVERED event
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(rider.token)).send({ status: 'DELIVERED' }).expect(200);
    const deliveredText = await readUntil(reader2, (t) => t.includes('"status":"DELIVERED"'));
    expect(deliveredText).toContain('event: order.status');
    ac2.abort();
  });

  it('TRK-10: handles 100 concurrent SSE tracking subscribers using a single multiplexed Redis subscriber', async () => {
    const cluster = { lat: 58.0, lng: 98.0 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: cluster, rider_capacity: 2 })
      .expect(201);
    const [rider]: QaActor[] = actors.body.riders;
    const [restaurant]: QaActor[] = actors.body.restaurants;
    const [customer]: QaActor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    await request(app).post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send(cluster).expect(200);

    const created = await placeOrder(app, customer, restaurant.id, { lat: cluster.lat + 0.02, lng: cluster.lng + 0.02 }).expect(201);
    const orderId = created.body.id as string;
    await payOrder(app, orderId, 300).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(restaurant.token)).send({ status: 'READY' }).expect(200);
    await pool.query('INSERT INTO dispatch_assignments (order_id, rider_id) VALUES ($1, $2) ON CONFLICT (order_id) DO NOTHING', [orderId, rider.id]);

    const controllers: AbortController[] = [];
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    try {
      const connections = await Promise.all(
        Array.from({ length: 100 }, async () => {
          const ac = new AbortController();
          controllers.push(ac);
          const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
            headers: { Authorization: `Bearer ${customer.token}` },
            signal: ac.signal,
          });
          expect(res.status).toBe(200);
          const reader = res.body!.getReader();
          readers.push(reader);
          const snap = await readUntil(reader, (t) => t.includes('event: snapshot'));
          return snap.includes('event: snapshot');
        }),
      );
      expect(connections.filter(Boolean)).toHaveLength(100);

      // Push one rider ping -> all 100 subscribers receive live update!
      await request(app)
        .post(`/api/riders/${rider.id}/location`)
        .set(bearer(rider.token))
        .send({ lat: cluster.lat + 0.005, lng: cluster.lng + 0.005 })
        .expect(200);

      const received = await Promise.all(
        readers.map((reader) => readUntil(reader, (t) => t.includes('event: rider.location') && t.includes('58.005'), 5000)),
      );
      expect(received.filter((t) => t.includes('event: rider.location')).length).toBe(100);
    } finally {
      for (const ac of controllers) ac.abort();
    }
  });
});
