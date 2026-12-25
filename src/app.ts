import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './config/env';
import { logger } from './config/logger';
import { health, paymentWebhook } from './controllers';
import { docsRouter } from './docs/router';
import { errorHandler, notFound } from './middleware/http';
import { apiRouter } from './routes';

export function createApp(options = { evalHook: env.EVAL_HOOK_ENABLED }) {
  const app = express();
  app.disable('x-powered-by');
  if (env.TRUST_PROXY !== false) app.set('trust proxy', env.TRUST_PROXY);
  app.use(pinoHttp({ logger }));
  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGIN ? env.CORS_ORIGIN.split(',') : false }));
  app.get('/', (req, res) => {
    if (req.accepts('html')) {
      res.redirect(302, '/docs');
      return;
    }
    res.json({ service: 'Tomato Live API', status: 'ok', docs: '/docs', health: '/health', dispatchStatus: '/api/dispatch/status' });
  });
  app.get('/health', health);
  app.use('/docs', docsRouter());
  // Must precede express.json: the HMAC covers the exact bytes received.
  app.post('/api/payments/webhook', express.raw({ type: () => true, limit: '100kb' }), paymentWebhook);
  app.use(express.json({ limit: '100kb' }));
  app.use('/api', apiRouter(options));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
