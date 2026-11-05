// Access event: the immutable fact published after every decision (ADR-05) and consumed by
// Attendance, Audit and alerting. This is the contract they depend on, not Gate Access itself.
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

export interface AccessEvent {
  readonly schemaVersion: typeof ACCESS_EVENT_SCHEMA_VERSION;
  /** Idempotency key for every consumer (unique constraint in Attendance). */
  readonly eventId: EventId;
  readonly gateId: GateId;
  readonly employeeId: EmployeeId | null;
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
  extra: { readonly credentialId?: CredentialId | null; readonly origin?: EventOrigin } = {},
): AccessEvent {
  return {
    schemaVersion: ACCESS_EVENT_SCHEMA_VERSION,
    eventId: decision.eventId,
    gateId: decision.gateId,
    employeeId: decision.employeeId,
    credentialId: extra.credentialId ?? null,
    outcome: decision.outcome,
    reason: decision.reason,
    direction: decision.direction,
    anomalies: [...decision.anomalies],
    occurredAt: decision.decidedAt,
    origin: extra.origin ?? EventOrigin.SITE_CELL,
  };
}

// ---------- Wire format (outbox row, broker message, dead-letter queue) ----------

/** JSON-safe form of an AccessEvent: dates as ISO-8601 UTC strings. */
export type AccessEventMessage = Omit<AccessEvent, "occurredAt"> & { readonly occurredAt: string };

export function toAccessEventMessage(event: AccessEvent): AccessEventMessage {
  return { ...event, anomalies: [...event.anomalies], occurredAt: event.occurredAt.toISOString() };
}

/** Parses and validates a message from the outbox or the broker. Throws DomainError("INVALID_EVENT"). */
export function fromAccessEventMessage(input: unknown): AccessEvent {
  const fail = (why: string): never => {
    throw new DomainError("INVALID_EVENT", `invalid access event: ${why}`);
  };
  if (typeof input !== "object" || input === null) return fail("not an object");
  const m = input as Record<string, unknown>;

  if (m.schemaVersion !== ACCESS_EVENT_SCHEMA_VERSION) fail(`unsupported schemaVersion ${String(m.schemaVersion)}`);
  const eventId = requireString(m.eventId, "eventId", fail);
  const gateId = requireString(m.gateId, "gateId", fail);
  const employeeId = optionalString(m.employeeId, "employeeId", fail);
  const credentialId = optionalString(m.credentialId, "credentialId", fail);
  const outcome = requireOneOf(m.outcome, AccessOutcome, "outcome", fail);
  const reason = m.reason === null ? null : requireOneOf(m.reason, DenyReason, "reason", fail);
  const direction = m.direction === null ? null : requireOneOf(m.direction, Direction, "direction", fail);
  const origin = requireOneOf(m.origin, EventOrigin, "origin", fail);

  if (outcome === AccessOutcome.GRANTED && reason !== null) fail("a GRANTED event cannot have a reason");
  if (outcome === AccessOutcome.DENIED && reason === null) fail("a DENIED event needs a reason");

  if (!Array.isArray(m.anomalies)) return fail("anomalies must be an array");
  const anomalies: Anomaly[] = m.anomalies.map((a: unknown, i) => {
    if (typeof a !== "object" || a === null) return fail(`anomalies[${i}] is not an object`);
    const raw = a as Record<string, unknown>;
    const type = requireOneOf(raw.type, AnomalyType, `anomalies[${i}].type`, fail);
    if (raw.detail === undefined) return { type };
    return { type, detail: requireString(raw.detail, `anomalies[${i}].detail`, fail) };
  });

  const occurredAtText = requireString(m.occurredAt, "occurredAt", fail);
  const occurredAt = new Date(occurredAtText);
  if (Number.isNaN(occurredAt.getTime())) fail("occurredAt is not a valid date");

  return {
    schemaVersion: ACCESS_EVENT_SCHEMA_VERSION,
    eventId,
    gateId,
    employeeId,
    credentialId,
    outcome,
    reason,
    direction,
    anomalies,
    occurredAt,
    origin,
  };
}

type Fail = (why: string) => never;

function requireString(value: unknown, field: string, fail: Fail): string {
  if (typeof value !== "string" || value === "") return fail(`${field} must be a non-empty string`);
  return value;
}

function optionalString(value: unknown, field: string, fail: Fail): string | null {
  return value === null ? null : requireString(value, field, fail);
}

function requireOneOf<T extends Record<string, string>>(value: unknown, allowed: T, field: string, fail: Fail): T[keyof T] {
  if (typeof value !== "string" || !(Object.values(allowed) as string[]).includes(value)) {
    return fail(`${field} has unknown value ${JSON.stringify(value)}`);
  }
  return value as T[keyof T];
}
