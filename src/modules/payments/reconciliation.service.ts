import type { PaymentRow } from '../../infra/database/schema.js';
import type { Clock } from '../../shared/clock.js';
import type { Logger } from '../../shared/logger.js';
import { isAwaitingPayment } from './domain/payment.js';
import { GatewayError, type PaymentGateway } from './domain/payment-gateway.js';
import type { PaymentRepository } from './payment.repository.js';
import type { PaymentStateService } from './payment-state.service.js';

export interface ReconciliationSettings {
  batchSize: number;
  firstCheckSeconds: number;
  maxBackoffSeconds: number;
  abandonPendingAfterMinutes: number;
  maxPaymentAgeHours: number;
}

const LEASE_SECONDS = 300;

export class ReconciliationService {
  constructor(
    private readonly deps: {
      payments: PaymentRepository;
      state: PaymentStateService;
      gateway: PaymentGateway;
      clock: Clock;
      logger: Logger;
      settings: ReconciliationSettings;
    },
  ) {}

  async runOnce(): Promise<number> {
    const now = this.deps.clock.now();
    const due = await this.deps.payments.claimDueForReconciliation(
      now,
      this.deps.settings.batchSize,
      new Date(now.getTime() + LEASE_SECONDS * 1000),
    );

    for (const payment of due) {
      try {
        await this.reconcile(payment, now);
      } catch (error) {
        this.deps.logger.error({ err: error, paymentId: payment.id }, 'Reconciliation failed');
      }
    }

    if (due.length > 0)
      this.deps.logger.info({ count: due.length }, 'Reconciliation batch finished');
    return due.length;
  }

  private async reconcile(payment: PaymentRow, now: Date): Promise<void> {
    const ageMs = now.getTime() - payment.createdAt.getTime();

    if (ageMs > this.deps.settings.maxPaymentAgeHours * 3_600_000) {
      this.deps.logger.warn({ paymentId: payment.id }, 'Payment too old, reconciliation stopped');
      await this.deps.payments.scheduleReconciliation(payment.id, null);
      return;
    }

    try {
      const snapshot = await this.deps.gateway.getCharge(payment.gatewayReference);
      const updated = await this.deps.state.apply(payment.id, snapshot, 'RECONCILER');
      await this.scheduleNext(updated, now);
    } catch (error) {
      const abandon =
        error instanceof GatewayError &&
        error.kind === 'NOT_FOUND' &&
        payment.status === 'PENDING' &&
        ageMs > this.deps.settings.abandonPendingAfterMinutes * 60_000;

      if (abandon) {
        await this.deps.state.fail(
          payment.id,
          {
            code: 'GATEWAY_NOT_FOUND',
            message: 'The payment provider never registered this payment',
          },
          'RECONCILER',
        );
        return;
      }

      this.deps.logger.warn(
        { paymentId: payment.id, kind: error instanceof GatewayError ? error.kind : 'UNEXPECTED' },
        'Reconciliation attempt failed, rescheduling',
      );
      await this.scheduleNext(payment, now);
    }
  }

  private async scheduleNext(payment: PaymentRow, now: Date): Promise<void> {
    if (!isAwaitingPayment(payment.status)) {
      await this.deps.payments.scheduleReconciliation(payment.id, null);
      return;
    }
    const { firstCheckSeconds, maxBackoffSeconds } = this.deps.settings;
    const exponent = Math.min(Math.max(payment.reconcileAttempts - 1, 0), 16);
    const delaySeconds = Math.min(firstCheckSeconds * 2 ** exponent, maxBackoffSeconds);
    await this.deps.payments.scheduleReconciliation(
      payment.id,
      new Date(now.getTime() + delaySeconds * 1000),
    );
  }
}

export class ReconciliationWorker {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = true;

  constructor(
    private readonly service: ReconciliationService,
    private readonly intervalMs: number,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(1_000);
    this.logger.info({ intervalMs: this.intervalMs }, 'Reconciliation worker started');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.service
        .runOnce()
        .catch((error: unknown) => this.logger.error({ err: error }, 'Reconciliation cycle failed'))
        .finally(() => {
          this.running = null;
          this.schedule(this.intervalMs);
        });
    }, delay);
    this.timer.unref();
  }
}
