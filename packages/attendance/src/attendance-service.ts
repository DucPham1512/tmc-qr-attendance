import {
  AccessOutcome,
  AttendanceStatus,
  Direction,
  DomainError,
  PassageStatus,
  makePassageEventId,
  monthBoundsUtc,
  type AccessEvent,
  type AttendanceRecord,
  type DomainEvent,
  type EmployeeId,
  type EventId,
  type IAccessEventHandler,
  type IAttendanceQuery,
  type IAttendanceRecorder,
  type IClock,
  type PassageEvent,
  type RecordResult,
  type YearMonth,
} from "@tmc/domain";

interface StoredAttendance {
  record: AttendanceRecord;
  readonly inferredDirection: boolean;
}

/**
 * In-memory attendance projection implementing the domain's split service ports.
 * One instance must be shared by all gates in a site cell. State and deduplication
 * last only for this instance's lifetime; a durable adapter needs transactions
 * and unique event IDs shared by every consumer process.
 */
export class AttendanceService implements IAttendanceRecorder, IAttendanceQuery, IAccessEventHandler {
  private readonly records = new Map<EventId, StoredAttendance>();
  private readonly resolvedPassages = new Set<EventId>();

  constructor(private readonly clock: IClock) {}

  async handle(event: DomainEvent): Promise<void> {
    if (event.kind === "ACCESS") await this.record(event);
    else await this.resolvePassage(event);
  }

  async record(event: AccessEvent): Promise<RecordResult> {
    if (event.outcome === AccessOutcome.DENIED) {
      return { status: "IGNORED", eventId: event.eventId, reason: event.reason ?? "DENIED" };
    }
    if (this.records.has(event.eventId)) return { status: "DUPLICATE", eventId: event.eventId };
    if (event.employeeId === null || event.credentialId === null) {
      throw new DomainError("INVALID_EVENT", "a granted event needs employeeId and credentialId");
    }

    // No await between lookup and insertion: concurrent calls in this JS instance
    // cannot interleave the uniqueness check or the employee's direction projection.
    const stored: StoredAttendance = {
      inferredDirection: event.direction === null,
      record: {
        id: event.eventId,
        eventId: event.eventId, // Already makeEventId(gateId, scanNonce); never mint a new consumer ID.
        employeeId: event.employeeId,
        gateId: event.gateId,
        direction: event.direction ?? Direction.IN,
        occurredAt: new Date(event.occurredAt.getTime()),
        recordedAt: new Date(this.clock.now().getTime()),
        status: AttendanceStatus.CONFIRMED,
      },
    };
    this.records.set(event.eventId, stored);
    this.projectDirections(event.employeeId);
    return { status: "RECORDED", record: copyRecord(stored.record) };
  }

  async resolvePassage(event: PassageEvent): Promise<RecordResult> {
    if (this.resolvedPassages.has(event.eventId)) return { status: "DUPLICATE", eventId: event.eventId };
    const stored = this.records.get(event.accessEventId);
    if (!stored) {
      // Do not remember this event ID yet: its retry must succeed after ACCESS arrives.
      throw new DomainError("UNKNOWN_EVENT", `access event ${event.accessEventId} not recorded yet`);
    }
    if (event.eventId !== makePassageEventId(event.accessEventId) || event.gateId !== stored.record.gateId) {
      throw new DomainError("INVALID_EVENT", "passage must identify its access event and gate");
    }

    stored.record = {
      ...stored.record,
      status: event.status === PassageStatus.PASSED ? AttendanceStatus.CONFIRMED : AttendanceStatus.UNFULFILLED,
    };
    this.projectDirections(stored.record.employeeId);
    this.resolvedPassages.add(event.eventId);
    return { status: "RECORDED", record: copyRecord(stored.record) };
  }

  async getMonthly(period: YearMonth, employeeId?: EmployeeId): Promise<readonly AttendanceRecord[]> {
    if (!Number.isInteger(period.year) || !Number.isInteger(period.month) || period.month < 1 || period.month > 12) {
      throw new DomainError("INVALID_PERIOD", "year must be an integer and month must be 1-12");
    }
    const { from, to } = monthBoundsUtc(period);
    return [...this.records.values()]
      .map(({ record }) => record)
      .filter((record) =>
        (employeeId === undefined || record.employeeId === employeeId) &&
        record.occurredAt >= from && record.occurredAt < to,
      )
      .sort(compareRecords)
      .map(copyRecord);
  }

  private projectDirections(employeeId: EmployeeId): void {
    const history = [...this.records.values()]
      .filter(({ record }) => record.employeeId === employeeId)
      .sort((a, b) => compareRecords(a.record, b.record));
    let last: Direction = Direction.OUT; // No known history: the first inferred scan is IN.
    for (const stored of history) {
      if (stored.inferredDirection) {
        stored.record = { ...stored.record, direction: last === Direction.IN ? Direction.OUT : Direction.IN };
      }
      // A failed/no passage must not affect the next scan's inferred direction.
      if (stored.record.status === AttendanceStatus.CONFIRMED) last = stored.record.direction;
    }
  }
}

function compareRecords(a: AttendanceRecord, b: AttendanceRecord): number {
  return a.occurredAt.getTime() - b.occurredAt.getTime() ||
    (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0);
}

function copyRecord(record: AttendanceRecord): AttendanceRecord {
  return { ...record, occurredAt: new Date(record.occurredAt.getTime()), recordedAt: new Date(record.recordedAt.getTime()) };
}
