import { and, eq, sql } from 'drizzle-orm';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { redis } from '../config/redis';
import { db } from '../db/client';
import { point, riderLocations, riders } from '../db/schema';
import { AppError } from '../lib/errors';
import { computeEta, type Coordinates } from '../lib/geo';
import type { Actor } from '../middleware/auth';
import { getActiveAssignedOrdersForRider } from '../repositories/orders';
import { findRiderById } from '../repositories/users';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_LAST_SEEN_KEY = 'riders:last_seen';
export const riderPosKey = (riderId: string) => `rider:pos:${riderId}`;
export const restaurantLocKey = (restaurantId: string) => `restaurant:loc:${restaurantId}`;
export const orderCoordsKey = (orderId: string) => `order:coords:${orderId}`;

/** Invalidates cached rider delivery metadata (called on assignment/lifecycle changes). */
export async function invalidateRiderActiveOrders(riderId: string): Promise<void> {
  try {
    await redis.del(`rider:active_orders:${riderId}`);
  } catch {
    // Best-effort cache cleanup.
  }
}

export interface RiderLocationSnapshot extends Coordinates {
  updatedAt: string;
}

/** Ensures a rider has write permission for `:riderId`. */
async function authorizeRider(actor: Actor, riderId: string) {
  const rider = await findRiderById(riderId);
  if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
  if (actor.role !== 'ADMIN' && rider.userId !== actor.userId) {
    throw new AppError(403, 'FORBIDDEN', 'Cannot update another rider');
  }
  return rider;
}

/** Writes rider coordinates & presence into Redis GEO + heartbeat index. */
export async function syncRiderLocationToRedis(
  riderId: string,
  location: Coordinates,
  isAvailable: boolean,
  updatedAt: Date = new Date(),
): Promise<void> {
  const ttlSeconds = Math.max(120, env.RIDER_OFFLINE_SECONDS * 2);
  const pipe = redis.pipeline();
  pipe.zadd(RIDERS_LAST_SEEN_KEY, updatedAt.getTime(), riderId);
  pipe.set(
    riderPosKey(riderId),
    JSON.stringify({ lat: location.lat, lng: location.lng, updatedAt: updatedAt.toISOString() }),
    'EX',
    ttlSeconds,
  );
  if (isAvailable) {
    pipe.geoadd(RIDERS_GEO_KEY, location.lng, location.lat, riderId);
  } else {
    pipe.zrem(RIDERS_GEO_KEY, riderId);
  }
  await pipe.exec();
}

