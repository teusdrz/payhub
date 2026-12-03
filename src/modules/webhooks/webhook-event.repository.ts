import { and, eq, sql } from 'drizzle-orm';
import { webhookEvents, type WebhookEventRow } from '../../infra/database/schema.js';
import type { Database } from '../../infra/database/types.js';

export type WebhookOutcome = 'PROCESSED' | 'IGNORED' | 'FAILED';

export class WebhookEventRepository {
  constructor(private readonly db: Database) {}

  async register(event: {
    provider: string;
    eventHash: string;
    gatewayReference: string | null;
    gatewayStatus: string | null;
    payload: Record<string, unknown>;
    receivedAt: Date;
  }): Promise<WebhookEventRow> {
    await this.db.insert(webhookEvents).values(event).onConflictDoNothing();

    const [row] = await this.db
      .update(webhookEvents)
      .set({ attempts: sql`${webhookEvents.attempts} + 1` })
      .where(
        and(
          eq(webhookEvents.provider, event.provider),
          eq(webhookEvents.eventHash, event.eventHash),
        ),
      )
      .returning();
    if (!row) throw new Error('Webhook event could not be registered');
    return row;
  }

  async complete(
    id: string,
    outcome: WebhookOutcome,
    details: { paymentId?: string | null; errorMessage?: string | null; processedAt: Date },
  ): Promise<void> {
    await this.db
      .update(webhookEvents)
      .set({
        status: outcome,
        paymentId: details.paymentId ?? null,
        errorMessage: details.errorMessage?.slice(0, 255) ?? null,
        processedAt: details.processedAt,
      })
      .where(eq(webhookEvents.id, id));
  }
}
