import { randomUUID } from 'node:crypto';
import type { NewPaymentRow, PaymentRow, RefundRow } from '../../infra/database/schema.js';
import type { Database, Transaction } from '../../infra/database/types.js';
import type { Clock } from '../../shared/clock.js';
import { AppError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import {
  canTransition,
  isAwaitingPayment,
  isRefundable,
  statusAfterRefund,
  type PaymentStatus,
} from './domain/payment.js';
import type { ChargeInstructions, GatewayChargeStatus } from './domain/payment-gateway.js';
import { canTransitionRefund, type RefundStatus } from './domain/refund.js';
import type { PaymentRepository } from './payment.repository.js';
import type { RefundRepository } from './refund.repository.js';

export type EventSource = 'API' | 'WEBHOOK' | 'RECONCILER';

export interface GatewaySignal {
  status: GatewayChargeStatus;
  rawStatus: string | null;
  transactionId?: string | null;
  refundReference?: string | null;
  amount?: number | null;
  failureReason?: string | null;
  instructions?: ChargeInstructions;
}

export interface PaymentFailure {
  code: string;
  message: string;
}

type ChargeStatus = Exclude<
  GatewayChargeStatus,
  'REFUND_PROCESSING' | 'REFUNDED' | 'REFUND_FAILED' | 'UNKNOWN'
>;

const CHARGE_TARGETS: Record<ChargeStatus, PaymentStatus> = {
  PROCESSING: 'PROCESSING',
  PAID: 'PAID',
  FAILED: 'FAILED',
  CANCELED: 'CANCELED',
  EXPIRED: 'EXPIRED',
  DISPUTED: 'DISPUTED',
  CHARGED_BACK: 'CHARGED_BACK',
  CHARGEBACK_REVERSED: 'PAID',
};

const REFUND_TARGETS: Record<'REFUND_PROCESSING' | 'REFUNDED' | 'REFUND_FAILED', RefundStatus> = {
  REFUND_PROCESSING: 'PROCESSING',
  REFUNDED: 'SUCCEEDED',
  REFUND_FAILED: 'FAILED',
};

function isRefundSignal(status: GatewayChargeStatus): status is keyof typeof REFUND_TARGETS {
  return status in REFUND_TARGETS;
}

const INSTRUCTION_COLUMNS = {
  pixQrCode: 'pixQrCode',
  pixQrCodeUrl: 'pixQrCodeUrl',
  boletoBarcode: 'boletoBarcode',
  boletoDigitableLine: 'boletoDigitableLine',
  checkoutUrl: 'checkoutUrl',
} as const satisfies Record<keyof ChargeInstructions, keyof PaymentRow>;

export class PaymentStateService {
  constructor(
    private readonly deps: {
      db: Database;
      payments: PaymentRepository;
      refunds: RefundRepository;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  async apply(paymentId: string, signal: GatewaySignal, source: EventSource): Promise<PaymentRow> {
    return this.deps.db.transaction(async (tx) => {
      const payment = await this.deps.payments.lockById(tx, paymentId);
      if (!payment) throw AppError.notFound('Payment');

      if (signal.status === 'UNKNOWN') {
        this.deps.logger.warn(
          { paymentId, gatewayStatus: signal.rawStatus, source },
          'Unrecognized gateway status ignored',
        );
        return payment;
      }

      if (isRefundSignal(signal.status)) {
        return this.applyRefundSignal(tx, payment, signal, REFUND_TARGETS[signal.status], source);
      }

      return this.applyChargeSignal(tx, payment, signal, CHARGE_TARGETS[signal.status], source);
    });
  }

  async fail(paymentId: string, failure: PaymentFailure, source: EventSource): Promise<PaymentRow> {
    return this.deps.db.transaction(async (tx) => {
      const payment = await this.deps.payments.lockById(tx, paymentId);
      if (!payment) throw AppError.notFound('Payment');
      if (!canTransition(payment.status, 'FAILED')) return payment;

      return this.transition(tx, payment, 'FAILED', source, {
        patch: { failureCode: failure.code, failureMessage: failure.message.slice(0, 255) },
        data: { failureCode: failure.code },
      });
    });
  }

  async recordEvent(
    paymentId: string,
    type: string,
    source: EventSource,
    data: Record<string, unknown> = {},
  ): Promise<void> {
    await this.deps.payments.addEvent(this.deps.db, {
      paymentId,
      type,
      source,
      data,
      createdAt: this.deps.clock.now(),
    });
  }

  private async applyChargeSignal(
    tx: Transaction,
    payment: PaymentRow,
    signal: GatewaySignal,
    target: PaymentStatus,
    source: EventSource,
  ): Promise<PaymentRow> {
    const enrichment = this.enrichment(payment, signal);

    if (payment.status === target) {
      return Object.keys(enrichment).length > 0
        ? this.deps.payments.update(tx, payment.id, enrichment, this.deps.clock.now())
        : payment;
    }

    if (!canTransition(payment.status, target)) {
      await this.reportRejectedTransition(tx, payment, target, signal, source);
      return payment;
    }

    if (target === 'PAID' && signal.amount != null && signal.amount !== payment.amount) {
      this.deps.logger.error(
        { paymentId: payment.id, expected: payment.amount, received: signal.amount, source },
        'Gateway amount mismatch, payment not settled',
      );
      await this.deps.payments.addEvent(tx, {
        paymentId: payment.id,
        type: 'payment.amount_mismatch',
        fromStatus: payment.status,
        source,
        data: { expected: payment.amount, received: signal.amount },
        createdAt: this.deps.clock.now(),
      });
      return payment;
    }

    const patch: Partial<NewPaymentRow> = { ...enrichment };
    if (target === 'PAID' && !payment.paidAt) patch.paidAt = this.deps.clock.now();
    if (target === 'PAID') Object.assign(patch, { failureCode: null, failureMessage: null });
    if (target === 'FAILED') {
      patch.failureCode = 'GATEWAY_REFUSED';
      patch.failureMessage = (signal.failureReason ?? 'Payment refused by the provider').slice(
        0,
        255,
      );
    }

    return this.transition(tx, payment, target, source, {
      patch,
      data: { gatewayStatus: signal.rawStatus },
    });
  }

  private async applyRefundSignal(
    tx: Transaction,
    payment: PaymentRow,
    signal: GatewaySignal,
    target: RefundStatus,
    source: EventSource,
  ): Promise<PaymentRow> {
    const refund = await this.resolveRefund(tx, payment, signal, target);
    if (!refund) {
      this.deps.logger.warn(
        { paymentId: payment.id, gatewayStatus: signal.rawStatus, source },
        'Refund signal without matching refund ignored',
      );
      return payment;
    }

    if (refund.status === target || !canTransitionRefund(refund.status, target)) return payment;

    const now = this.deps.clock.now();
    const final = target === 'SUCCEEDED' || target === 'FAILED';
    await this.deps.refunds.update(
      tx,
      refund.id,
      {
        status: target,
        gatewayStatus: signal.rawStatus,
        ...(final ? { completedAt: now } : {}),
        ...(target === 'FAILED'
          ? { failureCode: 'GATEWAY_REFUSED', failureMessage: 'Refund refused by the provider' }
          : {}),
      },
      now,
    );
    await this.deps.payments.addEvent(tx, {
      paymentId: payment.id,
      type: 'refund.status_changed',
      source,
      data: {
        refundId: refund.id,
        from: refund.status,
        to: target,
        gatewayStatus: signal.rawStatus,
      },
      createdAt: now,
    });

    return target === 'SUCCEEDED' ? this.settleRefund(tx, payment, refund.amount, source) : payment;
  }

  async settleRefund(
    tx: Transaction,
    payment: PaymentRow,
    amount: number,
    source: EventSource,
  ): Promise<PaymentRow> {
    const refundedAmount = Math.min(payment.amount, payment.refundedAmount + amount);
    const next = statusAfterRefund(payment.amount, refundedAmount);

    if (!canTransition(payment.status, next)) {
      return this.deps.payments.update(tx, payment.id, { refundedAmount }, this.deps.clock.now());
    }

    return this.transition(tx, payment, next, source, {
      patch: { refundedAmount },
      data: { refundedAmount },
    });
  }

  private async resolveRefund(
    tx: Transaction,
    payment: PaymentRow,
    signal: GatewaySignal,
    target: RefundStatus,
  ): Promise<RefundRow | null> {
    if (signal.refundReference) {
      const refund = await this.deps.refunds.findByGatewayReference(tx, signal.refundReference);
      if (refund) return refund.paymentId === payment.id ? refund : null;
    }

    const open = await this.deps.refunds.findLatestOpen(tx, payment.id);
    if (open) return open;

    const remaining = payment.amount - payment.refundedAmount;
    if (target !== 'SUCCEEDED' || remaining <= 0 || !isRefundable(payment.status)) return null;

    const id = randomUUID();
    const reference = signal.refundReference ?? `ext${id.replaceAll('-', '')}`;
    const now = this.deps.clock.now();
    return this.deps.refunds.insert(tx, {
      id,
      paymentId: payment.id,
      merchantId: payment.merchantId,
      idempotencyKey: `external:${reference}`.slice(0, 128),
      requestFingerprint: '0'.repeat(64),
      amount: remaining,
      reason: 'Refund initiated outside the API',
      status: 'PROCESSING',
      gatewayReference: reference.slice(0, 64),
      createdAt: now,
      updatedAt: now,
    });
  }

  private async transition(
    tx: Transaction,
    payment: PaymentRow,
    to: PaymentStatus,
    source: EventSource,
    options: { patch?: Partial<NewPaymentRow>; data?: Record<string, unknown> } = {},
  ): Promise<PaymentRow> {
    const now = this.deps.clock.now();
    const updated = await this.deps.payments.update(
      tx,
      payment.id,
      {
        ...options.patch,
        status: to,
        ...(isAwaitingPayment(to) ? {} : { nextReconcileAt: null }),
      },
      now,
    );
    await this.deps.payments.addEvent(tx, {
      paymentId: payment.id,
      type: 'payment.status_changed',
      fromStatus: payment.status,
      toStatus: to,
      source,
      data: options.data ?? {},
      createdAt: now,
    });
    this.deps.logger.info(
      { paymentId: payment.id, from: payment.status, to, source },
      'Payment status changed',
    );
    return updated;
  }

  private enrichment(payment: PaymentRow, signal: GatewaySignal): Partial<NewPaymentRow> {
    const patch: Partial<NewPaymentRow> = {};
    if (signal.transactionId && signal.transactionId !== payment.gatewayTransactionId) {
      patch.gatewayTransactionId = signal.transactionId;
    }
    if (signal.rawStatus && signal.rawStatus !== payment.gatewayStatus) {
      patch.gatewayStatus = signal.rawStatus;
    }
    for (const [key, column] of Object.entries(INSTRUCTION_COLUMNS) as [
      keyof ChargeInstructions,
      (typeof INSTRUCTION_COLUMNS)[keyof ChargeInstructions],
    ][]) {
      const value = signal.instructions?.[key];
      if (value && !payment[column]) patch[column] = value;
    }
    return patch;
  }

  private async reportRejectedTransition(
    tx: Transaction,
    payment: PaymentRow,
    target: PaymentStatus,
    signal: GatewaySignal,
    source: EventSource,
  ): Promise<void> {
    const context = {
      paymentId: payment.id,
      from: payment.status,
      to: target,
      gatewayStatus: signal.rawStatus,
      source,
    };
    const requiresAttention =
      target === 'PAID' && (payment.status === 'FAILED' || payment.status === 'CANCELED');

    if (!requiresAttention) {
      this.deps.logger.info(context, 'Stale gateway status ignored');
      return;
    }

    this.deps.logger.error(context, 'Gateway reported payment for a closed payment');
    await this.deps.payments.addEvent(tx, {
      paymentId: payment.id,
      type: 'payment.transition_rejected',
      fromStatus: payment.status,
      toStatus: target,
      source,
      data: { gatewayStatus: signal.rawStatus },
      createdAt: this.deps.clock.now(),
    });
  }
}
