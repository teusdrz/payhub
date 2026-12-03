import type { AppConfig } from './config/config.js';
import type { Database } from './infra/database/types.js';
import { MerchantService } from './modules/merchants/merchant.service.js';
import type { PaymentGateway } from './modules/payments/domain/payment-gateway.js';
import { PaymentRepository } from './modules/payments/payment.repository.js';
import { PaymentService } from './modules/payments/payment.service.js';
import { PaymentStateService } from './modules/payments/payment-state.service.js';
import { ReconciliationService } from './modules/payments/reconciliation.service.js';
import { RefundRepository } from './modules/payments/refund.repository.js';
import { RefundService } from './modules/payments/refund.service.js';
import { PagsmileWebhookService } from './modules/webhooks/pagsmile-webhook.service.js';
import { WebhookEventRepository } from './modules/webhooks/webhook-event.repository.js';
import { systemClock, type Clock } from './shared/clock.js';
import type { Logger } from './shared/logger.js';

export interface ContainerDependencies {
  config: AppConfig;
  db: Database;
  gateway: PaymentGateway;
  logger: Logger;
  clock?: Clock;
}

export function createContainer({
  config,
  db,
  gateway,
  logger,
  clock = systemClock,
}: ContainerDependencies) {
  const paymentRepository = new PaymentRepository(db);
  const refundRepository = new RefundRepository(db);

  const state = new PaymentStateService({
    db,
    payments: paymentRepository,
    refunds: refundRepository,
    clock,
    logger: logger.child({ component: 'payment-state' }),
  });

  return {
    merchants: new MerchantService(db, clock),
    payments: new PaymentService({
      db,
      payments: paymentRepository,
      state,
      gateway,
      clock,
      logger: logger.child({ component: 'payments' }),
      firstReconcileAfterSeconds: config.reconciler.firstCheckSeconds,
    }),
    refunds: new RefundService({
      db,
      payments: paymentRepository,
      refunds: refundRepository,
      state,
      gateway,
      clock,
      logger: logger.child({ component: 'refunds' }),
    }),
    reconciliation: new ReconciliationService({
      payments: paymentRepository,
      state,
      gateway,
      clock,
      logger: logger.child({ component: 'reconciler' }),
      settings: config.reconciler,
    }),
    webhooks: new PagsmileWebhookService({
      payments: paymentRepository,
      state,
      events: new WebhookEventRepository(db),
      clock,
      logger: logger.child({ component: 'webhooks' }),
      appId: config.pagsmile.appId,
      secret: config.pagsmile.webhookSecret,
      toleranceSeconds: config.pagsmile.webhookToleranceSeconds,
    }),
  };
}

export type Container = ReturnType<typeof createContainer>;
