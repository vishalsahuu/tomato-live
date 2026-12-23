import { desc, eq } from 'drizzle-orm';
import { env } from '../config/env';
import { db } from '../db/client';
import { customers, orders } from '../db/schema';
import type { Actor } from '../middleware/auth';
import { canAccess, findOrder, getOfferSummary, getOrderHistory } from '../repositories/orders';
import { getTrackingSnapshot, type TrackingSnapshot } from './tracking';

export type DelayReason =
  | 'NONE'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREPARATION_DELAY'
  | 'RIDER_AVAILABILITY_DELAY'
  | 'RIDER_ACCEPTANCE_DELAY'
  | 'DELIVERY_DELAY'
  | 'ORDER_CANCELLED'
  | 'ORDER_DELIVERED'
  | 'ORDER_NOT_FOUND';

export interface DelayClassification {
  reason: DelayReason;
  isDelayed: boolean;
  elapsedMinutes: number | null;
  explanation: string;
}

/** Deterministic delay classifier based purely on real timestamps, dispatch state, and ETA. */
export function classifyDelay(snapshot: TrackingSnapshot, nowMs = Date.now()): DelayClassification {
  const createdMs = new Date(snapshot.timestamps.createdAt).getTime();
  const minutesSince = (iso: string | null) =>
    iso ? Math.max(0, Math.round((nowMs - new Date(iso).getTime()) / 60_000)) : null;

  if (snapshot.status === 'DELIVERED') {
    return { reason: 'ORDER_DELIVERED', isDelayed: false, elapsedMinutes: minutesSince(snapshot.timestamps.createdAt), explanation: 'Your order has already been delivered.' };
  }
  if (snapshot.status === 'CANCELLED') {
    return { reason: 'ORDER_CANCELLED', isDelayed: false, elapsedMinutes: minutesSince(snapshot.timestamps.createdAt), explanation: 'This order was cancelled.' };
  }
  if (snapshot.status === 'PLACED') {
    const mins = Math.max(0, Math.round((nowMs - createdMs) / 60_000));
    return {
      reason: 'PAYMENT_PENDING',
      isDelayed: mins > 5,
      elapsedMinutes: mins,
      explanation: 'The order is waiting for payment verification before the restaurant can accept it.',
    };
  }
  if (snapshot.status === 'ACCEPTED') {
    const prepMins = minutesSince(snapshot.timestamps.acceptedAt) ?? 0;
    const delayed = prepMins > env.PREP_DELAY_THRESHOLD_MINUTES;
    return {
      reason: delayed ? 'RESTAURANT_PREPARATION_DELAY' : 'NONE',
      isDelayed: delayed,
      elapsedMinutes: prepMins,
      explanation: delayed
        ? `The restaurant has been preparing your order for ${prepMins} minute(s), which is longer than the usual ${env.PREP_DELAY_THRESHOLD_MINUTES} minutes.`
        : `The restaurant accepted your order and has been preparing it for ${prepMins} minute(s).`,
    };
  }
  if (snapshot.status === 'READY') {
    const waitMins = minutesSince(snapshot.timestamps.readyAt) ?? 0;
    if (!snapshot.rider) {
      if (snapshot.dispatchStatus === 'NO_RIDER_AVAILABLE') {
        return {
          reason: 'RIDER_AVAILABILITY_DELAY',
          isDelayed: true,
          elapsedMinutes: waitMins,
          explanation: `Your order is ready, but no available delivery rider is currently nearby (${waitMins} minute(s) waiting). We will keep trying automatically.`,
        };
      }
      if (snapshot.offers.expired > 0 || waitMins > env.DISPATCH_DELAY_THRESHOLD_MINUTES) {
        return {
          reason: snapshot.offers.expired > 0 ? 'RIDER_ACCEPTANCE_DELAY' : 'RIDER_AVAILABILITY_DELAY',
          isDelayed: true,
          elapsedMinutes: waitMins,
          explanation:
            snapshot.offers.expired > 0
              ? `Your order is ready and ${snapshot.offers.expired} rider offer(s) timed out. We are offering it to another nearby rider.`
              : `Your order is ready and has been waiting ${waitMins} minute(s) for a rider to accept.`,
        };
      }
      return {
        reason: 'NONE',
        isDelayed: false,
        elapsedMinutes: waitMins,
        explanation: 'Your order is ready and we are currently assigning the nearest available rider.',
      };
    }
    const delayed = waitMins > env.PREP_DELAY_THRESHOLD_MINUTES;
    return {
      reason: delayed ? 'DELIVERY_DELAY' : 'NONE',
      isDelayed: delayed,
      elapsedMinutes: waitMins,
      explanation: delayed
        ? `A rider is assigned and heading to pick up your order, but pickup has been delayed (${waitMins} minute(s) since ready).`
        : 'Your order is ready and your assigned rider is on the way to the restaurant for pickup.',
    };
  }

  // PICKED_UP
  const transitMins = minutesSince(snapshot.timestamps.pickedUpAt) ?? 0;
  const threshold = (snapshot.eta.etaMinutes ?? 0) + env.DELIVERY_DELAY_BUFFER_MINUTES;
  const delayed = snapshot.eta.etaMinutes !== null && transitMins > threshold;
  return {
    reason: delayed ? 'DELIVERY_DELAY' : 'NONE',
    isDelayed: delayed,
    elapsedMinutes: transitMins,
    explanation: delayed
      ? `Your order has been in transit for ${transitMins} minute(s), which is behind the expected schedule.`
      : `Your rider picked up your order ${transitMins} minute(s) ago and is heading toward you.`,
  };
}

