// @tmc/attendance — IAttendanceService: idempotent consumer of access events, IN/OUT detection, monthly query
// Task C7 (owner: M1). Public API of this module: export only what other modules may use.
// Other modules must import from "@tmc/attendance", never from files inside src/ (ADR-01 compliance rule).
//
//   AttendanceRecorder      IAttendanceRecorder: one record per granted access event (idempotent on eventId),
//                           IN/OUT from the lane or, on a bidirectional lane, from the previous passage;
//                           a passage event marks the record CONFIRMED or UNFULFILLED
//   AttendanceQueryService  IAttendanceQuery: records of a payroll month in factory local time
//   AttendanceEventHandler  IAccessEventHandler subscribed to the broker's "attendance" queue
//   summarizeDays           first IN / last OUT per employee and day (monthly report)

export { AttendanceRecorder, AttendancePolicy } from "./attendance-recorder.ts";
export type { AttendanceRecorderOptions } from "./attendance-recorder.ts";
export { AttendanceQueryService, summarizeDays } from "./attendance-query.ts";
export type { DailyAttendance } from "./attendance-query.ts";
export { AttendanceEventHandler } from "./attendance-event-handler.ts";
export { InMemoryAttendanceRepository } from "./attendance-repository.ts";
export type { IAttendanceRepository } from "./attendance-repository.ts";

// From PR #5; still used by the attendance-only demo until the site API is wired (C9).
export { AttendanceService } from "./attendance-service.ts";
