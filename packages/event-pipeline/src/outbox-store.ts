// Outbox table (ADR-05). On the site cell it lives in the same database as the access decision, so the
// decision and its event are stored together; the relay forwards rows to the broker later.
import type { EventId } from "@tmc/domain";

export const OutboxStatus = {
  PENDING: "PENDING", // stored, not yet accepted by the broker
  PUBLISHED: "PUBLISHED", // the broker accepted it; consumers get it from their queues
} as const;
export type OutboxStatus = (typeof OutboxStatus)[keyof typeof OutboxStatus];

export interface OutboxRecord {
  readonly eventId: EventId;
  readonly kind: "ACCESS" | "PASSAGE";
  /** The event as JSON (DomainEventMessage). Stored as text, exactly like a database column. */
  readonly payload: string;
  readonly status: OutboxStatus;
  /** Failed attempts to hand the row to the broker. */
  readonly attempts: number;
  readonly createdAt: Date;
  readonly nextAttemptAt: Date;
  readonly publishedAt?: Date;
  readonly lastError?: string;
}

export interface IOutboxStore {
  /**
   * Inserts the record unless one with the same eventId exists (unique key). Atomic.
   * Returns the stored record in both cases, so the caller can compare contents.
   */
  add(record: OutboxRecord): Promise<{ readonly inserted: boolean; readonly record: OutboxRecord }>;
  /** PENDING rows with nextAttemptAt <= now, oldest first. */
  findDue(now: Date, limit: number): Promise<readonly OutboxRecord[]>;
  save(record: OutboxRecord): Promise<void>;
  findById(eventId: EventId): Promise<OutboxRecord | null>;
  countByStatus(): Promise<Readonly<Record<OutboxStatus, number>>>;
}

export class InMemoryOutboxStore implements IOutboxStore {
  private readonly rows = new Map<EventId, OutboxRecord>();

  async add(record: OutboxRecord): Promise<{ inserted: boolean; record: OutboxRecord }> {
    const existing = this.rows.get(record.eventId);
    if (existing) return { inserted: false, record: existing };
    this.rows.set(record.eventId, record);
    return { inserted: true, record };
  }

  async findDue(now: Date, limit: number): Promise<readonly OutboxRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.status === OutboxStatus.PENDING && r.nextAttemptAt.getTime() <= now.getTime())
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
  }

  async save(record: OutboxRecord): Promise<void> {
    this.rows.set(record.eventId, record);
  }

  async findById(eventId: EventId): Promise<OutboxRecord | null> {
    return this.rows.get(eventId) ?? null;
  }

  async countByStatus(): Promise<Record<OutboxStatus, number>> {
    const counts = { PENDING: 0, PUBLISHED: 0 };
    for (const row of this.rows.values()) counts[row.status]++;
    return counts;
  }
}
