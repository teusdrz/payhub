import { describe, expect, it, vi } from 'vitest';
import { classifyPagsmileError } from '../../src/integrations/pagsmile/pagsmile-errors.js';
import { PagsmileHttpClient } from '../../src/integrations/pagsmile/pagsmile-http-client.js';
import {
  parseSignatureHeader,
  signPagsmilePayload,
  verifyPagsmileSignature,
} from '../../src/integrations/pagsmile/pagsmile-signature.js';
import { mapPagsmileStatus } from '../../src/integrations/pagsmile/pagsmile-status.js';
import { GatewayError } from '../../src/modules/payments/domain/payment-gateway.js';
import { createLogger } from '../../src/shared/logger.js';

const logger = createLogger({ level: 'silent' });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function buildClient(fetchImpl: typeof fetch, maxRetries = 2) {
  return new PagsmileHttpClient({
    baseUrl: 'https://gateway-test.pagsmile.com',
    appId: 'app',
    securityKey: 'key',
    timeoutMs: 1000,
    maxRetries,
    timezone: 'America/Sao_Paulo',
    logger,
    fetch: fetchImpl,
    clock: { now: () => new Date('2026-12-03T18:30:05Z') },
    sleep: () => Promise.resolve(),
  });
}

describe('pagsmile status mapping', () => {
  it.each([
    ['SUCCESS', 'PAID'],
    ['PROCESSING', 'PROCESSING'],
    ['REFUSED', 'FAILED'],
    ['CANCEL', 'CANCELED'],
    ['EXPIRED', 'EXPIRED'],
    ['REFUNDED', 'REFUNDED'],
    ['REFUND_REFUSED', 'REFUND_FAILED'],
    ['CHARGEBACK', 'CHARGED_BACK'],
    ['success', 'PAID'],
    ['SOMETHING_NEW', 'UNKNOWN'],
    [null, 'UNKNOWN'],
  ] as const)('maps %s to %s', (raw, expected) => {
    expect(mapPagsmileStatus(raw)).toBe(expected);
  });
});

describe('pagsmile error classification', () => {
  it.each([
    [{ code: '20000' }, 'UNAVAILABLE'],
    [{ code: '40002', sub_code: 'duplicate-out_trade_no' }, 'DUPLICATE'],
    [{ code: '40002', sub_code: 'invalid-signature' }, 'CONFIGURATION'],
    [{ code: '40002', sub_code: 'app-not-match' }, 'CONFIGURATION'],
    [{ code: '30000', sub_code: 'incorrect-credentials' }, 'CONFIGURATION'],
    [{ code: '40002', sub_code: 'bank-side-busy' }, 'UNAVAILABLE'],
    [{ code: '40002', sub_code: 'trade-not-exist', sub_msg: 'trade not exist' }, 'NOT_FOUND'],
    [{ code: '30001', sub_code: 'invalid-amount' }, 'REJECTED'],
    [{ code: '90001', sub_code: '116' }, 'REJECTED'],
    [{ code: '40001' }, 'REJECTED'],
  ])('classifies %o as %s', (body, kind) => {
    expect(classifyPagsmileError(body).kind).toBe(kind);
  });

  it('exposes provider codes without leaking configuration details', () => {
    const rejected = classifyPagsmileError({
      code: '30001',
      sub_code: 'invalid-amount',
      sub_msg: 'Invalid Amount',
    });
    expect(rejected.failureCode).toBe('30001:invalid-amount');
    expect(rejected.publicMessage).toBe('Invalid Amount');

    const config = classifyPagsmileError({ code: '40002', sub_code: 'invalid-signature' });
    expect(config.failureCode).toBe('GATEWAY_CONFIGURATION_ERROR');
    expect(config.publicMessage).not.toContain('signature');
  });
});

