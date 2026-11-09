// IAttendanceQuery: monthly attendance for Reporting and the HR/Payroll export (FR-4).
import {
  AttendanceStatus,
  Direction,
  DomainError,
  Policy,
  monthBoundsUtc,
  type AttendanceRecord,
  type EmployeeId,
  type IAttendanceQuery,
  type YearMonth,
} from "@tmc/domain";
import type { IAttendanceRepository } from "./attendance-repository.ts";

export class AttendanceQueryService implements IAttendanceQuery {
  constructor(
    private readonly records: IAttendanceRepository,
    private readonly utcOffsetMinutes: number = Policy.FACTORY_UTC_OFFSET_MINUTES,
  ) {}

  /** Records of the month in factory local time, oldest first. UNFULFILLED records are included and marked. */
  async getMonthly(period: YearMonth, employeeId?: EmployeeId): Promise<readonly AttendanceRecord[]> {
    if (!Number.isInteger(period.year) || !Number.isInteger(period.month) || period.month < 1 || period.month > 12) {
      throw new DomainError("INVALID_PERIOD", "year must be an integer and month must be 1-12");
    }
    const { from, to } = monthBoundsUtc(period, this.utcOffsetMinutes);
    return this.records.findBetween(from, to, employeeId);
  }
}

/** One employee's day, in factory local time. */
export interface DailyAttendance {
  readonly employeeId: EmployeeId;
  /** Local date, "YYYY-MM-DD". */
  readonly date: string;
  readonly firstIn: Date | null;
  readonly lastOut: Date | null;
  /** CONFIRMED passages that day. */
  readonly passages: number;
  /** Unlocks nobody walked through, or failed unlocks (UC-01 Exc-2): for HR to check. */
  readonly unfulfilled: number;
}

/** Groups records by employee and local day: first IN, last OUT, counts. Sorted by employee, then date. */
export function summarizeDays(
  records: readonly AttendanceRecord[],
  utcOffsetMinutes: number = Policy.FACTORY_UTC_OFFSET_MINUTES,
): DailyAttendance[] {
  const days = new Map<string, { employeeId: EmployeeId; date: string; firstIn: Date | null; lastOut: Date | null; passages: number; unfulfilled: number }>();
  for (const r of records) {
    const date = new Date(r.occurredAt.getTime() + utcOffsetMinutes * 60_000).toISOString().slice(0, 10);
    const key = `${r.employeeId}|${date}`;
    const day = days.get(key) ?? { employeeId: r.employeeId, date, firstIn: null, lastOut: null, passages: 0, unfulfilled: 0 };
    days.set(key, day);
    if (r.status === AttendanceStatus.UNFULFILLED) {
      day.unfulfilled++;
      continue;
    }
    day.passages++;
    if (r.direction === Direction.IN && (!day.firstIn || r.occurredAt < day.firstIn)) day.firstIn = r.occurredAt;
    if (r.direction === Direction.OUT && (!day.lastOut || r.occurredAt > day.lastOut)) day.lastOut = r.occurredAt;
  }
  return [...days.values()].sort((a, b) => a.employeeId.localeCompare(b.employeeId) || a.date.localeCompare(b.date));
}
