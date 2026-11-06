// QR CREDENTIAL entity (ERD 5.5, FR-1, UC-06) and the Identity & QR ports, split by client (ISP, report 8.2):
//   ICredentialValidator -> gate path        ICredentialIssuer -> portal / HR
//   ICredentialStore     -> read-only lookups (central DB, site read model, edge signed cache)
import { DenyReason } from "./reasons.ts";
import { err, ok, Policy, type CredentialId, type EmployeeId, type Result } from "./shared.ts";

export const CredentialStatus = {
  ACTIVE: "ACTIVE",
  SUSPENDED: "SUSPENDED", // UC-06 Alt-1: temporary, can be reinstated
  REVOKED: "REVOKED", // final: a new credential must be issued
} as const;
export type CredentialStatus = (typeof CredentialStatus)[keyof typeof CredentialStatus];

export interface Credential {
  readonly id: CredentialId;
  readonly employeeId: EmployeeId;
  /** Public key that verifies the employee's dynamic QR tokens. Gates only ever hold public keys (ADR-03). */
  readonly publicKey: string;
  readonly status: CredentialStatus;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt?: Date;
  readonly statusReason?: string;
}

/** Claims of one dynamic QR token whose format, signature and validity window have been verified. */
export interface QrClaims {
  readonly credentialId: CredentialId;
  readonly employeeId: EmployeeId;
  /** Unique per generated token; a second use of the same tokenId is a replay. */
  readonly tokenId: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
}

export interface ValidationFailure {
  readonly reason: DenyReason;
  readonly detail?: string;
  /** Set when the token could be decoded, so the event and alert can still name the employee. */
  readonly claims?: QrClaims;
}

export type ValidationResult = Result<QrClaims, ValidationFailure>;

export interface IssuedCredential {
  readonly credential: Credential;
  /** Secret key provisioned to the employee's phone only. Never stored at a gate or in an event. */
  readonly secretKey: string;
}

// ---------- Business failures (returned, never thrown) ----------

/** Why a status change was refused. */
export type CredentialTransitionError =
  | { readonly code: "ALREADY_REVOKED"; readonly credentialId: CredentialId }
  | {
      readonly code: "NOT_ACTIVE" | "NOT_SUSPENDED";
      readonly credentialId: CredentialId;
      readonly status: CredentialStatus;
    };

export type RevokeError = CredentialTransitionError | { readonly code: "CREDENTIAL_NOT_FOUND"; readonly credentialId: CredentialId };

export type IssueError = { readonly code: "EMPLOYEE_NOT_FOUND" | "EMPLOYEE_INACTIVE"; readonly employeeId: EmployeeId };

// ---------- Rules on a single credential ----------

/** Why this credential cannot be used at `at`, or `null` if it can. */
export function credentialDenyReason(credential: Credential, at: Date): DenyReason | null {
  switch (credential.status) {
    case CredentialStatus.REVOKED:
      return DenyReason.CREDENTIAL_REVOKED;
    case CredentialStatus.SUSPENDED:
      return DenyReason.CREDENTIAL_SUSPENDED;
    case CredentialStatus.ACTIVE:
      return at.getTime() >= credential.expiresAt.getTime() ? DenyReason.CREDENTIAL_EXPIRED : null;
  }
}

/** Allowed from ACTIVE and SUSPENDED (a suspended credential can still be revoked for good). */
export function revokeCredential(
  credential: Credential,
  at: Date,
  reason: string,
): Result<Credential, CredentialTransitionError> {
  if (credential.status === CredentialStatus.REVOKED) {
    return err({ code: "ALREADY_REVOKED", credentialId: credential.id });
  }
  return ok({ ...credential, status: CredentialStatus.REVOKED, revokedAt: at, statusReason: reason });
}

export function suspendCredential(credential: Credential, reason: string): Result<Credential, CredentialTransitionError> {
  if (credential.status !== CredentialStatus.ACTIVE) {
    return err({ code: "NOT_ACTIVE", credentialId: credential.id, status: credential.status });
  }
  return ok({ ...credential, status: CredentialStatus.SUSPENDED, statusReason: reason });
}

export function reinstateCredential(credential: Credential): Result<Credential, CredentialTransitionError> {
  if (credential.status !== CredentialStatus.SUSPENDED) {
    return err({ code: "NOT_SUSPENDED", credentialId: credential.id, status: credential.status });
  }
  const { statusReason: _dropped, ...rest } = credential;
  return ok({ ...rest, status: CredentialStatus.ACTIVE });
}

/**
 * ADR-03: a credential cache older than 72 h must not be used; the gate stays locked (fail-secure).
 * A snapshot dated further in the future than the clock-skew tolerance is also refused.
 */
export function isSnapshotFresh(dataAsOf: Date, now: Date): boolean {
  const age = now.getTime() - dataAsOf.getTime();
  return age >= -Policy.CLOCK_SKEW_TOLERANCE_MS && age <= Policy.CREDENTIAL_SNAPSHOT_MAX_AGE_MS;
}

// ---------- Ports ----------

/**
 * Gate-path validator. Checks QR format, signature and the token validity window.
 * It does NOT decide on credential status: revocation/suspension is an access rule, so every
 * validator (site cell, edge node) gets the same revocation behaviour from Gate Access.
 */
export interface ICredentialValidator {
  validate(qrPayload: string, at: Date): Promise<ValidationResult>;
}

/** Credential lifecycle for HR and administrators (UC-05, UC-06). */
export interface ICredentialIssuer {
  issue(employeeId: EmployeeId): Promise<Result<IssuedCredential, IssueError>>;
  revoke(credentialId: CredentialId, reason: string): Promise<Result<Credential, RevokeError>>;
}

/**
 * Read-only credential lookups.
 * LSP contract (report 8.2): every implementation returns the latest status it knows (a revoked
 * credential is never reported ACTIVE) and reports how old its data is.
 */
export interface ICredentialStore {
  findById(id: CredentialId): Promise<Credential | null>;
  findByEmployee(employeeId: EmployeeId): Promise<readonly Credential[]>;
  /** Time the store's data was last known to be current (snapshot time for caches, now for the central DB). */
  dataAsOf(): Promise<Date>;
}

export interface ICredentialRepository extends ICredentialStore {
  save(credential: Credential): Promise<void>;
  /**
   * Enrolment swap, as ONE atomic operation: revokes every non-revoked credential of
   * `credential.employeeId` (with `revokedAt` and `reason`) and stores `credential`, which must be ACTIVE.
   * Atomic means no reader ever sees the employee with zero or two usable credentials, and concurrent
   * calls for the same employee leave exactly one ACTIVE credential (the last one to run).
   * A PostgreSQL version runs it in one transaction holding a lock on the employee's row.
   */
  replaceActive(credential: Credential, revokedAt: Date, reason: string): Promise<void>;
}
