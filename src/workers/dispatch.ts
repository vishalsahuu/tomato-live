import { Worker } from 'bullmq';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { queueConnection } from '../config/redis';
import {
  DISPATCH_QUEUE_NAME,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from '../queues/dispatch';
import { dispatchOrder, expireOfferAndRedispatch } from '../services/dispatch';

/** Starts the BullMQ asynchronous dispatch worker (handles order dispatch & 30s offer timeouts). */
export async function startDispatchWorker(concurrency = env.DISPATCH_CONCURRENCY) {
  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.name === 'dispatch-order') {
        const { orderId } = job.data as DispatchJobData;
        return dispatchOrder(orderId);
      }
      if (job.name === 'offer-timeout') {
        const { orderId, offerId } = job.data as OfferTimeoutJobData;
        return expireOfferAndRedispatch(orderId, offerId);
      }
      logger.warn({ jobName: job.name, jobId: job.id }, 'unknown dispatch job name');
      return null;
    },
    {
      connection: queueConnection(),
      concurrency,
    },
  );

  worker.on('error', (err) => logger.error({ err }, 'dispatch worker error'));
  worker.on('failed', (job, err) =>
    logger.error({ err, jobId: job?.id, jobName: job?.name, attemptsMade: job?.attemptsMade }, 'dispatch job failed'),
  );

  await worker.waitUntilReady();

  return async () => {
    await worker.close();
  };
}
