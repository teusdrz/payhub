import { PGlite } from '@electric-sql/pglite';
import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.js';
import { loadConfig, type AppConfig } from '../../src/config/config.js';
import { createContainer, type Container } from '../../src/container.js';
import { MIGRATIONS_FOLDER } from '../../src/infra/database/migrate.js';
import * as schema from '../../src/infra/database/schema.js';
import type { Database } from '../../src/infra/database/types.js';
import { PagsmileGateway } from '../../src/integrations/pagsmile/pagsmile-gateway.js';
import { PagsmileHttpClient } from '../../src/integrations/pagsmile/pagsmile-http-client.js';
import { signPagsmilePayload } from '../../src/integrations/pagsmile/pagsmile-signature.js';
import type { Clock } from '../../src/shared/clock.js';
import { createLogger } from '../../src/shared/logger.js';
import { FakePagsmile } from './fake-pagsmile.js';

export const APP_ID = 'test-app-id';
export const SECURITY_KEY = 'test-security-key';
export const ADMIN_TOKEN = 'test-admin-token-0123456789abcdefghijklmnop';

export class TestClock implements Clock {
  private offsetMs = 0;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  advance(ms: number): void {
    this.offsetMs += ms;
  }
  reset(): void {
    this.offsetMs = 0;
  }
}

export interface TestContext {
  app: FastifyInstance;
  db: Database;
  container: Container;
  config: AppConfig;
  fake: FakePagsmile;
  clock: TestClock;
  rows<T>(query: SQL): Promise<T[]>;
  reset(): Promise<void>;
  close(): Promise<void>;
  createMerchant(name?: string): Promise<{ id: string; apiKey: string }>;
  createPayment(
    apiKey: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<LightMyRequestResponse>;
  sendWebhook(
    payload: Record<string, unknown>,
    options?: { secret?: string; timestamp?: number; signature?: string | null },
  ): Promise<LightMyRequestResponse>;
}

export const pixPayment = (overrides: Record<string, unknown> = {}) => ({
  method: 'PIX',
  amount: 4990,
  description: 'Pedido #1001',
  externalReference: 'order-1001',
  customer: { name: 'Maria Silva', email: 'maria@example.com', document: '529.982.247-25' },
  ...overrides,
});

export const boletoPayment = (overrides: Record<string, unknown> = {}) => ({
  method: 'BOLETO',
  amount: 15000,
  description: 'Assinatura anual',
  customer: { name: 'Maria Silva', email: 'maria@example.com', document: '11.222.333/0001-81' },
  billingAddress: { zipCode: '01310-100' },
  ...overrides,
});

let sequence = 0;
export const uniqueKey = (prefix = 'key') => `${prefix}-${Date.now()}-${++sequence}`;

export async function createTestContext(env: Record<string, string> = {}): Promise<TestContext> {
  const pglite = new PGlite();
  const db = drizzle(pglite, { schema }) as unknown as Database;
  await migrate(drizzle(pglite), { migrationsFolder: MIGRATIONS_FOLDER });

  const fake = await new FakePagsmile(APP_ID, SECURITY_KEY).start();
  const config = loadConfig({
    NODE_ENV: 'test',
    PUBLIC_BASE_URL: 'https://api.payhub.test',
    DATABASE_URL: 'pglite://memory',
    ADMIN_TOKEN,
    PAGSMILE_BASE_URL: fake.baseUrl,
    PAGSMILE_APP_ID: APP_ID,
    PAGSMILE_SECURITY_KEY: SECURITY_KEY,
    PAGSMILE_TIMEOUT_MS: '250',
    PAGSMILE_MAX_RETRIES: '2',
    RATE_LIMIT_MAX: '10000',
    ...env,
  });
  const logger = createLogger({ level: 'silent' });
  const clock = new TestClock();
  const gateway = new PagsmileGateway(
    new PagsmileHttpClient({
      baseUrl: config.pagsmile.baseUrl,
      appId: config.pagsmile.appId,
      securityKey: config.pagsmile.securityKey,
      timeoutMs: config.pagsmile.timeoutMs,
      maxRetries: config.pagsmile.maxRetries,
      timezone: config.pagsmile.timezone,
      logger,
      clock,
      sleep: () => Promise.resolve(),
    }),
    config.pagsmile.notifyUrl,
  );
  const container = createContainer({ config, db, gateway, logger, clock });
  const app = await buildApp({
    config,
    container,
    logger,
    ping: async () => {
      await db.execute(sql`SELECT 1`);
    },
  });
  await app.ready();

  const context: TestContext = {
    app,
    db,
    container,
    config,
    fake,
    clock,
    async rows<T>(query: SQL) {
      const result: unknown = await db.execute(query);
      return (result as { rows: T[] }).rows;
    },
    async reset() {
      fake.reset();
      clock.reset();
      await db.execute(
        sql`TRUNCATE webhook_events, payment_events, refunds, payments, merchants CASCADE`,
      );
    },
    async close() {
      await app.close();
      await fake.stop();
      await pglite.close();
    },
    async createMerchant(name = 'Loja Teste') {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/admin/merchants',
        headers: { 'x-admin-token': ADMIN_TOKEN },
        payload: { name },
      });
      const body = response.json<{ id: string; apiKey: string }>();
      return { id: body.id, apiKey: body.apiKey };
    },
    createPayment(apiKey, body = pixPayment(), idempotencyKey = uniqueKey('pay')) {
      return app.inject({
        method: 'POST',
        url: '/v1/payments',
        headers: { 'x-api-key': apiKey, 'idempotency-key': idempotencyKey },
        payload: body,
      });
    },
    sendWebhook(payload, options = {}) {
      const raw = JSON.stringify({ app_id: APP_ID, currency: 'BRL', method: 'PIX', ...payload });
      const timestamp = options.timestamp ?? Math.floor(clock.now().getTime() / 1000);
      const signature =
        options.signature === undefined
          ? signPagsmilePayload(raw, options.secret ?? SECURITY_KEY, timestamp)
          : options.signature;
      return app.inject({
        method: 'POST',
        url: '/v1/webhooks/pagsmile',
        headers: {
          'content-type': 'application/json',
          ...(signature ? { 'pagsmile-signature': signature } : {}),
        },
        payload: raw,
      });
    },
  };

  return context;
}
