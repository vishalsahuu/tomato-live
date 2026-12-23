import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';

// Configure a short real BullMQ offer timeout BEFORE importing env-dependent modules.
// Keep this >= 500ms per src/config/env.ts validation.
const ORIGINAL_OFFER_TIMEOUT_MS = process.env.OFFER_TIMEOUT_MS;
const SHORT_TIMEOUT_MS = 1500;
process.env.OFFER_TIMEOUT_MS = String(SHORT_TIMEOUT_MS);

type Actor = { id: string; token: string };

let app: Express;
let envRef: typeof import('../../src/config/env').env;
let redisRef: typeof import('../../src/config/redis').redis;
let poolRef: typeof import('../../src/db/client').pool;
let signRef: typeof import('../../src/lib/signature').sign;
let closeDispatchQueueRef: typeof import('../../src/queues/dispatch').closeDispatchQueue;
let expireOfferAndRedispatchRef: typeof import('../../src/services/dispatch').expireOfferAndRedispatch;
let stopDispatchWorker: () => Promise<void>;

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function moveRestaurant(restaurantId: string, coords: { lat: number; lng: number }) {
  await poolRef.query(
    'UPDATE restaurants SET location = ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography WHERE id = $3',
    [coords.lng, coords.lat, restaurantId],
  );
  await redisRef.del(`restaurant:loc:${restaurantId}`);
}

