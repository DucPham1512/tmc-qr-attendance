// Convenience wiring of the whole in-memory pipeline for the composition root, the demo and tests.
import type { IClock } from "@tmc/domain";
import { InMemoryBroker } from "./broker.ts";
import { OutboxEventPublisher } from "./outbox-publisher.ts";
import { InMemoryOutboxStore } from "./outbox-store.ts";
import { OutboxRelay } from "./relay.ts";
import type { RetryPolicy } from "./retry.ts";

export interface InMemoryEventPipeline {
  readonly outbox: InMemoryOutboxStore;
  readonly publisher: OutboxEventPublisher;
  readonly broker: InMemoryBroker;
  readonly relay: OutboxRelay;
  /**
   * Runs relay and broker until nothing more is due right now (messages waiting for a later retry stay queued).
   * Lets the demo and tests see the result of a scan without timers.
   */
  flush(maxRounds?: number): Promise<void>;
  /** Starts both pollers (running app). */
  start(intervalMs?: number): void;
  stop(): void;
}

export interface EventPipelineOptions {
  /** One durable queue per consumer, declared before anything is published (e.g. ["attendance", "audit"]). */
  readonly queues: readonly string[];
  /** Outbox -> broker. Defaults to DEFAULT_RELAY_RETRY (no limit). */
  readonly relayRetry?: RetryPolicy;
  /** Broker -> consumer. Defaults to DEFAULT_CONSUMER_RETRY (about 4 minutes before dead-lettering). */
  readonly consumerRetry?: RetryPolicy;
  readonly handlerTimeoutMs?: number;
}

export function createInMemoryEventPipeline(clock: IClock, options: EventPipelineOptions): InMemoryEventPipeline {
  const outbox = new InMemoryOutboxStore();
  const publisher = new OutboxEventPublisher(outbox, clock);
  const broker = new InMemoryBroker(clock, {
    queues: options.queues,
    ...(options.consumerRetry && { retry: options.consumerRetry }),
    ...(options.handlerTimeoutMs !== undefined && { handlerTimeoutMs: options.handlerTimeoutMs }),
  });
  const relay = new OutboxRelay(outbox, broker, clock, options.relayRetry ? { retry: options.relayRetry } : {});

  return {
    outbox,
    publisher,
    broker,
    relay,
    async flush(maxRounds = 20) {
      for (let round = 0; round < maxRounds; round++) {
        const relayed = await relay.runOnce();
        const dispatched = await broker.dispatchOnce();
        if (relayed.published + relayed.failed + dispatched.delivered + dispatched.retried + dispatched.deadLettered === 0) {
          return;
        }
      }
    },
    start(intervalMs = 100) {
      relay.start(intervalMs);
      broker.start(intervalMs);
    },
    stop() {
      relay.stop();
      broker.stop();
    },
  };
}
