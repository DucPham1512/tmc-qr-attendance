// In-memory stand-in for the message broker (RabbitMQ in the design). Each consumer has its own queue,
// retry schedule and dead-letter queue, like a fan-out exchange bound to one durable queue per consumer.
// Queues are declared when the broker is created, so a message published before its consumer subscribes
// waits in the queue instead of being lost.
// Delivery is at-least-once and not ordered: consumers must be idempotent on eventId (IAccessEventHandler).
import {
  fromEventMessage,
  type DomainEvent,
  type DomainEventMessage,
  type EventId,
  type IAccessEventHandler,
  type IClock,
} from "@tmc/domain";
import { DEFAULT_CONSUMER_RETRY, describeError, retryDelayMs, type RetryPolicy } from "./retry.ts";

/** What the relay needs from a broker. A RabbitMQ adapter would implement the same port. */
export interface IMessageBroker {
  /** Resolves once the broker has accepted the message. Throws when the broker cannot be reached. */
  publish(message: DomainEventMessage): Promise<void>;
}

export class BrokerUnavailableError extends Error {
  override readonly name = "BrokerUnavailableError";
}

export interface DeadLetter {
  readonly subscription: string;
  readonly eventId: EventId | null;
  /** Raw message text, kept so an operator can inspect and requeue it. */
  readonly payload: string;
  readonly attempts: number;
  readonly lastError: string;
  readonly deadAt: Date;
}

export interface BrokerOptions {
  /** Durable queues, one per consumer (e.g. "attendance", "audit"). Messages wait here until a handler subscribes. */
  readonly queues: readonly string[];
  /** Default retry policy for consumers (DEFAULT_CONSUMER_RETRY); `subscribe` can override it per queue. */
  readonly retry?: RetryPolicy;
  /**
   * Longest a consumer may take for one message. A handler that has not settled by then counts as a
   * failure (retry, then dead-letter), so a hung database call cannot hold the message forever.
   */
  readonly handlerTimeoutMs?: number;
}

export const DEFAULT_HANDLER_TIMEOUT_MS = 5_000;

export class HandlerTimeoutError extends Error {
  override readonly name = "HandlerTimeoutError";
}

const EMPTY_REPORT: DispatchReport = { delivered: 0, retried: 0, deadLettered: 0 };

export interface DispatchReport {
  readonly delivered: number;
  readonly retried: number;
  readonly deadLettered: number;
}

interface QueuedMessage {
  readonly eventId: EventId | null;
  readonly payload: string;
  readonly attempts: number;
  readonly nextAttemptAt: number;
}

interface Subscription {
  readonly name: string;
  /** `undefined` until a consumer subscribes; messages keep queuing meanwhile. */
  handler: IAccessEventHandler | undefined;
  retry: RetryPolicy;
  queue: QueuedMessage[];
  readonly deadLetters: DeadLetter[];
  /** One flag per queue: a slow consumer only delays its own queue. */
  dispatching: boolean;
}

export class InMemoryBroker implements IMessageBroker {
  private readonly subscriptions = new Map<string, Subscription>();
  private available = true;
  private timer: ReturnType<typeof setInterval> | undefined;

  private readonly defaultRetry: RetryPolicy;
  private readonly handlerTimeoutMs: number;

  constructor(
    private readonly clock: IClock,
    options: BrokerOptions,
  ) {
    this.defaultRetry = options.retry ?? DEFAULT_CONSUMER_RETRY;
    this.handlerTimeoutMs = options.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
    for (const name of options.queues) this.declareQueue(name);
  }

  /**
   * Declares a durable queue (operator action when a new consumer is added). It receives every message
   * published from now on, even before a handler subscribes. Declaring an existing queue does nothing.
   */
  declareQueue(name: string): void {
    if (this.subscriptions.has(name)) return;
    this.subscriptions.set(name, { name, handler: undefined, retry: this.defaultRetry, queue: [], deadLetters: [], dispatching: false });
  }

  /** Attaches a consumer to a declared queue. Messages already waiting there are delivered on the next dispatch. */
  subscribe(name: string, handler: IAccessEventHandler, retry: RetryPolicy = this.defaultRetry): void {
    const sub = this.get(name);
    if (sub.handler) throw new Error(`queue "${name}" already has a consumer`);
    sub.handler = handler;
    sub.retry = retry;
  }

  /** Simulates a lost connection to the broker (issue 1 of the assignment). */
  setAvailable(available: boolean): void {
    this.available = available;
  }

