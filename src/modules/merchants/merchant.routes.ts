import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Container } from '../../container.js';
import { adminAuthentication } from '../../infra/http/auth.js';
import { problemResponses } from '../../infra/http/problem.js';
import type { IssuedCredentials } from './merchant.service.js';

const credentialsSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    apiKey: z.string().meta({ description: 'Shown only once. Store it securely.' }),
    apiKeyPrefix: z.string(),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .meta({
    id: 'MerchantCredentials',
    example: {
      id: '0193a7b0-0000-7c3a-9b1f-2e4d6f8a0b1c',
      name: 'Loja Demo',
      apiKey: 'phk_2Yt0Q9lVt7mJm8m3o1lVq0kGQ0rYQ9yZx7c2v1b0n3m',
      apiKeyPrefix: 'phk_2Yt0Q9lV',
      createdAt: '2026-12-03T18:00:00.000Z',
    },
  });

function present({ merchant, apiKey }: IssuedCredentials) {
  return {
    id: merchant.id,
    name: merchant.name,
    apiKey,
    apiKeyPrefix: merchant.apiKeyPrefix,
    createdAt: merchant.createdAt.toISOString(),
  };
}

const security = [{ AdminTokenAuth: [] }];

export const merchantRoutes: FastifyPluginAsyncZod<{
  container: Container;
  adminToken: string;
}> = async (app, { container, adminToken }) => {
  app.addHook('preValidation', adminAuthentication(adminToken));

  app.post(
    '/merchants',
    {
      schema: {
        tags: ['Admin'],
        operationId: 'createMerchant',
        summary: 'Create a merchant and issue its API key',
        security,
        body: z.strictObject({
          name: z.string().trim().min(2).max(120).meta({ example: 'Loja Demo' }),
        }),
        response: { 201: credentialsSchema, ...problemResponses(400, 401, 429, 500) },
      },
    },
    async (request, reply) => {
      const credentials = await container.merchants.create(request.body.name);
      return reply.status(201).send(present(credentials));
    },
  );

  app.post(
    '/merchants/:merchantId/api-key',
    {
      schema: {
        tags: ['Admin'],
        operationId: 'rotateMerchantApiKey',
        summary: 'Rotate a merchant API key (the previous key stops working immediately)',
        security,
        params: z.object({ merchantId: z.uuid() }),
        response: { 200: credentialsSchema, ...problemResponses(400, 401, 404, 429, 500) },
      },
    },
    async (request) => present(await container.merchants.rotateApiKey(request.params.merchantId)),
  );
};
