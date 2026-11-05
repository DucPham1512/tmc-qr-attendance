// Building blocks shared by every entity: identifiers, results, errors, policy constants.

// ---------- Identifiers ----------
// Plain strings keep the code easy to read and to serialise; the alias documents intent.

/** Pseudonymous employee ID (ADR-08). Never a name: site cells and edge nodes see only this. */
export type EmployeeId = string;
export type CredentialId = string;
export type GateId = string;
/** Stable identifier of one access event, created at the gate: `<gateId>:<scanNonce>` (ADR-05, P4). */
export type EventId = string;

export const Factory = {
  BINH_DUONG: "BD",
  LONG_AN: "LA",
} as const;
export type FactoryId = (typeof Factory)[keyof typeof Factory];

// ---------- Errors ----------

/**
 * Thrown when a domain invariant is broken (bad input to a factory function, illegal state change).
 * Expected business outcomes (access denied, duplicate event) are NOT errors: they are returned as values.
 */
export class DomainError extends Error {
  override readonly name = "DomainError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// ---------- Result ----------

/**
 * Outcome of an operation that can fail for a business reason.
 * Convention for all modules: business failures -> `Result`; infrastructure failures (DB down, broker down) -> throw.
 */
export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

// ---------- Policy constants (from the M1 report) ----------

export const Policy = {
  /** NFR-1: the kiosk must show a result within 2 s. */
  KIOSK_RESPONSE_BUDGET_MS: 2_000,
  /** LSP contract of ITurnstileAdapter: answer or time out within 300 ms. */
  TURNSTILE_COMMAND_TIMEOUT_MS: 300,
  /** FR-7.3 / UC-01 Exc-2: no passage within 10 s after unlock -> UNFULFILLED. */
  PASSAGE_TIMEOUT_MS: 10_000,
  /** ADR-03: a credential snapshot older than 72 h is refused (fail-secure). */
  CREDENTIAL_SNAPSHOT_MAX_AGE_MS: 72 * 60 * 60 * 1_000,
  /** How far in the future a timestamp from another node may be before it is treated as invalid. */
  CLOCK_SKEW_TOLERANCE_MS: 5 * 60 * 1_000,
  /** Both factories are in Vietnam (UTC+7); attendance months are cut in local time. */
  FACTORY_UTC_OFFSET_MINUTES: 7 * 60,
} as const;

export function requireNonEmpty(value: string, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new DomainError("INVALID_ARGUMENT", `${field} must be a non-empty string`);
  }
  return value;
}
