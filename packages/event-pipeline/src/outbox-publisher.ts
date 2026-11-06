// IEventPublisher backed by the outbox (ADR-05, P4 "event first").
// Gate Access calls publish() BEFORE unlocking. Once publish() resolves, the event is durable in the
// outbox: a lost connection to the broker delays delivery but cannot lose the event.
import {
  DomainError,
  fromEventMessage,
  toEventMessage,
  type DomainEvent,
  type EventId,
  type IClock,
  type IEventPublisher,
  type PublishResult,
} from "@tmc/domain";
import { OutboxStatus, type IOutboxStore } from "./outbox-store.ts";

export class OutboxEventPublisher implements IEventPublisher {
  constructor(
    private readonly outbox: IOutboxStore,
    private readonly clock: IClock,
  ) {}

  /**
   * STORED: new row. DUPLICATE: same eventId and identical content (a retried scan).
   * Throws DomainError("EVENT_ID_CONFLICT") for the same eventId with different content (a reused nonce),
   * and lets infrastructure errors from the store propagate. In both cases the gate must stay locked.
   */
  async publish(event: DomainEvent): Promise<PublishResult> {
    const payload = JSON.stringify(toEventMessage(event));
    const now = this.clock.now();
    const { inserted, record } = await this.outbox.add({
      eventId: event.eventId,
      kind: event.kind,
      payload,
      status: OutboxStatus.PENDING,
      attempts: 0,
      createdAt: now,
      nextAttemptAt: now,
    });

    if (inserted) return { eventId: event.eventId, status: "STORED" };
    if (record.payload === payload) return { eventId: event.eventId, status: "DUPLICATE" };
    throw new DomainError(
      "EVENT_ID_CONFLICT",
      `event ${event.eventId} is already stored with different content (reused scan nonce?)`,
    );
  }

  /** Lets Gate Access answer a retried scan with the original decision instead of deciding again. */
  async findStored(eventId: EventId): Promise<DomainEvent | null> {
    const row = await this.outbox.findById(eventId);
    return row ? fromEventMessage(JSON.parse(row.payload)) : null;
  }
}
