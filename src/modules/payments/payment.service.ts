import { randomUUID } from 'node:crypto';
import type { PaymentEventRow, PaymentRow } from '../../infra/database/schema.js';
import { isUniqueViolation } from '../../infra/database/errors.js';
import type { Database } from '../../infra/database/types.js';
import type { Clock } from '../../shared/clock.js';
import { fingerprint } from '../../shared/crypto.js';
import { decodeCursor, encodeCursor } from '../../shared/cursor.js';
import { maskTaxDocument, type TaxDocument } from '../../shared/documents.js';
import { AppError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import type { PaymentMethod, PaymentStatus } from './domain/payment.js';
import { GatewayError, type PaymentGateway } from './domain/payment-gateway.js';
import type { PaymentRepository } from './payment.repository.js';
import type { PaymentStateService } from './payment-state.service.js';

export interface CreatePaymentCommand {
  method: PaymentMethod;
  amount: number;
  description: string;
  externalReference?: string | undefined;
  metadata?: Record<string, string> | undefined;
  customer: {
    name: string;
    email?: string | undefined;
    phone?: string | undefined;
    externalId?: string | undefined;
    document: TaxDocument;
  };
  billingAddress?: { zipCode: string } | undefined;
}

export interface ListPaymentsQuery {
  statuses?: PaymentStatus[] | undefined;
  method?: PaymentMethod | undefined;
  externalReference?: string | undefined;
  createdFrom?: Date | undefined;
  createdTo?: Date | undefined;
  cursor?: string | undefined;
  limit: number;
}

export interface PaymentPage {
  data: PaymentRow[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface CreatePaymentResult {
  payment: PaymentRow;
  replayed: boolean;
}

const IDEMPOTENCY_CONSTRAINT = 'payments_merchant_idempotency_key_uq';
const UNCERTAIN_RECHECK_SECONDS = 15;

export function toGatewayReference(paymentId: string): string {
  return paymentId.replaceAll('-', '');
}

export class PaymentService {
  constructor(
    private readonly deps: {
      db: Database;
      payments: PaymentRepository;
      state: PaymentStateService;
      gateway: PaymentGateway;
      clock: Clock;
      logger: Logger;
      firstReconcileAfterSeconds: number;
    },
  ) {}

  async create(
    merchantId: string,
    idempotencyKey: string,
    command: CreatePaymentCommand,
  ): Promise<CreatePaymentResult> {
    const requestFingerprint = fingerprint(command);

    const existing = await this.deps.payments.findByIdempotencyKey(merchantId, idempotencyKey);
    if (existing) return this.replay(existing, requestFingerprint);

    let payment: PaymentRow;
    try {
      payment = await this.register(merchantId, idempotencyKey, requestFingerprint, command);
    } catch (error) {
      if (!isUniqueViolation(error, IDEMPOTENCY_CONSTRAINT)) throw error;
      const winner = await this.deps.payments.findByIdempotencyKey(merchantId, idempotencyKey);
      if (!winner) throw error;
      return this.replay(winner, requestFingerprint);
    }

    return { payment: await this.submit(payment, command), replayed: false };
  }

  async get(merchantId: string, paymentId: string): Promise<PaymentRow> {
    const payment = await this.deps.payments.findForMerchant(merchantId, paymentId);
    if (!payment) throw AppError.notFound('Payment');
    return payment;
  }

  async list(merchantId: string, query: ListPaymentsQuery): Promise<PaymentPage> {
    if (query.createdFrom && query.createdTo && query.createdFrom > query.createdTo) {
      throw AppError.badRequest('INVALID_DATE_RANGE', 'createdFrom must be before createdTo');
    }

    const rows = await this.deps.payments.list(merchantId, {
      ...query,
      cursor: query.cursor ? decodeCursor(query.cursor) : undefined,
    });
    const hasMore = rows.length > query.limit;
    const data = hasMore ? rows.slice(0, query.limit) : rows;
    const last = data.at(-1);

    return {
      data,
      hasMore,
      nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
    };
  }

  async listEvents(merchantId: string, paymentId: string): Promise<PaymentEventRow[]> {
    const payment = await this.get(merchantId, paymentId);
    return this.deps.payments.listEvents(payment.id);
  }

  async sync(merchantId: string, paymentId: string): Promise<PaymentRow> {
    const payment = await this.get(merchantId, paymentId);
    try {
      const snapshot = await this.deps.gateway.getCharge(payment.gatewayReference);
      return await this.deps.state.apply(payment.id, snapshot, 'API');
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      if (error.kind === 'NOT_FOUND') {
        throw AppError.conflict(
          'PAYMENT_NOT_FOUND_AT_GATEWAY',
          'The payment provider has no record of this payment yet',
        );
      }
      throw AppError.badGateway('GATEWAY_ERROR', error.publicMessage);
    }
  }

  private async register(
    merchantId: string,
    idempotencyKey: string,
    requestFingerprint: string,
    command: CreatePaymentCommand,
  ): Promise<PaymentRow> {
    const id = randomUUID();
    const now = this.deps.clock.now();

    return this.deps.db.transaction(async (tx) => {
      const payment = await this.deps.payments.insert(tx, {
        id,
        merchantId,
        idempotencyKey,
        requestFingerprint,
        method: command.method,
        status: 'PENDING',
        amount: command.amount,
        currency: 'BRL',
        description: command.description,
        externalReference: command.externalReference ?? null,
        metadata: command.metadata ?? {},
        customerName: command.customer.name,
        customerEmail: command.customer.email ?? null,
        customerDocumentType: command.customer.document.type,
        customerDocumentMasked: maskTaxDocument(command.customer.document),
        gatewayProvider: this.deps.gateway.provider,
        gatewayReference: toGatewayReference(id),
        nextReconcileAt: new Date(now.getTime() + this.deps.firstReconcileAfterSeconds * 1000),
        createdAt: now,
        updatedAt: now,
      });
      await this.deps.payments.addEvent(tx, {
        paymentId: id,
        type: 'payment.created',
        toStatus: 'PENDING',
        source: 'API',
        data: { method: command.method, amount: command.amount },
        createdAt: now,
      });
      return payment;
    });
  }

  private async submit(payment: PaymentRow, command: CreatePaymentCommand): Promise<PaymentRow> {
    try {
      const snapshot = await this.deps.gateway.createCharge({
        reference: payment.gatewayReference,
        method: command.method,
        amount: command.amount,
        currency: 'BRL',
        description: command.description,
        customer: {
          id: command.customer.externalId ?? payment.gatewayReference,
          name: command.customer.name,
          email: command.customer.email ?? null,
          phone: command.customer.phone ?? null,
          document: command.customer.document,
        },
        ...(command.billingAddress ? { billingAddress: command.billingAddress } : {}),
      });
      return await this.deps.state.apply(payment.id, snapshot, 'API');
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      return this.handleSubmissionError(payment, error);
    }
  }

  private async handleSubmissionError(
    payment: PaymentRow,
    error: GatewayError,
  ): Promise<PaymentRow> {
    const context = { paymentId: payment.id, kind: error.kind, code: error.failureCode };

    if (error.kind === 'UNCERTAIN') {
      this.deps.logger.warn(
        context,
        'Payment submission outcome unknown, scheduling reconciliation',
      );
      await this.deps.state.recordEvent(payment.id, 'payment.submission_uncertain', 'API', {
        reason: error.message,
      });
      await this.deps.payments.scheduleReconciliation(
        payment.id,
        new Date(this.deps.clock.now().getTime() + UNCERTAIN_RECHECK_SECONDS * 1000),
      );
      return (await this.deps.payments.findById(payment.id)) ?? payment;
    }

    if (error.kind === 'CONFIGURATION') {
      this.deps.logger.error(context, 'Payment provider rejected merchant configuration');
    } else {
      this.deps.logger.warn(context, 'Payment rejected by provider');
    }

    return this.deps.state.fail(
      payment.id,
      { code: error.failureCode, message: error.publicMessage },
      'API',
    );
  }

  private replay(payment: PaymentRow, requestFingerprint: string): CreatePaymentResult {
    if (payment.requestFingerprint !== requestFingerprint) {
      throw AppError.unprocessable(
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was already used with a different request payload',
      );
    }
    return { payment, replayed: true };
  }
}