function classifyQuestionIntent(question: string): 'where' | 'late' | 'eta' | 'general' {
  const q = question.toLowerCase();
  if (/where|location|track|status|rider/.test(q)) return 'where';
  if (/late|delay|slow|why|taking so long|wait/.test(q)) return 'late';
  if (/when|eta|arrive|time|how long|minutes/.test(q)) return 'eta';
  return 'general';
}

function formatLocationSentence(snapshot: TrackingSnapshot): string {
  if (!snapshot.rider) return 'No delivery rider has been assigned yet.';
  if (!snapshot.rider.location) {
    return `Rider ${snapshot.rider.name} is assigned, but live GPS location is currently unavailable.`;
  }
  const { lat, lng, updatedAt } = snapshot.rider.location;
  const ageSec = Math.max(0, Math.round((Date.now() - new Date(updatedAt).getTime()) / 1000));
  return `Rider ${snapshot.rider.name}'s last known location is (${lat.toFixed(5)}, ${lng.toFixed(5)}), updated ${ageSec}s ago.`;
}

function formatEtaSentence(snapshot: TrackingSnapshot): string {
  if (snapshot.status === 'DELIVERED') return 'Your order has already been delivered.';
  if (snapshot.status === 'CANCELLED') return 'Your order was cancelled, so there is no delivery ETA.';
  if (snapshot.eta.etaMinutes !== null && snapshot.eta.estimatedArrivalAt) {
    const distPart = snapshot.eta.distanceKm !== null ? ` (~${snapshot.eta.distanceKm} km away)` : '';
    return `Estimated arrival is in about ${snapshot.eta.etaMinutes} minute(s) (around ${snapshot.eta.estimatedArrivalAt})${distPart}.`;
  }
  if (snapshot.eta.basis === 'awaiting_payment') {
    return 'An ETA is not available yet because payment has not been verified.';
  }
  if (snapshot.eta.basis === 'awaiting_rider') {
    return 'An exact arrival ETA is not available yet because no rider has accepted the order.';
  }
  return 'An exact ETA is temporarily unavailable because live rider location is missing.';
}

/**
 * Grounded AI Customer Support service.
 * Executes real database tool functions and NEVER fabricates order status, rider location, or ETA.
 */
