import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { Queue } from 'bullmq';
import { env } from '../../src/config/env';
import { queueConnection, redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { sign } from '../../src/lib/signature';
import { DISPATCH_QUEUE_NAME } from '../../src/queues/dispatch';

const BASE_URL = process.env.STRESS_BASE_URL ?? `http://127.0.0.1:${env.PORT}`;
const MODE = process.env.STRESS_MODE ?? 'all';
const LOCATION_DURATION_MS = Number(process.env.STRESS_LOCATION_MS ?? 120_000);
const SUSTAINED_DURATION_MS = Number(process.env.STRESS_SUSTAINED_MS ?? 300_000);
const OUT_FILE = process.env.STRESS_OUT ?? 'scripts/qa/stress-results.json';
const CENTER = { lat: 29.95, lng: 76.82 };

interface Actor { id: string; token: string }
interface RiderActor extends Actor { capacity: number; lat: number; lng: number }

interface LatencyStats {
  count: number;
  ok: number;
  failed: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

interface WorkloadReport {
  workload: string;
  durationSec: number;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  rps: number;
  ordersCreated?: number;
  ordersAssigned?: number;
  unassignedOrders?: number;
  duplicateAssignments?: number;
  overCapacityRiders?: number;
  duplicatePendingOffers?: number;
  queueFailed?: number;
  queueWaiting?: number;
  queueDelayed?: number;
  latencies: Record<string, LatencyStats>;
  rssMb: number;
  heapUsedMb: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  passed: boolean;
  notes?: string;
}

function stats(values: number[], ok: number, failed: number): LatencyStats {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0);
  return {
    count: ok + failed,
    ok,
    failed,
    p50: pick(50),
    p95: pick(95),
    p99: pick(99),
    max: sorted.length ? sorted[sorted.length - 1] : 0,
  };
}

async function reqJson<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T; ms: number; ok: boolean }> {
  const t0 = Date.now();
  try {
    const res = await fetch(`${BASE_URL}${path}`, init);
    const text = await res.text();
    const ms = Date.now() - t0;
    let body = {} as T;
    if (text) {
      try {
        body = JSON.parse(text) as T;
      } catch {
        body = { raw: text } as T;
      }
    }
    return { status: res.status, body, ms, ok: res.ok };
  } catch (err) {
    return { status: 0, body: { err: String(err) } as T, ms: Date.now() - t0, ok: false };
  }
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function provision(riders: number, restaurants: number, customers: number, capacity: number, near = CENTER) {
  const res = await reqJson<{ riders: { id: string; token: string; capacity: number }[]; restaurants: Actor[]; customers: Actor[] }>(
    '/api/eval/actors',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riders, restaurants, customers, near, rider_capacity: capacity }),
    },
  );
  if (res.status !== 201) throw new Error(`eval/actors failed: ${res.status} ${JSON.stringify(res.body)}`);
  return {
    riders: res.body.riders.map((r) => ({
      ...r,
      lat: near.lat + (Math.random() - 0.5) * 0.02,
      lng: near.lng + (Math.random() - 0.5) * 0.02,
    })) as RiderActor[],
    restaurants: res.body.restaurants,
    customers: res.body.customers,
  };
}

async function auditOrderSet(orderIds: string[], riderIds: string[]) {
  const assignedRes = await pool.query<{ c: number }>('SELECT count(*)::int AS c FROM dispatch_assignments WHERE order_id = ANY($1::uuid[])', [orderIds]);
  const dupRes = await pool.query<{ c: number }>(
    'SELECT count(*)::int AS c FROM (SELECT order_id FROM dispatch_assignments WHERE order_id = ANY($1::uuid[]) GROUP BY order_id HAVING count(*) > 1) t',
    [orderIds],
  );
  const overCapRes = await pool.query<{ c: number }>(
    `SELECT count(*)::int AS c FROM (
       SELECT r.id FROM riders r JOIN dispatch_assignments da ON da.rider_id = r.id JOIN orders o ON o.id = da.order_id
       WHERE r.id = ANY($1::uuid[]) AND o.status IN ('READY','PICKED_UP')
       GROUP BY r.id, r.capacity HAVING count(*) > r.capacity
     ) t`,
    [riderIds],
  );
  const dupPendRes = await pool.query<{ c: number }>(
    `SELECT count(*)::int AS c FROM (
       SELECT order_id FROM rider_offers WHERE order_id = ANY($1::uuid[]) AND status = 'PENDING'
       GROUP BY order_id HAVING count(*) > 1
     ) t`,
    [orderIds],
  );
  const q = new Queue(DISPATCH_QUEUE_NAME, { connection: queueConnection() });
  const qCounts = await q.getJobCounts('waiting', 'active', 'delayed', 'failed');
  await q.close();

  return {
    ordersAssigned: Number(assignedRes.rows[0].c),
    duplicateAssignments: Number(dupRes.rows[0].c),
    overCapacityRiders: Number(overCapRes.rows[0].c),
    duplicatePendingOffers: Number(dupPendRes.rows[0].c),
    queueFailed: qCounts.failed ?? 0,
    queueWaiting: qCounts.waiting ?? 0,
    queueDelayed: qCounts.delayed ?? 0,
  };
}

