import { Queue } from 'bullmq';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { queueConnection } from '../config/redis';

export const DISPATCH_QUEUE_NAME = 'dispatch';

export type DispatchJobData = { orderId: string };
export type OfferTimeoutJobData = { orderId: string; offerId: string };

let queue: Queue | null = null;

export function getDispatchQueue(): Queue {
  if (!queue) {
    queue = new Queue(DISPATCH_QUEUE_NAME, {
      connection: queueConnection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 500 },
        removeOnComplete: 500,
        removeOnFail: 200,
      },
    });
    queue.on('error', (err) => logger.error({ err }, 'dispatch queue error'));
  }
  return queue;
}

/**
 * Enqueues an asynchronous dispatch job for a READY order.
 * Uses deterministic jobId per round so duplicate enqueues are safely deduplicated by BullMQ.
 */
export async function enqueueDispatch(orderId: string, roundKey = 'initial'): Promise<void> {
  const q = getDispatchQueue();
  await q.add('dispatch-order', { orderId } satisfies DispatchJobData, {
    jobId: `dispatch-${orderId}-${roundKey}`,
  });
}

/** Schedules an offer expiration job delayed by OFFER_TIMEOUT_MS (default 30s). */
export async function enqueueOfferTimeout(
  orderId: string,
  offerId: string,
  delayMs = env.OFFER_TIMEOUT_MS,
): Promise<void> {
  const q = getDispatchQueue();
  await q.add('offer-timeout', { orderId, offerId } satisfies OfferTimeoutJobData, {
    jobId: `timeout-${offerId}`,
    delay: delayMs,
  });
}

/** Best-effort removal of a pending offer-timeout job once the offer is resolved. */
export async function cancelOfferTimeout(offerId: string): Promise<void> {
  try {
    const job = await getDispatchQueue().getJob(`timeout-${offerId}`);
    if (job) await job.remove();
  } catch (err) {
    // Non-fatal: the timeout handler re-checks DB state and ignores non-PENDING offers.
    logger.debug({ err, offerId }, 'could not remove offer-timeout job');
  }
}

export async function closeDispatchQueue(): Promise<void> {
  if (queue) {
    const q = queue;
    queue = null;
    await q.close();
  }
}
