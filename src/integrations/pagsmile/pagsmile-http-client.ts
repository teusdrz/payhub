import { z } from 'zod';
import {
  GatewayError,
  type GatewayErrorKind,
} from '../../modules/payments/domain/payment-gateway.js';
import type { Clock } from '../../shared/clock.js';
import { systemClock } from '../../shared/clock.js';
import type { Logger } from '../../shared/logger.js';
import { classifyPagsmileError, isPagsmileSuccess } from './pagsmile-errors.js';

export interface PagsmileClientOptions {
  baseUrl: string;
  appId: string;
  securityKey: string;
  timeoutMs: number;
  maxRetries: number;
  timezone: string;
  logger: Logger;
  fetch?: typeof fetch;
  clock?: Clock;
  sleep?: (ms: number) => Promise<void>;
}

export interface RetryPolicy {
  retryOn: readonly GatewayErrorKind[];
}

const codeSchema = z.union([z.string(), z.number()]).transform(String);

const envelopeSchema = z.looseObject({
  code: codeSchema,
  msg: z.string().optional(),
  sub_code: codeSchema.optional(),
  sub_msg: z.string().optional(),
});

export type PagsmileEnvelope = z.infer<typeof envelopeSchema>;

const UNREACHABLE_NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
]);

function createTimestampFormatter(timeZone: string): (date: Date) => string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  return (date) => {
    const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
  };
}

function networkErrorCode(error: unknown): string | undefined {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === 'string' ? cause.code : undefined;
}

function classifyNetworkError(error: unknown): GatewayError {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return new GatewayError('UNCERTAIN', 'Payment provider request timed out', null, null, {
      cause: error,
    });
  }
  const code = networkErrorCode(error);
  if (code && UNREACHABLE_NETWORK_CODES.has(code)) {
    return new GatewayError('UNAVAILABLE', 'Payment provider is unreachable', null, code, {
      cause: error,
    });
  }
  return new GatewayError('UNCERTAIN', 'Payment provider connection failed', null, code ?? null, {
    cause: error,
  });
}

export class PagsmileHttpClient {
  private readonly authorization: string;
  private readonly formatTimestamp: (date: Date) => string;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: PagsmileClientOptions) {
    this.authorization = `Basic ${Buffer.from(`${options.appId}:${options.securityKey}`).toString('base64')}`;
    this.formatTimestamp = createTimestampFormatter(options.timezone);
    this.fetchImpl = options.fetch ?? fetch;
    this.clock = options.clock ?? systemClock;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async post(
    path: string,
    body: Record<string, unknown>,
    policy: RetryPolicy,
  ): Promise<PagsmileEnvelope> {
    let sawUncertainAttempt = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.send(path, body);
      } catch (error) {
        if (!(error instanceof GatewayError)) throw error;
        const retryable = policy.retryOn.includes(error.kind) && attempt < this.options.maxRetries;
        if (!retryable) {
          if (sawUncertainAttempt && error.kind === 'UNAVAILABLE') {
            throw new GatewayError(
              'UNCERTAIN',
              error.message,
              error.providerCode,
              error.providerSubCode,
              {
                cause: error,
              },
            );
          }
          throw error;
        }
        sawUncertainAttempt ||= error.kind === 'UNCERTAIN';

        const delay = Math.min(250 * 2 ** attempt, 2_000) + Math.floor(Math.random() * 100);
        this.options.logger.warn(
          { path, attempt: attempt + 1, delayMs: delay, kind: error.kind },
          'Retrying Pagsmile request',
        );
        await this.sleep(delay);
      }
    }
  }

  private async send(path: string, body: Record<string, unknown>): Promise<PagsmileEnvelope> {
    const payload = {
      ...body,
      app_id: this.options.appId,
      timestamp: this.formatTimestamp(this.clock.now()),
    };
    const startedAt = performance.now();

    let status: number;
    let text: string;
    try {
      const response = await this.fetchImpl(`${this.options.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: this.authorization,
          'Content-Type': 'application/json; charset=UTF-8',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      const classified = classifyNetworkError(error);
      this.options.logger.error(
        { path, kind: classified.kind, code: classified.providerSubCode },
        'Pagsmile request failed',
      );
      throw classified;
    }

    const durationMs = Math.round(performance.now() - startedAt);
    const envelope = this.parse(text);
    this.options.logger.info(
      {
        path,
        httpStatus: status,
        durationMs,
        code: envelope?.code,
        subCode: envelope?.sub_code,
      },
      'Pagsmile request completed',
    );

    if (status === 401 || status === 403) {
      throw new GatewayError(
        'CONFIGURATION',
        'Payment provider rejected the credentials',
        String(status),
      );
    }
    if (status === 429 || status === 503) {
      throw new GatewayError(
        'UNAVAILABLE',
        'Payment provider is temporarily unavailable',
        String(status),
      );
    }
    if (!envelope) {
      throw new GatewayError(
        'UNCERTAIN',
        'Payment provider returned an unreadable response',
        String(status),
      );
    }
    if (isPagsmileSuccess(envelope.code)) return envelope;
    throw classifyPagsmileError(envelope);
  }

  private parse(text: string): PagsmileEnvelope | null {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return null;
    }
    const result = envelopeSchema.safeParse(json);
    return result.success ? result.data : null;
  }
}