/** Ingests a rider's GPS update, updates PostGIS + Redis GEO, and broadcasts live ETA for active deliveries. */
export async function updateRiderLocation(
  actor: Actor,
  riderId: string,
  input: { lat: number; lng: number; isAvailable?: boolean },
) {
  const rider = await authorizeRider(actor, riderId);
  const now = new Date();
  const effectiveAvailable = input.isAvailable ?? rider.isAvailable;

  await db.transaction(async (tx) => {
    await tx
      .insert(riderLocations)
      .values({ riderId, location: point({ lat: input.lat, lng: input.lng }), updatedAt: now })
      .onConflictDoUpdate({
        target: riderLocations.riderId,
        set: { location: point({ lat: input.lat, lng: input.lng }), updatedAt: now },
      });
    await tx
      .update(riders)
      .set({
        isOnline: true,
        isAvailable: effectiveAvailable,
        lastSeenAt: now,
        updatedAt: now,
      })
      .where(eq(riders.id, riderId));
  });

  await syncRiderLocationToRedis(riderId, { lat: input.lat, lng: input.lng }, effectiveAvailable, now);

  // Fan out location + freshly recalculated ETA to any active orders assigned to this rider.
  // Uses one indexed lookup + cached immutable order coordinates to avoid N+1 DB transactions on 5s pings.
  const activeOrders = await getActiveAssignedOrdersForRider(riderId);
  if (activeOrders.length > 0) {
    const coordsList = await Promise.all(
      activeOrders.map(async (o) => {
        try {
          const cached = await redis.get(orderCoordsKey(o.id));
          if (cached) return JSON.parse(cached) as { restaurant: Coordinates | null; delivery: Coordinates | null };
        } catch {
          // Fall through to DB lookup.
        }
        const res = await db.execute<{
          d_lat: number | null;
          d_lng: number | null;
          r_lat: number | null;
          r_lng: number | null;
        }>(sql`
          SELECT
            ST_Y(o.delivery_location::geometry) AS d_lat,
            ST_X(o.delivery_location::geometry) AS d_lng,
            ST_Y(r.location::geometry) AS r_lat,
            ST_X(r.location::geometry) AS r_lng
          FROM orders o
          JOIN restaurants r ON r.id = o.restaurant_id
          WHERE o.id = ${o.id}
        `);
        const row = res.rows[0];
        const coords = {
          delivery: row && row.d_lat !== null && row.d_lng !== null ? { lat: Number(row.d_lat), lng: Number(row.d_lng) } : null,
          restaurant: row && row.r_lat !== null && row.r_lng !== null ? { lat: Number(row.r_lat), lng: Number(row.r_lng) } : null,
        };
        await redis.set(orderCoordsKey(o.id), JSON.stringify(coords), 'EX', 3600).catch(() => undefined);
        return coords;
      }),
    );
    const pipe = redis.pipeline();
    const events: { orderId: string; payload: Record<string, unknown> }[] = [];
    for (let idx = 0; idx < activeOrders.length; idx++) {
      const order = activeOrders[idx];
      const coords = coordsList[idx];
      const eta = computeEta({
        status: order.status,
        restaurantLocation: coords.restaurant,
        deliveryLocation: coords.delivery,
        riderLocation: { lat: input.lat, lng: input.lng },
        riderAssigned: true,
        speedKmh: env.AVG_DELIVERY_SPEED_KMH,
        prepBufferMinutes: env.PREP_BUFFER_MINUTES,
        nowMs: now.getTime(),
      });
      events.push({
        orderId: order.id,
        payload: {
          orderId: order.id,
          status: order.status,
          riderId,
          location: { lat: input.lat, lng: input.lng, updatedAt: now.toISOString() },
          eta,
        },
      });
      pipe.incr(`order:seq:${order.id}`);
      pipe.expire(`order:seq:${order.id}`, 86_400);
    }
    const seqRes = await pipe.exec();
    const pubPipe = redis.pipeline();
    for (let idx = 0; idx < events.length; idx++) {
      const seq = Number(seqRes?.[idx * 2]?.[1] ?? 1);
      const evt = {
        id: `${now.getTime()}-${seq}`,
        event: 'rider.location',
        timestamp: now.toISOString(),
        data: events[idx].payload,
      };
      pubPipe.publish(`order:track:${events[idx].orderId}`, JSON.stringify(evt));
    }
    await pubPipe.exec();
  }

  return {
    riderId,
    location: { lat: input.lat, lng: input.lng },
    isOnline: true,
    isAvailable: effectiveAvailable,
    updatedAt: now.toISOString(),
  };
}

