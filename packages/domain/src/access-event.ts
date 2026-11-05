// Domain events published by Gate Access (ADR-05) and consumed by Attendance, Audit and alerting.
// This is the contract they depend on, not Gate Access itself.
//
// Two kinds, told apart by `kind`:
//   AccessEvent  -> the decision, published BEFORE the unlock (event first, P4).
//   PassageEvent -> what happened at the turnstile after a GRANTED decision. Needed because the
//                   AccessEvent is immutable and a second event with the same ID is a duplicate.
import { AccessOutcome, type AccessDecision } from "./access.ts";
import { Direction } from "./gate.ts";
import { AnomalyType, DenyReason, type Anomaly } from "./reasons.ts";
import { DomainError, type CredentialId, type EmployeeId, type EventId, type GateId } from "./shared.ts";

export const EventOrigin = {
  SITE_CELL: "SITE_CELL",
  EDGE_NODE: "EDGE_NODE", // decided offline by an edge node and synchronised later (ADR-03)
} as const;
export type EventOrigin = (typeof EventOrigin)[keyof typeof EventOrigin];

export const ACCESS_EVENT_SCHEMA_VERSION = 1;
export const PASSAGE_EVENT_SCHEMA_VERSION = 1;

export interface AccessEvent {
  readonly kind: "ACCESS";
  readonly schemaVersion: typeof ACCESS_EVENT_SCHEMA_VERSION;
  /** Idempotency key for every consumer (unique constraint in Attendance). */
  readonly eventId: EventId;
  readonly gateId: GateId;
  /** Always set when GRANTED. */
  readonly employeeId: EmployeeId | null;
  /** Always set when GRANTED. */
  readonly credentialId: CredentialId | null;
  readonly outcome: AccessOutcome;
  readonly reason: DenyReason | null;
  readonly direction: Direction | null;
  readonly anomalies: readonly Anomaly[];
  readonly occurredAt: Date;
  readonly origin: EventOrigin;
}

export function createAccessEvent(
  decision: AccessDecision,
  extra: { readonly origin?: EventOrigin } = {},
): AccessEvent {
  return {
    kind: "ACCESS",
    schemaVersion: ACCESS_EVENT_SCHEMA_VERSION,
    eventId: decision.eventId,
    gateId: decision.gateId,
    employeeId: decision.employeeId,
    credentialId: decision.credentialId,
    outcome: decision.outcome,
    reason: decision.reason,
    direction: decision.direction,
    anomalies: [...decision.anomalies],
    occurredAt: decision.decidedAt,
    origin: extra.origin ?? EventOrigin.SITE_CELL,
  };
}

// ---------- Passage outcome (after a GRANTED decision) ----------

export const PassageStatus = {
  PASSED: "PASSED",
  NOT_PASSED: "NOT_PASSED", // unlocked, but no passage within Policy.PASSAGE_TIMEOUT_MS (UC-01 Exc-2)
  UNLOCK_FAILED: "UNLOCK_FAILED", // ITurnstileAdapter returned FAILED or TIMEOUT
} as const;
export type PassageStatus = (typeof PassageStatus)[keyof typeof PassageStatus];

export interface PassageEvent {
  readonly kind: "PASSAGE";
  readonly schemaVersion: typeof PASSAGE_EVENT_SCHEMA_VERSION;
  /** `<accessEventId>:passage`, so a retried publish maps to the same event. */
  readonly eventId: EventId;
  /** The GRANTED AccessEvent this resolves. */
  readonly accessEventId: EventId;
  readonly gateId: GateId;
  readonly status: PassageStatus;
  readonly occurredAt: Date;
}

export function makePassageEventId(accessEventId: EventId): EventId {
  return `${accessEventId}:passage`;
}

/** Throws DomainError("NOT_GRANTED"): only a GRANTED access has a passage to report. */
export function createPassageEvent(access: AccessEvent, status: PassageStatus, at: Date): PassageEvent {
  if (access.outcome !== AccessOutcome.GRANTED) {
    throw new DomainError("NOT_GRANTED", `access event ${access.eventId} was not granted`);
  }
  return {
    kind: "PASSAGE",
    schemaVersion: PASSAGE_EVENT_SCHEMA_VERSION,
    eventId: makePassageEventId(access.eventId),
    accessEventId: access.eventId,
    gateId: access.gateId,
    status,
    occurredAt: at,
  };
}

export type DomainEvent = AccessEvent | PassageEvent;

// ---------- Wire format (outbox row, broker message, dead-letter queue) ----------

/** JSON-safe form of an event: dates as ISO-8601 UTC strings. */
export type AccessEventMessage = Omit<AccessEvent, "occurredAt"> & { readonly occurredAt: string };
export type PassageEventMessage = Omit<PassageEvent, "occurredAt"> & { readonly occurredAt: string };
export type DomainEventMessage = AccessEventMessage | PassageEventMessage;

export function toAccessEventMessage(event: AccessEvent): AccessEventMessage {
  return { ...event, anomalies: [...event.anomalies], occurredAt: event.occurredAt.toISOString() };
}

export function toPassageEventMessage(event: PassageEvent): PassageEventMessage {
  return { ...event, occurredAt: event.occurredAt.toISOString() };
}

