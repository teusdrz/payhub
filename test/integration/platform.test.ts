import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../support/context.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext({ RATE_LIMIT_MAX: '5' });
});

afterAll(async () => {
  await ctx.close();
});

describe('platform', () => {
  it('exposes liveness and readiness probes', async () => {
    const live = await ctx.app.inject({ url: '/health/live' });
    const ready = await ctx.app.inject({ url: '/health/ready' });
    expect(live.json()).toEqual({ status: 'ok' });
    expect(ready.json()).toEqual({ status: 'ok' });
  });

  it('publishes an OpenAPI document covering every route', async () => {
    const response = await ctx.app.inject({ url: '/docs/json' });
    const document = response.json();

    expect(document.openapi).toBe('3.0.3');
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining([
        '/v1/payments',
        '/v1/payments/{paymentId}',
        '/v1/payments/{paymentId}/sync',
        '/v1/payments/{paymentId}/events',
        '/v1/payments/{paymentId}/refunds',
        '/v1/webhooks/pagsmile',
        '/v1/admin/merchants',
      ]),
    );
    expect(document.components.securitySchemes.ApiKeyAuth).toMatchObject({
      in: 'header',
      name: 'X-API-Key',
    });
    expect(Object.keys(document.paths['/v1/payments'].post.responses)).toEqual(
      expect.arrayContaining(['201', '202', '400', '401', '422']),
    );
  });

  it('serves the Swagger UI', async () => {
    const response = await ctx.app.inject({ url: '/docs/' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
  });

  it('propagates a safe request id and sets security headers', async () => {
    const custom = await ctx.app.inject({
      url: '/health/live',
      headers: { 'x-request-id': 'trace-12345678' },
    });
    const injected = await ctx.app.inject({
      url: '/health/live',
      headers: { 'x-request-id': '<script>' },
    });

    expect(custom.headers['x-request-id']).toBe('trace-12345678');
    expect(injected.headers['x-request-id']).not.toBe('<script>');
    expect(custom.headers['x-content-type-options']).toBe('nosniff');
  });

  it('returns problem details for unknown routes', async () => {
    const response = await ctx.app.inject({ url: '/v1/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'ROUTE_NOT_FOUND', status: 404 });
  });

  it('rate limits clients', async () => {
    const statuses: number[] = [];
    for (let index = 0; index < 7; index += 1) {
      statuses.push(
        (await ctx.app.inject({ url: '/v1/payments', remoteAddress: '10.0.0.9' })).statusCode,
      );
    }
    expect(statuses.slice(0, 5).every((status) => status === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});
