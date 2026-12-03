import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../support/context.js';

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

async function createPayment(): Promise<CreatedPayment> {
  return (await ctx.createPayment(apiKey)).json<CreatedPayment>();
}

async function getPayment(id: string) {
  return (
    await ctx.app.inject({ url: `/v1/payments/${id}`, headers: { 'x-api-key': apiKey } })
  ).json();
}

const notification = (payment: CreatedPayment, overrides: Record<string, unknown> = {}) => ({
  trade_no: payment.gateway.transactionId,
  out_trade_no: payment.gateway.reference,
  trade_status: 'SUCCESS',
  amount: '49.90',
  timestamp: String(Math.floor(Date.now() / 1000)),
  user: { identify: { type: 'CPF', number: '52998224725' } },
  ...overrides,
});

describe('POST /v1/webhooks/pagsmile', () => {
  it('settles the payment from a signed notification', async () => {
    const payment = await createPayment();
    const response = await ctx.sendWebhook(notification(payment));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ result: 'success' });
    expect(await getPayment(payment.id)).toMatchObject({
      status: 'PAID',
      gateway: { status: 'SUCCESS' },
    });
  });

  it('acknowledges duplicate deliveries without reprocessing', async () => {
    const payment = await createPayment();
    const body = notification(payment);

    const responses = [
      await ctx.sendWebhook(body),
      await ctx.sendWebhook(body),
      await ctx.sendWebhook(body),
    ];
    expect(responses.every((response) => response.statusCode === 200)).toBe(true);

    const events = (
      await ctx.app.inject({
        url: `/v1/payments/${payment.id}/events`,
        headers: { 'x-api-key': apiKey },
      })
    ).json();
    expect(
      events.data.filter((event: { toStatus: string }) => event.toStatus === 'PAID'),
    ).toHaveLength(1);

    const stored = await ctx.rows<{ status: string; attempts: number }>(
      sql`SELECT status, attempts FROM webhook_events`,
    );
    expect(stored).toEqual([{ status: 'PROCESSED', attempts: 3 }]);
  });

  it('does not persist sensitive payer data from the notification', async () => {
    const payment = await createPayment();
    await ctx.sendWebhook(notification(payment));

    const stored = await ctx.rows<{ payload: unknown }>(sql`SELECT payload FROM webhook_events`);
    expect(JSON.stringify(stored)).not.toContain('52998224725');
  });

  it.each([
    ['missing', { signature: null }],
    ['wrong secret', { secret: 'attacker-secret' }],
    ['malformed', { signature: 'v2=abc' }],
    ['expired', { timestamp: Math.floor(Date.now() / 1000) - 3600 }],
  ])('rejects %s signatures', async (_label, options) => {
    const payment = await createPayment();
    const response = await ctx.sendWebhook(notification(payment), options);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('INVALID_SIGNATURE');
    expect((await getPayment(payment.id)).status).toBe('PROCESSING');
  });

  it('ignores stale statuses arriving out of order', async () => {
    const payment = await createPayment();
    await ctx.sendWebhook(notification(payment));
    const late = await ctx.sendWebhook(
      notification(payment, { trade_status: 'PROCESSING', timestamp: '1' }),
    );

    expect(late.statusCode).toBe(200);
    expect((await getPayment(payment.id)).status).toBe('PAID');
  });

  it('refuses to settle a payment when the amount does not match', async () => {
    const payment = await createPayment();
    await ctx.sendWebhook(notification(payment, { amount: '0.10' }));

    expect((await getPayment(payment.id)).status).toBe('PROCESSING');
    const events = (
      await ctx.app.inject({
        url: `/v1/payments/${payment.id}/events`,
        headers: { 'x-api-key': apiKey },
      })
    ).json();
    expect(events.data.map((event: { type: string }) => event.type)).toContain(
      'payment.amount_mismatch',
    );
  });

  it('maps refusal and expiration statuses', async () => {
    const refused = await createPayment();
    const expired = await createPayment();
    await ctx.sendWebhook(notification(refused, { trade_status: 'REFUSED' }));
    await ctx.sendWebhook(notification(expired, { trade_status: 'EXPIRED' }));

    expect(await getPayment(refused.id)).toMatchObject({
      status: 'FAILED',
      failure: { code: 'GATEWAY_REFUSED' },
    });
    expect((await getPayment(expired.id)).status).toBe('EXPIRED');
  });

  it('acknowledges notifications for unknown payments', async () => {
    const response = await ctx.sendWebhook({
      out_trade_no: 'unknown-reference',
      trade_status: 'SUCCESS',
      amount: '1.00',
    });
    expect(response.statusCode).toBe(200);

    const stored = await ctx.rows<{ status: string; error_message: string }>(
      sql`SELECT status, error_message FROM webhook_events`,
    );
    expect(stored).toEqual([{ status: 'IGNORED', error_message: 'payment_not_found' }]);
  });

  it('rejects notifications for another application', async () => {
    const payment = await createPayment();
    const response = await ctx.sendWebhook(notification(payment, { app_id: 'someone-else' }));
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('APP_ID_MISMATCH');
  });

  it('validates the notification payload after authenticating it', async () => {
    const response = await ctx.sendWebhook({ trade_status: 'SUCCESS' });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('VALIDATION_ERROR');
  });
});
