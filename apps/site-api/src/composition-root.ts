// Composition root (task C9, owner: M6).
// The ONLY place that knows concrete classes. Every module receives its dependencies
// through interfaces (Dependency Inversion). Swap simulator <-> vendor stub, in-memory <-> Postgres here.
//
// Planned wiring (kiosk -> Gate Access -> Identity & QR -> Turnstile Adapter -> event pipeline -> Attendance):
//   const validator  = new ...CredentialValidator(...)      // @tmc/identity-qr
//   const turnstile  = new SimulatedTurnstile()             // @tmc/turnstile-adapter
//   const publisher  = new OutboxEventPublisher(...)        // @tmc/event-pipeline
//   const attendance = new AttendanceService(...)           // @tmc/attendance (subscribed to the broker)
//   const gateAccess = new GateAccessHandler(policy, publisher, turnstile, clock) // @tmc/gate-access

import { AttendanceService } from "@tmc/attendance";
import { ManualClock } from "@tmc/domain";

export interface AppContainer {
  // Add the wired services here as the modules are implemented, e.g. gateAccess: GateAccessHandler
}

export function buildContainer(): AppContainer {
  return {};
}

/** Terminal attendance demo only; this does not wire the HTTP application's container. */
export function buildAttendanceDemo() {
  const clock = new ManualClock("2026-12-01T00:00:00.000Z");
  return { clock, attendance: new AttendanceService(clock) };
}
