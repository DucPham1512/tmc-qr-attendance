// Retry timing shared by the outbox relay (outbox -> broker) and the broker (broker -> consumer).

export interface RetryPolicy {
  /** Delivery attempts before a message is dead-lettered. The relay ignores it: the outbox never drops an event. */
  readonly maxAttempts: number;
  /** Delay after the first failure; doubles after each further failure. */
  readonly baseDelayMs: number;
  /** Upper bound of the delay. */
  readonly maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 5,
  baseDelayMs: 200,
  maxDelayMs: 5_000,
};

/** Exponential backoff: 200, 400, 800, ... ms, capped at maxDelayMs. `attempts` counts failures so far (>= 1). */
export function retryDelayMs(policy: RetryPolicy, attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent);
}

export function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
