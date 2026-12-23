import { and, eq, gt, sql } from 'drizzle-orm';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { db } from '../db/client';
import { dispatchAssignments, orders, riderOffers, riders } from '../db/schema';
import { AppError } from '../lib/errors';
import { evaluateRouteBatch } from '../lib/geo';
import type { Actor } from '../middleware/auth';
import { cancelOfferTimeout, enqueueDispatch, enqueueOfferTimeout } from '../queues/dispatch';
import { getOrderCoords, recordHistory } from '../repositories/orders';
import { findRiderById } from '../repositories/users';
import { findNearestRiderIds, getRestaurantLocation } from './locations';
import { getSurgeSnapshot } from './surge';
import { getTrackingSnapshot, publishOrderEvent, publishRiderOffer } from './tracking';

const isUniqueViolation = (err: unknown) => {
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code === '23505' || e.cause?.code === '23505';
};

async function authorizeRider(actor: Actor, riderId: string) {
  const rider = await findRiderById(riderId);
  if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
  if (actor.role !== 'ADMIN' && rider.userId !== actor.userId) {
    throw new AppError(403, 'FORBIDDEN', 'Cannot access another rider');
  }
  return rider;
}

/** Returns currently valid (PENDING and unexpired) offers for a rider. */
export async function listRiderOffers(actor: Actor, riderId: string) {
  await authorizeRider(actor, riderId);
  const rows = await db
    .select({
      offerId: riderOffers.id,
      orderId: riderOffers.orderId,
      expiresAt: riderOffers.expiresAt,
      status: riderOffers.status,
    })
    .from(riderOffers)
    .innerJoin(orders, eq(orders.id, riderOffers.orderId))
    .where(
      and(
        eq(riderOffers.riderId, riderId),
        eq(riderOffers.status, 'PENDING'),
        eq(orders.status, 'READY'),
        gt(riderOffers.expiresAt, sql`NOW()`),
      ),
    );
  return {
    offers: rows.map((r) => ({
      offer_id: r.offerId,
      order_id: r.orderId,
      expires_at: r.expiresAt.toISOString(),
    })),
  };
}

/**
 * Core asynchronous dispatch worker logic:
 * Finds the nearest eligible rider not yet offered this order and creates a 30s offer.
 * Safe against duplicate queue jobs and concurrent dispatch workers.
 */