describe('pagsmile webhook signature', () => {
  const secret = 'webhook-secret';
  const rawBody = Buffer.from('{"trade_no":"1","trade_status":"SUCCESS"}');
  const now = new Date('2026-12-03T18:00:00Z');
  const timestamp = Math.floor(now.getTime() / 1000);

  it('accepts a valid signature', () => {
    const header = signPagsmilePayload(rawBody, secret, timestamp);
    expect(
      verifyPagsmileSignature({ rawBody, header, secret, toleranceSeconds: 300, now }),
    ).toEqual({
      valid: true,
      timestamp,
    });
  });

  it('rejects tampered bodies, wrong secrets and replays', () => {
    const header = signPagsmilePayload(rawBody, secret, timestamp);
    const verify = (overrides: Partial<Parameters<typeof verifyPagsmileSignature>[0]>) =>
      verifyPagsmileSignature({
        rawBody,
        header,
        secret,
        toleranceSeconds: 300,
        now,
        ...overrides,
      });

    expect(verify({ rawBody: Buffer.from('{"trade_status":"SUCCESS"}') })).toMatchObject({
      reason: 'MISMATCH',
    });
    expect(verify({ secret: 'other' })).toMatchObject({ reason: 'MISMATCH' });
    expect(verify({ now: new Date(now.getTime() + 301_000) })).toMatchObject({ reason: 'EXPIRED' });
    expect(verify({ header: undefined })).toMatchObject({ reason: 'MISSING' });
    expect(verify({ header: 'garbage' })).toMatchObject({ reason: 'MALFORMED' });
  });

  it('parses headers with extra elements and multiple signatures', () => {
    const parsed = parseSignatureHeader(
      `t=${timestamp}, v1=abc, v2=${'a'.repeat(64)}, v2=${'B'.repeat(64)}`,
    );
    expect(parsed).toEqual({ timestamp, signatures: ['a'.repeat(64), 'b'.repeat(64)] });
  });
});

describe('pagsmile http client', () => {
  it('sends basic auth, app_id and a provider-formatted timestamp', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ code: '10000', msg: 'Success' }));
    await buildClient(fetchMock).post('/trade/query', { out_trade_no: 'abc' }, { retryOn: [] });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://gateway-test.pagsmile.com/trade/query');
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from('app:key').toString('base64')}`,
    );
    expect(JSON.parse(init?.body as string)).toEqual({
      out_trade_no: 'abc',
      app_id: 'app',
      timestamp: '2026-12-03 15:30:05',
    });
  });

  it('retries transient provider errors and succeeds', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ code: '20000', msg: 'Service Currently Unavailable' }))
      .mockResolvedValueOnce(jsonResponse({ code: '10000', msg: 'Success', trade_no: 'T1' }));

    const result = await buildClient(fetchMock).post(
      '/trade/pay',
      {},
      { retryOn: ['UNAVAILABLE'] },
    );
    expect(result.trade_no).toBe('T1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry business rejections', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ code: '30001', sub_code: 'invalid-amount' }));

    await expect(
      buildClient(fetchMock).post('/trade/pay', {}, { retryOn: ['UNAVAILABLE', 'UNCERTAIN'] }),
    ).rejects.toMatchObject({ kind: 'REJECTED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('classifies unreachable hosts as unavailable and timeouts as uncertain', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED' },
    });
    await expect(
      buildClient(vi.fn<typeof fetch>().mockRejectedValue(refused), 0).post(
        '/x',
        {},
        { retryOn: [] },
      ),
    ).rejects.toMatchObject({ kind: 'UNAVAILABLE' });

    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    await expect(
      buildClient(vi.fn<typeof fetch>().mockRejectedValue(timeout), 0).post(
        '/x',
        {},
        { retryOn: [] },
      ),
    ).rejects.toMatchObject({ kind: 'UNCERTAIN' });
  });

  it('keeps the outcome uncertain when a timed out attempt is followed by an outage', async () => {
    const timeout = new DOMException('timeout', 'TimeoutError');
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED' },
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(timeout)
      .mockRejectedValue(refused);

    await expect(
      buildClient(fetchMock, 1).post('/trade/pay', {}, { retryOn: ['UNAVAILABLE', 'UNCERTAIN'] }),
    ).rejects.toMatchObject({ kind: 'UNCERTAIN' });
  });

  it('treats unreadable responses as uncertain and auth failures as configuration errors', async () => {
    const html = new Response('<html>bad gateway</html>', { status: 502 });
    await expect(
      buildClient(vi.fn<typeof fetch>().mockResolvedValue(html), 0).post('/x', {}, { retryOn: [] }),
    ).rejects.toMatchObject({ kind: 'UNCERTAIN' });

    const forbidden = new Response('', { status: 403 });
    const error = await buildClient(vi.fn<typeof fetch>().mockResolvedValue(forbidden), 0)
      .post('/x', {}, { retryOn: [] })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).kind).toBe('CONFIGURATION');
  });
});
