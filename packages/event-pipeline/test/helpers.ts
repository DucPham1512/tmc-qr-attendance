// Test events and consumers.
import {
  createAccessEvent,
  createPassageEvent,
  Direction,
  grantAccess,
  PassageStatus,
  type AccessEvent,
  type DomainEvent,
  type EventId,
  type IAccessEventHandler,
} from "@tmc/domain";

export const T0 = "2026-11-06T01:00:00.000Z";

export function accessEvent(scanNonce = "n-1", at: Date = new Date(T0), employeeId = "emp-001"): AccessEvent {
  return createAccessEvent(
    grantAccess({
      scan: { qrPayload: "<token>", gateId: "BD-G1", scanNonce },
      at,
      employeeId,
      credentialId: "cred-1",
      direction: Direction.IN,
    }),
  );
}

export function passageEvent(access: AccessEvent, at: Date = new Date(T0)) {
  return createPassageEvent(access, PassageStatus.PASSED, at);
}

/** Records every delivery; optionally fails the first `failTimes` calls. */
export class RecordingHandler implements IAccessEventHandler {
  readonly deliveries: DomainEvent[] = [];
  private failuresLeft: number;

  constructor(failTimes = 0) {
    this.failuresLeft = failTimes;
  }

  async handle(event: DomainEvent): Promise<void> {
    if (this.failuresLeft > 0) {
      this.failuresLeft--;
      throw new Error("database down");
    }
    this.deliveries.push(event);
  }
}

/**
 * Minimal idempotent consumer in the style Attendance (C7) must follow: one record per eventId, and a
 * PassageEvent that arrives before its AccessEvent is refused (thrown) so the broker retries it later.
 */
export class IdempotentAttendanceFake implements IAccessEventHandler {
  readonly records = new Map<EventId, { employeeId: string | null; passed: boolean }>();
  handled = 0;

  async handle(event: DomainEvent): Promise<void> {
    this.handled++;
    if (event.kind === "ACCESS") {
      if (!this.records.has(event.eventId)) this.records.set(event.eventId, { employeeId: event.employeeId, passed: false });
      return;
    }
    const record = this.records.get(event.accessEventId);
    if (!record) throw new Error(`access event ${event.accessEventId} not recorded yet`);
    record.passed = event.status === "PASSED";
  }
}