export async function dispatchOrder(orderId: string): Promise<{ offered: boolean; riderId?: string; offerId?: string; reason?: string }> {
  // Fast pre-check before touching Redis GEO.
  const [orderCheck] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!orderCheck) return { offered: false, reason: 'order_not_found' };
  if (orderCheck.status !== 'READY') return { offered: false, reason: `order_status_${orderCheck.status}` };

  const [existingAssignment] = await db
    .select({ id: dispatchAssignments.id })
    .from(dispatchAssignments)
    .where(eq(dispatchAssignments.orderId, orderId));
  if (existingAssignment) return { offered: false, reason: 'already_assigned' };

  const restaurantLocation = await getRestaurantLocation(orderCheck.restaurantId);
  if (!restaurantLocation) return { offered: false, reason: 'restaurant_location_missing' };

  const surge = await getSurgeSnapshot();
  const candidates = await findNearestRiderIds(restaurantLocation, surge.effectiveRadiusKm, 100);
  const cutoffIso = new Date(Date.now() - env.RIDER_OFFLINE_SECONDS * 1000).toISOString();
  const expiresAt = new Date(Date.now() + env.OFFER_TIMEOUT_MS);

  const newOrderCoords = await db.transaction((tx) => getOrderCoords(tx, orderId));

  const outcome = await db.transaction(async (tx) => {
    // Global lock order: orders -> riders -> rider_offers.
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
    if (!order || order.status !== 'READY') return { offered: false as const, reason: 'order_not_ready' };

    const [assigned] = await tx
      .select({ id: dispatchAssignments.id })
      .from(dispatchAssignments)
      .where(eq(dispatchAssignments.orderId, orderId));
    if (assigned) return { offered: false as const, reason: 'already_assigned' };

    // Expire any stale pending offers for this order first.
    await tx
      .update(riderOffers)
      .set({ status: 'EXPIRED', updatedAt: new Date() })
      .where(and(eq(riderOffers.orderId, orderId), eq(riderOffers.status, 'PENDING'), sql`${riderOffers.expiresAt} <= NOW()`));

    // If a live PENDING offer already exists, do not create a second one (idempotent for duplicate jobs).
    const [liveOffer] = await tx
      .select({ id: riderOffers.id, riderId: riderOffers.riderId })
      .from(riderOffers)
      .where(and(eq(riderOffers.orderId, orderId), eq(riderOffers.status, 'PENDING'), gt(riderOffers.expiresAt, sql`NOW()`)))
      .limit(1);
    if (liveOffer) return { offered: false as const, reason: 'offer_already_pending' };

    // Exclude riders who already received an offer for this order.
    const previous = await tx
      .select({ riderId: riderOffers.riderId })
      .from(riderOffers)
      .where(eq(riderOffers.orderId, orderId));
    const alreadyOffered = new Set(previous.map((p) => p.riderId));

    const eligibleCandidates = candidates.filter((c) => !alreadyOffered.has(c.riderId));

    // Collect top eligible candidates (route-batching & surge-aware scoring) while preserving row-level locks.
    type Choice = {
      riderId: string;
      distanceMeters: number;
      effectiveScoreKm: number;
      batchedWithOrderId: string | null;
    };
    let bestChoice: Choice | null = null;
    let fallbackChoice: Choice | null = null;

    for (const candidate of eligibleCandidates) {
      const riderRes = await tx.execute<{
        id: string;
        capacity: number;
        is_available: boolean;
        is_online: boolean;
        last_seen_at: Date | null;
      }>(sql`
        SELECT id, capacity, is_available, is_online, last_seen_at
        FROM riders
        WHERE id = ${candidate.riderId}
        FOR UPDATE SKIP LOCKED
      `);
      const rider = riderRes.rows[0];
      if (!rider || !rider.is_available || !rider.is_online) continue;
      if (!rider.last_seen_at || new Date(rider.last_seen_at).toISOString() < cutoffIso) continue;

      const loadRes = await tx.execute<{ active_count: number; pending_count: number }>(sql`
        SELECT
          (SELECT count(*)::int FROM dispatch_assignments da
             JOIN orders o ON o.id = da.order_id
             WHERE da.rider_id = ${rider.id} AND o.status IN ('READY', 'PICKED_UP')) AS active_count,
          (SELECT count(*)::int FROM rider_offers ro
             WHERE ro.rider_id = ${rider.id} AND ro.status = 'PENDING' AND ro.expires_at > NOW()) AS pending_count
      `);
      const activeCount = Number(loadRes.rows[0].active_count);
      const pendingCount = Number(loadRes.rows[0].pending_count);
      if (activeCount >= rider.capacity) continue;

      let effectiveScoreKm = candidate.distanceMeters / 1000;
      let batchedWithOrderId: string | null = null;

      // Route-based 2-order batching: if rider carries 1 active order and has spare capacity,
      // check if this order shares the same pickup corridor and delivery route.
      if (activeCount === 1 && rider.capacity >= 2 && newOrderCoords.restaurant && newOrderCoords.delivery) {
        const activeRouteRes = await tx.execute<{
          order_id: string;
          r_lat: number;
          r_lng: number;
          d_lat: number;
          d_lng: number;
        }>(sql`
          SELECT
            o.id AS order_id,
            ST_Y(r.location::geometry) AS r_lat,
            ST_X(r.location::geometry) AS r_lng,
            ST_Y(o.delivery_location::geometry) AS d_lat,
            ST_X(o.delivery_location::geometry) AS d_lng
          FROM dispatch_assignments da
          JOIN orders o ON o.id = da.order_id
          JOIN restaurants r ON r.id = o.restaurant_id
          WHERE da.rider_id = ${rider.id}
            AND o.status IN ('READY', 'PICKED_UP')
          LIMIT 1
        `);
        const active = activeRouteRes.rows[0];
        if (active) {
          const match = evaluateRouteBatch(
            { lat: Number(active.r_lat), lng: Number(active.r_lng) },
            { lat: Number(active.d_lat), lng: Number(active.d_lng) },
            newOrderCoords.restaurant,
            newOrderCoords.delivery,
            {
              maxPickupGapKm: surge.batchingBoostActive ? 2.5 : 1.5,
              maxDropoffGapKm: surge.batchingBoostActive ? 3.5 : 2.5,
              minHeadingCosine: surge.batchingBoostActive ? 0.35 : 0.5,
            },
          );
          if (match.matched) {
            batchedWithOrderId = active.order_id;
            const bonus = surge.batchingBoostActive ? match.scoreBonusKm * 1.5 : match.scoreBonusKm;
            effectiveScoreKm = Math.max(0, effectiveScoreKm - bonus);
          } else {
            // Non-matching active rider gets a slight penalty so idle riders are preferred when free.
            effectiveScoreKm += 1.5;
          }
        }
      }

      const scored: Choice = {
        riderId: rider.id,
        distanceMeters: candidate.distanceMeters,
        effectiveScoreKm,
        batchedWithOrderId,
      };

      if (activeCount + pendingCount >= rider.capacity) {
        if (!fallbackChoice || scored.effectiveScoreKm < fallbackChoice.effectiveScoreKm) {
          fallbackChoice = scored;
        }
        continue;
      }

      if (!bestChoice || scored.effectiveScoreKm < bestChoice.effectiveScoreKm) {
        bestChoice = scored;
      }
      // Fast-path exit when we have an idle rider right at the restaurant or a matched batch within 0.5km.
      if (scored.effectiveScoreKm <= 0.15 || (scored.batchedWithOrderId && candidate.distanceMeters <= 500)) {
        break;
      }
    }

    const chosen = bestChoice ?? fallbackChoice;
    if (chosen) {
      const [offer] = await tx
        .insert(riderOffers)
        .values({ orderId, riderId: chosen.riderId, status: 'PENDING', expiresAt })
        .onConflictDoNothing()
        .returning();
      if (offer) {
        await tx
          .update(orders)
          .set({ dispatchStatus: 'OFFERED', updatedAt: new Date() })
          .where(eq(orders.id, orderId));
        if (chosen.batchedWithOrderId) {
          await recordHistory(tx, {
            orderId,
            fromStatus: order.status,
            toStatus: order.status,
            actorRole: 'SYSTEM',
            note: `Route-batched offer with order ${chosen.batchedWithOrderId} (surge ${surge.surgeLevel} ${surge.surgeMultiplier}x)`,
          });
        }
        return {
          offered: true as const,
          riderId: chosen.riderId,
          offerId: offer.id,
          distanceMeters: chosen.distanceMeters,
          expiresAt: offer.expiresAt,
          batchedWithOrderId: chosen.batchedWithOrderId,
          surgeMultiplier: surge.surgeMultiplier,
          surgeLevel: surge.surgeLevel,
        };
      }
    }

    await tx
      .update(orders)
      .set({ dispatchStatus: 'NO_RIDER_AVAILABLE', updatedAt: new Date() })
      .where(eq(orders.id, orderId));
    return { offered: false as const, reason: 'no_rider_available' };
  });

  if (outcome.offered) {
    await Promise.all([
      enqueueOfferTimeout(orderId, outcome.offerId, env.OFFER_TIMEOUT_MS),
      publishRiderOffer(outcome.riderId, {
        offer_id: outcome.offerId,
        order_id: orderId,
        expires_at: outcome.expiresAt.toISOString(),
        distance_meters: outcome.distanceMeters,
      }),
      publishOrderEvent(orderId, 'offer.created', {
        orderId,
        offerId: outcome.offerId,
        expiresAt: outcome.expiresAt.toISOString(),
        distanceMeters: outcome.distanceMeters,
        batchedWithOrderId: outcome.batchedWithOrderId,
        surgeMultiplier: outcome.surgeMultiplier,
        surgeLevel: outcome.surgeLevel,
      }),
    ]);
    logger.info(
      {
        orderId,
        riderId: outcome.riderId,
        offerId: outcome.offerId,
        distanceMeters: outcome.distanceMeters,
        batchedWithOrderId: outcome.batchedWithOrderId,
        surgeLevel: outcome.surgeLevel,
      },
      'dispatch offer sent',
    );
    return { offered: true, riderId: outcome.riderId, offerId: outcome.offerId };
  }

  if (outcome.reason === 'no_rider_available') {
    await publishOrderEvent(orderId, 'dispatch.no_rider', { orderId, reason: 'no_rider_available' });
    logger.warn({ orderId }, 'no eligible rider available for order');
  }
  return outcome;
}

