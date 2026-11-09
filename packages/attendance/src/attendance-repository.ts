// Storage port of the Attendance module and its in-memory version (demo and tests).
// A PostgreSQL version implements the same port: UNIQUE(event_id) on attendance, and a table of applied
// passage event IDs updated in the same transaction as the record (ADR-04, ADR-05).
import type { AttendanceRecord, EmployeeId, EventId } from "@tmc/domain";
import { AttendanceStatus } from "@tmc/domain";

export interface IAttendanceRepository {
  /** Atomic insert, unique on `record.eventId`. A second record for the same event is a DUPLICATE. */
  insert(record: AttendanceRecord): Promise<"INSERTED" | "DUPLICATE">;
  findByEventId(eventId: EventId): Promise<AttendanceRecord | null>;
  /**
   * Stores `updated` (same eventId as an existing record) and remembers `passageEventId`, as one atomic step.
   * DUPLICATE, and nothing changes, when that passage event was already applied.
   */
  applyPassage(passageEventId: EventId, updated: AttendanceRecord): Promise<"APPLIED" | "DUPLICATE">;
  /** The latest CONFIRMED record of the employee with `since <= occurredAt < before`, or `null`. */
  lastConfirmedBetween(employeeId: EmployeeId, since: Date, before: Date): Promise<AttendanceRecord | null>;
  /** Records with `from <= occurredAt < to`, oldest first. */
  findBetween(from: Date, to: Date, employeeId?: EmployeeId): Promise<readonly AttendanceRecord[]>;
}

export class InMemoryAttendanceRepository implements IAttendanceRepository {
  private readonly byEventId = new Map<EventId, AttendanceRecord>();
  private readonly appliedPassages = new Set<EventId>();

  // No await inside the write methods: each runs in one turn of the event loop, so it is atomic.
  // Records are copied in and out (Dates are mutable), like rows read back from a database.

  async insert(record: AttendanceRecord): Promise<"INSERTED" | "DUPLICATE"> {
    if (this.byEventId.has(record.eventId)) return "DUPLICATE";
    this.byEventId.set(record.eventId, copyRecord(record));
    return "INSERTED";
  }

  async findByEventId(eventId: EventId): Promise<AttendanceRecord | null> {
    const record = this.byEventId.get(eventId);
    return record ? copyRecord(record) : null;
  }

  async applyPassage(passageEventId: EventId, updated: AttendanceRecord): Promise<"APPLIED" | "DUPLICATE"> {
    if (this.appliedPassages.has(passageEventId)) return "DUPLICATE";
    if (!this.byEventId.has(updated.eventId)) throw new Error(`no attendance record for ${updated.eventId}`);
    this.appliedPassages.add(passageEventId);
    this.byEventId.set(updated.eventId, copyRecord(updated));
    return "APPLIED";
  }

  async lastConfirmedBetween(employeeId: EmployeeId, since: Date, before: Date): Promise<AttendanceRecord | null> {
    let last: AttendanceRecord | null = null;
    for (const r of this.byEventId.values()) {
      if (r.employeeId !== employeeId || r.status !== AttendanceStatus.CONFIRMED) continue;
      const t = r.occurredAt.getTime();
      if (t < since.getTime() || t >= before.getTime()) continue;
      if (!last || t > last.occurredAt.getTime()) last = r;
    }
    return last ? copyRecord(last) : null;
  }

  async findBetween(from: Date, to: Date, employeeId?: EmployeeId): Promise<readonly AttendanceRecord[]> {
    return [...this.byEventId.values()]
      .filter((r) => employeeId === undefined || r.employeeId === employeeId)
      .filter((r) => r.occurredAt.getTime() >= from.getTime() && r.occurredAt.getTime() < to.getTime())
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.eventId.localeCompare(b.eventId))
      .map(copyRecord);
  }

  /** Number of records (tests and the demo). */
  get size(): number {
    return this.byEventId.size;
  }
}

function copyRecord(record: AttendanceRecord): AttendanceRecord {
  return { ...record, occurredAt: new Date(record.occurredAt.getTime()), recordedAt: new Date(record.recordedAt.getTime()) };
}
