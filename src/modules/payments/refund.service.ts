import { randomUUID } from 'node:crypto';
import type { RefundRow } from '../../infra/database/schema.js';
import { isUniqueViolation } from '../../infra/database/errors.js';
import type { Database } from '../../infra/database/types.js';
import type { Clock } from '../../shared/clock.js';
import { fingerprint } from '../../shared/crypto.js';
import { AppError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import { isRefundable } from './domain/payment.js';
import { GatewayError, type PaymentGateway } from './domain/payment-gateway.js';
import type { PaymentRepository } from './payment.repository.js';
import type { PaymentStateService } from './payment-state.service.js';
import type { RefundRepository } from './refund.repository.js';

export interface CreateRefundCommand {
  amount?: number | undefined;
  reason?: string | undefined;
}

export interface CreateRefundResult {
  refund: RefundRow;
  replayed: boolean;
}

const IDEMPOTENCY_CONSTRAINT = 'refunds_merchant_idempotency_key_uq';

export class RefundService {
  constructor(
    private readonly deps: {
      db: Database;
      payments: PaymentRepository;
      refunds: RefundRepository;
      state: PaymentStateService;
      gateway: PaymentGateway;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  async create(
    merchantId: string,
    paymentId: string,
    idempotencyKey: string,
    command: CreateRefundCommand,
  ): Promise<CreateRefundResult> {
    const requestFingerprint = fingerprint({ paymentId, ...command });

    const existing = await this.deps.refunds.findByIdempotencyKey(merchantId, idempotencyKey);
    if (existing) return this.replay(existing, requestFingerprint);

    let refund: RefundRow;
    try {
      refund = await this.reserve(
        merchantId,
        paymentId,
        idempotencyKey,
        requestFingerprint,
        command,
      );
    } catch (error) {
      if (!isUniqueViolation(error, IDEMPOTENCY_CONSTRAINT)) throw error;
      const winner = await this.deps.refunds.findByIdempotencyKey(merchantId, idempotencyKey);
      if (!winner) throw error;
      return this.replay(winner, requestFingerprint);
    }

    return { refund: await this.submit(refund), replayed: false };
  }

  async list(merchantId: string, paymentId: string): Promise<RefundRow[]> {
    const payment = await this.deps.payments.findForMerchant(merchantId, paymentId);
    if (!payment) throw AppError.notFound('Payment');
    return this.deps.refunds.listForPayment(payment.id);
  }

  private async reserve(
    merchantId: string,
    paymentId: string,
    idempotencyKey: string,
    requestFingerprint: string,
    command: CreateRefundCommand,
  ): Promise<RefundRow> {
    return this.deps.db.transaction(async (tx) => {
      const payment = await this.deps.payments.lockById(tx, paymentId);
      if (!payment || payment.merchantId !== merchantId) throw AppError.notFound('Payment');

      if (!isRefundable(payment.status)) {
        throw AppError.conflict(
          'PAYMENT_NOT_REFUNDABLE',
          `Payments with status ${payment.status} cannot be refunded`,
        );
      }
      if (await this.deps.refunds.findLatestOpen(tx, payment.id)) {
        throw AppError.conflict(
          'REFUND_IN_PROGRESS',
          'Another refund for this payment is still being processed',
        );
      }

      const available = payment.amount - payment.refundedAmount;
      const amount = command.amount ?? available;
      if (amount > available) {
        throw AppError.unprocessable(
          'REFUND_AMOUNT_EXCEEDS_BALANCE',
          `Refund amount exceeds the refundable balance of ${available} cents`,
        );
      }

      const id = randomUUID();
      const now = this.deps.clock.now();
      const refund = await this.deps.refunds.insert(tx, {
        id,
        paymentId: payment.id,
        merchantId,
        idempotencyKey,
        requestFingerprint,
        amount,
        reason: command.reason ?? null,
        status: 'PENDING',
        gatewayReference: id.replaceAll('-', ''),
        createdAt: now,
        updatedAt: now,
      });
      await this.deps.payments.addEvent(tx, {
        paymentId: payment.id,
        type: 'refund.requested',
        source: 'API',
        data: { refundId: id, amount },
        createdAt: now,
      });
      return refund;
    });
  }

  private async submit(refund: RefundRow): Promise<RefundRow> {
    const payment = await this.deps.payments.findById(refund.paymentId);
    if (!payment) throw AppError.notFound('Payment');

    try {
      const snapshot = await this.deps.gateway.refundCharge({
        paymentReference: payment.gatewayReference,
        transactionId: payment.gatewayTransactionId,
        refundReference: refund.gatewayReference,
        amount: refund.amount,
        currency: 'BRL',
        reason: refund.reason,
      });
      await this.deps.state.apply(
        payment.id,
        {
          status: snapshot.status === 'SUCCEEDED' ? 'REFUNDED' : 'REFUND_PROCESSING',
          rawStatus: snapshot.rawStatus,
          refundReference: refund.gatewayReference,
        },
        'API',
      );
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      await this.handleSubmissionError(refund, error);
    }

    return (await this.deps.refunds.findById(refund.id)) ?? refund;
  }

  private async handleSubmissionError(refund: RefundRow, error: GatewayError): Promise<void> {
    const context = { refundId: refund.id, paymentId: refund.paymentId, kind: error.kind };

    if (error.kind === 'UNCERTAIN') {
      this.deps.logger.warn(context, 'Refund submission outcome unknown, awaiting notification');
      await this.deps.refunds.update(
        this.deps.db,
        refund.id,
        { status: 'PROCESSING' },
        this.deps.clock.now(),
      );
      return;
    }

    this.deps.logger.warn({ ...context, code: error.failureCode }, 'Refund rejected by provider');
    const now = this.deps.clock.now();
    await this.deps.refunds.update(
      this.deps.db,
      refund.id,
      {
        status: 'FAILED',
        failureCode: error.failureCode.slice(0, 64),
        failureMessage: error.publicMessage.slice(0, 255),
        completedAt: now,
      },
      now,
    );
    await this.deps.state.recordEvent(refund.paymentId, 'refund.status_changed', 'API', {
      refundId: refund.id,
      from: refund.status,
      to: 'FAILED',
      failureCode: error.failureCode,
    });
  }

  private replay(refund: RefundRow, requestFingerprint: string): CreateRefundResult {
    if (refund.requestFingerprint !== requestFingerprint) {
      throw AppError.unprocessable(
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was already used with a different request payload',
      );
    }
    return { refund, replayed: true };
  }
}
