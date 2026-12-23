import { randomUUID } from 'node:crypto';
import { inArray, sql } from 'drizzle-orm';
import { env } from '../config/env';
import { redis } from '../config/redis';
import { db, pool } from '../db/client';
import { dispatchAssignments, riders } from '../db/schema';
import { sign } from '../lib/signature';

/**
 * Concurrency & load simulator:
 * - Creates 100 moving riders, 5 restaurants, 20 customers (configurable via env)
 * - Places 200 simultaneous orders, pays them, marks them READY concurrently
 * - Moves riders continuously via location updates
 * - Has riders poll & accept offers concurrently (including race tests)
 * - Verifies DB invariants: 0 duplicate order assignments, 0 riders exceeding capacity
 */
const BASE_URL = process.env.SIM_BASE_URL ?? `http://127.0.0.1:${env.PORT}`;
const ORDER_COUNT = Number(process.env.SIM_ORDERS ?? 200);
const RIDER_COUNT = Number(process.env.SIM_RIDERS ?? 100);
const RESTAURANT_COUNT = Number(process.env.SIM_RESTAURANTS ?? 5);
const CUSTOMER_COUNT = Number(process.env.SIM_CUSTOMERS ?? 20);
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY ?? 2);
const CENTER = { lat: 29.95, lng: 76.82 };

