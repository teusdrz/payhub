import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Container } from '../../container.js';
import { AppError } from '../../shared/errors.js';
import { problemResponses } from '../../infra/http/problem.js';
import { pagsmileNotificationSchema } from './pagsmile-webhook.service.js';

const notificationDocSchema = pagsmileNotificationSchema.meta({
  id: 'PagsmileNotification',
  example: {
    trade_no: '2022022201111100011',
    out_trade_no: '0193a7c25d1e7c3a9b1f2e4d6f8a0b1c',
    app_id: '1234567890',
    trade_status: 'SUCCESS',
    amount: '49.90',
    method: 'PIX',
    currency: 'BRL',
    timestamp: '1764784800',
  },
});

export const webhookRoutes: FastifyPluginAsyncZod<{ container: Container }> = async (
  app,
  { container },
) => {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    const raw = body as Buffer;
    request.rawBody = raw;
    try {
      done(null, JSON.parse(raw.toString('utf8')));
    } catch {
      done(AppError.badRequest('MALFORMED_JSON', 'Body is not valid JSON'), undefined);
    }
  });

  app.post(
    '/webhooks/pagsmile',
    {
      config: { rateLimit: false },
      schema: {
        tags: ['Webhooks'],
        operationId: 'receivePagsmileNotification',
        summary: 'Receive Pagsmile payment notifications',
        description:
          'Called by Pagsmile. The `Pagsmile-Signature` header (`t=<unix>,v2=<hmac-sha256 hex of raw body>`) is verified before any processing, ' +
          'old timestamps are rejected to prevent replays and duplicate deliveries are acknowledged without side effects.',
        headers: z.looseObject({
          'pagsmile-signature': z
            .string()
            .optional()
            .meta({ example: 't=1764784800,v2=5f0c...e9a1' }),
        }),
        body: notificationDocSchema,
        response: {
          200: z
            .object({ result: z.literal('success') })
            .describe('Notification acknowledged (processed, duplicate or ignored)'),
          ...problemResponses(400, 401, 500),
        },
      },
      preValidation: async (request) => {
        const signature: unknown = request.headers['pagsmile-signature'];
        container.webhooks.verifySignature(
          request.rawBody ?? Buffer.alloc(0),
          typeof signature === 'string' ? signature : undefined,
        );
      },
    },
    async (request) => {
      const outcome = await container.webhooks.process(
        request.body,
        request.rawBody ?? Buffer.alloc(0),
      );
      request.log.info({ outcome, gatewayReference: request.body.out_trade_no }, 'Webhook handled');
      return { result: 'success' as const };
    },
  );
};
