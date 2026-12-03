import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PUBLIC_BASE_URL: z.url(),
  TRUST_PROXY: z.stringbool().default(false),

  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),

  ADMIN_TOKEN: z.string().min(32, 'ADMIN_TOKEN must have at least 32 characters'),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),

  PAGSMILE_BASE_URL: z.url().default('https://gateway-test.pagsmile.com'),
  PAGSMILE_APP_ID: z.string().min(1),
  PAGSMILE_SECURITY_KEY: z.string().min(1),
  PAGSMILE_WEBHOOK_SECRET: z.string().min(1).optional(),
  PAGSMILE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  PAGSMILE_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  PAGSMILE_TIMEZONE: z.string().default('America/Sao_Paulo'),
  PAGSMILE_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  RECONCILER_ENABLED: z.stringbool().default(true),
  RECONCILER_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  RECONCILER_BATCH_SIZE: z.coerce.number().int().positive().max(500).default(25),
  RECONCILER_FIRST_CHECK_SECONDS: z.coerce.number().int().positive().default(60),
  RECONCILER_MAX_BACKOFF_SECONDS: z.coerce.number().int().positive().default(1800),
  RECONCILER_ABANDON_PENDING_AFTER_MINUTES: z.coerce.number().int().positive().default(30),
  RECONCILER_MAX_PAYMENT_AGE_HOURS: z.coerce.number().int().positive().default(96),
});

export type AppConfig = ReturnType<typeof toConfig>;

function toConfig(env: z.infer<typeof envSchema>) {
  const publicBaseUrl = env.PUBLIC_BASE_URL.replace(/\/+$/, '');

  return {
    env: env.NODE_ENV,
    isProduction: env.NODE_ENV === 'production',
    server: { host: env.HOST, port: env.PORT, trustProxy: env.TRUST_PROXY },
    logLevel: env.LOG_LEVEL,
    publicBaseUrl,
    database: { url: env.DATABASE_URL, poolMax: env.DATABASE_POOL_MAX },
    security: {
      adminToken: env.ADMIN_TOKEN,
      rateLimit: { max: env.RATE_LIMIT_MAX, windowMs: env.RATE_LIMIT_WINDOW_MS },
    },
    pagsmile: {
      baseUrl: env.PAGSMILE_BASE_URL.replace(/\/+$/, ''),
      appId: env.PAGSMILE_APP_ID,
      securityKey: env.PAGSMILE_SECURITY_KEY,
      webhookSecret: env.PAGSMILE_WEBHOOK_SECRET ?? env.PAGSMILE_SECURITY_KEY,
      timeoutMs: env.PAGSMILE_TIMEOUT_MS,
      maxRetries: env.PAGSMILE_MAX_RETRIES,
      timezone: env.PAGSMILE_TIMEZONE,
      webhookToleranceSeconds: env.PAGSMILE_WEBHOOK_TOLERANCE_SECONDS,
      notifyUrl: `${publicBaseUrl}/v1/webhooks/pagsmile`,
    },
    reconciler: {
      enabled: env.RECONCILER_ENABLED,
      intervalMs: env.RECONCILER_INTERVAL_MS,
      batchSize: env.RECONCILER_BATCH_SIZE,
      firstCheckSeconds: env.RECONCILER_FIRST_CHECK_SECONDS,
      maxBackoffSeconds: env.RECONCILER_MAX_BACKOFF_SECONDS,
      abandonPendingAfterMinutes: env.RECONCILER_ABANDON_PENDING_AFTER_MINUTES,
      maxPaymentAgeHours: env.RECONCILER_MAX_PAYMENT_AGE_HOURS,
    },
  };
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const defined = Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== undefined && value.trim() !== ''),
  );
  const parsed = envSchema.safeParse(defined);
  if (!parsed.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`);
  }
  return toConfig(parsed.data);
}
