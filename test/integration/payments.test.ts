import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  boletoPayment,
  createTestContext,
  pixPayment,
  uniqueKey,
  type TestContext,
} from '../support/context.js';

let ctx: TestContext;
let apiKey: string;

beforeAll(async () => {
  ctx = await createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.reset();
  ({ apiKey } = await ctx.createMerchant());
});

describe('POST /v1/payments', () => {
  it('creates a PIX payment and returns the payment instructions', async () => {
    const response = await ctx.createPayment(apiKey, pixPayment({ metadata: { orderId: '1001' } }));

    expect(response.statusCode).toBe(201);
    const payment = response.json();
    expect(response.headers.location).toBe(`/v1/payments/${payment.id}`);
    expect(payment).toMatchObject({
      status: 'PROCESSING',
      method: 'PIX',
      amount: 4990,
      currency: 'BRL',
      externalReference: 'order-1001',
      metadata: { orderId: '1001' },
      customer: { name: 'Maria Silva', documentType: 'CPF', document: '***.982.247-**' },
      boleto: null,
      failure: null,
      gateway: { provider: 'PAGSMILE', status: 'PROCESSING' },
    });
    expect(payment.pix.qrCode).toMatch(/^00020101/);
    expect(payment.gateway.transactionId).toBeTruthy();

    const sent = ctx.fake.requests.find((request) => request.path === '/trade/pay')!.body;
    expect(sent).toMatchObject({
      method: 'PIX',
      order_amount: '49.90',
      order_currency: 'BRL',
      out_trade_no: payment.gateway.reference,
      notify_url: 'https://api.payhub.test/v1/webhooks/pagsmile',
      customer: { name: 'Maria Silva', identify: { type: 'CPF', number: '52998224725' } },
    });
  });

  it('creates a Boleto payment with barcode and digitable line', async () => {
    const response = await ctx.createPayment(apiKey, boletoPayment());

    expect(response.statusCode).toBe(201);
    const payment = response.json();
    expect(payment.pix).toBeNull();
    expect(payment.boleto.barcode).toHaveLength(44);
    expect(payment.boleto.digitableLine).toBeTruthy();
    expect(payment.customer).toMatchObject({
      documentType: 'CNPJ',
      document: '**.222.333/0001-**',
    });

    const sent = ctx.fake.requests.find((request) => request.path === '/trade/pay')!.body;
    expect(sent).toMatchObject({
      method: 'Boleto',
      region: 'BRA',
      address: { zip_code: '01310100' },
    });
  });

  it('never stores the full customer document', async () => {
    const response = await ctx.createPayment(apiKey);
    const events = await ctx.app.inject({
      url: `/v1/payments/${response.json().id}/events`,
      headers: { 'x-api-key': apiKey },
    });
    expect(JSON.stringify(response.json())).not.toContain('52998224725');
    expect(JSON.stringify(events.json())).not.toContain('52998224725');
  });

  describe('idempotency', () => {
    it('replays the original payment for the same key and payload', async () => {
      const key = uniqueKey();
      const first = await ctx.createPayment(apiKey, pixPayment(), key);
      const second = await ctx.createPayment(apiKey, pixPayment(), key);

      expect(second.statusCode).toBe(201);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.json().id).toBe(first.json().id);
      expect(ctx.fake.callsTo('/trade/pay')).toBe(1);
    });

    it('rejects the same key with a different payload', async () => {
      const key = uniqueKey();
      await ctx.createPayment(apiKey, pixPayment(), key);
      const response = await ctx.createPayment(apiKey, pixPayment({ amount: 5000 }), key);

      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    });

    it('creates a single payment under concurrent requests with the same key', async () => {
      const key = uniqueKey();
      const responses = await Promise.all(
        Array.from({ length: 5 }, () => ctx.createPayment(apiKey, pixPayment(), key)),
      );

      const ids = new Set(responses.map((response) => response.json().id));
      expect(ids.size).toBe(1);
      expect(ctx.fake.callsTo('/trade/pay')).toBe(1);
    });

    it('scopes keys per merchant', async () => {
      const other = await ctx.createMerchant('Outra Loja');
      const key = uniqueKey();
      const first = await ctx.createPayment(apiKey, pixPayment(), key);
      const second = await ctx.createPayment(other.apiKey, pixPayment(), key);
      expect(second.statusCode).toBe(201);
      expect(second.json().id).not.toBe(first.json().id);
    });

    it('requires a valid Idempotency-Key header', async () => {
      const response = await ctx.app.inject({
        method: 'POST',
        url: '/v1/payments',
        headers: { 'x-api-key': apiKey },
        payload: pixPayment(),
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().errors[0].path).toBe('headers.idempotency-key');
    });
  });

  describe('validation', () => {
    it('returns problem details with every invalid field', async () => {
      const response = await ctx.createPayment(apiKey, {
        method: 'BOLETO',
        amount: 10,
        description: 'x',
        customer: { name: 'Mo', document: '111.111.111-11' },
        unknown: true,
      });

      expect(response.statusCode).toBe(400);
      expect(response.headers['content-type']).toContain('application/problem+json');
      const paths = response.json().errors.map((error: { path: string }) => error.path);
      expect(paths).toEqual(
        expect.arrayContaining([
          'body.amount',
          'body.description',
          'body.customer.name',
          'body.customer.email',
          'body.customer.document',
          'body.billingAddress',
        ]),
      );
      expect(ctx.fake.callsTo('/trade/pay')).toBe(0);
    });

    it.each([
      [{ amount: 49.9 }, 'body.amount'],
      [{ amount: 0 }, 'body.amount'],
      [{ method: 'CARD' }, 'body.method'],
      [{ customer: { name: 'Maria', document: '529.982.247-24' } }, 'body.customer.document'],
    ])('rejects %o', async (override, path) => {
      const response = await ctx.createPayment(apiKey, pixPayment(override));
      expect(response.statusCode).toBe(400);
      expect(response.json().errors.map((error: { path: string }) => error.path)).toContain(path);
    });

    it('rejects malformed JSON', async () => {
      const response = await ctx.app.inject({
        method: 'POST',
        url: '/v1/payments',
        headers: {
          'x-api-key': apiKey,
          'idempotency-key': uniqueKey(),
          'content-type': 'application/json',
        },
        payload: '{"method":',
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe('MALFORMED_JSON');
    });
  });

  describe('provider failures', () => {
    it('marks the payment as failed when the provider rejects it', async () => {
      ctx.fake.enqueue({
        type: 'error',
        code: '30001',
        subCode: 'invalid-amount',
        message: 'Invalid Amount',
      });
      const response = await ctx.createPayment(apiKey);

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({
        status: 'FAILED',
        failure: { code: '30001:invalid-amount', message: 'Invalid Amount' },
      });
    });

    it('hides credential problems behind a generic failure code', async () => {
      ctx.fake.enqueue({ type: 'error', code: '40002', subCode: 'invalid-signature' });
      const response = await ctx.createPayment(apiKey);

      expect(response.json()).toMatchObject({
        status: 'FAILED',
        failure: { code: 'GATEWAY_CONFIGURATION_ERROR' },
      });
    });

    it('retries transient provider errors', async () => {
      ctx.fake.enqueue({ type: 'error', code: '20000' });
      const response = await ctx.createPayment(apiKey);

      expect(response.json().status).toBe('PROCESSING');
      expect(ctx.fake.callsTo('/trade/pay')).toBe(2);
    });

    it('recovers a payment created by a timed out attempt through duplicate detection', async () => {
      ctx.fake.enqueue({ type: 'process-then-hang', ms: 1000 });
      const response = await ctx.createPayment(apiKey);

      expect(response.statusCode).toBe(201);
      expect(response.json().status).toBe('PROCESSING');
      expect(ctx.fake.orders.size).toBe(1);
      expect(ctx.fake.callsTo('/trade/query')).toBe(1);
    });

    it('accepts the payment as pending when the provider outcome is unknown', async () => {
      ctx.fake.enqueue(
        { type: 'hang', ms: 1000 },
        { type: 'hang', ms: 1000 },
        { type: 'hang', ms: 1000 },
      );
      const response = await ctx.createPayment(apiKey);

      expect(response.statusCode).toBe(202);
      expect(response.json()).toMatchObject({ status: 'PENDING', failure: null });

      const events = await ctx.app.inject({
        url: `/v1/payments/${response.json().id}/events`,
        headers: { 'x-api-key': apiKey },
      });
      expect(events.json().data.map((event: { type: string }) => event.type)).toContain(
        'payment.submission_uncertain',
      );
    });
  });
});

describe('GET /v1/payments', () => {
  it('filters by status, method and reference', async () => {
    await ctx.createPayment(apiKey, pixPayment({ externalReference: 'a' }));
    await ctx.createPayment(apiKey, boletoPayment({ externalReference: 'b' }));
    ctx.fake.enqueue({ type: 'error', code: '30001', subCode: 'invalid-amount' });
    await ctx.createPayment(apiKey, pixPayment({ externalReference: 'c' }));

    const list = async (query: string) =>
      (
        await ctx.app.inject({ url: `/v1/payments?${query}`, headers: { 'x-api-key': apiKey } })
      ).json();

    expect((await list('')).data).toHaveLength(3);
    expect(
      (await list('method=BOLETO')).data.map(
        (p: { externalReference: string }) => p.externalReference,
      ),
    ).toEqual(['b']);
    expect(
      (await list('status=FAILED')).data.map(
        (p: { externalReference: string }) => p.externalReference,
      ),
    ).toEqual(['c']);
    expect((await list('status=processing,failed')).data).toHaveLength(3);
    expect((await list('externalReference=a')).data).toHaveLength(1);
  });

  it('paginates with an opaque cursor without duplicates', async () => {
    for (let index = 0; index < 5; index += 1) {
      await ctx.createPayment(apiKey, pixPayment({ externalReference: `order-${index}` }));
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `limit=2&cursor=${cursor}` : 'limit=2';
      const page = (
        await ctx.app.inject({ url: `/v1/payments?${query}`, headers: { 'x-api-key': apiKey } })
      ).json();
      seen.push(
        ...page.data.map((payment: { externalReference: string }) => payment.externalReference),
      );
      cursor = page.pagination.nextCursor;
    } while (cursor);

    expect(seen).toEqual(['order-4', 'order-3', 'order-2', 'order-1', 'order-0']);
  });

  it('filters by creation date range', async () => {
    await ctx.createPayment(apiKey);
    const future = encodeURIComponent(new Date(Date.now() + 3_600_000).toISOString());
    const past = encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString());

    const inRange = await ctx.app.inject({
      url: `/v1/payments?createdFrom=${past}&createdTo=${future}`,
      headers: { 'x-api-key': apiKey },
    });
    const outOfRange = await ctx.app.inject({
      url: `/v1/payments?createdFrom=${future}`,
      headers: { 'x-api-key': apiKey },
    });
    const inverted = await ctx.app.inject({
      url: `/v1/payments?createdFrom=${future}&createdTo=${past}`,
      headers: { 'x-api-key': apiKey },
    });

    expect(inRange.json().data).toHaveLength(1);
    expect(outOfRange.json().data).toHaveLength(0);
    expect(inverted.json().code).toBe('INVALID_DATE_RANGE');
  });

  it('rejects invalid cursors and unknown statuses', async () => {
    const cursor = await ctx.app.inject({
      url: '/v1/payments?cursor=abc',
      headers: { 'x-api-key': apiKey },
    });
    const status = await ctx.app.inject({
      url: '/v1/payments?status=PAYED',
      headers: { 'x-api-key': apiKey },
    });
    expect(cursor.json().code).toBe('INVALID_CURSOR');
    expect(status.statusCode).toBe(400);
  });
});

describe('authentication and authorization', () => {
  it('requires an API key', async () => {
    const missing = await ctx.app.inject({ url: '/v1/payments' });
    const invalid = await ctx.app.inject({
      url: '/v1/payments',
      headers: { 'x-api-key': 'phk_invalid' },
    });
    expect(missing.statusCode).toBe(401);
    expect(invalid.statusCode).toBe(401);
  });

  it('isolates payments between merchants', async () => {
    const payment = (await ctx.createPayment(apiKey)).json();
    const other = await ctx.createMerchant('Outra Loja');

    const response = await ctx.app.inject({
      url: `/v1/payments/${payment.id}`,
      headers: { 'x-api-key': other.apiKey },
    });
    const list = await ctx.app.inject({
      url: '/v1/payments',
      headers: { 'x-api-key': other.apiKey },
    });

    expect(response.statusCode).toBe(404);
    expect(list.json().data).toHaveLength(0);
  });

  it('invalidates the previous key after rotation', async () => {
    const merchant = await ctx.createMerchant('Rotacao');
    const rotated = await ctx.app.inject({
      method: 'POST',
      url: `/v1/admin/merchants/${merchant.id}/api-key`,
      headers: { 'x-admin-token': ctx.config.security.adminToken },
    });
    const oldKey = await ctx.app.inject({
      url: '/v1/payments',
      headers: { 'x-api-key': merchant.apiKey },
    });
    const newKey = await ctx.app.inject({
      url: '/v1/payments',
      headers: { 'x-api-key': rotated.json().apiKey },
    });

    expect(oldKey.statusCode).toBe(401);
    expect(newKey.statusCode).toBe(200);
  });

  it('protects admin routes with the admin token', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/v1/admin/merchants',
      headers: { 'x-admin-token': 'wrong' },
      payload: { name: 'Hacker' },
    });
    expect(response.statusCode).toBe(401);
  });
});

