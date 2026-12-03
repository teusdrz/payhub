import { z } from 'zod';
import { mapPagsmileStatus } from '../../integrations/pagsmile/pagsmile-status.js';
import { verifyPagsmileSignature } from '../../integrations/pagsmile/pagsmile-signature.js';
import type { Clock } from '../../shared/clock.js';
import { sha256Hex } from '../../shared/crypto.js';
import { AppError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import { decimalToCents } from '../../shared/money.js';
import type { PaymentRepository } from '../payments/payment.repository.js';
import type { PaymentStateService } from '../payments/payment-state.service.js';
import type { WebhookEventRepository } from './webhook-event.repository.js';

const text = z.union([z.string(), z.number()]).transform(String);
const optionalText = text.nullish().transform((value) => value || null);

export const pagsmileNotificationSchema = z.looseObject({
  trade_no: optionalText,
  out_trade_no: text.pipe(z.string().min(1).max(64)),
  out_request_no: optionalText,
  app_id: text,
  trade_status: text.pipe(z.string().min(1).max(32)),
  amount: optionalText,
  currency: optionalText,
  method: optionalText,
  timestamp: optionalText,
});

export type PagsmileNotification = z.output<typeof pagsmileNotificationSchema>;

export type WebhookOutcome = 'PROCESSED' | 'IGNORED' | 'DUPLICATE';

const PROVIDER = 'PAGSMILE';
const REFUND_STATUSES = new Set(['REFUND_PROCESSING', 'REFUNDED', 'REFUND_FAILED']);

export class PagsmileWebhookService {
  constructor(
    private readonly deps: {
      payments: PaymentRepository;
      state: PaymentStateService;
      events: WebhookEventRepository;
      clock: Clock;
      logger: Logger;
      appId: string;
      secret: string;
      toleranceSeconds: number;
    },
  ) {}

  verifySignature(rawBody: Buffer, header: string | undefined): void {
    const result = verifyPagsmileSignature({
      rawBody,
      header,
      secret: this.deps.secret,
      toleranceSeconds: this.deps.toleranceSeconds,
      now: this.deps.clock.now(),
    });
    if (!result.valid) {
      this.deps.logger.warn({ reason: result.reason }, 'Rejected webhook with invalid signature');
      throw AppError.unauthorized('Invalid webhook signature', 'INVALID_SIGNATURE');
    }
  }

  async process(notification: PagsmileNotification, rawBody: Buffer): Promise<WebhookOutcome> {
    if (notification.app_id !== this.deps.appId) {
      throw AppError.badRequest(
        'APP_ID_MISMATCH',
        'Notification does not belong to this application',
      );
    }

    const event = await this.deps.events.register({
      provider: PROVIDER,
      eventHash: sha256Hex(rawBody),
      gatewayReference: notification.out_trade_no,
      gatewayStatus: notification.trade_status,
      payload: {
        trade_no: notification.trade_no,
        out_trade_no: notification.out_trade_no,
        out_request_no: notification.out_request_no,
        trade_status: notification.trade_status,
        amount: notification.amount,
        currency: notification.currency,
        method: notification.method,
        timestamp: notification.timestamp,
      },
      receivedAt: this.deps.clock.now(),
    });

    if (event.status === 'PROCESSED' || event.status === 'IGNORED') {
      this.deps.logger.info({ webhookEventId: event.id }, 'Duplicate webhook acknowledged');
      return 'DUPLICATE';
    }

    try {
      const outcome = await this.apply(notification);
      await this.deps.events.complete(event.id, outcome.result, {
        paymentId: outcome.paymentId,
        errorMessage: outcome.reason ?? null,
        processedAt: this.deps.clock.now(),
      });
      return outcome.result;
    } catch (error) {
      await this.deps.events
        .complete(event.id, 'FAILED', {
          errorMessage: error instanceof Error ? error.message : 'Unknown error',
          processedAt: this.deps.clock.now(),
        })
        .catch((completeError: unknown) =>
          this.deps.logger.error({ err: completeError }, 'Could not mark webhook as failed'),
        );
      throw error;
    }
  }

  private async apply(
    notification: PagsmileNotification,
  ): Promise<{ result: 'PROCESSED' | 'IGNORED'; paymentId: string | null; reason?: string }> {
    const payment = await this.deps.payments.findByGatewayReference(
      PROVIDER,
      notification.out_trade_no,
    );
    if (!payment) {
      this.deps.logger.warn(
        { gatewayReference: notification.out_trade_no },
        'Webhook for unknown payment ignored',
      );
      return { result: 'IGNORED', paymentId: null, reason: 'payment_not_found' };
    }

    const status = mapPagsmileStatus(notification.trade_status);
    const isRefund = REFUND_STATUSES.has(status);

    if (!isRefund && notification.currency && notification.currency !== payment.currency) {
      this.deps.logger.error({ paymentId: payment.id }, 'Webhook currency mismatch');
      return { result: 'IGNORED', paymentId: payment.id, reason: 'currency_mismatch' };
    }

    await this.deps.state.apply(
      payment.id,
      {
        status,
        rawStatus: notification.trade_status,
        transactionId: notification.trade_no,
        refundReference: notification.out_request_no,
        amount: !isRefund && notification.amount ? decimalToCents(notification.amount) : null,
      },
      'WEBHOOK',
    );

    return { result: 'PROCESSED', paymentId: payment.id };
  }
}
