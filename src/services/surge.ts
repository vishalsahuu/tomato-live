import { sql } from 'drizzle-orm';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { redis } from '../config/redis';
import { db } from '../db/client';
import { computeSurgeMetrics, type SurgeCalculation, type SurgeLevel } from '../lib/surge';

export type { SurgeLevel };
export { computeSurgeMetrics };

export interface SurgeSnapshot extends SurgeCalculation {
  demandReadyUnassigned: number;
  supplyFreeRiders: number;
  activeBatchedRiders: number;
  computedAt: string;
}

const SURGE_CACHE_KEY = 'dispatch:surge:snapshot';
const SURGE_CACHE_TTL_SECONDS = 5;

/**
 * Returns real-time city demand/supply surge metrics cached for 5s in Redis.
 * Used by the dispatch engine to dynamically widen search radius and prioritize route batching.
 */
export async function getSurgeSnapshot(useCache = true): Promise<SurgeSnapshot> {
  if (useCache) {
    try {
      const cached = await redis.get(SURGE_CACHE_KEY);
      if (cached) return JSON.parse(cached) as SurgeSnapshot;
    } catch (err) {
      logger.debug({ err }, 'surge cache read skipped');
    }
  }

  const cutoffIso = new Date(Date.now() - env.RIDER_OFFLINE_SECONDS * 1000).toISOString();
  const res = await db.execute<{
    demand_ready: number;
    supply_free: number;
    batched_riders: number;
  }>(sql`
    SELECT
      (SELECT count(*)::int
         FROM orders o
         LEFT JOIN dispatch_assignments da ON da.order_id = o.id
         WHERE o.status = 'READY' AND da.id IS NULL) AS demand_ready,
      (SELECT count(*)::int
         FROM riders r
         WHERE r.is_online = true
           AND r.is_available = true
           AND r.last_seen_at >= ${cutoffIso}::timestamptz
           AND (
             SELECT count(*) FROM dispatch_assignments da
             JOIN orders o ON o.id = da.order_id
             WHERE da.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')
           ) < r.capacity) AS supply_free,
      (SELECT count(*)::int FROM (
         SELECT da.rider_id
         FROM dispatch_assignments da
         JOIN orders o ON o.id = da.order_id
         WHERE o.status IN ('READY', 'PICKED_UP')
         GROUP BY da.rider_id
         HAVING count(*) >= 2
      ) batched) AS batched_riders
  `);

  const row = res.rows[0] ?? { demand_ready: 0, supply_free: 0, batched_riders: 0 };
  const demandReadyUnassigned = Number(row.demand_ready);
  const supplyFreeRiders = Number(row.supply_free);
  const activeBatchedRiders = Number(row.batched_riders);
  const metrics = computeSurgeMetrics(demandReadyUnassigned, supplyFreeRiders, env.DISPATCH_RADIUS_KM);

  const snapshot: SurgeSnapshot = {
    ...metrics,
    demandReadyUnassigned,
    supplyFreeRiders,
    activeBatchedRiders,
    computedAt: new Date().toISOString(),
  };

  try {
    await redis.set(SURGE_CACHE_KEY, JSON.stringify(snapshot), 'EX', SURGE_CACHE_TTL_SECONDS);
  } catch {
    // Best-effort cache write.
  }

  return snapshot;
}
