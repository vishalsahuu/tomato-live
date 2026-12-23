import { Queue, Worker } from 'bullmq';
import { lt } from 'drizzle-orm';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { queueConnection } from '../config/redis';
import { db } from '../db/client';
import { idempotencyRecords } from '../db/schema';
import { sweepDispatchRecovery } from '../services/dispatch';
import { sweepOfflineRiders } from '../services/locations';

const NAME = 'maintenance';

/**
 * Periodic background maintenance:
 * - Hourly cleanup of idempotency keys older than 24h
 * - Frequent offline rider sweep (60s inactivity threshold) and dispatch recovery
 */
export async function startMaintenance() {
  const queue = new Queue(NAME, { connection: queueConnection() });
  const worker = new Worker(
    NAME,
    async (job) => {
      if (job.name === 'purge') {
        await db.delete(idempotencyRecords).where(lt(idempotencyRecords.createdAt, new Date(Date.now() - 86_400_000)));
        return;
      }
      if (job.name === 'sweep-presence-and-dispatch') {
        const offlineCount = await sweepOfflineRiders();
        const recovery = await sweepDispatchRecovery();
        return { offlineCount, ...recovery };
      }
    },
    { connection: queueConnection() },
  );

  queue.on('error', (err) => logger.error({ err }, 'maintenance queue error'));
  worker.on('error', (err) => logger.error({ err }, 'maintenance worker error'));
  worker.on('failed', (_job, err) => logger.error({ err }, 'maintenance job failed'));

  await queue.upsertJobScheduler('purge-idempotency', { every: 3_600_000 }, {
    name: 'purge', opts: { removeOnComplete: 10, removeOnFail: 50 },
  });
  await queue.upsertJobScheduler('sweep-presence-and-dispatch', { every: env.OFFLINE_SWEEP_MS }, {
    name: 'sweep-presence-and-dispatch', opts: { removeOnComplete: 10, removeOnFail: 50 },
  });

  await worker.waitUntilReady();

  return async () => {
    await worker.close();
    await queue.close();
  };
}