/**
 * Atomically accepts a rider offer.
 * Enforces:
 * - Global lock order (orders -> riders -> rider_offers)
 * - Expiry checked against PostgreSQL NOW()
 * - Rider capacity checked under row-level lock
 * - UNIQUE constraint on dispatch_assignments(order_id)
 */
export async function acceptOffer(actor: Actor, riderId: string, offerId: string) {
  await authorizeRider(actor, riderId);

  const [lookup] = await db
    .select({ id: riderOffers.id, orderId: riderOffers.orderId, riderId: riderOffers.riderId })
    .from(riderOffers)
    .where(and(eq(riderOffers.id, offerId), eq(riderOffers.riderId, riderId)));
  if (!lookup) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');

  let result: { orderId: string; riderId: string; offerId: string; assignedAt: string };
  try {
    result = await db.transaction(async (tx) => {
      // Lock order: orders -> riders -> rider_offers.
      const [order] = await tx.select().from(orders).where(eq(orders.id, lookup.orderId)).for('update');
      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

      const [rider] = await tx.select().from(riders).where(eq(riders.id, riderId)).for('update');
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');

      const offerRes = await tx.execute<{
        id: string;
        order_id: string;
        rider_id: string;
        status: string;
        expired: boolean;
      }>(sql`
        SELECT id, order_id, rider_id, status, (expires_at <= NOW()) AS expired
        FROM rider_offers
        WHERE id = ${offerId}
        FOR UPDATE
      `);
      const offer = offerRes.rows[0];
      if (!offer || offer.rider_id !== riderId) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
      if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expired)) {
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_UNAVAILABLE', `Offer is already ${offer.status}`);
      }
      if (order.status !== 'READY') {
        throw new AppError(409, 'ORDER_NOT_READY', `Order cannot be assigned in status ${order.status}`);
      }

      const [existing] = await tx
        .select({ id: dispatchAssignments.id })
        .from(dispatchAssignments)
        .where(eq(dispatchAssignments.orderId, order.id));
      if (existing) {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
      }

      const loadRes = await tx.execute<{ active_count: number }>(sql`
        SELECT count(*)::int AS active_count
        FROM dispatch_assignments da
        JOIN orders o ON o.id = da.order_id
        WHERE da.rider_id = ${riderId}
          AND o.status IN ('READY', 'PICKED_UP')
      `);
      if (Number(loadRes.rows[0].active_count) >= rider.capacity) {
        throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider has reached maximum active delivery capacity');
      }

      const now = new Date();
      await tx.update(riderOffers).set({ status: 'ACCEPTED', updatedAt: now }).where(eq(riderOffers.id, offerId));
      await tx
        .update(riderOffers)
        .set({ status: 'EXPIRED', updatedAt: now })
        .where(and(eq(riderOffers.orderId, order.id), eq(riderOffers.status, 'PENDING'), sql`${riderOffers.id} <> ${offerId}`));

      await tx.insert(dispatchAssignments).values({ orderId: order.id, riderId, createdAt: now, updatedAt: now });
      await tx
        .update(orders)
        .set({ dispatchStatus: 'ASSIGNED', updatedAt: now })
        .where(eq(orders.id, order.id));
      await recordHistory(tx, {
        orderId: order.id,
        fromStatus: order.status,
        toStatus: order.status,
        actorUserId: actor.userId,
        actorRole: actor.role,
        note: `Rider ${rider.name} accepted offer`,
      });

      return { orderId: order.id, riderId, offerId, assignedAt: now.toISOString() };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
    }
    throw err;
  }

  await cancelOfferTimeout(offerId);
  const snapshot = await getTrackingSnapshot(result.orderId);
  await publishOrderEvent(result.orderId, 'rider.assigned', {
    orderId: result.orderId,
    riderId: result.riderId,
    offerId: result.offerId,
    assignedAt: result.assignedAt,
    rider: snapshot?.rider ?? null,
    eta: snapshot?.eta ?? null,
  });

  return {
    assigned: true,
    order_id: result.orderId,
    rider_id: result.riderId,
    offer_id: result.offerId,
    assigned_at: result.assignedAt,
  };
}

