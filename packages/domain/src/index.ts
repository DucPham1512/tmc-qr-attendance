// @tmc/domain — Entities (Employee, Credential, Gate, AccessEvent, AttendanceRecord) and core interfaces
// Task C2 (owner: M2). Public API of this module: export only what other modules may use.
// Other modules must import from "@tmc/domain", never from files inside src/ (ADR-01 compliance rule).
//
// This package depends on nothing. It holds:
//   - entities and value types (ERD, report 5.5) with pure rule functions;
//   - the interfaces modules use to talk to each other (report 5.6 and 8.2.1).
// Conventions: business failures are returned (`Result`, `RecordResult`, DENIED decisions);
// infrastructure failures are thrown. All timestamps are UTC `Date`s from an injected IClock.

export * from "./shared.ts";
export * from "./clock.ts";
export * from "./reasons.ts";
export * from "./employee.ts";
export * from "./gate.ts";
export * from "./credential.ts";
export * from "./access.ts";
export * from "./access-event.ts";
export * from "./attendance.ts";
export * from "./ports.ts";
