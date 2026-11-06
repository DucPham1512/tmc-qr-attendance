// @tmc/event-pipeline — Outbox IEventPublisher, in-memory broker, relay with retry, dead-letter queue
// Task C5 (owner: M4). Public API of this module: export only what other modules may use.
// Other modules must import from "@tmc/event-pipeline", never from files inside src/ (ADR-01 compliance rule).
//
//   Gate Access --publish--> OutboxEventPublisher --> outbox (IOutboxStore)
//   OutboxRelay --polls outbox--> IMessageBroker (InMemoryBroker) --queue per consumer--> IAccessEventHandler
//   retry with exponential backoff; consumer failures end in a dead-letter queue; delivery is at-least-once.

export { OutboxStatus, InMemoryOutboxStore } from "./outbox-store.ts";
export type { OutboxRecord, IOutboxStore } from "./outbox-store.ts";
export { OutboxEventPublisher } from "./outbox-publisher.ts";
export { OutboxRelay } from "./relay.ts";
export type { RelayOptions, RelayReport } from "./relay.ts";
export { InMemoryBroker, BrokerUnavailableError, HandlerTimeoutError, DEFAULT_HANDLER_TIMEOUT_MS } from "./broker.ts";
export type { IMessageBroker, BrokerOptions, DeadLetter, DispatchReport } from "./broker.ts";
export { DEFAULT_RELAY_RETRY, DEFAULT_CONSUMER_RETRY, retryDelayMs } from "./retry.ts";
export type { RetryPolicy } from "./retry.ts";
export { createInMemoryEventPipeline } from "./pipeline.ts";
export type { InMemoryEventPipeline, EventPipelineOptions } from "./pipeline.ts";