/** Rejects a PENDING offer and immediately re-dispatches to the next nearest eligible rider. */
export async function rejectOffer(actor: Actor, riderId: string, offerId: string) {
  await authorizeRider(actor, riderId);
  const [lookup] = await db
    .select({ id: riderOffers.id, orderId: riderOffers.orderId })
    .from(riderOffers)
    .where(and(eq(riderOffers.id, offerId), eq(riderOffers.riderId, riderId)));
  if (!lookup) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');

  const shouldRedispatch = await db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, lookup.orderId)).for('update');
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    const [offer] = await tx.select().from(riderOffers).where(eq(riderOffers.id, offerId)).for('update');
    if (!offer || offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_UNAVAILABLE', `Offer is already ${offer?.status ?? 'missing'}`);
    }
    await tx.update(riderOffers).set({ status: 'REJECTED', updatedAt: new Date() }).where(eq(riderOffers.id, offerId));
    const [assigned] = await tx
      .select({ id: dispatchAssignments.id })
      .from(dispatchAssignments)
      .where(eq(dispatchAssignments.orderId, order.id));
    if (order.status === 'READY' && !assigned) {
      await tx.update(orders).set({ dispatchStatus: 'PENDING', updatedAt: new Date() }).where(eq(orders.id, order.id));
      return true;
    }
    return false;
  });

  await cancelOfferTimeout(offerId);
  if (shouldRedispatch) {
    await enqueueDispatch(lookup.orderId, `reject-${offerId}`);
  }
  return { rejected: true, order_id: lookup.orderId, offer_id: offerId };
}

