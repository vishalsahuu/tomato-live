import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { redis } from './config/redis';
import { pool } from './db/client';
import { closeDispatchQueue } from './queues/dispatch';
import { closeTrackingSubscriber } from './services/tracking';
import { startDispatchWorker } from './workers/dispatch';
import { startMaintenance } from './workers/maintenance';

async function main() {
  await pool.query('SELECT 1');
  await redis.ping();
  const stopDispatch = await startDispatchWorker();
  const stopMaintenance = await startMaintenance();
  const server = createApp().listen(env.PORT, () => logger.info({ port: env.PORT }, 'listening'));
  if (env.EVAL_HOOK_ENABLED) logger.warn('evaluation hook ENABLED: do not expose publicly');

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'shutting down');
    setTimeout(() => process.exit(1), 10_000).unref();
    server.close(() => {
      void (async () => {
        await stopDispatch();
        await stopMaintenance();
        await closeDispatchQueue();
        await closeTrackingSubscriber();
        await redis.quit();
        await pool.end();
        process.exit(0);
      })().catch((err) => {
        logger.error({ err }, 'shutdown failed');
        process.exit(1);
      });
    });
    server.closeIdleConnections();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'startup failed');
  process.exit(1);
});
