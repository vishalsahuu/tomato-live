import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { env } from '../config/env';
import * as c from '../controllers';
import { authenticate, requireRole } from '../middleware/auth';

export function apiRouter(options: { evalHook: boolean }): Router {
  const router = Router();
  const authLimit = rateLimit({
    windowMs: 60_000,
    limit: env.RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
  });
  const apiLimit = rateLimit({
    windowMs: 60_000,
    limit: env.API_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
  });

  router.post('/auth/register/customer', authLimit, c.registerCustomer);
  router.post('/auth/register/restaurant', authLimit, c.registerRestaurant);
  router.post('/auth/register/rider', authLimit, c.registerRider);
  router.post('/auth/login', authLimit, c.login);

  router.post('/orders', apiLimit, authenticate, requireRole('CUSTOMER'), c.createOrder);
  router.post('/orders/:id/status', apiLimit, authenticate, c.updateStatus);
  router.get('/orders/:id', apiLimit, authenticate, c.getOrder);
  router.get('/orders/:id/track', apiLimit, authenticate, c.trackOrder);

  router.post('/riders/:id/location', apiLimit, authenticate, requireRole('RIDER', 'ADMIN'), c.updateRiderLocation);
  router.get('/riders/:id/offers', apiLimit, authenticate, requireRole('RIDER', 'ADMIN'), c.getRiderOffers);
  router.post('/riders/:id/offers/:offerId/accept', apiLimit, authenticate, requireRole('RIDER', 'ADMIN'), c.acceptRiderOffer);
  router.post('/riders/:id/offers/:offerId/reject', apiLimit, authenticate, requireRole('RIDER', 'ADMIN'), c.rejectRiderOffer);

  router.post('/support/ask', apiLimit, authenticate, c.askSupport);
  router.get('/dispatch/status', apiLimit, c.dispatchStatus);

  const evalLimit = rateLimit({
    windowMs: 60_000,
    limit: Math.max(30, env.RATE_LIMIT_MAX),
    standardHeaders: true,
    legacyHeaders: false,
  });

  if (options.evalHook) router.post('/eval/actors', evalLimit, c.evalHook);
  return router;
}
