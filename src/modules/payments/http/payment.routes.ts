import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Container } from '../../../container.js';
import { currentMerchant, merchantAuthentication } from '../../../infra/http/auth.js';
import { problemResponses } from '../../../infra/http/problem.js';
import { presentPayment, presentPaymentEvent, presentRefund } from './payment.presenter.js';
import {
  createPaymentBodySchema,
  createRefundBodySchema,
  idempotencyHeadersSchema,
  listPaymentsQuerySchema,
  paymentEventListSchema,
  paymentPageSchema,
  paymentParamsSchema,
  paymentSchema,
  refundListSchema,
  refundSchema,
} from './payment.schemas.js';

const security = [{ ApiKeyAuth: [] }];

export const paymentRoutes: FastifyPluginAsyncZod<{ container: Container }> = async (
  app,
  { container },
) => {
  app.addHook('preValidation', merchantAuthentication(container.merchants));

  app.post(
    '/payments',
    {
      schema: {
        tags: ['Payments'],
        operationId: 'createPayment',
        summary: 'Create a PIX or Boleto payment',
        description:
          'Registers the payment, submits it to Pagsmile and returns the payment instructions (PIX copy-and-paste code or Boleto line). ' +
          'Returns **201** when the provider answered (status `PROCESSING` or `FAILED`) and **202** when the provider outcome is still unknown (status `PENDING`, resolved automatically by reconciliation). ' +
          'Requests are idempotent through the `Idempotency-Key` header.',
        security,
        headers: idempotencyHeadersSchema,
        body: createPaymentBodySchema,
        response: {
          201: paymentSchema.describe('Payment created and processed by the provider'),
          202: paymentSchema.describe('Payment accepted, provider confirmation pending'),
          ...problemResponses(400, 401, 413, 415, 422, 429, 500),
        },
      },
    },
    async (request, reply) => {
      const merchant = currentMerchant(request);
      const { payment, replayed } = await container.payments.create(
        merchant.id,
        request.headers['idempotency-key'],
        request.body,
      );
      if (replayed) reply.header('Idempotent-Replayed', 'true');
      return reply
        .status(payment.status === 'PENDING' ? 202 : 201)
        .header('Location', `/v1/payments/${payment.id}`)
        .send(presentPayment(payment));
    },
  );

  app.get(
    '/payments',
    {
      schema: {
        tags: ['Payments'],
        operationId: 'listPayments',
        summary: 'List payments with filters and cursor pagination',
        description: 'Results are ordered from newest to oldest.',
        security,
        querystring: listPaymentsQuerySchema,
        response: { 200: paymentPageSchema, ...problemResponses(400, 401, 429, 500) },
      },
    },
    async (request) => {
      const merchant = currentMerchant(request);
      const { status, ...filters } = request.query;
      const page = await container.payments.list(merchant.id, { ...filters, statuses: status });
      return {
        data: page.data.map(presentPayment),
        pagination: {
          limit: request.query.limit,
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
        },
      };
    },
  );

  app.get(
    '/payments/:paymentId',
    {
      schema: {
        tags: ['Payments'],
        operationId: 'getPayment',
        summary: 'Retrieve a payment',
        security,
        params: paymentParamsSchema,
        response: { 200: paymentSchema, ...problemResponses(400, 401, 404, 429, 500) },
      },
    },
    async (request) => {
      const merchant = currentMerchant(request);
      return presentPayment(await container.payments.get(merchant.id, request.params.paymentId));
    },
  );

  app.post(
    '/payments/:paymentId/sync',
    {
      schema: {
        tags: ['Payments'],
        operationId: 'syncPayment',
        summary: 'Synchronize the payment status with Pagsmile',
        description:
          'Queries Pagsmile (`/trade/query`) and applies the returned status. Useful when webhooks cannot reach the API (e.g. local environment).',
        security,
        params: paymentParamsSchema,
        response: { 200: paymentSchema, ...problemResponses(400, 401, 404, 409, 429, 500, 502) },
      },
    },
    async (request) => {
      const merchant = currentMerchant(request);
      return presentPayment(await container.payments.sync(merchant.id, request.params.paymentId));
    },
  );

  app.get(
    '/payments/:paymentId/events',
    {
      schema: {
        tags: ['Payments'],
        operationId: 'listPaymentEvents',
        summary: 'Payment history (audit trail of status changes)',
        security,
        params: paymentParamsSchema,
        response: { 200: paymentEventListSchema, ...problemResponses(400, 401, 404, 429, 500) },
      },
    },
    async (request) => {
      const merchant = currentMerchant(request);
      const events = await container.payments.listEvents(merchant.id, request.params.paymentId);
      return { data: events.map(presentPaymentEvent) };
    },
  );

  app.post(
    '/payments/:paymentId/refunds',
    {
      schema: {
        tags: ['Refunds'],
        operationId: 'createRefund',
        summary: 'Refund a paid payment (full or partial)',
        description:
          'Only `PAID` or `PARTIALLY_REFUNDED` payments can be refunded and only one refund may be in progress at a time. The final result arrives through the Pagsmile notification.',
        security,
        headers: idempotencyHeadersSchema,
        params: paymentParamsSchema,
        body: createRefundBodySchema,
        response: {
          201: refundSchema.describe('Refund submitted to the provider'),
          ...problemResponses(400, 401, 404, 409, 422, 429, 500),
        },
      },
    },
    async (request, reply) => {
      const merchant = currentMerchant(request);
      const { refund, replayed } = await container.refunds.create(
        merchant.id,
        request.params.paymentId,
        request.headers['idempotency-key'],
        request.body,
      );
      if (replayed) reply.header('Idempotent-Replayed', 'true');
      return reply.status(201).send(presentRefund(refund));
    },
  );

  app.get(
    '/payments/:paymentId/refunds',
    {
      schema: {
        tags: ['Refunds'],
        operationId: 'listRefunds',
        summary: 'List refunds of a payment',
        security,
        params: paymentParamsSchema,
        response: { 200: refundListSchema, ...problemResponses(400, 401, 404, 429, 500) },
      },
    },
    async (request) => {
      const merchant = currentMerchant(request);
      const refunds = await container.refunds.list(merchant.id, request.params.paymentId);
      return { data: refunds.map(presentRefund) };
    },
  );
};
