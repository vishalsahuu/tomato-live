import { Redis } from 'ioredis';
import { env } from './env';
import { logger } from './logger';

export const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1 });
redis.on('error', (err) => logger.error({ err }, 'redis error'));

/** Dedicated subscriber connection for Redis Pub/Sub (cannot run regular commands while subscribed). */
export function createSubscriber(): Redis {
  const sub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  sub.on('error', (err) => logger.error({ err }, 'redis subscriber error'));
  return sub;
}

/** Connection options for BullMQ, which manages its own connections. */
export function queueConnection() {
  const url = new URL(env.REDIS_URL);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db: Number(url.pathname.slice(1) || 0),
    tls: url.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}
