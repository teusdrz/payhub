import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  paymentEvents,
  payments,
  type NewPaymentEventRow,
  type NewPaymentRow,
  type PaymentEventRow,
  type PaymentRow,
} from '../../infra/database/schema.js';
import type { Database, Executor, Transaction } from '../../infra/database/types.js';
import type { Cursor } from '../../shared/cursor.js';
import {
  AWAITING_PAYMENT_STATUSES,
  type PaymentMethod,
  type PaymentStatus,
} from './domain/payment.js';

export interface PaymentListFilters {
  statuses?: PaymentStatus[];
  method?: PaymentMethod;
  externalReference?: string;
  createdFrom?: Date;
  createdTo?: Date;
  cursor?: Cursor;
  limit: number;
}

export class PaymentRepository {
  constructor(private readonly db: Database) {}

  async insert(executor: Executor, row: NewPaymentRow): Promise<PaymentRow> {
    const [created] = await executor.insert(payments).values(row).returning();
    if (!created) throw new Error('Payment insert returned no rows');
    return created;
  }

  async findById(id: string, executor: Executor = this.db): Promise<PaymentRow | null> {
    const [row] = await executor.select().from(payments).where(eq(payments.id, id)).limit(1);
    return row ?? null;
  }

  async findForMerchant(merchantId: string, id: string): Promise<PaymentRow | null> {
    const [row] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.id, id), eq(payments.merchantId, merchantId)))
      .limit(1);
    return row ?? null;
  }

  async findByIdempotencyKey(merchantId: string, key: string): Promise<PaymentRow | null> {
    const [row] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.merchantId, merchantId), eq(payments.idempotencyKey, key)))
      .limit(1);
    return row ?? null;
  }

  async findByGatewayReference(provider: string, reference: string): Promise<PaymentRow | null> {
    const [row] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.gatewayProvider, provider), eq(payments.gatewayReference, reference)))
      .limit(1);
    return row ?? null;
  }

  async lockById(tx: Transaction, id: string): Promise<PaymentRow | null> {
    const [row] = await tx
      .select()
      .from(payments)
      .where(eq(payments.id, id))
      .for('update')
      .limit(1);
    return row ?? null;
  }

  async update(
    executor: Executor,
    id: string,
    patch: Partial<NewPaymentRow>,
    now: Date,
  ): Promise<PaymentRow> {
    const [row] = await executor
      .update(payments)
      .set({ ...patch, updatedAt: now })
      .where(eq(payments.id, id))
      .returning();
    if (!row) throw new Error(`Payment ${id} disappeared during update`);
    return row;
  }

  async list(merchantId: string, filters: PaymentListFilters): Promise<PaymentRow[]> {
    const conditions: SQL[] = [eq(payments.merchantId, merchantId)];

    if (filters.statuses?.length) conditions.push(inArray(payments.status, filters.statuses));
    if (filters.method) conditions.push(eq(payments.method, filters.method));
    if (filters.externalReference) {
      conditions.push(eq(payments.externalReference, filters.externalReference));
    }
    if (filters.createdFrom) conditions.push(gte(payments.createdAt, filters.createdFrom));
    if (filters.createdTo) conditions.push(lte(payments.createdAt, filters.createdTo));
    if (filters.cursor) {
      const { createdAt, id } = filters.cursor;
      const keyset = or(
        lt(payments.createdAt, createdAt),
        and(eq(payments.createdAt, createdAt), lt(payments.id, id)),
      );
      if (keyset) conditions.push(keyset);
    }

    return this.db
      .select()
      .from(payments)
      .where(and(...conditions))
      .orderBy(desc(payments.createdAt), desc(payments.id))
      .limit(filters.limit + 1);
  }

  async addEvent(executor: Executor, event: NewPaymentEventRow): Promise<void> {
    await executor.insert(paymentEvents).values(event);
  }

  async listEvents(paymentId: string): Promise<PaymentEventRow[]> {
    return this.db
      .select()
      .from(paymentEvents)
      .where(eq(paymentEvents.paymentId, paymentId))
      .orderBy(asc(paymentEvents.createdAt), asc(paymentEvents.id));
  }

  async claimDueForReconciliation(
    now: Date,
    limit: number,
    leaseUntil: Date,
  ): Promise<PaymentRow[]> {
    const due = this.db
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          isNotNull(payments.nextReconcileAt),
          lte(payments.nextReconcileAt, now),
          inArray(payments.status, [...AWAITING_PAYMENT_STATUSES]),
        ),
      )
      .orderBy(asc(payments.nextReconcileAt))
      .limit(limit)
      .for('update', { skipLocked: true });

    const claimed = await this.db
      .update(payments)
      .set({
        nextReconcileAt: leaseUntil,
        reconcileAttempts: sql`${payments.reconcileAttempts} + 1`,
      })
      .where(inArray(payments.id, due))
      .returning();

    return claimed.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async scheduleReconciliation(id: string, at: Date | null): Promise<void> {
    await this.db.update(payments).set({ nextReconcileAt: at }).where(eq(payments.id, id));
  }
}