async function runOrderWorkload(
  name: string,
  orderCount: number,
  riderCount: number,
  riderCapacity: number,
  near: { lat: number; lng: number },
  burstConcurrency: number,
  deadlineLimitSec: number,
): Promise<WorkloadReport> {
  console.log(`\n--- Starting ${name} (orders=${orderCount}, riders=${riderCount}, cap=${riderCapacity}, concurrency=${burstConcurrency}) ---`);
  const cpuStart = process.cpuUsage();
  const tStart = Date.now();
  const { riders, restaurants, customers } = await provision(riderCount, 5, 20, riderCapacity, near);

  const createMs: number[] = []; let createOk = 0; let createFail = 0;
  const payMs: number[] = []; let payOk = 0; let payFail = 0;
  const readyMs: number[] = []; let readyOk = 0; let readyFail = 0;
  const acceptMs: number[] = []; let acceptOk = 0; let acceptFail = 0;
  const pingMs: number[] = []; let pingOk = 0; let pingFail = 0;

  let moving = true;
  const moveLoop = (async () => {
    while (moving) {
      await runPool(riders, 20, async (r) => {
        r.lat += (Math.random() - 0.5) * 0.0008;
        r.lng += (Math.random() - 0.5) * 0.0008;
        const res = await reqJson(`/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: r.lat, lng: r.lng }),
        });
        pingMs.push(res.ms);
        if (res.ok) pingOk++; else pingFail++;
      });
      await new Promise((r) => setTimeout(r, 1500));
    }
  })();

  let orderIds: string[] = [];
  try {
    const orderRefs = await runPool(Array.from({ length: orderCount }), burstConcurrency, async (_, i) => {
      const c = customers[i % customers.length];
      const r = restaurants[i % restaurants.length];
      const res = await reqJson<{ id: string; total: number }>('/api/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${c.token}`,
          'Idempotency-Key': `${name}-${randomUUID()}`,
        },
        body: JSON.stringify({
          restaurantId: r.id,
          deliveryLocation: { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 },
          items: [{ name: 'Stress Meal', quantity: 1, price: 250 }],
        }),
      });
      createMs.push(res.ms);
      if (res.status === 201) createOk++; else createFail++;
      return res.status === 201 ? { id: res.body.id, total: res.body.total, rest: r } : null;
    });

    const validOrders = orderRefs.filter((x): x is { id: string; total: number; rest: Actor } => x !== null);
    orderIds = validOrders.map((o) => o.id);

    await runPool(validOrders, burstConcurrency, async (o) => {
      const body = JSON.stringify({ id: `spay-${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
      const res = await reqJson('/api/payments/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': sign(body, env.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1000)) },
        body,
      });
      payMs.push(res.ms);
      if (res.ok) payOk++; else payFail++;
    });

    await runPool(validOrders, burstConcurrency, async (o) => {
      const res = await reqJson(`/api/orders/${o.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${o.rest.token}` },
        body: JSON.stringify({ status: 'READY' }),
      });
      readyMs.push(res.ms);
      if (res.ok) readyOk++; else readyFail++;
    });

    const deadline = Date.now() + deadlineLimitSec * 1000;
    const target = Math.min(validOrders.length, riderCount * riderCapacity);
    while (Date.now() < deadline) {
      await runPool(riders, 30, async (r) => {
        const offers = await reqJson<{ offers: { offer_id: string; order_id: string }[] }>(`/api/riders/${r.id}/offers`, {
          headers: { Authorization: `Bearer ${r.token}` },
        });
        if (!offers.ok || !offers.body.offers?.length) return;
        await Promise.all(
          offers.body.offers.map(async (o) => {
            const acc = await reqJson(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${r.token}` },
            });
            acceptMs.push(acc.ms);
            if (acc.status === 200) acceptOk++;
            else if (acc.status !== 409) acceptFail++;
          }),
        );
      });
      const assignedNow = await pool.query<{ c: number }>('SELECT count(*)::int AS c FROM dispatch_assignments WHERE order_id = ANY($1::uuid[])', [orderIds]);
      if (Number(assignedNow.rows[0].c) >= target) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  } finally {
    moving = false;
    await moveLoop;
  }

  const durationSec = Math.round(((Date.now() - tStart) / 1000) * 100) / 100;
  const audit = await auditOrderSet(orderIds, riders.map((r) => r.id));
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage(cpuStart);
  const okTotal = createOk + payOk + readyOk + acceptOk + pingOk;
  const failTotal = createFail + payFail + readyFail + acceptFail + pingFail;

  const report: WorkloadReport = {
    workload: name,
    durationSec,
    totalRequests: okTotal + failTotal,
    successfulRequests: okTotal,
    failedRequests: failTotal,
    rps: Math.round(((okTotal + failTotal) / Math.max(0.1, durationSec)) * 10) / 10,
    ordersCreated: createOk,
    ordersAssigned: audit.ordersAssigned,
    unassignedOrders: orderIds.length - audit.ordersAssigned,
    duplicateAssignments: audit.duplicateAssignments,
    overCapacityRiders: audit.overCapacityRiders,
    duplicatePendingOffers: audit.duplicatePendingOffers,
    queueFailed: audit.queueFailed,
    queueWaiting: audit.queueWaiting,
    queueDelayed: audit.queueDelayed,
    latencies: {
      create: stats(createMs, createOk, createFail),
      webhook: stats(payMs, payOk, payFail),
      ready: stats(readyMs, readyOk, readyFail),
      accept: stats(acceptMs, acceptOk, acceptFail),
      locationPing: stats(pingMs, pingOk, pingFail),
    },
    rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
    heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    cpuUserMs: Math.round(cpu.user / 1000),
    cpuSystemMs: Math.round(cpu.system / 1000),
    passed:
      durationSec <= deadlineLimitSec &&
      audit.duplicateAssignments === 0 &&
      audit.overCapacityRiders === 0 &&
      audit.duplicatePendingOffers === 0 &&
      audit.ordersAssigned === orderIds.length &&
      createFail === 0 &&
      payFail === 0 &&
      readyFail === 0,
  };
  console.log(`${report.passed ? 'PASS' : 'FAIL'} ${name}: ${durationSec}s, assigned=${audit.ordersAssigned}/${orderIds.length}, dup=${audit.duplicateAssignments}, overCap=${audit.overCapacityRiders}, rps=${report.rps}`);
  return report;
}

