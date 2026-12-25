import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/client';
import { migrate } from '../../src/db/migrate';

beforeAll(async () => {
  await migrate();
});

afterAll(async () => {
  await pool.end();
});

describe('QA Phase 10: Database Integrity & Invariants', () => {
  it('DB-01..10: verifies all critical relational and concurrency invariants across persisted rows', async () => {
    const checks = [
      {
        name: '1. No order assigned to multiple riders',
        sql: 'SELECT count(*)::int AS violations FROM (SELECT order_id FROM dispatch_assignments GROUP BY order_id HAVING count(*) > 1) t',
      },
      {
        name: '2. At most one active PENDING offer per order',
        sql: "SELECT count(*)::int AS violations FROM (SELECT order_id FROM rider_offers WHERE status = 'PENDING' GROUP BY order_id HAVING count(*) > 1) t",
      },
      {
        name: '3. No rider exceeds capacity on active orders',
        sql: `SELECT count(*)::int AS violations FROM (
                SELECT r.id FROM riders r
                JOIN dispatch_assignments da ON da.rider_id = r.id
                JOIN orders o ON o.id = da.order_id
                WHERE o.status IN ('READY','PICKED_UP')
                GROUP BY r.id, r.capacity
                HAVING count(da.id) > r.capacity
              ) t`,
      },
      {
        name: '4. No delivered order is missing delivered_at or payment',
        sql: `SELECT count(*)::int AS violations FROM orders o
              LEFT JOIN payments p ON p.order_id = o.id
              WHERE o.status = 'DELIVERED' AND (o.delivered_at IS NULL OR p.id IS NULL)`,
      },
      {
        name: '5. No unpaid order is in ACCEPTED/READY/PICKED_UP/DELIVERED',
        sql: `SELECT count(*)::int AS violations FROM orders o
              LEFT JOIN payments p ON p.order_id = o.id AND p.status = 'SUCCEEDED'
              WHERE o.status IN ('ACCEPTED','READY','PICKED_UP','DELIVERED') AND p.id IS NULL`,
      },
      {
        name: '6. No duplicate payment records for same order or event_id',
        sql: `SELECT (
                (SELECT count(*)::int FROM (SELECT order_id FROM payments GROUP BY order_id HAVING count(*) > 1) a) +
                (SELECT count(*)::int FROM (SELECT event_id FROM payments GROUP BY event_id HAVING count(*) > 1) b)
              ) AS violations`,
      },
      {
        name: '7. No CANCELLED order holds an active PENDING offer',
        sql: `SELECT count(*)::int AS violations FROM rider_offers ro
              JOIN orders o ON o.id = ro.order_id
              WHERE o.status IN ('CANCELLED','DELIVERED','PICKED_UP') AND ro.status = 'PENDING'`,
      },
      {
        name: '8. No orphaned rider_offers referencing missing orders',
        sql: `SELECT count(*)::int AS violations FROM rider_offers ro
              LEFT JOIN orders o ON o.id = ro.order_id
              WHERE o.id IS NULL`,
      },
      {
        name: '9. Order totals strictly match sum of order_items',
        sql: `SELECT count(*)::int AS violations FROM orders o
              JOIN (SELECT order_id, sum(quantity * unit_price)::int AS items_total FROM order_items GROUP BY order_id) i
                ON i.order_id = o.id
              WHERE o.total <> i.items_total`,
      },
      {
        name: '10. Partial unique index rider_offers_one_pending_per_order_idx exists',
        sql: `SELECT CASE WHEN count(*) = 1 THEN 0 ELSE 1 END::int AS violations
              FROM pg_indexes WHERE indexname = 'rider_offers_one_pending_per_order_idx'`,
      },
    ];

    for (const c of checks) {
      const res = await pool.query<{ violations: number }>(c.sql);
      expect(res.rows[0].violations, c.name).toBe(0);
    }
  });
});
