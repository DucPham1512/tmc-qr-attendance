// IClock (DIP): domain code never calls `new Date()` directly, so tests can control time.

export interface IClock {
  now(): Date;
}

/** Real wall clock, injected by the composition root. */
export class SystemClock implements IClock {
  now(): Date {
    return new Date();
  }
}

/** Clock that only moves when told to. For tests and the demo (replay, expiry, anti-passback windows). */
export class ManualClock implements IClock {
  private currentMs: number;

  constructor(start: Date | string = "2026-01-01T00:00:00.000Z") {
    this.currentMs = new Date(start).getTime();
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  set(at: Date | string): void {
    this.currentMs = new Date(at).getTime();
  }

  advance(ms: number): void {
    this.currentMs += ms;
  }
}
