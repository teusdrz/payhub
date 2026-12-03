import { randomUUID } from 'node:crypto';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { AppConfig } from './config/config.js';
import type { Container } from './container.js';
import { registerErrorHandling } from './infra/http/error-handler.js';
import { registerSwagger } from './infra/http/swagger.js';
import { healthRoutes } from './modules/health/health.routes.js';
import { merchantRoutes } from './modules/merchants/merchant.routes.js';
import { paymentRoutes } from './modules/payments/http/payment.routes.js';
import { webhookRoutes } from './modules/webhooks/webhook.routes.js';
import { sha256Hex } from './shared/crypto.js';
import type { Logger } from './shared/logger.js';

export interface AppDependencies {
  config: AppConfig;
  container: Container;
  logger: Logger;
  ping: () => Promise<void>;
  version?: string;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const { config, container } = deps;
  const loggerInstance: FastifyBaseLogger = deps.logger;

  const app = Fastify({
    loggerInstance,
    trustProxy: config.server.trustProxy,
    bodyLimit: 64 * 1024,
    requestIdHeader: false,
    genReqId: (request) => {
      const incoming = request.headers['x-request-id'];
      return typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming)
        ? incoming
        : randomUUID();
    },
    routerOptions: { ignoreTrailingSlash: true },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('merchant', null);
  app.decorateRequest('rawBody', null);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Request-Id', request.id);
  });

  registerErrorHandling(app);

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
      },
    },
  });

  await app.register(rateLimit, {
    global: true,
    max: config.security.rateLimit.max,
    timeWindow: config.security.rateLimit.windowMs,
    keyGenerator: (request) => {
      const apiKey = request.headers['x-api-key'];
      return typeof apiKey === 'string'
        ? `key:${sha256Hex(apiKey).slice(0, 32)}`
        : `ip:${request.ip}`;
    },
  });

  await registerSwagger(app, deps.version ?? '1.0.0');

  await app.register(healthRoutes, { ping: deps.ping });
  await app.register(merchantRoutes, {
    prefix: '/v1/admin',
    container,
    adminToken: config.security.adminToken,
  });
  await app.register(paymentRoutes, { prefix: '/v1', container });
  await app.register(webhookRoutes, { prefix: '/v1', container });

  return app;
}