interface Actor { id: string; token: string }
interface RiderActor extends Actor { capacity: number; lat: number; lng: number }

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

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const startAll = Date.now();
  console.log(`Tomato Live simulator -> ${BASE_URL}`);
  console.log(`Config: orders=${ORDER_COUNT}, riders=${RIDER_COUNT}, restaurants=${RESTAURANT_COUNT}, customers=${CUSTOMER_COUNT}, capacity=${RIDER_CAPACITY}`);

  // 1. Provision actors via eval endpoint
  const actorsRes = await httpJson<{ riders: { id: string; token: string; capacity: number }[]; restaurants: Actor[]; customers: Actor[] }>(
    '/api/eval/actors',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: RIDER_COUNT,
        restaurants: RESTAURANT_COUNT,
        customers: CUSTOMER_COUNT,
        near: CENTER,
        rider_capacity: RIDER_CAPACITY,
      }),
    },
  );
  if (actorsRes.status !== 201) {
    throw new Error(`POST /api/eval/actors failed with ${actorsRes.status}: ${JSON.stringify(actorsRes.body)}`);
  }

  const riderList: RiderActor[] = actorsRes.body.riders.map((r) => ({
    ...r,
    lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
  }));
  const restaurants = actorsRes.body.restaurants;
  const customers = actorsRes.body.customers;

  // 2. Start moving riders in the background
  let moving = true;
  const movementLoop = (async () => {
    while (moving) {
      await runPool(riderList, 25, async (rider) => {
        rider.lat += (Math.random() - 0.5) * 0.001;
        rider.lng += (Math.random() - 0.5) * 0.001;
        await httpJson(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ lat: rider.lat, lng: rider.lng }),
        }).catch(() => undefined);
      });
      await new Promise((r) => setTimeout(r, 1000));
    }
  })();

  // 3-6 wrapped so movementLoop always terminates even on error.
  let orderRefs: { orderId: string; total: number; restaurant: Actor; customer: Actor }[] = [];
  const createLatencies: number[] = [];
  const payLatencies: number[] = [];
  const readyLatencies: number[] = [];
  const acceptLatencies: number[] = [];
  let assignedCount = 0;
  try {
    // 3. Create orders simultaneously
    orderRefs = await runPool(Array.from({ length: ORDER_COUNT }), 40, async (_, i) => {
      const customer = customers[i % customers.length];
      const restaurant = restaurants[i % restaurants.length];
      const t0 = Date.now();
      const res = await httpJson<{ id: string; total: number }>('/api/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customer.token}`,
          'Idempotency-Key': `sim-${randomUUID()}`,
        },
        body: JSON.stringify({
          restaurantId: restaurant.id,
          deliveryLocation: {
            lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
            lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
          },
          items: [{ name: 'Sim Meal', quantity: 1, price: 250 }],
        }),
      });
      createLatencies.push(Date.now() - t0);
      if (res.status !== 201) throw new Error(`Create order ${i} failed: ${res.status} ${JSON.stringify(res.body)}`);
      return { orderId: res.body.id, total: res.body.total, restaurant, customer };
    });

    // 4. Pay all orders via HMAC webhook concurrently
    await runPool(orderRefs, 40, async (o, i) => {
      const payload = JSON.stringify({
        id: `sim-pay-${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: o.orderId, amount: o.total },
      });
      const sig = sign(payload, env.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1000));
      const t0 = Date.now();
      const res = await httpJson('/api/payments/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
        body: payload,
      });
      payLatencies.push(Date.now() - t0);
      if (res.status !== 200) throw new Error(`Payment webhook ${i} failed: ${res.status} ${JSON.stringify(res.body)}`);
    });

    // 5. Mark all orders READY concurrently to trigger BullMQ async dispatch burst
    await runPool(orderRefs, 40, async (o, i) => {
      const t0 = Date.now();
      const res = await httpJson(`/api/orders/${o.orderId}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${o.restaurant.token}` },
        body: JSON.stringify({ status: 'READY' }),
      });
      readyLatencies.push(Date.now() - t0);
      if (res.status !== 200) throw new Error(`Mark READY ${i} failed: ${res.status} ${JSON.stringify(res.body)}`);
    });

    // 6. Riders concurrently poll & accept offers until all orders are assigned or timeout
    const deadline = Date.now() + 45_000;
    const orderIds = orderRefs.map((o) => o.orderId);

    while (Date.now() < deadline) {
      await runPool(riderList, 30, async (rider) => {
        const offersRes = await httpJson<{ offers: { offer_id: string; order_id: string }[] }>(
          `/api/riders/${rider.id}/offers`,
          { headers: { Authorization: `Bearer ${rider.token}` } },
        );
        if (offersRes.status !== 200 || !offersRes.body.offers?.length) return;
        // Fire accept calls concurrently for all pending offers to exercise race protection.
        await Promise.all(
          offersRes.body.offers.map(async (offer) => {
            const t0 = Date.now();
            const res = await httpJson(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${rider.token}` },
            });
            if (res.status === 200) acceptLatencies.push(Date.now() - t0);
          }),
        );
      });

      const [{ count }] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(dispatchAssignments)
        .where(inArray(dispatchAssignments.orderId, orderIds));
      assignedCount = Number(count);
      if (assignedCount >= Math.min(ORDER_COUNT, RIDER_COUNT * RIDER_CAPACITY)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  } finally {
    moving = false;
    await movementLoop;
  }

  const orderIds = orderRefs.map((o) => o.orderId);
  const riderIds = riderList.map((r) => r.id);

  // 7. Verify critical invariants in PostgreSQL
  const dupOrders = await pool.query<{ order_id: string; c: number }>(
    `SELECT order_id, count(*)::int AS c
     FROM dispatch_assignments
     WHERE order_id = ANY($1::uuid[])
     GROUP BY order_id
     HAVING count(*) > 1`,
    [orderIds],
  );
  const overCapRiders = await pool.query<{ rider_id: string; c: number; capacity: number }>(
    `SELECT r.id AS rider_id, count(da.id)::int AS c, r.capacity
     FROM riders r
     JOIN dispatch_assignments da ON da.rider_id = r.id
     JOIN orders o ON o.id = da.order_id
     WHERE r.id = ANY($1::uuid[])
       AND o.status IN ('READY', 'PICKED_UP')
     GROUP BY r.id, r.capacity
     HAVING count(da.id) > r.capacity`,
    [riderIds],
  );
  const riderCheck = await db.select({ count: sql<number>`count(*)::int` }).from(riders).where(inArray(riders.id, riderIds));

  createLatencies.sort((a, b) => a - b);
  payLatencies.sort((a, b) => a - b);
  readyLatencies.sort((a, b) => a - b);
  acceptLatencies.sort((a, b) => a - b);

  console.log('\n=== Simulation Report ===');
  console.log(`Elapsed:             ${((Date.now() - startAll) / 1000).toFixed(2)}s`);
  console.log(`Riders verified:     ${riderCheck[0].count}`);
  console.log(`Orders created:      ${ORDER_COUNT}`);
  console.log(`Orders assigned:     ${assignedCount}/${Math.min(ORDER_COUNT, RIDER_COUNT * RIDER_CAPACITY)}`);
  console.log(`Duplicate assigns:   ${dupOrders.rows.length}`);
  console.log(`Over-capacity riders:${overCapRiders.rows.length}`);
  console.log(`Create latency ms:   p50=${percentile(createLatencies, 50)} p95=${percentile(createLatencies, 95)} p99=${percentile(createLatencies, 99)}`);
  console.log(`Webhook latency ms:  p50=${percentile(payLatencies, 50)} p95=${percentile(payLatencies, 95)} p99=${percentile(payLatencies, 99)}`);
  console.log(`READY latency ms:    p50=${percentile(readyLatencies, 50)} p95=${percentile(readyLatencies, 95)} p99=${percentile(readyLatencies, 99)}`);
  console.log(`Accept latency ms:   p50=${percentile(acceptLatencies, 50)} p95=${percentile(acceptLatencies, 95)} p99=${percentile(acceptLatencies, 99)}`);

  if (dupOrders.rows.length > 0 || overCapRiders.rows.length > 0) {
    console.error('INVARIANT VIOLATION DETECTED!');
    process.exitCode = 1;
  } else if (assignedCount < Math.min(ORDER_COUNT, RIDER_COUNT * RIDER_CAPACITY)) {
    console.error(`Expected ${Math.min(ORDER_COUNT, RIDER_COUNT * RIDER_CAPACITY)} assignments, got ${assignedCount}`);
    process.exitCode = 1;
  } else {
    console.log('ALL INVARIANTS PASSED');
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await redis.quit().catch(() => undefined);
    await pool.end().catch(() => undefined);
  });
