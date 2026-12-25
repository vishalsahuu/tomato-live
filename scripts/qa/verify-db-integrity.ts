import { Queue } from 'bullmq';
import { queueConnection, redis } from '../../src/config/redis';
import { pool } from '../../src/db/client';
import { DISPATCH_QUEUE_NAME } from '../../src/queues/dispatch';

interface CheckResult {
  id: string;
  name: string;
  violations: number;
  passed: boolean;
}

async function main() {
  const checks: { id: string; name: string; sql: string }[] = [
    {
      id: 'INT-01',
      name: 'One order has at most one assigned rider',
      sql: 'SELECT count(*)::int AS v FROM (SELECT order_id FROM dispatch_assignments GROUP BY order_id HAVING count(*) > 1) t',
    },
    {
      id: 'INT-02',
      name: 'At most one active PENDING offer per order',
      sql: "SELECT count(*)::int AS v FROM (SELECT order_id FROM rider_offers WHERE status = 'PENDING' GROUP BY order_id HAVING count(*) > 1) t",
    },
    {
      id: 'INT-03',
      name: 'Rider capacity is never exceeded on active orders',
      sql: `SELECT count(*)::int AS v FROM (
              SELECT r.id FROM riders r
              JOIN dispatch_assignments da ON da.rider_id = r.id
              JOIN orders o ON o.id = da.order_id
              WHERE o.status IN ('READY','PICKED_UP')
              GROUP BY r.id, r.capacity
              HAVING count(da.id) > r.capacity
            ) t`,
    },
    {
      id: 'INT-04',
      name: 'No delivered order missing delivered_at or payment',
      sql: `SELECT count(*)::int AS v FROM orders o
            LEFT JOIN payments p ON p.order_id = o.id
            WHERE o.status = 'DELIVERED' AND (o.delivered_at IS NULL OR p.id IS NULL)`,
    },
    {
      id: 'INT-05',
      name: 'No unpaid order is ACCEPTED/READY/PICKED_UP/DELIVERED',
      sql: `SELECT count(*)::int AS v FROM orders o
            LEFT JOIN payments p ON p.order_id = o.id AND p.status = 'SUCCEEDED'
            WHERE o.status IN ('ACCEPTED','READY','PICKED_UP','DELIVERED') AND p.id IS NULL`,
    },
    {
      id: 'INT-06',
      name: 'No duplicate payments by order_id or event_id',
      sql: `SELECT (
              (SELECT count(*)::int FROM (SELECT order_id FROM payments GROUP BY order_id HAVING count(*) > 1) a) +
              (SELECT count(*)::int FROM (SELECT event_id FROM payments GROUP BY event_id HAVING count(*) > 1) b)
            ) AS v`,
    },
    {
      id: 'INT-07',
      name: 'No CANCELLED/PICKED_UP/DELIVERED order holds a PENDING offer',
      sql: `SELECT count(*)::int AS v FROM rider_offers ro
            JOIN orders o ON o.id = ro.order_id
            WHERE o.status IN ('CANCELLED','PICKED_UP','DELIVERED') AND ro.status = 'PENDING'`,
    },
    {
      id: 'INT-08',
      name: 'No orphaned rider_offers referencing missing orders',
      sql: `SELECT count(*)::int AS v FROM rider_offers ro
            LEFT JOIN orders o ON o.id = ro.order_id
            WHERE o.id IS NULL`,
    },
    {
      id: 'INT-09',
      name: 'Order totals match sum(order_items)',
      sql: `SELECT count(*)::int AS v FROM orders o
            JOIN (SELECT order_id, sum(quantity * unit_price)::int AS items_total FROM order_items GROUP BY order_id) i
              ON i.order_id = o.id
            WHERE o.total <> i.items_total`,
    },
    {
      id: 'INT-10',
      name: 'Partial unique index rider_offers_one_pending_per_order_idx exists',
      sql: `SELECT CASE WHEN count(*) = 1 THEN 0 ELSE 1 END::int AS v
            FROM pg_indexes WHERE indexname = 'rider_offers_one_pending_per_order_idx'`,
    },
  ];

  const results: CheckResult[] = [];
  for (const c of checks) {
    const res = await pool.query<{ v: number }>(c.sql);
    const v = Number(res.rows[0].v);
    results.push({ id: c.id, name: c.name, violations: v, passed: v === 0 });
  }

  const queue = new Queue(DISPATCH_QUEUE_NAME, { connection: queueConnection() });
  const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed');
  await queue.close();

  const summary = await pool.query<{ orders: number; assignments: number; payments: number; riders: number; offers: number }>(`
    SELECT
      (SELECT count(*)::int FROM orders) AS orders,
      (SELECT count(*)::int FROM dispatch_assignments) AS assignments,
      (SELECT count(*)::int FROM payments) AS payments,
      (SELECT count(*)::int FROM riders) AS riders,
      (SELECT count(*)::int FROM rider_offers) AS offers
  `);

  console.log('\n=== Database & Queue Integrity Verification ===');
  console.log('Totals:', summary.rows[0]);
  console.log('BullMQ dispatch queue counts:', counts);
  let failed = 0;
  for (const r of results) {
    console.log(`${r.passed ? 'PASS' : 'FAIL'} [${r.id}] ${r.name} (violations=${r.violations})`);
    if (!r.passed) failed++;
  }

  if (failed > 0) {
    process.exitCode = 1;
    console.error(`\nINTEGRITY FAILED: ${failed} check(s) violated.`);
  } else {
    console.log('\nALL 10 INTEGRITY CHECKS PASSED');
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
