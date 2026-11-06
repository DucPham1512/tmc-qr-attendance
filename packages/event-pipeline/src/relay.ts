// Outbox relay: moves PENDING outbox rows to the broker. If the broker cannot be reached, rows stay
// PENDING and are retried with backoff, without limit: the outbox never drops an event (NFR "no loss").
// A crash between "broker accepted" and "row marked PUBLISHED" sends the row again: at-least-once.
import type { DomainEventMessage, IClock } from "@tmc/domain";
import type { IMessageBroker } from "./broker.ts";
import { OutboxStatus, type IOutboxStore } from "./outbox-store.ts";
import { DEFAULT_RETRY_POLICY, describeError, retryDelayMs, type RetryPolicy } from "./retry.ts";

export interface RelayOptions {
  readonly batchSize?: number;
  readonly retry?: RetryPolicy;
}

export interface RelayReport {
  readonly published: number;
  readonly failed: number;
}

export class OutboxRelay {
  private readonly batchSize: number;
  private readonly retry: RetryPolicy;
  private running = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly outbox: IOutboxStore,
    private readonly broker: IMessageBroker,
    private readonly clock: IClock,
    options: RelayOptions = {},
  ) {
    this.batchSize = options.batchSize ?? 100;
    this.retry = options.retry ?? DEFAULT_RETRY_POLICY;
  }

  /**
   * Sends every due row once. Stops the batch at the first failure: the broker is most likely down, so
   * trying the other rows now would only use up their attempts.
   */
  async runOnce(): Promise<RelayReport> {
    if (this.running) return { published: 0, failed: 0 };
    this.running = true;
    let published = 0;
    let failed = 0;
    try {
      const now = this.clock.now();
      for (const row of await this.outbox.findDue(now, this.batchSize)) {
        try {
          await this.broker.publish(JSON.parse(row.payload) as DomainEventMessage);
        } catch (error) {
          const attempts = row.attempts + 1;
          await this.outbox.save({
            ...row,
            attempts,
            nextAttemptAt: new Date(now.getTime() + retryDelayMs(this.retry, attempts)),
            lastError: describeError(error),
          });
          failed++;
          break;
        }
        await this.outbox.save({ ...row, status: OutboxStatus.PUBLISHED, publishedAt: now });
        published++;
      }
    } finally {
      this.running = false;
    }
    return { published, failed };
  }

  /** Polls the outbox every `intervalMs` (for the running app; tests call runOnce directly). */
  start(intervalMs = 100): void {
    this.stop();
    this.timer = setInterval(() => void this.runOnce().catch(() => undefined), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
