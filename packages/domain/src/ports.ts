// Ports to infrastructure that Gate Access and the consumers depend on (DIP, report 8.2.1).
// Implementations live in their own modules and are chosen in the composition root.
import type { DomainEvent } from "./access-event.ts";
import type { Anomaly, Severity } from "./reasons.ts";
import type { EmployeeId, EventId, GateId } from "./shared.ts";

// ---------- Turnstile (FR-2.4, P7) ----------

export const CommandStatus = {
  UNLOCKED: "UNLOCKED",
  FAILED: "FAILED",
  TIMEOUT: "TIMEOUT",
} as const;
export type CommandStatus = (typeof CommandStatus)[keyof typeof CommandStatus];

export interface CommandResult {
  readonly commandId: string;
  readonly gateId: GateId;
  readonly status: CommandStatus;
  readonly completedAt: Date;
  readonly detail?: string;
}

export const DeviceHealth = {
  ONLINE: "ONLINE",
  DEGRADED: "DEGRADED",
  OFFLINE: "OFFLINE",
} as const;
export type DeviceHealth = (typeof DeviceHealth)[keyof typeof DeviceHealth];

export interface DeviceStatus {
  readonly gateId: GateId;
  readonly health: DeviceHealth;
  readonly checkedAt: Date;
  readonly detail?: string;
}

/**
 * LSP contract shared by the vendor adapter, the edge local relay and the simulator:
 *  - idempotent per `commandId` (a repeated command does not unlock twice);
 *  - answers within Policy.TURNSTILE_COMMAND_TIMEOUT_MS, otherwise returns TIMEOUT;
 *  - never returns UNLOCKED without the controller's confirmation;
 *  - reports device problems as FAILED/TIMEOUT instead of throwing.
 */
export interface ITurnstileAdapter {
  unlock(gateId: GateId, commandId: string): Promise<CommandResult>;
  getHeartbeat(gateId: GateId): Promise<DeviceStatus>;
}

// ---------- Event publishing and consuming (ADR-05) ----------

export interface PublishResult {
  readonly eventId: EventId;
  /**
   * DUPLICATE: an event with this ID AND the same content was already stored (the kiosk retried
   * the same scan). The same ID with different content is never a DUPLICATE: see IEventPublisher.
   */
  readonly status: "STORED" | "DUPLICATE";
}

/**
 * Site cell: outbox row in the same transaction as the decision. Edge node: signed local journal.
 * Publishes the AccessEvent before the unlock (event first, P4), then the PassageEvent once the
 * turnstile outcome is known.
 * Throws on an infrastructure failure, and also when an event with the same ID but different
 * content is already stored (a reused nonce). In both cases the caller must not unlock the gate.
 *
 * Retried scans: Gate Access calls `findStored(makeEventId(gateId, scanNonce))` BEFORE running any
 * rules, and answers with the stored decision when there is one. Deciding again would produce a
 * different event (a new `occurredAt`, or a different outcome such as anti-passback denying the retry)
 * and be rejected as a conflict.
 */
export interface IEventPublisher {
  publish(event: DomainEvent): Promise<PublishResult>;
  /** The event already stored under this ID, or `null`. Throws only on an infrastructure failure. */
  findStored(eventId: EventId): Promise<DomainEvent | null>;
}

/**
 * A consumer of domain events (Attendance, Audit, alerting).
 * Delivery is at-least-once and unordered, so `handle` must be idempotent on `event.eventId`, and a
 * PassageEvent may arrive before its AccessEvent.
 * Resolving acknowledges the message; throwing makes the broker retry and finally dead-letter it.
 */
export interface IAccessEventHandler {
  handle(event: DomainEvent): Promise<void>;
}

// ---------- Security alerts (FR-7.2) ----------

export interface SecurityAlert {
  readonly anomaly: Anomaly;
  readonly severity: Severity;
  readonly gateId: GateId;
  readonly employeeId: EmployeeId | null;
  readonly eventId: EventId | null;
  readonly raisedAt: Date;
}

/** OCP: guard console, SMS and e-mail are separate implementations. */
export interface IAlertChannel {
  send(alert: SecurityAlert): Promise<void>;
}
