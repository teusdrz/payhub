import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, uniqueKey, type TestContext } from '../support/context.js';

let ctx: TestContext;
let apiKey: string;

interface CreatedPayment {
  id: string;
  gateway: { reference: string; transactionId: string };
}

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

async function paidPayment(): Promise<CreatedPayment> {
  const payment = (await ctx.createPayment(apiKey)).json<CreatedPayment>();
  await ctx.sendWebhook({
    trade_no: payment.gateway.transactionId,
    out_trade_no: payment.gateway.reference,
    trade_status: 'SUCCESS',
    amount: '49.90',
  });
  return payment;
}

function refund(paymentId: string, body: Record<string, unknown> = {}, key = uniqueKey('refund')) {
  return ctx.app.inject({
    method: 'POST',
    url: `/v1/payments/${paymentId}/refunds`,
    headers: { 'x-api-key': apiKey, 'idempotency-key': key },
    payload: body,
  });
}

function refundNotification(payment: CreatedPayment, refundId: string, status = 'REFUNDED') {
  return ctx.sendWebhook({
    trade_no: payment.gateway.transactionId,
    out_trade_no: payment.gateway.reference,
    out_request_no: refundId.replaceAll('-', ''),
    trade_status: status,
  });
}

async function getPayment(id: string) {
  return (
    await ctx.app.inject({ url: `/v1/payments/${id}`, headers: { 'x-api-key': apiKey } })
  ).json();
}

describe('refunds', () => {
  it('processes partial and then full refunds', async () => {
    const payment = await paidPayment();

    const first = await refund(payment.id, { amount: 1000, reason: 'Item returned' });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({
      amount: 1000,
      status: 'PROCESSING',
      reason: 'Item returned',
    });

    const sent = ctx.fake.requests.find((request) => request.path === '/trade/refund')!.body;
    expect(sent).toMatchObject({
      trade_no: payment.gateway.transactionId,
      refund_amount: '10.00',
      refund_currency: 'BRL',
      out_request_no: first.json().id.replaceAll('-', ''),
    });

    await refundNotification(payment, first.json().id);
    expect(await getPayment(payment.id)).toMatchObject({
      status: 'PARTIALLY_REFUNDED',
      refundedAmount: 1000,
    });

    const second = await refund(payment.id);
    expect(second.json().amount).toBe(3990);
    await refundNotification(payment, second.json().id);

    expect(await getPayment(payment.id)).toMatchObject({
      status: 'REFUNDED',
      refundedAmount: 4990,
    });

    const list = await ctx.app.inject({
      url: `/v1/payments/${payment.id}/refunds`,
      headers: { 'x-api-key': apiKey },
    });
    expect(list.json().data.map((item: { status: string }) => item.status)).toEqual([
      'SUCCEEDED',
      'SUCCEEDED',
    ]);
  });

  it('rejects refunds of unpaid payments', async () => {
    const payment = (await ctx.createPayment(apiKey)).json<CreatedPayment>();
    const response = await refund(payment.id);
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('PAYMENT_NOT_REFUNDABLE');
  });

  it('rejects amounts above the refundable balance', async () => {
    const payment = await paidPayment();
    const response = await refund(payment.id, { amount: 5000 });
    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('REFUND_AMOUNT_EXCEEDS_BALANCE');
  });

  it('allows a single refund in progress at a time', async () => {
    const payment = await paidPayment();
    await refund(payment.id, { amount: 100 });
    const response = await refund(payment.id, { amount: 100 });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('REFUND_IN_PROGRESS');
  });

  it('is idempotent', async () => {
    const payment = await paidPayment();
    const key = uniqueKey('refund');
    const first = await refund(payment.id, { amount: 500 }, key);
    const replay = await refund(payment.id, { amount: 500 }, key);
    const conflict = await refund(payment.id, { amount: 600 }, key);

    expect(replay.json().id).toBe(first.json().id);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(conflict.statusCode).toBe(422);
    expect(ctx.fake.callsTo('/trade/refund')).toBe(1);
  });

  it('frees the balance again when the provider refuses the refund', async () => {
    const payment = await paidPayment();
    const first = await refund(payment.id);
    await refundNotification(payment, first.json().id, 'REFUND_REFUSED');

    const refunds = await ctx.app.inject({
      url: `/v1/payments/${payment.id}/refunds`,
      headers: { 'x-api-key': apiKey },
    });
    expect(refunds.json().data[0]).toMatchObject({
      status: 'FAILED',
      failure: { code: 'GATEWAY_REFUSED' },
    });
    expect((await getPayment(payment.id)).status).toBe('PAID');
    expect((await refund(payment.id)).statusCode).toBe(201);
  });

  it('marks the refund as failed when the provider rejects the request', async () => {
    const payment = await paidPayment();
    ctx.fake.enqueue({
      type: 'error',
      code: '90001',
      subCode: '121',
      message: 'Exceeded refund limit',
    });
    const response = await refund(payment.id);

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      status: 'FAILED',
      failure: { code: '90001:121', message: 'Exceeded refund limit' },
    });
  });

  it('hides payments of other merchants', async () => {
    const payment = await paidPayment();
    const other = await ctx.createMerchant('Outra');
    const response = await ctx.app.inject({
      method: 'POST',
      url: `/v1/payments/${payment.id}/refunds`,
      headers: { 'x-api-key': other.apiKey, 'idempotency-key': uniqueKey() },
      payload: {},
    });
    expect(response.statusCode).toBe(404);
  });
});
