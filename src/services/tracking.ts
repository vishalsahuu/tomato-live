import { EventEmitter } from 'node:events';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { createSubscriber, redis } from '../config/redis';
import { db, type Tx } from '../db/client';
import { AppError } from '../lib/errors';
import { computeEta, type Coordinates, type EtaResult } from '../lib/geo';
import type { OrderStatus } from '../lib/orderState';
import type { Actor } from '../middleware/auth';
import { canAccess, findOrder, getAssignment, getOfferSummary, getOrderCoords } from '../repositories/orders';
import { getRiderLocation } from './locations';

export const trackChannel = (orderId: string) => `order:track:${orderId}`;
export const riderOfferChannel = (riderId: string) => `rider:offers:${riderId}`;

// Shared multiplexed Redis Pub/Sub subscriber so thousands of concurrent SSE clients
// share a single Redis TCP connection instead of opening one connection per client.
type SubscriberClient = ReturnType<typeof createSubscriber>;
let sharedSub: SubscriberClient | null = null;
const bus = new EventEmitter();
bus.setMaxListeners(0);
const channelRefCounts = new Map<string, number>();

function getSharedSubscriber(): SubscriberClient {
  if (!sharedSub) {
    const sub = createSubscriber();
    sub.on('message', (channel, raw) => {
      bus.emit(channel, raw);
    });
    sharedSub = sub;
  }
  return sharedSub;
}

export async function subscribeOrderChannel(
  orderId: string,
  listener: (raw: string) => void,
): Promise<() => Promise<void>> {
  const channel = trackChannel(orderId);
  const sub = getSharedSubscriber();
  const prev = channelRefCounts.get(channel) ?? 0;
  channelRefCounts.set(channel, prev + 1);
  bus.on(channel, listener);

  if (prev === 0) {
    try {
      await sub.subscribe(channel);
    } catch (err) {
      bus.off(channel, listener);
      const next = (channelRefCounts.get(channel) ?? 1) - 1;
      if (next <= 0) channelRefCounts.delete(channel);
      else channelRefCounts.set(channel, next);
      throw err;
    }
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    bus.off(channel, listener);
    const next = (channelRefCounts.get(channel) ?? 1) - 1;
    if (next <= 0) {
      channelRefCounts.delete(channel);
      await sub.unsubscribe(channel).catch(() => undefined);
    } else {
      channelRefCounts.set(channel, next);
    }
  };
}

export async function closeTrackingSubscriber(): Promise<void> {
  if (sharedSub) {
    const sub = sharedSub;
    sharedSub = null;
    channelRefCounts.clear();
    bus.removeAllListeners();
    await sub.quit().catch(() => undefined);
  }
}

export interface TrackingSnapshot {
  orderId: string;
  status: OrderStatus;
  dispatchStatus: string;
  restaurant: { id: string; name: string | null; location: Coordinates | null };
  deliveryLocation: Coordinates | null;
  rider: {
    id: string;
    name: string;
    assignedAt: string;
    location: (Coordinates & { updatedAt: string }) | null;
  } | null;
  eta: EtaResult;
  offers: { total: number; pending: number; accepted: number; rejected: number; expired: number };
  timestamps: {
    createdAt: string;
    acceptedAt: string | null;
    readyAt: string | null;
    pickedUpAt: string | null;
    deliveredAt: string | null;
    cancelledAt: string | null;
    updatedAt: string;
  };
}

export interface TrackingEvent {
  id: string;
  event: string;
  timestamp: string;
  data: Record<string, unknown>;
}

/** Publishes a live event for an order's SSE subscribers via Redis Pub/Sub. */
export async function publishOrderEvent(
  orderId: string,
  event: string,
  data: Record<string, unknown>,
): Promise<void> {
  try {
    const seq = await redis.incr(`order:seq:${orderId}`);
    await redis.expire(`order:seq:${orderId}`, 86_400);
    const payload: TrackingEvent = {
      id: `${Date.now()}-${seq}`,
      event,
      timestamp: new Date().toISOString(),
      data,
    };
    await redis.publish(trackChannel(orderId), JSON.stringify(payload));
  } catch (err) {
    logger.warn({ err, orderId, event }, 'failed to publish tracking event');
  }
}

/** Notifies a rider channel via Redis Pub/Sub when a new dispatch offer is created. */
export async function publishRiderOffer(
  riderId: string,
  payload: { offer_id: string; order_id: string; expires_at: string; distance_meters?: number },
): Promise<void> {
  try {
    await redis.publish(riderOfferChannel(riderId), JSON.stringify({ event: 'offer.created', ...payload }));
  } catch (err) {
    logger.warn({ err, riderId }, 'failed to publish rider offer notification');
  }
}

async function readSnapshot(tx: Tx, orderId: string): Promise<TrackingSnapshot | null> {
  const order = await findOrder(tx, orderId);
  if (!order) return null;
  const coords = await getOrderCoords(tx, orderId);
  const assignment = await getAssignment(tx, orderId);
  const offers = await getOfferSummary(tx, orderId);

  let riderLocation: (Coordinates & { updatedAt: string }) | null = null;
  if (assignment) {
    const loc = await getRiderLocation(assignment.riderId);
    if (loc) {
      const ageMs = Date.now() - new Date(loc.updatedAt).getTime();
      if (ageMs <= env.RIDER_OFFLINE_SECONDS * 1000) {
        riderLocation = loc;
      }
    }
  }

  const eta = computeEta({
    status: order.status,
    restaurantLocation: coords.restaurant,
    deliveryLocation: coords.delivery,
    riderLocation: riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : null,
    riderAssigned: Boolean(assignment),
    speedKmh: env.AVG_DELIVERY_SPEED_KMH,
    prepBufferMinutes: env.PREP_BUFFER_MINUTES,
  });

  return {
    orderId: order.id,
    status: order.status,
    dispatchStatus: order.dispatchStatus,
    restaurant: { id: order.restaurantId, name: coords.restaurantName, location: coords.restaurant },
    deliveryLocation: coords.delivery,
    rider: assignment
      ? {
          id: assignment.riderId,
          name: assignment.riderName,
          assignedAt: assignment.assignedAt.toISOString(),
          location: riderLocation,
        }
      : null,
    eta,
    offers,
    timestamps: {
      createdAt: order.createdAt.toISOString(),
      acceptedAt: order.acceptedAt?.toISOString() ?? null,
      readyAt: order.readyAt?.toISOString() ?? null,
      pickedUpAt: order.pickedUpAt?.toISOString() ?? null,
      deliveredAt: order.deliveredAt?.toISOString() ?? null,
      cancelledAt: order.cancelledAt?.toISOString() ?? null,
      updatedAt: order.updatedAt.toISOString(),
    },
  };
}

export async function getAuthorizedTrackingSnapshot(actor: Actor, orderId: string): Promise<TrackingSnapshot> {
  return db.transaction(async (tx) => {
    const order = await findOrder(tx, orderId);
    if (!order || !(await canAccess(tx, actor, order))) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    const snap = await readSnapshot(tx, orderId);
    if (!snap) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    return snap;
  });
}

export async function getTrackingSnapshot(orderId: string): Promise<TrackingSnapshot | null> {
  return db.transaction((tx) => readSnapshot(tx, orderId));
}