  async publish(message: DomainEventMessage): Promise<void> {
    if (!this.available) throw new BrokerUnavailableError("broker unreachable");
    // Accepting a message that no queue holds would let the relay mark it PUBLISHED and lose it.
    if (this.subscriptions.size === 0) throw new BrokerUnavailableError("no queues declared");
    const payload = JSON.stringify(message);
    const now = this.clock.now().getTime();
    for (const sub of this.subscriptions.values()) {
      sub.queue.push({ eventId: message.eventId, payload, attempts: 0, nextAttemptAt: now });
    }
  }

  /**
   * Delivers every due message once to its consumer. Resolve = ack; throw or time out = retry later with
   * backoff, dead-letter after `maxAttempts`. A message that cannot be parsed is dead-lettered at once
   * (poison message). Queues are dispatched independently, so one slow consumer does not delay the others.
   */
  async dispatchOnce(): Promise<DispatchReport> {
    const reports = await Promise.all([...this.subscriptions.values()].map((sub) => this.dispatchQueue(sub)));
    return reports.reduce(
      (sum, r) => ({
        delivered: sum.delivered + r.delivered,
        retried: sum.retried + r.retried,
        deadLettered: sum.deadLettered + r.deadLettered,
      }),
      EMPTY_REPORT,
    );
  }

  private async dispatchQueue(sub: Subscription): Promise<DispatchReport> {
    const handler = sub.handler;
    if (!handler || sub.dispatching) return EMPTY_REPORT; // no consumer yet, or still busy with the last round
    sub.dispatching = true;
    let delivered = 0;
    let retried = 0;
    let deadLettered = 0;
    try {
      const now = this.clock.now();
      const due = sub.queue.filter((m) => m.nextAttemptAt <= now.getTime());
      sub.queue = sub.queue.filter((m) => m.nextAttemptAt > now.getTime());

      for (const message of due) {
        let event: DomainEvent;
        try {
          event = fromEventMessage(JSON.parse(message.payload));
        } catch (error) {
          sub.deadLetters.push(this.deadLetter(sub, message, message.attempts + 1, error));
          deadLettered++;
          continue;
        }

        try {
          await this.withTimeout(handler.handle(event), sub.name);
          delivered++;
        } catch (error) {
          const attempts = message.attempts + 1;
          if (attempts >= sub.retry.maxAttempts) {
            sub.deadLetters.push(this.deadLetter(sub, message, attempts, error));
            deadLettered++;
          } else {
            sub.queue.push({ ...message, attempts, nextAttemptAt: now.getTime() + retryDelayMs(sub.retry, attempts) });
            retried++;
          }
        }
      }
    } finally {
      sub.dispatching = false;
    }
    return { delivered, retried, deadLettered };
  }

  /**
   * Real wall-clock timer, not the injected IClock: it guards against a promise that never settles.
   * A handler that finishes after its timeout has been retried may run twice, which consumers already
   * tolerate (idempotent on eventId).
   */
  private async withTimeout(work: Promise<void>, queue: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new HandlerTimeoutError(`consumer "${queue}" did not finish within ${this.handlerTimeoutMs} ms`)),
        this.handlerTimeoutMs,
      );
    });
    try {
      await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Messages waiting (including those waiting for a retry) in one subscription's queue. */
  pending(subscription: string): number {
    return this.get(subscription).queue.length;
  }

  deadLetters(subscription: string): readonly DeadLetter[] {
    return [...this.get(subscription).deadLetters];
  }

  /** Operator action after fixing the cause: moves a dead letter back to the queue with a fresh attempt count. */
  requeueDeadLetter(subscription: string, eventId: EventId): boolean {
    const sub = this.get(subscription);
    const index = sub.deadLetters.findIndex((d) => d.eventId === eventId);
    if (index < 0) return false;
    const [dead] = sub.deadLetters.splice(index, 1);
    sub.queue.push({ eventId, payload: dead!.payload, attempts: 0, nextAttemptAt: this.clock.now().getTime() });
    return true;
  }

  /** Runs dispatchOnce every `intervalMs` (for the running app; tests call dispatchOnce directly). */
  start(intervalMs = 100): void {
    this.stop();
    this.timer = setInterval(() => void this.dispatchOnce(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private get(name: string): Subscription {
    const sub = this.subscriptions.get(name);
    if (!sub) throw new Error(`unknown queue "${name}" (declare it first)`);
    return sub;
  }

  private deadLetter(sub: Subscription, message: QueuedMessage, attempts: number, error: unknown): DeadLetter {
    return {
      subscription: sub.name,
      eventId: message.eventId,
      payload: message.payload,
      attempts,
      lastError: describeError(error),
      deadAt: this.clock.now(),
    };
  }
}
