// ATTENDANCE entity (ERD 5.5, FR-3) and the Attendance ports, split by client (ISP):
//   IAttendanceRecorder -> event consumer      IAttendanceQuery -> Reporting / HR export
import type { AccessEvent, PassageEvent } from "./access-event.ts";
import type { Direction } from "./gate.ts";
import { DomainError, Policy, type EmployeeId, type EventId, type GateId } from "./shared.ts";

export const AttendanceStatus = {
  CONFIRMED: "CONFIRMED",
  UNFULFILLED: "UNFULFILLED", // unlocked but no passage within 10 s (UC-01 Exc-2)
} as const;
export type AttendanceStatus = (typeof AttendanceStatus)[keyof typeof AttendanceStatus];

export interface AttendanceRecord {
  readonly id: string;
  /** Unique: one access event produces at most one attendance record (ADR-05). */
  readonly eventId: EventId;
  readonly employeeId: EmployeeId;
  readonly gateId: GateId;
  readonly direction: Direction;
  readonly occurredAt: Date;
  readonly recordedAt: Date;
  readonly status: AttendanceStatus;
}

export type RecordResult =
  | { readonly status: "RECORDED"; readonly record: AttendanceRecord }
  | { readonly status: "DUPLICATE"; readonly eventId: EventId }
  | { readonly status: "IGNORED"; readonly eventId: EventId; readonly reason: string };

export interface IAttendanceRecorder {
  /** Idempotent on `event.eventId`. Denied events are IGNORED, not recorded. A granted event is recorded CONFIRMED. */
  record(event: AccessEvent): Promise<RecordResult>;
  /**
   * Applies the turnstile outcome to the record of `event.accessEventId`, idempotent on `event.eventId`.
   * PASSED keeps the record CONFIRMED; NOT_PASSED and UNLOCK_FAILED set it to UNFULFILLED.
   * If that record does not exist yet (events can arrive out of order), throws so the broker retries.
   */
  resolvePassage(event: PassageEvent): Promise<RecordResult>;
}

export interface IAttendanceQuery {
  getMonthly(period: YearMonth, employeeId?: EmployeeId): Promise<readonly AttendanceRecord[]>;
}

// ---------- Reporting period ----------

/** A payroll month. `month` is 1-12. */
export interface YearMonth {
  readonly year: number;
  readonly month: number;
}

/** Parses "2026-11" into a YearMonth. Throws DomainError("INVALID_PERIOD"). */
export function parseYearMonth(text: string): YearMonth {
  const match = /^(\d{4})-(\d{2})$/.exec(text);
  const year = Number(match?.[1]);
  const month = Number(match?.[2]);
  if (!match || month < 1 || month > 12) {
    throw new DomainError("INVALID_PERIOD", `period must look like YYYY-MM, got "${text}"`);
  }
  return { year, month };
}

export function formatYearMonth(period: YearMonth): string {
  return `${period.year}-${String(period.month).padStart(2, "0")}`;
}

/**
 * UTC instants bounding a month in factory local time: `from` inclusive, `to` exclusive.
 * 2026-11 in Vietnam (UTC+7) is 2026-10-31T17:00Z .. 2026-11-30T17:00Z.
 */
export function monthBoundsUtc(
  period: YearMonth,
  utcOffsetMinutes: number = Policy.FACTORY_UTC_OFFSET_MINUTES,
): { readonly from: Date; readonly to: Date } {
  const offsetMs = utcOffsetMinutes * 60_000;
  const from = Date.UTC(period.year, period.month - 1, 1) - offsetMs;
  const to = Date.UTC(period.year, period.month, 1) - offsetMs;
  return { from: new Date(from), to: new Date(to) };
}

/** The payroll month an instant belongs to, in factory local time. */
export function yearMonthOf(at: Date, utcOffsetMinutes: number = Policy.FACTORY_UTC_OFFSET_MINUTES): YearMonth {
  const local = new Date(at.getTime() + utcOffsetMinutes * 60_000);
  return { year: local.getUTCFullYear(), month: local.getUTCMonth() + 1 };
}
