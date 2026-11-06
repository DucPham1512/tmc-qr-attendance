// Retry timing shared by the outbox relay (outbox -> broker) and the broker (broker -> consumer).

export interface RetryPolicy {
  /** Delivery attempts before a message is dead-lettered. The relay never gives up (the outbox never drops an event). */
  readonly maxAttempts: number;
  /** Delay after the first failure; doubles after each further failure. */
  readonly baseDelayMs: number;
  /** Upper bound of the delay. */
  readonly maxDelayMs: number;
}

/** Outbox -> broker: short delays so events flow soon after the broker returns, and no limit. */
export const DEFAULT_RELAY_RETRY: RetryPolicy = {
  maxAttempts: Number.POSITIVE_INFINITY,
  baseDelayMs: 200,
  maxDelayMs: 5_000,
};

/**
 * Broker -> consumer: long enough to ride out a database restart or failover. Delays 1, 2, 4, 8, 16, 32,
 * 60, 60, 60 s, so a message is dead-lettered only after about 4 minutes of failures. The dead-letter
 * queue is for messages that can never succeed, not for short outages.
 */
export const DEFAULT_CONSUMER_RETRY: RetryPolicy = {
  maxAttempts: 10,
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
};

/** Exponential backoff: 200, 400, 800, ... ms, capped at maxDelayMs. `attempts` counts failures so far (>= 1). */
export function retryDelayMs(policy: RetryPolicy, attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent);
}

export function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