export async function askSupport(actor: Actor, input: { orderId?: string; question: string }) {
  const toolsUsed: string[] = [];

  // Tool 1: resolve order ID (either explicit or caller's most recent order for customers).
  let resolvedOrderId = input.orderId;
  if (!resolvedOrderId && actor.role === 'CUSTOMER') {
    toolsUsed.push('findLatestCustomerOrder');
    const [customer] = await db.select({ id: customers.id }).from(customers).where(eq(customers.userId, actor.userId));
    if (customer) {
      const [latest] = await db
        .select({ id: orders.id })
        .from(orders)
        .where(eq(orders.customerId, customer.id))
        .orderBy(desc(orders.createdAt))
        .limit(1);
      resolvedOrderId = latest?.id;
    }
  }

  if (!resolvedOrderId) {
    return {
      answer: 'I could not find an order to check. Please provide your order ID so I can look up live status and ETA.',
      order_id: null,
      status: null,
      delay_reason: 'ORDER_NOT_FOUND' as DelayReason,
      is_delayed: false,
      eta: null,
      rider_location: null,
      tools_used: toolsUsed,
      grounded: true,
    };
  }

  // Tool 2: authorize & fetch real order record + history + offer stats.
  toolsUsed.push('getOrderDetails', 'getOrderHistory', 'getOfferSummary');
  const orderAccess = await db.transaction(async (tx) => {
    const order = await findOrder(tx, resolvedOrderId);
    if (!order || !(await canAccess(tx, actor, order))) return null;
    const history = await getOrderHistory(tx, order.id);
    const offers = await getOfferSummary(tx, order.id);
    return { order, history, offers };
  });

  if (!orderAccess) {
    return {
      answer: 'I could not find an order matching that ID for your account, so I cannot provide status, rider location, or ETA.',
      order_id: resolvedOrderId,
      status: null,
      delay_reason: 'ORDER_NOT_FOUND' as DelayReason,
      is_delayed: false,
      eta: null,
      rider_location: null,
      tools_used: toolsUsed,
      grounded: true,
    };
  }

  // Tool 3: live tracking & ETA lookup.
  toolsUsed.push('getTrackingSnapshot');
  const snapshot = await getTrackingSnapshot(resolvedOrderId);
  if (!snapshot) {
    return {
      answer: 'Order tracking details are currently unavailable.',
      order_id: resolvedOrderId,
      status: orderAccess.order.status,
      delay_reason: 'ORDER_NOT_FOUND' as DelayReason,
      is_delayed: false,
      eta: null,
      rider_location: null,
      tools_used: toolsUsed,
      grounded: true,
    };
  }

  // Tool 4: delay classification.
  toolsUsed.push('classifyDelay');
  const delay = classifyDelay(snapshot);
  const intent = classifyQuestionIntent(input.question);

  const statusLine = `Your order (${snapshot.orderId}) from ${snapshot.restaurant.name ?? 'the restaurant'} is currently ${snapshot.status}.`;
  let answer: string;
  if (intent === 'where') {
    answer = `${statusLine} ${formatLocationSentence(snapshot)} ${formatEtaSentence(snapshot)}`;
  } else if (intent === 'late') {
    answer = `${statusLine} ${delay.explanation} ${formatEtaSentence(snapshot)}`;
  } else if (intent === 'eta') {
    answer = `${statusLine} ${formatEtaSentence(snapshot)} ${delay.isDelayed ? delay.explanation : ''}`.trim();
  } else {
    answer = `${statusLine} ${delay.explanation} ${formatLocationSentence(snapshot)} ${formatEtaSentence(snapshot)}`;
  }

  return {
    answer,
    order_id: snapshot.orderId,
    status: snapshot.status,
    dispatch_status: snapshot.dispatchStatus,
    delay_reason: delay.reason,
    is_delayed: delay.isDelayed,
    eta: snapshot.eta,
    rider_location: snapshot.rider?.location ?? null,
    rider_name: snapshot.rider?.name ?? null,
    offers: snapshot.offers,
    history_events: orderAccess.history.length,
    tools_used: toolsUsed,
    grounded: true,
  };
}
