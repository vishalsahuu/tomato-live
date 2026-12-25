import { randomUUID } from 'node:crypto';
import { sign } from '../../src/lib/signature';
import { pool } from '../../src/db/client';

/**
 * Realistic Capacity-2 Evaluation Test:
 * - 100 riders with EXACT rider_capacity = 2
 * - 300 orders across 5 restaurants and 20 customers
 * - Target: dispatch all 300 orders within 120 seconds
 * - Realistic delivery completion releases rider capacity (PICKED_UP -> DELIVERED)
 *   so 300 orders complete strictly without EVER exceeding capacity 2.
 */
const BASE_URL = process.env.EVAL_BASE_URL ?? 'http://127.0.0.1:3000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDER_COUNT = 100;
const RIDER_CAPACITY = 2;
const ORDER_COUNT = 300;
const RESTAURANT_COUNT = 5;
const CUSTOMER_COUNT = 20;
const DEADLINE_MS = 120_000;
const CENTER = { lat: 28.55, lng: 77.21 };

interface Actor { id: string; token: string }
interface RiderActor extends Actor { capacity: number; lat: number; lng: number; activeOrders: Set<string> }

async function httpJson<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE_URL}${path}`, init);
  const text = await res.text();
  if (!text) return { status: res.status, body: {} as T };
  try {
    return { status: res.status, body: JSON.parse(text) as T };
  } catch {
    return { status: res.status, body: { raw: text } as T };
  }
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) return;
        out[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return out;
}

async function main() {
  const startAll = Date.now();
  let ordersCreated = 0;
  let ordersAccepted = 0;
  let ordersDelivered = 0;
  let maxConcurrentPerRiderObserved = 0;
  let failedRequests = 0;

  // 1. Provision actors via EXACT POST /api/eval/actors contract with rider_capacity = 2
  const actorsRes = await httpJson<{
    riders: { id: string; token: string; capacity: number }[];
    restaurants: Actor[];
    customers: Actor[];
  }>('/api/eval/actors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    }),
  });
  if (actorsRes.status !== 201) {
    throw new Error(`POST /api/eval/actors failed: ${actorsRes.status} ${JSON.stringify(actorsRes.body)}`);
  }

  // Strictly verify exact contract shape
  const keys = Object.keys(actorsRes.body).sort();
  if (JSON.stringify(keys) !== JSON.stringify(['customers', 'restaurants', 'riders'])) {
    throw new Error(`Unexpected actor keys: ${keys.join(',')}`);
  }
  const allCap2 = actorsRes.body.riders.every(
    (r) => r.capacity === 2 && Object.keys(r).sort().join(',') === 'capacity,id,token',
  );
  if (!allCap2) throw new Error('Rider contract mismatch or capacity != 2');

  const riders: RiderActor[] = actorsRes.body.riders.map((r) => ({
    ...r,
    lat: CENTER.lat + (Math.random() - 0.5) * 0.015,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.015,
    activeOrders: new Set<string>(),
  }));
  const restaurants = actorsRes.body.restaurants;
  const customers = actorsRes.body.customers;

  // Seed initial live pings so every rider has fresh coordinates in Redis GEO
  await runPool(riders, 25, async (r) => {
    const res = await httpJson(`/api/riders/${r.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
      body: JSON.stringify({ lat: r.lat, lng: r.lng }),
    });
    if (res.status !== 200) failedRequests++;
  });

  // 2. Create, pay, and mark READY all 300 orders concurrently
  const orderRefs = await runPool(Array.from({ length: ORDER_COUNT }), 30, async (_, i) => {
    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];
    const res = await httpJson<{ id: string; total: number }>('/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': `cap2-${randomUUID()}`,
      },
      body: JSON.stringify({
        restaurantId: restaurant.id,
        deliveryLocation: {
          lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
          lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
        },
        items: [{ name: 'Eval Meal', quantity: 1, price: 250 }],
      }),
    });
    if (res.status !== 201) {
      failedRequests++;
      throw new Error(`Order create failed ${i}: ${res.status}`);
    }
    ordersCreated++;
    return { orderId: res.body.id, total: res.body.total, restaurant };
  });

  await runPool(orderRefs, 30, async (o) => {
    const body = JSON.stringify({
      id: `cap2-pay-${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: o.orderId, amount: o.total },
    });
    const sig = sign(body, WEBHOOK_SECRET, Math.floor(Date.now() / 1000));
    const res = await httpJson('/api/payments/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
      body,
    });
    if (res.status !== 200) failedRequests++;
  });

  await runPool(orderRefs, 30, async (o) => {
    const res = await httpJson(`/api/orders/${o.orderId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${o.restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    if (res.status !== 200) failedRequests++;
  });

  // 3. Realistic rider loop: poll offers -> accept -> deliver (releasing capacity!) + move GPS
  let running = true;
  const orderIds = orderRefs.map((o) => o.orderId);
  const riderIds = riders.map((r) => r.id);
  const pingLoop = (async () => {
    while (running) {
      await runPool(riders, 20, async (r) => {
        r.lat += (Math.random() - 0.5) * 0.0005;
        r.lng += (Math.random() - 0.5) * 0.0005;
        await httpJson(`/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: r.lat, lng: r.lng }),
        }).catch(() => undefined);
      });
      await new Promise((res) => setTimeout(res, 1500));
    }
  })();

  let dispatchDoneMs = 0;
  try {
    const deadline = startAll + DEADLINE_MS;
    while (Date.now() < deadline) {
      // Deliver one batch of active orders to simulate realistic trip completion & capacity release
      const activeRiders = riders.filter((r) => r.activeOrders.size > 0);
      if (activeRiders.length > 0) {
        await runPool(activeRiders, 30, async (r) => {
          const nextOrderId = r.activeOrders.values().next().value as string | undefined;
          if (!nextOrderId) return;
          const pRes = await httpJson(`/api/orders/${nextOrderId}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
            body: JSON.stringify({ status: 'PICKED_UP' }),
          });
          if (pRes.status !== 200) return;
          const dRes = await httpJson(`/api/orders/${nextOrderId}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
            body: JSON.stringify({ status: 'DELIVERED' }),
          });
          if (dRes.status === 200) {
            r.activeOrders.delete(nextOrderId);
            ordersDelivered++;
          }
        });
      }

      // Poll & accept offers concurrently
      await runPool(riders, 30, async (r) => {
        const offRes = await httpJson<{ offers: { offer_id: string; order_id: string }[] }>(
          `/api/riders/${r.id}/offers`,
          { headers: { Authorization: `Bearer ${r.token}` } },
        );
        if (offRes.status !== 200 || !offRes.body.offers?.length) return;
        for (const o of offRes.body.offers) {
          const acc = await httpJson(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
          });
          if (acc.status === 200) {
            r.activeOrders.add(o.order_id);
            ordersAccepted++;
            if (r.activeOrders.size > maxConcurrentPerRiderObserved) {
              maxConcurrentPerRiderObserved = r.activeOrders.size;
            }
          }
        }
      });

      const assignedRes = await pool.query<{ c: number }>(
        'SELECT count(*)::int AS c FROM dispatch_assignments WHERE order_id = ANY($1::uuid[])',
        [orderIds],
      );
      const assignedTotal = assignedRes.rows[0].c;
      if (assignedTotal >= ORDER_COUNT) {
        dispatchDoneMs = Date.now() - startAll;
        break;
      }
      await new Promise((res) => setTimeout(res, 250));
    }
  } finally {
    running = false;
    await pingLoop;
  }

  // 4. Independent PostgreSQL verification
  const dbAssigned = await pool.query<{ c: number }>(
    'SELECT count(*)::int AS c FROM dispatch_assignments WHERE order_id = ANY($1::uuid[])',
    [orderIds],
  );
  const dbOfferedUnique = await pool.query<{ c: number }>(
    'SELECT count(DISTINCT order_id)::int AS c FROM rider_offers WHERE order_id = ANY($1::uuid[])',
    [orderIds],
  );
  const dbOfferedTotal = await pool.query<{ c: number }>(
    'SELECT count(*)::int AS c FROM rider_offers WHERE order_id = ANY($1::uuid[])',
    [orderIds],
  );
  const dbDelivered = await pool.query<{ c: number }>(
    "SELECT count(*)::int AS c FROM orders WHERE id = ANY($1::uuid[]) AND status = 'DELIVERED'",
    [orderIds],
  );
  const dupOrders = await pool.query<{ order_id: string; c: number }>(
    `SELECT order_id, count(*)::int AS c FROM dispatch_assignments
     WHERE order_id = ANY($1::uuid[]) GROUP BY order_id HAVING count(*) > 1`,
    [orderIds],
  );
  const overCap = await pool.query<{ rider_id: string; c: number }>(
    `SELECT r.id AS rider_id, count(da.id)::int AS c
     FROM riders r
     JOIN dispatch_assignments da ON da.rider_id = r.id
     JOIN orders o ON o.id = da.order_id
     WHERE r.id = ANY($1::uuid[]) AND o.status IN ('READY', 'PICKED_UP')
     GROUP BY r.id, r.capacity
     HAVING count(da.id) > r.capacity`,
    [riderIds],
  );
  const dupPending = await pool.query<{ order_id: string; c: number }>(
    `SELECT order_id, count(*)::int AS c FROM rider_offers
     WHERE order_id = ANY($1::uuid[]) AND status = 'PENDING'
     GROUP BY order_id HAVING count(*) > 1`,
    [orderIds],
  );

  const summary = {
    evalActorsContractValid: allCap2,
    riderCapacity: RIDER_CAPACITY,
    riders: RIDER_COUNT,
    restaurants: RESTAURANT_COUNT,
    customers: CUSTOMER_COUNT,
    ordersCreated,
    ordersOfferedUnique: dbOfferedUnique.rows[0].c,
    ordersOfferedTotalRows: dbOfferedTotal.rows[0].c,
    ordersAccepted,
    ordersAssignedDb: dbAssigned.rows[0].c,
    ordersDeliveredOrCapacityReleased: dbDelivered.rows[0].c,
    maxConcurrentWorkloadPerRider: maxConcurrentPerRiderObserved,
    dispatchCompletionSeconds: Number(((dispatchDoneMs || Date.now() - startAll) / 1000).toFixed(2)),
    within120Seconds: dispatchDoneMs > 0 && dispatchDoneMs <= DEADLINE_MS,
    duplicateAssignments: dupOrders.rows.length,
    capacityViolations: overCap.rows.length,
    duplicatePendingOffers: dupPending.rows.length,
    failedRequests,
  };

  console.log(JSON.stringify(summary, null, 2));
  if (
    !summary.within120Seconds ||
    summary.ordersAssignedDb !== ORDER_COUNT ||
    summary.duplicateAssignments > 0 ||
    summary.capacityViolations > 0 ||
    summary.duplicatePendingOffers > 0 ||
    summary.maxConcurrentWorkloadPerRider > RIDER_CAPACITY
  ) {
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => undefined);
  });
