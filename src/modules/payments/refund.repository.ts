import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { refunds, type NewRefundRow, type RefundRow } from '../../infra/database/schema.js';
import type { Database, Executor } from '../../infra/database/types.js';
import { OPEN_REFUND_STATUSES } from './domain/refund.js';

export class RefundRepository {
  constructor(private readonly db: Database) {}

  async insert(executor: Executor, row: NewRefundRow): Promise<RefundRow> {
    const [created] = await executor.insert(refunds).values(row).returning();
    if (!created) throw new Error('Refund insert returned no rows');
    return created;
  }

  async findById(id: string, executor: Executor = this.db): Promise<RefundRow | null> {
    const [row] = await executor.select().from(refunds).where(eq(refunds.id, id)).limit(1);
    return row ?? null;
  }

  async findByIdempotencyKey(merchantId: string, key: string): Promise<RefundRow | null> {
    const [row] = await this.db
      .select()
      .from(refunds)
      .where(and(eq(refunds.merchantId, merchantId), eq(refunds.idempotencyKey, key)))
      .limit(1);
    return row ?? null;
  }

  async findByGatewayReference(executor: Executor, reference: string): Promise<RefundRow | null> {
    const [row] = await executor
      .select()
      .from(refunds)
      .where(eq(refunds.gatewayReference, reference))
      .limit(1);
    return row ?? null;
  }

  async findLatestOpen(executor: Executor, paymentId: string): Promise<RefundRow | null> {
    const [row] = await executor
      .select()
      .from(refunds)
      .where(
        and(eq(refunds.paymentId, paymentId), inArray(refunds.status, [...OPEN_REFUND_STATUSES])),
      )
      .orderBy(desc(refunds.createdAt))
      .limit(1);
    return row ?? null;
  }

  async listForPayment(paymentId: string): Promise<RefundRow[]> {
    return this.db
      .select()
      .from(refunds)
      .where(eq(refunds.paymentId, paymentId))
      .orderBy(asc(refunds.createdAt), asc(refunds.id));
  }

  async update(
    executor: Executor,
    id: string,
    patch: Partial<NewRefundRow>,
    now: Date,
  ): Promise<RefundRow> {
    const [row] = await executor
      .update(refunds)
      .set({ ...patch, updatedAt: now })
      .where(eq(refunds.id, id))
      .returning();
    if (!row) throw new Error(`Refund ${id} disappeared during update`);
    return row;
  }
}