/** Reads a rider's latest location from Redis cache, falling back to PostGIS. */
export async function getRiderLocation(riderId: string): Promise<RiderLocationSnapshot | null> {
  try {
    const cached = await redis.get(riderPosKey(riderId));
    if (cached) {
      return JSON.parse(cached) as RiderLocationSnapshot;
    }
  } catch (err) {
    logger.warn({ err, riderId }, 'failed reading rider location cache');
  }

  const res = await db.execute<{ lat: number; lng: number; updated_at: Date }>(sql`
    SELECT
      ST_Y(location::geometry) AS lat,
      ST_X(location::geometry) AS lng,
      updated_at
    FROM rider_locations
    WHERE rider_id = ${riderId}
    LIMIT 1
  `);
  const row = res.rows[0];
  if (!row) return null;
  return {
    lat: Number(row.lat),
    lng: Number(row.lng),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** Reads a restaurant's coordinates with a 1-hour Redis cache. */
export async function getRestaurantLocation(restaurantId: string): Promise<Coordinates | null> {
  try {
    const cached = await redis.get(restaurantLocKey(restaurantId));
    if (cached) return JSON.parse(cached) as Coordinates;
  } catch (err) {
    logger.warn({ err, restaurantId }, 'failed reading restaurant location cache');
  }

  const res = await db.execute<{ lat: number; lng: number }>(sql`
    SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
    FROM restaurants
    WHERE id = ${restaurantId}
    LIMIT 1
  `);
  const row = res.rows[0];
  if (!row) return null;
  const coords = { lat: Number(row.lat), lng: Number(row.lng) };
  try {
    await redis.set(restaurantLocKey(restaurantId), JSON.stringify(coords), 'EX', 3600);
  } catch {
    // Cache write is best-effort.
  }
  return coords;
}

export interface NearbyRiderCandidate {
  riderId: string;
  distanceMeters: number;
}

/**
 * Finds nearest online riders using Redis GEO (GEOSEARCH), filtering stale heartbeats.
 * Falls back to PostGIS ST_DWithin if Redis GEO returns empty or errors.
 */
export async function findNearestRiderIds(
  origin: Coordinates,
  radiusKm = env.DISPATCH_RADIUS_KM,
  limit = 50,
): Promise<NearbyRiderCandidate[]> {
  const cutoffMs = Date.now() - env.RIDER_OFFLINE_SECONDS * 1000;
  try {
    const raw = (await redis.call(
      'GEOSEARCH',
      RIDERS_GEO_KEY,
      'FROMLONLAT',
      String(origin.lng),
      String(origin.lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'COUNT',
      String(limit),
      'WITHDIST',
    )) as [string, string][];

    if (Array.isArray(raw) && raw.length > 0) {
      const ids = raw.map((r) => r[0]);
      const scores = await redis.zmscore(RIDERS_LAST_SEEN_KEY, ...ids);
      const fresh: NearbyRiderCandidate[] = [];
      const staleIds: string[] = [];
      for (let i = 0; i < raw.length; i++) {
        const lastSeen = scores[i] !== null ? Number(scores[i]) : 0;
        if (lastSeen >= cutoffMs) {
          fresh.push({
            riderId: raw[i][0],
            distanceMeters: Math.round(Number(raw[i][1]) * 1000),
          });
        } else {
          staleIds.push(raw[i][0]);
        }
      }
      if (staleIds.length > 0) {
        await redis.zrem(RIDERS_GEO_KEY, ...staleIds);
      }
      if (fresh.length > 0) return fresh;
    }
  } catch (err) {
    logger.warn({ err }, 'redis GEOSEARCH failed, falling back to PostGIS');
  }

  // PostGIS fallback (uses GiST index on rider_locations.location).
  const radiusMeters = radiusKm * 1000;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const res = await db.execute<{ rider_id: string; dist_m: number }>(sql`
    SELECT
      rl.rider_id,
      ST_Distance(rl.location, ST_SetSRID(ST_MakePoint(${origin.lng}, ${origin.lat}), 4326)::geography) AS dist_m
    FROM rider_locations rl
    JOIN riders r ON r.id = rl.rider_id
    WHERE r.is_online = true
      AND r.is_available = true
      AND r.last_seen_at >= ${cutoffIso}::timestamptz
      AND ST_DWithin(rl.location, ST_SetSRID(ST_MakePoint(${origin.lng}, ${origin.lat}), 4326)::geography, ${radiusMeters})
    ORDER BY rl.location <-> ST_SetSRID(ST_MakePoint(${origin.lng}, ${origin.lat}), 4326)::geography
    LIMIT ${limit}
  `);
  return res.rows.map((r) => ({
    riderId: r.rider_id,
    distanceMeters: Math.round(Number(r.dist_m)),
  }));
}

/** Marks riders offline if no location update has been received for RIDER_OFFLINE_SECONDS (default 60s). */
export async function sweepOfflineRiders(): Promise<number> {
  const cutoffMs = Date.now() - env.RIDER_OFFLINE_SECONDS * 1000;
  const cutoffDate = new Date(cutoffMs);

  const staleRedisIds = await redis.zrangebyscore(RIDERS_LAST_SEEN_KEY, '-inf', cutoffMs);
  if (staleRedisIds.length > 0) {
    const pipe = redis.pipeline();
    pipe.zrem(RIDERS_GEO_KEY, ...staleRedisIds);
    pipe.zrem(RIDERS_LAST_SEEN_KEY, ...staleRedisIds);
    await pipe.exec();
  }

  const markedOffline = await db
    .update(riders)
    .set({ isOnline: false, updatedAt: new Date() })
    .where(and(eq(riders.isOnline, true), sql`(${riders.lastSeenAt} IS NULL OR ${riders.lastSeenAt} < ${cutoffDate.toISOString()}::timestamptz)`))
    .returning({ id: riders.id });

  if (markedOffline.length > 0) {
    await redis.zrem(RIDERS_GEO_KEY, ...markedOffline.map((r) => r.id));
    await redis.zrem(RIDERS_LAST_SEEN_KEY, ...markedOffline.map((r) => r.id));
    logger.info({ count: markedOffline.length }, 'marked stale riders offline');
  }
  return markedOffline.length;
}
