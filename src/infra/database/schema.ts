import { sql } from 'drizzle-orm';
import {
  boolean,
  char,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { PAYMENT_METHODS, PAYMENT_STATUSES } from '../../modules/payments/domain/payment.js';
import { REFUND_STATUSES } from '../../modules/payments/domain/refund.js';

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
};

export const paymentMethodEnum = pgEnum('payment_method', PAYMENT_METHODS);
export const paymentStatusEnum = pgEnum('payment_status', PAYMENT_STATUSES);
export const refundStatusEnum = pgEnum('refund_status', REFUND_STATUSES);
export const eventSourceEnum = pgEnum('event_source', ['API', 'WEBHOOK', 'RECONCILER']);
export const webhookEventStatusEnum = pgEnum('webhook_event_status', [
  'RECEIVED',
  'PROCESSED',
  'IGNORED',
  'FAILED',
]);

export const merchants = pgTable('merchants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 120 }).notNull(),
  apiKeyHash: char('api_key_hash', { length: 64 }).notNull().unique('merchants_api_key_hash_uq'),
  apiKeyPrefix: varchar('api_key_prefix', { length: 16 }).notNull(),
  active: boolean('active').notNull().default(true),
  ...timestamps,
});

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'restrict' }),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull(),
    requestFingerprint: char('request_fingerprint', { length: 64 }).notNull(),
    method: paymentMethodEnum('method').notNull(),
    status: paymentStatusEnum('status').notNull(),
    amount: integer('amount').notNull(),
    refundedAmount: integer('refunded_amount').notNull().default(0),
    currency: char('currency', { length: 3 }).notNull().default('BRL'),
    description: varchar('description', { length: 128 }).notNull(),
    externalReference: varchar('external_reference', { length: 64 }),
    metadata: jsonb('metadata').$type<Record<string, string>>().notNull().default({}),
    customerName: varchar('customer_name', { length: 120 }).notNull(),
    customerEmail: varchar('customer_email', { length: 120 }),
    customerDocumentType: varchar('customer_document_type', { length: 4 })
      .$type<'CPF' | 'CNPJ'>()
      .notNull(),
    customerDocumentMasked: varchar('customer_document_masked', { length: 32 }).notNull(),
    gatewayProvider: varchar('gateway_provider', { length: 32 }).notNull(),
    gatewayReference: varchar('gateway_reference', { length: 64 }).notNull(),
    gatewayTransactionId: varchar('gateway_transaction_id', { length: 64 }),
    gatewayStatus: varchar('gateway_status', { length: 32 }),
    pixQrCode: text('pix_qr_code'),
    pixQrCodeUrl: text('pix_qr_code_url'),
    boletoBarcode: varchar('boleto_barcode', { length: 64 }),
    boletoDigitableLine: varchar('boleto_digitable_line', { length: 64 }),
    checkoutUrl: text('checkout_url'),
    failureCode: varchar('failure_code', { length: 64 }),
    failureMessage: varchar('failure_message', { length: 255 }),
    paidAt: timestamp('paid_at', { withTimezone: true, precision: 3 }),
    reconcileAttempts: integer('reconcile_attempts').notNull().default(0),
    nextReconcileAt: timestamp('next_reconcile_at', { withTimezone: true, precision: 3 }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('payments_merchant_idempotency_key_uq').on(table.merchantId, table.idempotencyKey),
    uniqueIndex('payments_gateway_reference_uq').on(table.gatewayProvider, table.gatewayReference),
    index('payments_merchant_created_idx').on(
      table.merchantId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('payments_merchant_external_reference_idx').on(table.merchantId, table.externalReference),
    index('payments_reconcile_idx')
      .on(table.nextReconcileAt)
      .where(sql`${table.nextReconcileAt} IS NOT NULL`),
    check('payments_amount_positive_ck', sql`${table.amount} > 0`),
    check(
      'payments_refunded_amount_range_ck',
      sql`${table.refundedAmount} >= 0 AND ${table.refundedAmount} <= ${table.amount}`,
    ),
  ],
);

export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payments.id, { onDelete: 'restrict' }),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'restrict' }),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull(),
    requestFingerprint: char('request_fingerprint', { length: 64 }).notNull(),
    amount: integer('amount').notNull(),
    reason: varchar('reason', { length: 255 }),
    status: refundStatusEnum('status').notNull(),
    gatewayReference: varchar('gateway_reference', { length: 64 }).notNull(),
    gatewayStatus: varchar('gateway_status', { length: 32 }),
    failureCode: varchar('failure_code', { length: 64 }),
    failureMessage: varchar('failure_message', { length: 255 }),
    completedAt: timestamp('completed_at', { withTimezone: true, precision: 3 }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('refunds_merchant_idempotency_key_uq').on(table.merchantId, table.idempotencyKey),
    uniqueIndex('refunds_gateway_reference_uq').on(table.gatewayReference),
    index('refunds_payment_created_idx').on(table.paymentId, table.createdAt),
    check('refunds_amount_positive_ck', sql`${table.amount} > 0`),
  ],
);

export const paymentEvents = pgTable(
  'payment_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payments.id, { onDelete: 'cascade' }),
    type: varchar('type', { length: 64 }).notNull(),
    fromStatus: paymentStatusEnum('from_status'),
    toStatus: paymentStatusEnum('to_status'),
    source: eventSourceEnum('source').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (table) => [index('payment_events_payment_created_idx').on(table.paymentId, table.createdAt)],
);

export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: varchar('provider', { length: 32 }).notNull(),
    eventHash: char('event_hash', { length: 64 }).notNull(),
    paymentId: uuid('payment_id').references(() => payments.id, { onDelete: 'set null' }),
    gatewayReference: varchar('gateway_reference', { length: 64 }),
    gatewayStatus: varchar('gateway_status', { length: 32 }),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: webhookEventStatusEnum('status').notNull().default('RECEIVED'),
    attempts: integer('attempts').notNull().default(0),
    errorMessage: varchar('error_message', { length: 255 }),
    receivedAt: timestamp('received_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true, precision: 3 }),
  },
  (table) => [
    uniqueIndex('webhook_events_provider_hash_uq').on(table.provider, table.eventHash),
    index('webhook_events_payment_idx').on(table.paymentId),
  ],
);

export type MerchantRow = typeof merchants.$inferSelect;
export type PaymentRow = typeof payments.$inferSelect;
export type NewPaymentRow = typeof payments.$inferInsert;
export type RefundRow = typeof refunds.$inferSelect;
export type NewRefundRow = typeof refunds.$inferInsert;
export type PaymentEventRow = typeof paymentEvents.$inferSelect;
export type NewPaymentEventRow = typeof paymentEvents.$inferInsert;
export type WebhookEventRow = typeof webhookEvents.$inferSelect;
