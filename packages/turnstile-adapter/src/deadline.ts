// Time budget for one call to a turnstile controller (LSP contract: answer within 300 ms or TIMEOUT).

export const TIMED_OUT = Symbol("TIMED_OUT");

/**
 * Runs `work` and gives up after `ms` milliseconds, returning TIMED_OUT.
 * The signal is aborted at the deadline so a fetch stops waiting. The race also covers work that ignores
 * the signal, so the caller always gets an answer in time.
 * Real wall-clock timer, not the injected IClock: it guards against a controller that never answers.
 */
export async function withDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T | typeof TIMED_OUT> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      resolve(TIMED_OUT); // settle first, so the abort below cannot win the race as an error
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