async function runLocationWorkload(durationMs: number, near: { lat: number; lng: number }): Promise<WorkloadReport> {
  console.log(`\n--- Starting location-100-riders (${Math.round(durationMs / 1000)}s, 5s interval) ---`);
  const cpuStart = process.cpuUsage();
  const tStart = Date.now();
  const { riders } = await provision(100, 0, 0, 2, near);

  const pingMs: number[] = []; let pingOk = 0; let pingFail = 0;
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    const waveStart = Date.now();
    await runPool(riders, 25, async (r) => {
      r.lat += (Math.random() - 0.5) * 0.001;
      r.lng += (Math.random() - 0.5) * 0.001;
      const res = await reqJson(`/api/riders/${r.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
        body: JSON.stringify({ lat: r.lat, lng: r.lng }),
      });
      pingMs.push(res.ms);
      if (res.ok) pingOk++; else pingFail++;
    });
    const wait = Math.max(0, 5000 - (Date.now() - waveStart));
    if (Date.now() + wait < deadline) await new Promise((r) => setTimeout(r, wait));
    else break;
  }

  const durationSec = Math.round(((Date.now() - tStart) / 1000) * 100) / 100;
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage(cpuStart);
  const report: WorkloadReport = {
    workload: 'location-100-riders-5s',
    durationSec,
    totalRequests: pingOk + pingFail,
    successfulRequests: pingOk,
    failedRequests: pingFail,
    rps: Math.round(((pingOk + pingFail) / Math.max(0.1, durationSec)) * 10) / 10,
    latencies: { locationPing: stats(pingMs, pingOk, pingFail) },
    rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
    heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    cpuUserMs: Math.round(cpu.user / 1000),
    cpuSystemMs: Math.round(cpu.system / 1000),
    passed: pingFail === 0 && pingOk > 0,
  };
  console.log(`${report.passed ? 'PASS' : 'FAIL'} location-100-riders-5s: ${durationSec}s, ok=${pingOk}, fail=${pingFail}, p95=${report.latencies.locationPing.p95}ms`);
  return report;
}

async function runSustainedWorkload(durationMs: number, near: { lat: number; lng: number }): Promise<WorkloadReport> {
  console.log(`\n--- Starting sustained-workload (${Math.round(durationMs / 1000)}s) ---`);
  const cpuStart = process.cpuUsage();
  const tStart = Date.now();
  const { riders, restaurants, customers } = await provision(50, 5, 15, 2, near);

  const createMs: number[] = []; let createOk = 0; let createFail = 0;
  const payMs: number[] = []; let payOk = 0; let payFail = 0;
  const readyMs: number[] = []; let readyOk = 0; let readyFail = 0;
  const acceptMs: number[] = []; let acceptOk = 0; let acceptFail = 0;
  const deliverMs: number[] = []; let deliverOk = 0; let deliverFail = 0;
  const pingMs: number[] = []; let pingOk = 0; let pingFail = 0;
  const allOrderIds: string[] = [];

  const deadline = Date.now() + durationMs;
  let batch = 0;
  while (Date.now() < deadline) {
    batch++;
    // Continuous rider pings
    await runPool(riders, 20, async (r) => {
      r.lat += (Math.random() - 0.5) * 0.0005;
      r.lng += (Math.random() - 0.5) * 0.0005;
      const res = await reqJson(`/api/riders/${r.id}/location`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
        body: JSON.stringify({ lat: r.lat, lng: r.lng }),
      });
      pingMs.push(res.ms);
      if (res.ok) pingOk++; else pingFail++;
    });

    // Place, pay, and mark READY 5 new orders per cycle (~10-20 orders/min sustained realistic peak)
    const refs = await Promise.all(
      Array.from({ length: 5 }, async (_, i) => {
        const c = customers[(batch * 5 + i) % customers.length];
        const rest = restaurants[(batch * 5 + i) % restaurants.length];
        const cr = await reqJson<{ id: string; total: number }>('/api/orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}`, 'Idempotency-Key': `sus-${randomUUID()}` },
          body: JSON.stringify({
            restaurantId: rest.id,
            deliveryLocation: { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 },
            items: [{ name: 'Sustained Thali', quantity: 1, price: 250 }],
          }),
        });
        createMs.push(cr.ms);
        if (cr.status !== 201) { createFail++; return null; }
        createOk++;
        allOrderIds.push(cr.body.id);

        const body = JSON.stringify({ id: `suspay-${randomUUID()}`, type: 'payment.succeeded', data: { order_id: cr.body.id, amount: cr.body.total } });
        const pw = await reqJson('/api/payments/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signature': sign(body, env.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1000)) },
          body,
        });
        payMs.push(pw.ms);
        if (pw.ok) payOk++; else payFail++;

        const rd = await reqJson(`/api/orders/${cr.body.id}/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: 'READY' }),
        });
        readyMs.push(rd.ms);
        if (rd.ok) readyOk++; else readyFail++;
        return cr.body.id;
      }),
    );

    // Riders accept pending offers and deliver assigned orders to keep capacity rotating
    await new Promise((r) => setTimeout(r, 400));
    await runPool(riders, 20, async (r) => {
      const offers = await reqJson<{ offers: { offer_id: string; order_id: string }[] }>(`/api/riders/${r.id}/offers`, {
        headers: { Authorization: `Bearer ${r.token}` },
      });
      if (!offers.ok || !offers.body.offers?.length) return;
      for (const o of offers.body.offers) {
        const acc = await reqJson(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${r.token}` },
        });
        acceptMs.push(acc.ms);
        if (acc.status === 200) {
          acceptOk++;
          const pu = await reqJson(`/api/orders/${o.order_id}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
            body: JSON.stringify({ status: 'PICKED_UP' }),
          });
          const dv = await reqJson(`/api/orders/${o.order_id}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
            body: JSON.stringify({ status: 'DELIVERED' }),
          });
          deliverMs.push(pu.ms + dv.ms);
          if (pu.ok && dv.ok) deliverOk++; else deliverFail++;
        } else if (acc.status !== 409) {
          acceptFail++;
        }
      }
    });

    void refs;
    if (Date.now() < deadline) await new Promise((r) => setTimeout(r, 1500));
  }

  // Final short drain for the last batch
  const drainUntil = Date.now() + 8000;
  while (Date.now() < drainUntil) {
    await runPool(riders, 20, async (r) => {
      const offers = await reqJson<{ offers: { offer_id: string; order_id: string }[] }>(`/api/riders/${r.id}/offers`, {
        headers: { Authorization: `Bearer ${r.token}` },
      });
      if (!offers.ok || !offers.body.offers?.length) return;
      for (const o of offers.body.offers) {
        const acc = await reqJson(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${r.token}` },
        });
        if (acc.status === 200) acceptOk++;
      }
    });
    const a = await pool.query<{ c: number }>('SELECT count(*)::int AS c FROM dispatch_assignments WHERE order_id = ANY($1::uuid[])', [allOrderIds]);
    if (Number(a.rows[0].c) === allOrderIds.length) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  const durationSec = Math.round(((Date.now() - tStart) / 1000) * 100) / 100;
  const audit = await auditOrderSet(allOrderIds, riders.map((r) => r.id));
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage(cpuStart);
  const okTotal = createOk + payOk + readyOk + acceptOk + deliverOk + pingOk;
  const failTotal = createFail + payFail + readyFail + acceptFail + deliverFail + pingFail;

  const report: WorkloadReport = {
    workload: 'sustained-5min',
    durationSec,
    totalRequests: okTotal + failTotal,
    successfulRequests: okTotal,
    failedRequests: failTotal,
    rps: Math.round(((okTotal + failTotal) / Math.max(0.1, durationSec)) * 10) / 10,
    ordersCreated: allOrderIds.length,
    ordersAssigned: audit.ordersAssigned,
    unassignedOrders: allOrderIds.length - audit.ordersAssigned,
    duplicateAssignments: audit.duplicateAssignments,
    overCapacityRiders: audit.overCapacityRiders,
    duplicatePendingOffers: audit.duplicatePendingOffers,
    queueFailed: audit.queueFailed,
    queueWaiting: audit.queueWaiting,
    queueDelayed: audit.queueDelayed,
    latencies: {
      create: stats(createMs, createOk, createFail),
      webhook: stats(payMs, payOk, payFail),
      ready: stats(readyMs, readyOk, readyFail),
      accept: stats(acceptMs, acceptOk, acceptFail),
      deliver: stats(deliverMs, deliverOk, deliverFail),
      locationPing: stats(pingMs, pingOk, pingFail),
    },
    rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
    heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    cpuUserMs: Math.round(cpu.user / 1000),
    cpuSystemMs: Math.round(cpu.system / 1000),
    passed:
      audit.duplicateAssignments === 0 &&
      audit.overCapacityRiders === 0 &&
      audit.duplicatePendingOffers === 0 &&
      createFail === 0 &&
      payFail === 0 &&
      readyFail === 0,
  };
  console.log(`${report.passed ? 'PASS' : 'FAIL'} sustained-5min: ${durationSec}s, orders=${allOrderIds.length}, assigned=${audit.ordersAssigned}, dup=${audit.duplicateAssignments}, overCap=${audit.overCapacityRiders}`);
  return report;
}

async function main() {
  const reports: WorkloadReport[] = [];
  if (MODE === 'all' || MODE === 'normal') {
    reports.push(await runOrderWorkload('normal-200-orders', 200, 100, 2, { lat: 20.0, lng: 73.0 }, 20, 120));
  }
  if (MODE === 'all' || MODE === 'eval') {
    reports.push(await runOrderWorkload('eval-300-orders', 300, 100, 3, { lat: 22.0, lng: 75.0 }, 30, 120));
  }
  if (MODE === 'all' || MODE === 'burst') {
    reports.push(await runOrderWorkload('burst-300-orders', 300, 100, 3, { lat: 24.0, lng: 77.0 }, 60, 120));
  }
  if (MODE === 'all' || MODE === 'location') {
    reports.push(await runLocationWorkload(LOCATION_DURATION_MS, { lat: 26.0, lng: 79.0 }));
  }
  if (MODE === 'all' || MODE === 'sustained') {
    reports.push(await runSustainedWorkload(SUSTAINED_DURATION_MS, { lat: 27.5, lng: 81.0 }));
  }

  await writeFile(OUT_FILE, JSON.stringify({ generatedAt: new Date().toISOString(), baseUrl: BASE_URL, reports }, null, 2));
  console.log(`\nSaved stress results to ${OUT_FILE}`);
  if (reports.some((r) => !r.passed)) {
    process.exitCode = 1;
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
