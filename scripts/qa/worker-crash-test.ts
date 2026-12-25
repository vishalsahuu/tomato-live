import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../../src/app';
import { redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';
import { closeDispatchQueue, getDispatchQueue } from '../../src/queues/dispatch';
import { sweepDispatchRecovery } from '../../src/services/dispatch';
import { sign } from '../../src/lib/signature';
import { env } from '../../src/config/env';

/**
 * Isolated Worker SIGKILL Crash Recovery Test:
 * 1. Spawns a separate Node child process running ONLY the BullMQ dispatch worker.
 * 2. Places & marks READY 15 orders across 10 riders (capacity 2).
 * 3. Sends hard SIGKILL to the worker mid-processing!
 * 4. Verifies no duplicate assignments or capacity violations.
 * 5. Restarts a fresh worker child process + runs sweepDispatchRecovery().
 * 6. Verifies all 15 orders end up offered/assigned cleanly with 0 lost orders, 0 dups, 0 over-cap.
 */
function spawnWorkerProcess() {
  const code = `
    import('./src/workers/dispatch.ts').then(async ({ startDispatchWorker }) => {
      const stop = await startDispatchWorker(3);
      process.stdout.write('WORKER_READY\\n');
      process.on('SIGTERM', async () => { await stop(); process.exit(0); });
    }).catch((err) => { console.error(err); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return child;
}

async function waitForReady(child: ReturnType<typeof spawnWorkerProcess>, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker ready timeout')), timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (chunk.toString().includes('WORKER_READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on('data', (chunk) => {
      const msg = chunk.toString();
      if (msg.trim()) process.stderr.write(`[worker] ${msg}`);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`worker exited early: code=${code} signal=${signal}`));
    });
  });
}

async function main() {
  await migrate();
  const app = createApp({ evalHook: true });
  const center = { lat: 28.45, lng: 77.02 };

  const actorsRes = await request(app)
    .post('/api/eval/actors')
    .send({ riders: 10, restaurants: 2, customers: 5, near: center, rider_capacity: 2 })
    .expect(201);
  const riders = actorsRes.body.riders as { id: string; token: string }[];
  const restaurants = actorsRes.body.restaurants as { id: string; token: string }[];
  const customers = actorsRes.body.customers as { id: string; token: string }[];

  // Seed fresh GPS pings
  await Promise.all(
    riders.map((r) =>
      request(app)
        .post(`/api/riders/${r.id}/location`)
        .set('Authorization', `Bearer ${r.token}`)
        .send(center)
        .expect(200),
    ),
  );

  // Create & pay 15 orders
  const ORDER_COUNT = 15;
  const orderRefs: { id: string; restToken: string }[] = [];
  for (let i = 0; i < ORDER_COUNT; i++) {
    const cust = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `crash-${randomUUID()}`)
      .send({
        restaurantId: rest.id,
        deliveryLocation: { lat: center.lat + 0.01, lng: center.lng + 0.01 },
        items: [{ name: 'Crash Test Meal', quantity: 1, price: 200 }],
      })
      .expect(201);
    const raw = JSON.stringify({
      id: `crash-pay-${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: created.body.id, amount: 200 },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sign(raw, env.PAYMENT_WEBHOOK_SECRET, Math.floor(Date.now() / 1000)))
      .send(raw)
      .expect(200);
    orderRefs.push({ id: created.body.id, restToken: rest.token });
  }
  const orderIds = orderRefs.map((o) => o.id);

  // Start worker #1
  const worker1 = spawnWorkerProcess();
  await waitForReady(worker1);
  const w1Pid = worker1.pid;

  // Trigger READY burst — enqueue first 8 orders, hard-kill worker1 mid-burst, then enqueue remaining 7
  await Promise.all(
    orderRefs.slice(0, 8).map((o) =>
      request(app)
        .post(`/api/orders/${o.id}/status`)
        .set('Authorization', `Bearer ${o.restToken}`)
        .send({ status: 'READY' })
        .expect(200),
    ),
  );
  await new Promise((r) => setTimeout(r, 80));
  const killExitPromise = new Promise<string | null>((resolve) => {
    worker1.once('exit', (_code, signal) => resolve(signal));
  });
  worker1.kill('SIGKILL');
  const killedSignal = await killExitPromise;

  const afterKillOffered = await pool.query<{ c: number }>(
    'SELECT count(DISTINCT order_id)::int AS c FROM rider_offers WHERE order_id = ANY($1::uuid[])',
    [orderIds],
  );
  const qCountsAfterKill = await getDispatchQueue().getJobCounts('waiting', 'active', 'delayed', 'failed');

  // Enqueue remaining 7 orders while NO worker is running (pending backlog)
  await Promise.all(
    orderRefs.slice(8).map((o) =>
      request(app)
        .post(`/api/orders/${o.id}/status`)
        .set('Authorization', `Bearer ${o.restToken}`)
        .send({ status: 'READY' })
        .expect(200),
    ),
  );

  // Start worker #2 + run sweeper to verify stalled/pending recovery
  const worker2 = spawnWorkerProcess();
  await waitForReady(worker2);
  await sweepDispatchRecovery();

  // Wait up to 20s for all 15 orders to receive a live offer (recovering both stalled & queued jobs)
  const deadline = Date.now() + 20_000;
  let offeredCount = 0;
  let assignedCount = 0;
  while (Date.now() < deadline) {
    // Riders accept any offers they receive
    await Promise.all(
      riders.map(async (r) => {
        const offers = await request(app)
          .get(`/api/riders/${r.id}/offers`)
          .set('Authorization', `Bearer ${r.token}`);
        for (const o of (offers.body?.offers ?? []) as { offer_id: string }[]) {
          await request(app)
            .post(`/api/riders/${r.id}/offers/${o.offer_id}/accept`)
            .set('Authorization', `Bearer ${r.token}`);
        }
      }),
    );

    const oRes = await pool.query<{ c: number }>(
      'SELECT count(DISTINCT order_id)::int AS c FROM rider_offers WHERE order_id = ANY($1::uuid[])',
      [orderIds],
    );
    const aRes = await pool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM dispatch_assignments WHERE order_id = ANY($1::uuid[])',
      [orderIds],
    );
    offeredCount = oRes.rows[0].c;
    assignedCount = aRes.rows[0].c;
    if (assignedCount >= ORDER_COUNT) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  // Stop worker2 cleanly
  await new Promise<void>((resolve) => {
    worker2.once('exit', () => resolve());
    worker2.kill('SIGTERM');
    setTimeout(() => { worker2.kill('SIGKILL'); resolve(); }, 3000).unref();
  });

  const dupOrders = await pool.query<{ c: number }>(
    `SELECT count(*)::int AS c FROM (
       SELECT order_id FROM dispatch_assignments WHERE order_id = ANY($1::uuid[])
       GROUP BY order_id HAVING count(*) > 1
     ) t`,
    [orderIds],
  );
  const overCap = await pool.query<{ c: number }>(
    `SELECT count(*)::int AS c FROM (
       SELECT r.id FROM riders r
       JOIN dispatch_assignments da ON da.rider_id = r.id
       JOIN orders o ON o.id = da.order_id
       WHERE o.id = ANY($1::uuid[]) AND o.status IN ('READY', 'PICKED_UP')
       GROUP BY r.id, r.capacity HAVING count(da.id) > r.capacity
     ) t`,
    [orderIds],
  );
  const dupPending = await pool.query<{ c: number }>(
    `SELECT count(*)::int AS c FROM (
       SELECT order_id FROM rider_offers WHERE order_id = ANY($1::uuid[]) AND status = 'PENDING'
       GROUP BY order_id HAVING count(*) > 1
     ) t`,
    [orderIds],
  );
  const qFinal = await getDispatchQueue().getJobCounts('waiting', 'active', 'delayed', 'failed');

  const result = {
    worker1Pid: w1Pid,
    worker1KilledWith: killedSignal,
    offeredBeforeRestart: afterKillOffered.rows[0].c,
    queueAfterKill: qCountsAfterKill,
    ordersTotal: ORDER_COUNT,
    ordersOfferedAfterRecovery: offeredCount,
    ordersAssignedAfterRecovery: assignedCount,
    lostOrders: ORDER_COUNT - assignedCount,
    duplicateAssignments: dupOrders.rows[0].c,
    capacityViolations: overCap.rows[0].c,
    duplicatePendingOffers: dupPending.rows[0].c,
    queueFinal: qFinal,
  };
  console.log(JSON.stringify(result, null, 2));

  if (
    result.worker1KilledWith !== 'SIGKILL' ||
    result.lostOrders !== 0 ||
    result.duplicateAssignments > 0 ||
    result.capacityViolations > 0 ||
    result.duplicatePendingOffers > 0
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
    await closeDispatchQueue().catch(() => undefined);
    await redis.quit().catch(() => undefined);
    await pool.end().catch(() => undefined);
  });
