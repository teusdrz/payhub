import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { payments } from '../../src/infra/database/schema.js';
import { createTestContext, type TestContext } from '../support/context.js';

let ctx: TestContext;
let apiKey: string;

const MINUTE = 60_000;

beforeAll(async () => {
  ctx = await createTestContext({
    RECONCILER_FIRST_CHECK_SECONDS: '60',
    RECONCILER_MAX_BACKOFF_SECONDS: '600',
    RECONCILER_ABANDON_PENDING_AFTER_MINUTES: '30',
  });
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.reset();
  ({ apiKey } = await ctx.createMerchant());
});

async function loadPayment(id: string) {
  const [row] = await ctx.db.select().from(payments).where(eq(payments.id, id));
  return row!;
}

describe('reconciliation', () => {
  it('does nothing before payments are due', async () => {
    await ctx.createPayment(apiKey);
    expect(await ctx.container.reconciliation.runOnce()).toBe(0);
  });

  it('settles payments whose notification never arrived', async () => {
    const payment = (await ctx.createPayment(apiKey)).json();
    ctx.fake.setStatus(payment.gateway.reference, 'SUCCESS');

    ctx.clock.advance(2 * MINUTE);
    expect(await ctx.container.reconciliation.runOnce()).toBe(1);

    const row = await loadPayment(payment.id);
    expect(row.status).toBe('PAID');
    expect(row.nextReconcileAt).toBeNull();
  });

  it('backs off exponentially while the payment is still open', async () => {
    const payment = (await ctx.createPayment(apiKey)).json();

    ctx.clock.advance(2 * MINUTE);
    await ctx.container.reconciliation.runOnce();
    const first = await loadPayment(payment.id);
    const firstDelay = first.nextReconcileAt!.getTime() - ctx.clock.now().getTime();

    ctx.clock.advance(firstDelay + 1000);
    await ctx.container.reconciliation.runOnce();
    const second = await loadPayment(payment.id);
    const secondDelay = second.nextReconcileAt!.getTime() - ctx.clock.now().getTime();

    expect(first.status).toBe('PROCESSING');
    expect(first.reconcileAttempts).toBe(1);
    expect(second.reconcileAttempts).toBe(2);
    expect(secondDelay).toBeGreaterThan(firstDelay);
  });

  it('fails payments that the provider never registered', async () => {
    ctx.fake.enqueue(
      { type: 'hang', ms: 1000 },
      { type: 'hang', ms: 1000 },
      { type: 'hang', ms: 1000 },
    );
    const payment = (await ctx.createPayment(apiKey)).json();
    expect(payment.status).toBe('PENDING');

    ctx.clock.advance(MINUTE);
    await ctx.container.reconciliation.runOnce();
    expect((await loadPayment(payment.id)).status).toBe('PENDING');

    ctx.clock.advance(31 * MINUTE);
    await ctx.container.reconciliation.runOnce();
    const row = await loadPayment(payment.id);
    expect(row.status).toBe('FAILED');
    expect(row.failureCode).toBe('GATEWAY_NOT_FOUND');
    expect(row.nextReconcileAt).toBeNull();
  });

  it('claims each payment only once under concurrent runs', async () => {
    const payment = (await ctx.createPayment(apiKey)).json();
    ctx.fake.setStatus(payment.gateway.reference, 'SUCCESS');
    ctx.clock.advance(2 * MINUTE);

    const processed = await Promise.all([
      ctx.container.reconciliation.runOnce(),
      ctx.container.reconciliation.runOnce(),
    ]);
    expect(processed.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(ctx.fake.callsTo('/trade/query')).toBe(1);
  });
});