export function toEventMessage(event: DomainEvent): DomainEventMessage {
  return event.kind === "ACCESS" ? toAccessEventMessage(event) : toPassageEventMessage(event);
}

/** Parses either kind of event from the outbox or the broker. Throws DomainError("INVALID_EVENT"). */
export function fromEventMessage(input: unknown): DomainEvent {
  const kind = typeof input === "object" && input !== null ? (input as Record<string, unknown>).kind : undefined;
  if (kind === "ACCESS") return fromAccessEventMessage(input);
  if (kind === "PASSAGE") return fromPassageEventMessage(input);
  return invalid(`unknown kind ${JSON.stringify(kind)}`);
}

/** Parses and validates an access event message. Throws DomainError("INVALID_EVENT"). */
export function fromAccessEventMessage(input: unknown): AccessEvent {
  const m = requireObject(input);
  if (m.kind !== "ACCESS") invalid(`expected kind ACCESS, got ${JSON.stringify(m.kind)}`);
  if (m.schemaVersion !== ACCESS_EVENT_SCHEMA_VERSION) invalid(`unsupported schemaVersion ${String(m.schemaVersion)}`);
  const eventId = requireString(m.eventId, "eventId");
  const gateId = requireString(m.gateId, "gateId");
  const employeeId = optionalString(m.employeeId, "employeeId");
  const credentialId = optionalString(m.credentialId, "credentialId");
  const outcome = requireOneOf(m.outcome, AccessOutcome, "outcome");
  const reason = m.reason === null ? null : requireOneOf(m.reason, DenyReason, "reason");
  const direction = m.direction === null ? null : requireOneOf(m.direction, Direction, "direction");
  const origin = requireOneOf(m.origin, EventOrigin, "origin");

  if (outcome === AccessOutcome.GRANTED && reason !== null) invalid("a GRANTED event cannot have a reason");
  if (outcome === AccessOutcome.DENIED && reason === null) invalid("a DENIED event needs a reason");
  if (outcome === AccessOutcome.GRANTED && (employeeId === null || credentialId === null)) {
    invalid("a GRANTED event needs employeeId and credentialId");
  }

  if (!Array.isArray(m.anomalies)) return invalid("anomalies must be an array");
  const anomalies: Anomaly[] = m.anomalies.map((a: unknown, i) => {
    if (typeof a !== "object" || a === null) return invalid(`anomalies[${i}] is not an object`);
    const raw = a as Record<string, unknown>;
    const type = requireOneOf(raw.type, AnomalyType, `anomalies[${i}].type`);
    if (raw.detail === undefined) return { type };
    return { type, detail: requireString(raw.detail, `anomalies[${i}].detail`) };
  });

  return {
    kind: "ACCESS",
    schemaVersion: ACCESS_EVENT_SCHEMA_VERSION,
    eventId,
    gateId,
    employeeId,
    credentialId,
    outcome,
    reason,
    direction,
    anomalies,
    occurredAt: requireDate(m.occurredAt, "occurredAt"),
    origin,
  };
}

/** Parses and validates a passage event message. Throws DomainError("INVALID_EVENT"). */
export function fromPassageEventMessage(input: unknown): PassageEvent {
  const m = requireObject(input);
  if (m.kind !== "PASSAGE") invalid(`expected kind PASSAGE, got ${JSON.stringify(m.kind)}`);
  if (m.schemaVersion !== PASSAGE_EVENT_SCHEMA_VERSION) invalid(`unsupported schemaVersion ${String(m.schemaVersion)}`);
  const accessEventId = requireString(m.accessEventId, "accessEventId");
  const eventId = requireString(m.eventId, "eventId");
  if (eventId !== makePassageEventId(accessEventId)) invalid("eventId does not match accessEventId");

  return {
    kind: "PASSAGE",
    schemaVersion: PASSAGE_EVENT_SCHEMA_VERSION,
    eventId,
    accessEventId,
    gateId: requireString(m.gateId, "gateId"),
    status: requireOneOf(m.status, PassageStatus, "status"),
    occurredAt: requireDate(m.occurredAt, "occurredAt"),
  };
}

function invalid(why: string): never {
  throw new DomainError("INVALID_EVENT", `invalid event: ${why}`);
}

function requireObject(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null) return invalid("not an object");
  return input as Record<string, unknown>;
}

/** Same rule as requireNonEmpty in shared.ts: blank strings are rejected too. */
function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") return invalid(`${field} must be a non-empty string`);
  return value;
}

function optionalString(value: unknown, field: string): string | null {
  return value === null ? null : requireString(value, field);
}

function requireDate(value: unknown, field: string): Date {
  const date = new Date(requireString(value, field));
  if (Number.isNaN(date.getTime())) invalid(`${field} is not a valid date`);
  return date;
}

function requireOneOf<T extends Record<string, string>>(value: unknown, allowed: T, field: string): T[keyof T] {
  if (typeof value !== "string" || !(Object.values(allowed) as string[]).includes(value)) {
    return invalid(`${field} has unknown value ${JSON.stringify(value)}`);
  }
  return value as T[keyof T];
}
