import { sql } from 'drizzle-orm';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { redis } from '../config/redis';
import { db } from '../db/client';
import { actorOf } from '../middleware/auth';
import { handle, parse } from '../middleware/http';
import { insertCustomer, insertRestaurant, insertRider } from '../repositories/users';
import * as auth from '../services/auth';
import * as dispatchService from '../services/dispatch';
import { createActors } from '../services/eval';
import * as locationService from '../services/locations';
import * as orderService from '../services/orders';
import { processWebhook } from '../services/payments';
import * as supportService from '../services/support';
import { getSurgeSnapshot } from '../services/surge';
import { getAuthorizedTrackingSnapshot, subscribeOrderChannel } from '../services/tracking';
import * as s from '../validators/schemas';

export const registerCustomer = handle(async (req, res) => {
  const input = parse(s.registerCustomer, req.body);
  res.status(201).json(await auth.register(input, 'CUSTOMER', (tx, u) => insertCustomer(tx, u, input.name)));
});
export const registerRestaurant = handle(async (req, res) => {
  const input = parse(s.registerRestaurant, req.body);
  res.status(201).json(await auth.register(input, 'RESTAURANT', (tx, u) => insertRestaurant(tx, u, input.name, input.location)));
});
export const registerRider = handle(async (req, res) => {
  const input = parse(s.registerRider, req.body);
  res.status(201).json(await auth.register(input, 'RIDER', (tx, u) => insertRider(tx, u, input.name, input.capacity)));
});
export const login = handle(async (req, res) => {
  const input = parse(s.login, req.body);
  res.json(await auth.loginUser(input.email, input.password));
});

export const createOrder = handle(async (req, res) => {
  const key = parse(s.idempotencyKey, req.get('Idempotency-Key'));
  const result = await orderService.createOrder(actorOf(req), parse(s.createOrder, req.body), key);
  if (result.replayed) res.set('Idempotent-Replayed', 'true');
  res.status(201).json(result.order);
});
export const getOrder = handle(async (req, res) => {
  res.json(await orderService.getOrder(actorOf(req), parse(s.idParams, req.params).id));
});
export const updateStatus = handle(async (req, res) => {
  const { id } = parse(s.idParams, req.params);
  res.json(await orderService.changeStatus(actorOf(req), id, parse(s.updateStatus, req.body).status));
});

export const updateRiderLocation = handle(async (req, res) => {
  const { id } = parse(s.idParams, req.params);
  const input = parse(s.riderLocation, req.body);
  res.json(await locationService.updateRiderLocation(actorOf(req), id, input));
});
export const getRiderOffers = handle(async (req, res) => {
  const { id } = parse(s.idParams, req.params);
  res.json(await dispatchService.listRiderOffers(actorOf(req), id));
});
export const acceptRiderOffer = handle(async (req, res) => {
  const { id, offerId } = parse(s.offerParams, req.params);
  res.json(await dispatchService.acceptOffer(actorOf(req), id, offerId));
});
export const rejectRiderOffer = handle(async (req, res) => {
  const { id, offerId } = parse(s.offerParams, req.params);
  res.json(await dispatchService.rejectOffer(actorOf(req), id, offerId));
});

export const trackOrder = handle(async (req, res) => {
  const { id } = parse(s.idParams, req.params);
  const lastEventId = req.get('Last-Event-ID');
  const snapshot = await getAuthorizedTrackingSnapshot(actorOf(req), id);

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const send = (eventId: string, event: string, data: unknown) => {
    if (res.writableEnded) return;
    res.write(`id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // Send immediate full snapshot (also recovers state seamlessly on SSE reconnect).
  send(`${Date.now()}-0`, 'snapshot', {
    ...snapshot,
    reconnectedFrom: lastEventId ?? null,
  });

  if (snapshot.status === 'DELIVERED' || snapshot.status === 'CANCELLED') {
    res.end();
    return;
  }

  let closed = false;
  let unsubscribe: (() => Promise<void>) | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    if (unsubscribe) {
      const fn = unsubscribe;
      unsubscribe = null;
      fn().catch(() => undefined);
    }
    if (!res.writableEnded) res.end();
  };

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, env.SSE_HEARTBEAT_MS);
  heartbeat.unref();

  const onMessage = (raw: string) => {
    if (closed) return;
    try {
      const msg = JSON.parse(raw) as { id: string; event: string; timestamp: string; data: Record<string, unknown> };
      send(msg.id, msg.event, { ...msg.data, timestamp: msg.timestamp });
      if (msg.event === 'order.status' && (msg.data.status === 'DELIVERED' || msg.data.status === 'CANCELLED')) {
        cleanup();
      }
    } catch (err) {
      logger.warn({ err, orderId: id }, 'malformed tracking pubsub message');
    }
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('close', cleanup);
  try {
    const unsub = await subscribeOrderChannel(id, onMessage);
    if (closed) {
      await unsub();
    } else {
      unsubscribe = unsub;
    }
  } catch (err) {
    // Headers are already flushed — never pass into JSON errorHandler.
    logger.error({ err, orderId: id }, 'failed to subscribe tracking stream');
    cleanup();
  }
});

export const askSupport = handle(async (req, res) => {
  const input = parse(s.supportAsk, req.body);
  res.json(await supportService.askSupport(actorOf(req), input));
});

export const dispatchStatus = handle(async (_req, res) => {
  res.json(await getSurgeSnapshot(true));
});

export const paymentWebhook = handle(async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  res.json(await processWebhook(req.get('X-Signature'), raw));
});

export const evalHook = handle(async (req, res) => {
  res.status(201).json(await createActors(parse(s.evalActors, req.body)));
});

export const health = handle(async (_req, res) => {
  const withTimeout = (p: Promise<unknown>) =>
    Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000).unref())]);
  const [pg, rd] = await Promise.allSettled([withTimeout(db.execute(sql`SELECT 1`)), withTimeout(redis.ping())]);
  const up = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? 'up' : 'down');
  const ok = pg.status === 'fulfilled' && rd.status === 'fulfilled';
  res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', postgres: up(pg), redis: up(rd) });
});
