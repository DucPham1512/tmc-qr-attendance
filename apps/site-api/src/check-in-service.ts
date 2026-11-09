// Check-in use case at the site cell: Gate Access + the 10-second passage timer (UC-01 Exc-2, FR-7.3).
// Gate Access leaves the timer to the wiring (docs/gate-access.md): after an opened gate, if the passage
// sensor reports nothing within Policy.PASSAGE_TIMEOUT_MS, the scan is reported NOT_PASSED.
import { Policy, PassageStatus, type EventId, type PublishResult, type ScanRequest } from "@tmc/domain";
import type { GateAccessHandler, ScanOutcome } from "@tmc/gate-access";

/** Timer source, injected so tests decide when time passes. Returns a cancel function. */
export interface IScheduler {
  schedule(delayMs: number, task: () => void): () => void;
}

export const realScheduler: IScheduler = {
  schedule(delayMs, task) {
    const timer = setTimeout(task, delayMs);
    timer.unref?.(); // a pending passage timer must not keep the process alive
    return () => clearTimeout(timer);
  },
};

/** Timers that fire only when told to (tests and the demo). */
export class ManualScheduler implements IScheduler {
  private readonly tasks = new Map<number, () => void>();
  private nextId = 0;

  schedule(_delayMs: number, task: () => void): () => void {
    const id = this.nextId++;
    this.tasks.set(id, task);
    return () => this.tasks.delete(id);
  }

  get pending(): number {
    return this.tasks.size;
  }

  /** Fires every pending timer once. */
  runAll(): void {
    const due = [...this.tasks.values()];
    this.tasks.clear();
    for (const task of due) task();
  }
}

export interface ScanResponse extends ScanOutcome {
  /** Server-side time to answer (NFR-1 budget: 2 s for the whole kiosk round trip). */
  readonly elapsedMs: number;
}

export type SensorStatus = typeof PassageStatus.PASSED | typeof PassageStatus.NOT_PASSED;

export interface CheckInServiceOptions {
  readonly passageTimeoutMs?: number;
  readonly onError?: (error: unknown, context: string) => void;
}

export class CheckInService {
  private readonly pending = new Map<EventId, () => void>();
  private readonly passageTimeoutMs: number;
  private readonly onError: (error: unknown, context: string) => void;

  constructor(
    private readonly gateAccess: Pick<GateAccessHandler, "handleScan" | "reportPassage">,
    private readonly scheduler: IScheduler = realScheduler,
    options: CheckInServiceOptions = {},
  ) {
    this.passageTimeoutMs = options.passageTimeoutMs ?? Policy.PASSAGE_TIMEOUT_MS;
    this.onError = options.onError ?? ((error, context) => console.error(`[check-in] ${context}:`, error));
  }

  async scan(request: ScanRequest): Promise<ScanResponse> {
    const started = performance.now();
    const outcome = await this.gateAccess.handleScan(request);
    if (outcome.opened) this.armPassageTimer(outcome.decision.eventId);
    return { ...outcome, elapsedMs: Math.round((performance.now() - started) * 10) / 10 };
  }

  /** What the turnstile's passage sensor saw. Idempotent (a second report is DUPLICATE). */
  async reportPassage(accessEventId: EventId, status: SensorStatus): Promise<PublishResult> {
    const result = await this.gateAccess.reportPassage(accessEventId, status);
    this.disarm(accessEventId);
    return result;
  }

  /** Scans that opened the gate and still wait for the passage sensor. */
  get pendingPassages(): number {
    return this.pending.size;
  }

  /** Cancels every timer (shutdown). */
  stop(): void {
    for (const cancel of this.pending.values()) cancel();
    this.pending.clear();
  }

  private armPassageTimer(eventId: EventId): void {
    if (this.pending.has(eventId)) return; // a retried scan keeps the first timer
    const cancel = this.scheduler.schedule(this.passageTimeoutMs, () => {
      this.pending.delete(eventId);
      // Idempotent: if the sensor reported PASSED meanwhile, this is a DUPLICATE and changes nothing.
      this.gateAccess.reportPassage(eventId, PassageStatus.NOT_PASSED).catch((error) => this.onError(error, `passage timeout of ${eventId}`));
    });
    this.pending.set(eventId, cancel);
  }

  private disarm(eventId: EventId): void {
    this.pending.get(eventId)?.();
    this.pending.delete(eventId);
  }
}