describe('payment details, history and sync', () => {
  it('returns 404 for unknown payments and 400 for invalid ids', async () => {
    const unknown = await ctx.app.inject({
      url: '/v1/payments/0193a7c2-5d1e-7c3a-9b1f-2e4d6f8a0b1c',
      headers: { 'x-api-key': apiKey },
    });
    const invalid = await ctx.app.inject({
      url: '/v1/payments/123',
      headers: { 'x-api-key': apiKey },
    });
    expect(unknown.statusCode).toBe(404);
    expect(invalid.statusCode).toBe(400);
  });

  it('synchronizes the status with the provider and records the history', async () => {
    const payment = (await ctx.createPayment(apiKey)).json();
    ctx.fake.setStatus(payment.gateway.reference, 'SUCCESS');

    const synced = await ctx.app.inject({
      method: 'POST',
      url: `/v1/payments/${payment.id}/sync`,
      headers: { 'x-api-key': apiKey },
    });
    expect(synced.json()).toMatchObject({ status: 'PAID', gateway: { status: 'SUCCESS' } });
    expect(synced.json().paidAt).toBeTruthy();

    const events = await ctx.app.inject({
      url: `/v1/payments/${payment.id}/events`,
      headers: { 'x-api-key': apiKey },
    });
    expect(
      events
        .json()
        .data.map((event: { type: string; toStatus: string | null; source: string }) => [
          event.type,
          event.toStatus,
          event.source,
        ]),
    ).toEqual([
      ['payment.created', 'PENDING', 'API'],
      ['payment.status_changed', 'PROCESSING', 'API'],
      ['payment.status_changed', 'PAID', 'API'],
    ]);
  });

  it('reports when the provider does not know the payment', async () => {
    ctx.fake.enqueue(
      { type: 'hang', ms: 1000 },
      { type: 'hang', ms: 1000 },
      { type: 'hang', ms: 1000 },
    );
    const payment = (await ctx.createPayment(apiKey)).json();

    const synced = await ctx.app.inject({
      method: 'POST',
      url: `/v1/payments/${payment.id}/sync`,
      headers: { 'x-api-key': apiKey },
    });
    expect(synced.statusCode).toBe(409);
    expect(synced.json().code).toBe('PAYMENT_NOT_FOUND_AT_GATEWAY');
  });
});
