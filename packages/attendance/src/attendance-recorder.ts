// IAttendanceRecorder: turns access and passage events into attendance records (FR-3, ADR-05).
import {
  AccessOutcome,
  AttendanceStatus,
  Direction,
  DomainError,
  PassageStatus,
  makePassageEventId,
  type AccessEvent,
  type AttendanceRecord,
  type IAttendanceRecorder,
  type IClock,
  type PassageEvent,
  type RecordResult,
} from "@tmc/domain";
import type { IAttendanceRepository } from "./attendance-repository.ts";

export const AttendancePolicy = {
  /**
   * Bidirectional lane: a scan is OUT when the employee's last confirmed passage within this window was IN,
   * otherwise IN. 16 h covers a night shift that crosses midnight, and matches anti-passback's reset.
   */
  DIRECTION_LOOKBACK_MS: 16 * 60 * 60 * 1_000,
} as const;

export interface AttendanceRecorderOptions {
  readonly directionLookbackMs?: number;
}

export class AttendanceRecorder implements IAttendanceRecorder {
  private readonly lookbackMs: number;

  constructor(
    private readonly records: IAttendanceRepository,
    private readonly clock: IClock,
    options: AttendanceRecorderOptions = {},
  ) {
    this.lookbackMs = options.directionLookbackMs ?? AttendancePolicy.DIRECTION_LOOKBACK_MS;
  }

  async record(event: AccessEvent): Promise<RecordResult> {
    if (event.outcome !== AccessOutcome.GRANTED) {
      return { status: "IGNORED", eventId: event.eventId, reason: `access denied (${event.reason ?? "no reason"})` };
    }
    if (event.employeeId === null) {
      return { status: "IGNORED", eventId: event.eventId, reason: "granted event without an employee" };
    }

    const record: AttendanceRecord = {
      id: `att:${event.eventId}`,
      eventId: event.eventId,
      employeeId: event.employeeId,
      gateId: event.gateId,
      direction: event.direction ?? (await this.detectDirection(event.employeeId, event.occurredAt)),
      occurredAt: new Date(event.occurredAt.getTime()),
      recordedAt: new Date(this.clock.now().getTime()),
      status: AttendanceStatus.CONFIRMED,
    };
    const inserted = await this.records.insert(record);
    if (inserted === "DUPLICATE") return { status: "DUPLICATE", eventId: event.eventId };
    return { status: "RECORDED", record };
  }

  async resolvePassage(event: PassageEvent): Promise<RecordResult> {
    const record = await this.records.findByEventId(event.accessEventId);
    if (!record) {
      // The access event has not been recorded yet (delivery is unordered): throw so the broker retries.
      throw new DomainError("ACCESS_NOT_RECORDED", `no attendance record yet for ${event.accessEventId}`);
    }
    if (event.eventId !== makePassageEventId(event.accessEventId) || event.gateId !== record.gateId) {
      // A malformed passage must not change the record nor use up the ID of the valid one.
      throw new DomainError("INVALID_EVENT", `passage ${event.eventId} does not match access event ${event.accessEventId}`);
    }
    const status = event.status === PassageStatus.PASSED ? AttendanceStatus.CONFIRMED : AttendanceStatus.UNFULFILLED;
    const updated: AttendanceRecord = { ...record, status };
    if ((await this.records.applyPassage(event.eventId, updated)) === "DUPLICATE") {
      return { status: "DUPLICATE", eventId: event.eventId };
    }
    return { status: "RECORDED", record: updated };
  }

  /** FR-3.2: IN/OUT on a bidirectional lane, from the employee's previous confirmed passage. */
  private async detectDirection(employeeId: string, at: Date): Promise<Direction> {
    const since = new Date(at.getTime() - this.lookbackMs);
    const last = await this.records.lastConfirmedBetween(employeeId, since, at);
    return last?.direction === Direction.IN ? Direction.OUT : Direction.IN;
  }
}
