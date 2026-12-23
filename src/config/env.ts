import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'silent']).default('info'),
  DATABASE_URL: z.string().url(),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(200).default(20),
  REDIS_URL: z.string().url(),
  // Required. Generate with: openssl rand -hex 32
  JWT_SECRET: z.string().min(32)
    .refine((v) => !v.startsWith('replace_with'), 'replace the example JWT_SECRET with a random one'),
  JWT_EXPIRES_IN: z.string().regex(/^\d+[smhd]$/).default('1h'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(16),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  EVAL_HOOK_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  CORS_ORIGIN: z.string().optional(),
  TRUST_PROXY: z.string().default('false').transform((v) => {
    if (v === 'true') return true;
    if (v === 'false' || v === '') return false;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : false;
  }),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  API_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20000),
  // Dispatch & location tuning
  OFFER_TIMEOUT_MS: z.coerce.number().int().min(500).max(300_000).default(30_000),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().max(200).default(15),
  DISPATCH_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
  OFFLINE_SWEEP_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  // ETA & delay classification tuning
  AVG_DELIVERY_SPEED_KMH: z.coerce.number().positive().max(120).default(25),
  PREP_BUFFER_MINUTES: z.coerce.number().min(0).max(120).default(10),
  PREP_DELAY_THRESHOLD_MINUTES: z.coerce.number().positive().max(180).default(15),
  DISPATCH_DELAY_THRESHOLD_MINUTES: z.coerce.number().positive().max(60).default(3),
  DELIVERY_DELAY_BUFFER_MINUTES: z.coerce.number().positive().max(120).default(10),
  SSE_HEARTBEAT_MS: z.coerce.number().int().min(1000).max(60_000).default(15_000),
});

export type Env = z.infer<typeof schema>;
export const env: Env = schema.parse(process.env);