/** Expires a PENDING offer (called by the BullMQ delayed timeout job or maintenance sweeper). */
export async function expireOfferAndRedispatch(orderId: string, offerId: string): Promise<{ expired: boolean; redispatched: boolean }> {
  const result = await db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
    if (!order) return { expired: false, redispatched: false };
    const [offer] = await tx.select().from(riderOffers).where(eq(riderOffers.id, offerId)).for('update');
    if (!offer || offer.status !== 'PENDING') return { expired: false, redispatched: false };

    await tx.update(riderOffers).set({ status: 'EXPIRED', updatedAt: new Date() }).where(eq(riderOffers.id, offerId));

    const [assigned] = await tx
      .select({ id: dispatchAssignments.id })
      .from(dispatchAssignments)
      .where(eq(dispatchAssignments.orderId, orderId));
    if (order.status === 'READY' && !assigned) {
      await tx.update(orders).set({ dispatchStatus: 'PENDING', updatedAt: new Date() }).where(eq(orders.id, orderId));
      return { expired: true, redispatched: true };
    }
    return { expired: true, redispatched: false };
  });

  if (result.expired) {
    await publishOrderEvent(orderId, 'offer.expired', { orderId, offerId });
    logger.info({ orderId, offerId, redispatched: result.redispatched }, 'rider offer expired');
  }
  if (result.redispatched) {
    await enqueueDispatch(orderId, `after-${offerId}`);
  }
  return result;
}

/** Safety-net sweep: expires overdue offers and re-enqueues unassigned READY orders. */
export async function sweepDispatchRecovery(): Promise<{ expiredOffers: number; requeuedOrders: number }> {
  const overdue = await db
    .select({ id: riderOffers.id, orderId: riderOffers.orderId })
    .from(riderOffers)
    .where(and(eq(riderOffers.status, 'PENDING'), sql`${riderOffers.expiresAt} <= NOW()`))
    .limit(100);

  let expiredOffers = 0;
  for (const row of overdue) {
    const res = await expireOfferAndRedispatch(row.orderId, row.id);
    if (res.expired) expiredOffers++;
  }

  // Re-enqueue READY orders with no assignment and no live PENDING offer (covers transient queue outages or newly online riders).
  const unassigned = await db.execute<{ id: string }>(sql`
    SELECT o.id
    FROM orders o
    LEFT JOIN dispatch_assignments da ON da.order_id = o.id
    LEFT JOIN rider_offers ro ON ro.order_id = o.id AND ro.status = 'PENDING' AND ro.expires_at > NOW()
    WHERE o.status = 'READY'
      AND da.id IS NULL
      AND ro.id IS NULL
      AND o.dispatch_status IN ('NOT_STARTED', 'PENDING', 'NO_RIDER_AVAILABLE')
    ORDER BY o.updated_at ASC
    LIMIT 50
  `);

  const bucket = Math.floor(Date.now() / 10_000);
  for (const row of unassigned.rows) {
    await enqueueDispatch(row.id, `sweep-${bucket}`);
  }

  return { expiredOffers, requeuedOrders: unassigned.rows.length };
}