async function createAndReadyOrder(
  customer: Actor,
  restaurant: Actor,
  deliveryLocation: { lat: number; lng: number },
): Promise<string> {
  const created = await request(app)
    .post('/api/orders')
    .set(bearer(customer.token))
    .set('Idempotency-Key', randomUUID())
    .send({
      restaurantId: restaurant.id,
      deliveryLocation,
      items: [{ name: 'Edge Case Meal', quantity: 1, price: 300 }],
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
    .set('X-Signature', signRef(payload, envRef.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1000)))
    .send(payload)
    .expect(200);

  await request(app)
    .post(`/api/orders/${created.body.id}/status`)
    .set(bearer(restaurant.token))
    .send({ status: 'READY' })
    .expect(200);

  return created.body.id as string;
}

async function getOfferForOrder(rider: Actor, orderId: string) {
  const res = await request(app).get(`/api/riders/${rider.id}/offers`).set(bearer(rider.token)).expect(200);
  const offers = res.body.offers as { offer_id: string; order_id: string }[];
  return offers.find((o) => o.order_id === orderId) ?? null;
}

beforeAll(async () => {
  const [{ createApp }, { env }, { redis }, { pool }, { migrate }, { sign }, dispatchQueue, dispatchSvc, workerMod] =
    await Promise.all([
      import('../../src/app'),
      import('../../src/config/env'),
      import('../../src/config/redis'),
      import('../../src/db/client'),
      import('../../src/db/migrate'),
      import('../../src/lib/signature'),
      import('../../src/queues/dispatch'),
      import('../../src/services/dispatch'),
      import('../../src/workers/dispatch'),
    ]);

  envRef = env;
  redisRef = redis;
  poolRef = pool;
  signRef = sign;
  closeDispatchQueueRef = dispatchQueue.closeDispatchQueue;
  expireOfferAndRedispatchRef = dispatchSvc.expireOfferAndRedispatch;

  app = createApp({ evalHook: true });
  await migrate();
  stopDispatchWorker = await workerMod.startDispatchWorker(5);
});

afterAll(async () => {
  if (stopDispatchWorker) await stopDispatchWorker();
  if (closeDispatchQueueRef) await closeDispatchQueueRef();
  if (redisRef) await redisRef.quit();
  if (poolRef) await poolRef.end();
  if (ORIGINAL_OFFER_TIMEOUT_MS === undefined) delete process.env.OFFER_TIMEOUT_MS;
  else process.env.OFFER_TIMEOUT_MS = ORIGINAL_OFFER_TIMEOUT_MS;
});

describe('dispatch timeout, late acceptance, reassignment, and capacity edge cases', () => {
  it('fires the real BullMQ delayed offer-timeout job, hides expired offer, blocks late accept after reassignment, and assigns strictly once to rider 2', async () => {
    const cluster = { lat: 33.0, lng: 80.0 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [r1, r2]: Actor[] = actors.body.riders;
    const [restaurant]: Actor[] = actors.body.restaurants;
    const [customer]: Actor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    await request(app).post(`/api/riders/${r1.id}/location`).set(bearer(r1.token)).send(cluster).expect(200);
    await request(app)
      .post(`/api/riders/${r2.id}/location`)
      .set(bearer(r2.token))
      .send({ lat: 33.015, lng: 80.015 })
      .expect(200);

    const orderId = await createAndReadyOrder(customer, restaurant, { lat: 33.02, lng: 80.02 });

    // Rider 1 gets the initial offer. Do NOT accept it and do NOT trigger expiry manually.
    const offer1 = await waitFor(() => getOfferForOrder(r1, orderId));

    // Wait for the real BullMQ delayed offer-timeout job (~1500ms) to mark offer1 EXPIRED
    // and automatically re-dispatch the order to rider 2.
    const offer2 = await waitFor(() => getOfferForOrder(r2, orderId), SHORT_TIMEOUT_MS + 7000, 100);
    expect(offer2.order_id).toBe(orderId);
    expect(offer2.offer_id).not.toBe(offer1.offer_id);

    // Confirm DB marked offer1 as EXPIRED automatically (not manually).
    const offer1Row = await poolRef.query('SELECT status FROM rider_offers WHERE id = $1', [offer1.offer_id]);
    expect(offer1Row.rows[0]?.status).toBe('EXPIRED');

    // Expired offer1 must no longer appear in GET /api/riders/:r1/offers.
    expect(await getOfferForOrder(r1, orderId)).toBeNull();

    // Rider 2 accepts the reassigned offer.
    const accept2 = await request(app)
      .post(`/api/riders/${r2.id}/offers/${offer2.offer_id}/accept`)
      .set(bearer(r2.token))
      .expect(200);
    expect(accept2.body.assigned).toBe(true);
    expect(accept2.body.rider_id).toBe(r2.id);

    // Original rider 1 tries to accept the expired offer AFTER rider 2 has already accepted.
    const lateAccept = await request(app)
      .post(`/api/riders/${r1.id}/offers/${offer1.offer_id}/accept`)
      .set(bearer(r1.token))
      .expect(409);
    expect(lateAccept.body.error.code).toBe('OFFER_EXPIRED');

    // Exactly one dispatch_assignments row exists and it belongs to rider 2.
    const assignments = await poolRef.query(
      'SELECT order_id, rider_id FROM dispatch_assignments WHERE order_id = $1',
      [orderId],
    );
    expect(assignments.rows).toHaveLength(1);
    expect(assignments.rows[0].rider_id).toBe(r2.id);

    // Clean up active order.
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(r2.token)).send({ status: 'PICKED_UP' }).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(r2.token)).send({ status: 'DELIVERED' }).expect(200);
  });

  it('hides DB-expired offers from GET /api/riders/:id/offers even before the timeout worker runs and handles simultaneous late-accept + expiry/reassignment race safely', async () => {
    const cluster = { lat: 34.5, lng: 81.5 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [r1, r2]: Actor[] = actors.body.riders;
    const [restaurant]: Actor[] = actors.body.restaurants;
    const [customer]: Actor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    await request(app).post(`/api/riders/${r1.id}/location`).set(bearer(r1.token)).send(cluster).expect(200);
    await request(app)
      .post(`/api/riders/${r2.id}/location`)
      .set(bearer(r2.token))
      .send({ lat: 34.515, lng: 81.515 })
      .expect(200);

    const orderId = await createAndReadyOrder(customer, restaurant, { lat: 34.52, lng: 81.52 });
    const offer1 = await waitFor(() => getOfferForOrder(r1, orderId));

    // Expire offer1 in PostgreSQL clock while its status is still PENDING.
    await poolRef.query("UPDATE rider_offers SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [
      offer1.offer_id,
    ]);

    // GET /api/riders/:r1/offers must immediately filter it out using DB NOW().
    expect(await getOfferForOrder(r1, orderId)).toBeNull();

    // Race r1's late accept directly against expireOfferAndRedispatch.
    const [lateAttempt, expireResult] = await Promise.all([
      request(app).post(`/api/riders/${r1.id}/offers/${offer1.offer_id}/accept`).set(bearer(r1.token)),
      expireOfferAndRedispatchRef(orderId, offer1.offer_id),
    ]);
    expect(lateAttempt.status).toBe(409);
    expect(lateAttempt.body.error.code).toBe('OFFER_EXPIRED');
    expect(expireResult).toEqual({ expired: true, redispatched: true });

    // Wait for automatic reassignment to rider 2.
    const offer2 = await waitFor(() => getOfferForOrder(r2, orderId));

    // Race r1's late accept again simultaneously against r2 accepting the valid reassigned offer.
    const [lateRetry, r2Accept] = await Promise.all([
      request(app).post(`/api/riders/${r1.id}/offers/${offer1.offer_id}/accept`).set(bearer(r1.token)),
      request(app).post(`/api/riders/${r2.id}/offers/${offer2.offer_id}/accept`).set(bearer(r2.token)),
    ]);
    expect(lateRetry.status).toBe(409);
    expect(lateRetry.body.error.code).toBe('OFFER_EXPIRED');
    expect(r2Accept.status).toBe(200);
    expect(r2Accept.body.rider_id).toBe(r2.id);

    const assignments = await poolRef.query(
      'SELECT rider_id FROM dispatch_assignments WHERE order_id = $1',
      [orderId],
    );
    expect(assignments.rows).toHaveLength(1);
    expect(assignments.rows[0].rider_id).toBe(r2.id);

    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(r2.token)).send({ status: 'PICKED_UP' }).expect(200);
    await request(app).post(`/api/orders/${orderId}/status`).set(bearer(r2.token)).send({ status: 'DELIVERED' }).expect(200);
  });

  it('sets dispatch_status to NO_RIDER_AVAILABLE when all eligible riders time out', async () => {
    const cluster = { lat: 36.0, lng: 83.0 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: cluster, rider_capacity: 1 })
      .expect(201);
    const [onlyRider]: Actor[] = actors.body.riders;
    const [restaurant]: Actor[] = actors.body.restaurants;
    const [customer]: Actor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    await request(app).post(`/api/riders/${onlyRider.id}/location`).set(bearer(onlyRider.token)).send(cluster).expect(200);

    const orderId = await createAndReadyOrder(customer, restaurant, { lat: 36.02, lng: 83.02 });
    const offer = await waitFor(() => getOfferForOrder(onlyRider, orderId));

    // Do NOT accept — let the real BullMQ delayed timeout fire and exhaust the only rider.
    await waitFor(
      async () => {
        const res = await poolRef.query('SELECT dispatch_status FROM orders WHERE id = $1', [orderId]);
        return res.rows[0]?.dispatch_status === 'NO_RIDER_AVAILABLE';
      },
      SHORT_TIMEOUT_MS + 7000,
      100,
    );

    // No assignment row may exist, offer disappears, and late acceptance returns OFFER_EXPIRED.
    const assignments = await poolRef.query('SELECT id FROM dispatch_assignments WHERE order_id = $1', [orderId]);
    expect(assignments.rows).toHaveLength(0);
    expect(await getOfferForOrder(onlyRider, orderId)).toBeNull();

    const lateRes = await request(app)
      .post(`/api/riders/${onlyRider.id}/offers/${offer.offer_id}/accept`)
      .set(bearer(onlyRider.token))
      .expect(409);
    expect(lateRes.body.error.code).toBe('OFFER_EXPIRED');
  });

  it('returns ORDER_ALREADY_ASSIGNED when accepting a valid pending offer on an order that is already assigned', async () => {
    const cluster = { lat: 37.5, lng: 84.5 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: cluster, rider_capacity: 2 })
      .expect(201);
    const [r1, r2]: Actor[] = actors.body.riders;
    const [restaurant]: Actor[] = actors.body.restaurants;
    const [customer]: Actor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    // Keep riders unavailable during order setup so no stray short-timeout jobs are scheduled.
    await request(app)
      .post(`/api/riders/${r1.id}/location`)
      .set(bearer(r1.token))
      .send({ ...cluster, isAvailable: false })
      .expect(200);
    await request(app)
      .post(`/api/riders/${r2.id}/location`)
      .set(bearer(r2.token))
      .send({ ...cluster, isAvailable: false })
      .expect(200);

    const orderId = await createAndReadyOrder(customer, restaurant, { lat: 37.52, lng: 84.52 });

    // Wait for initial dispatch job to settle cleanly with NO_RIDER_AVAILABLE.
    await waitFor(async () => {
      const r = await poolRef.query('SELECT dispatch_status FROM orders WHERE id = $1', [orderId]);
      return r.rows[0]?.dispatch_status === 'NO_RIDER_AVAILABLE';
    });

    // Simulate order already assigned to r1 while r2 still holds a live unexpired PENDING offer.
    await poolRef.query(
      'INSERT INTO dispatch_assignments (order_id, rider_id) VALUES ($1, $2) ON CONFLICT (order_id) DO NOTHING',
      [orderId, r1.id],
    );
    const offer2Res = await poolRef.query(
      "INSERT INTO rider_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds') ON CONFLICT (order_id, rider_id) DO UPDATE SET status='PENDING', expires_at=NOW() + INTERVAL '30 seconds' RETURNING id",
      [orderId, r2.id],
    );

    const dupAccept = await request(app)
      .post(`/api/riders/${r2.id}/offers/${offer2Res.rows[0].id}/accept`)
      .set(bearer(r2.token))
      .expect(409);
    expect(dupAccept.body.error.code).toBe('ORDER_ALREADY_ASSIGNED');

    const assignments = await poolRef.query('SELECT rider_id FROM dispatch_assignments WHERE order_id = $1', [orderId]);
    expect(assignments.rows).toHaveLength(1);
    expect(assignments.rows[0].rider_id).toBe(r1.id);
  });

  it('enforces capacity 2 under 3 simultaneous acceptance attempts with exact RIDER_AT_CAPACITY error code', async () => {
    const cluster = { lat: 39.0, lng: 86.0 };
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: cluster, rider_capacity: 2 })
      .expect(201);
    const [rider]: Actor[] = actors.body.riders;
    const [restaurant]: Actor[] = actors.body.restaurants;
    const [customer]: Actor[] = actors.body.customers;

    await moveRestaurant(restaurant.id, cluster);
    // Keep rider unavailable during order setup so no stray short-timeout jobs are scheduled.
    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ ...cluster, isAvailable: false })
      .expect(200);

    const orderIds = [
      await createAndReadyOrder(customer, restaurant, { lat: 39.02, lng: 86.02 }),
      await createAndReadyOrder(customer, restaurant, { lat: 39.02, lng: 86.02 }),
      await createAndReadyOrder(customer, restaurant, { lat: 39.02, lng: 86.02 }),
    ];

    // Wait for initial async dispatch jobs to settle cleanly with NO_RIDER_AVAILABLE.
    await waitFor(async () => {
      const res = await poolRef.query('SELECT dispatch_status FROM orders WHERE id = ANY($1::uuid[])', [orderIds]);
      return res.rows.every(
        (row: { dispatch_status: string }) => row.dispatch_status === 'NO_RIDER_AVAILABLE',
      );
    });

    // Insert 3 live PENDING offers for the same capacity-2 rider.
    const offerIds: string[] = [];
    for (const orderId of orderIds) {
      const inserted = await poolRef.query(
        "INSERT INTO rider_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds') ON CONFLICT (order_id, rider_id) DO UPDATE SET status='PENDING', expires_at=NOW() + INTERVAL '30 seconds' RETURNING id",
        [orderId, rider.id],
      );
      offerIds.push(inserted.rows[0].id as string);
    }

    const responses = await Promise.all(
      offerIds.map((offerId) =>
        request(app).post(`/api/riders/${rider.id}/offers/${offerId}/accept`).set(bearer(rider.token)),
      ),
    );

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 409]);

    const rejected = responses.find((r) => r.status === 409);
    expect(rejected?.body.error.code).toBe('RIDER_AT_CAPACITY');

    const activeLoad = await poolRef.query(
      "SELECT count(*)::int AS c FROM dispatch_assignments da JOIN orders o ON o.id = da.order_id WHERE da.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')",
      [rider.id],
    );
    expect(activeLoad.rows[0].c).toBe(2);

    // Clean up the 2 accepted orders.
    const acceptedOrderIds = responses
      .filter((r) => r.status === 200)
      .map((r) => r.body.order_id as string);
    for (const id of acceptedOrderIds) {
      await request(app).post(`/api/orders/${id}/status`).set(bearer(rider.token)).send({ status: 'PICKED_UP' }).expect(200);
      await request(app).post(`/api/orders/${id}/status`).set(bearer(rider.token)).send({ status: 'DELIVERED' }).expect(200);
    }
  });
});
