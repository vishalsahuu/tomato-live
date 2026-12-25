import request from 'supertest';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ORIGINAL_TIMEOUT = process.env.OFFER_TIMEOUT_MS;
process.env.OFFER_TIMEOUT_MS = '1200';

let app: Express;
let envRef: typeof import('../../src/config/env').env;
let redisRef: typeof import('../../src/config/redis').redis;
let poolRef: typeof import('../../src/db/client').pool;
let signRef: typeof import('../../src/lib/signature').sign;
let closeDispatchQueueRef: typeof import('../../src/queues/dispatch').closeDispatchQueue;
let stopWorker: () => Promise<void>;

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 10_000, intervalMs = 60): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

beforeAll(async () => {
  const [{ createApp }, { env }, { redis }, { pool }, { migrate }, { sign }, q, w] = await Promise.all([
    import('../../src/app'),
    import('../../src/config/env'),
    import('../../src/config/redis'),
    import('../../src/db/client'),
    import('../../src/db/migrate'),
    import('../../src/lib/signature'),
    import('../../src/queues/dispatch'),
    import('../../src/workers/dispatch'),
  ]);
  app = createApp({ evalHook: true });
  envRef = env;
  redisRef = redis;
  poolRef = pool;
  signRef = sign;
  closeDispatchQueueRef = q.closeDispatchQueue;
  await migrate();
  stopWorker = await w.startDispatchWorker(5);
});

afterAll(async () => {
  if (stopWorker) await stopWorker();
  if (closeDispatchQueueRef) await closeDispatchQueueRef();
  if (redisRef) await redisRef.quit();
  if (poolRef) await poolRef.end();
  if (ORIGINAL_TIMEOUT === undefined) delete process.env.OFFER_TIMEOUT_MS;
  else process.env.OFFER_TIMEOUT_MS = ORIGINAL_TIMEOUT;
});

describe('QA Phase 5: Real BullMQ Delayed Offer Timeout (M4 Scenario D)', () => {
  it('TMO-01: expires offer automatically via BullMQ delayed job, reassigns to rider 2, blocks late accept, and enforces 1 row', async () => {
    const cluster = { lat: 55.5, lng: 95.5 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [r1, r2] = actors.body.riders as { id: string; token: string }[];
    const [restaurant] = actors.body.restaurants as { id: string; token: string }[];
    const [customer] = actors.body.customers as { id: string; token: string }[];

    await poolRef.query('UPDATE restaurants SET location = ST_SetSRID(ST_MakePoint($1,$2),4326)::geography WHERE id=$3', [
      cluster.lng,
      cluster.lat,
      restaurant.id,
    ]);
    await redisRef.del(`restaurant:loc:${restaurant.id}`);
    await request(app).post(`/api/riders/${r1.id}/location`).set(bearer(r1.token)).send(cluster).expect(200);
    await request(app)
      .post(`/api/riders/${r2.id}/location`)
      .set(bearer(r2.token))
      .send({ lat: cluster.lat + 0.015, lng: cluster.lng + 0.015 })
      .expect(200);

    const created = await request(app)
      .post('/api/orders')
      .set(bearer(customer.token))
      .send({
        restaurantId: restaurant.id,
        deliveryLocation: { lat: cluster.lat + 0.02, lng: cluster.lng + 0.02 },
        items: [{ name: 'Timeout Meal', quantity: 1, price: 300 }],
      })
      .expect(201);
    const orderId = created.body.id as string;

    const payPayload = JSON.stringify({ id: `tmo-${Date.now()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 300 } });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRef(payPayload, envRef.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1000)))
      .send(payPayload)
      .expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(restaurant.token)).send({ status: 'READY' }).expect(200);

    const offer1 = await waitFor(async () => {
      const r = await request(app).get(`/api/riders/${r1.id}/offers`).set(bearer(r1.token));
      return (r.body.offers as { offer_id: string; order_id: string }[]).find((o) => o.order_id === orderId) ?? null;
    });

    // Wait for real BullMQ timeout (~1200ms) to expire offer1 and reassign to r2
    const offer2 = await waitFor(
      async () => {
        const r = await request(app).get(`/api/riders/${r2.id}/offers`).set(bearer(r2.token));
        return (r.body.offers as { offer_id: string; order_id: string }[]).find((o) => o.order_id === orderId) ?? null;
      },
      8000,
      80,
    );
    expect(offer2.offer_id).not.toBe(offer1.offer_id);

    // Expired offer is hidden from r1
    const r1Offers = await request(app).get(`/api/riders/${r1.id}/offers`).set(bearer(r1.token)).expect(200);
    expect((r1Offers.body.offers as { order_id: string }[]).some((o) => o.order_id === orderId)).toBe(false);

    // r2 accepts
    await request(app).post(`/api/riders/${r2.id}/offers/${offer2.offer_id}/accept`).set(bearer(r2.token)).expect(200);

    // r1 late accept rejected with OFFER_EXPIRED
    const late = await request(app).post(`/api/riders/${r1.id}/offers/${offer1.offer_id}/accept`).set(bearer(r1.token)).expect(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');

    // Exactly 1 assignment row belonging to r2
    const rows = await poolRef.query('SELECT rider_id FROM dispatch_assignments WHERE order_id = $1', [orderId]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].rider_id).toBe(r2.id);
  });
});
