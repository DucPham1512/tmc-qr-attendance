// QR CREDENTIAL entity (ERD 5.5, FR-1, UC-06) and the Identity & QR ports, split by client (ISP, report 8.2):
//   ICredentialValidator -> gate path        ICredentialIssuer -> portal / HR
//   ICredentialStore     -> read-only lookups (central DB, site read model, edge signed cache)
import { DenyReason } from "./reasons.ts";
import { DomainError, err, ok, Policy, type CredentialId, type EmployeeId, type Result } from "./shared.ts";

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

export function revokeCredential(credential: Credential, at: Date, reason: string): Result<Credential, DomainError> {
  if (credential.status === CredentialStatus.REVOKED) {
    return err(new DomainError("ALREADY_REVOKED", `credential ${credential.id} is already revoked`));
  }
  return ok({ ...credential, status: CredentialStatus.REVOKED, revokedAt: at, statusReason: reason });
}

export function suspendCredential(credential: Credential, reason: string): Result<Credential, DomainError> {
  if (credential.status !== CredentialStatus.ACTIVE) {
    return err(new DomainError("NOT_ACTIVE", `credential ${credential.id} is ${credential.status}, not ACTIVE`));
  }
  return ok({ ...credential, status: CredentialStatus.SUSPENDED, statusReason: reason });
}

export function reinstateCredential(credential: Credential): Result<Credential, DomainError> {
  if (credential.status !== CredentialStatus.SUSPENDED) {
    return err(new DomainError("NOT_SUSPENDED", `credential ${credential.id} is ${credential.status}, not SUSPENDED`));
  }
  const { statusReason: _dropped, ...rest } = credential;
  return ok({ ...rest, status: CredentialStatus.ACTIVE });
}

/** ADR-03: a credential cache older than 72 h must not be used; the gate stays locked (fail-secure). */
export function isSnapshotFresh(dataAsOf: Date, now: Date): boolean {
  return now.getTime() - dataAsOf.getTime() <= Policy.CREDENTIAL_SNAPSHOT_MAX_AGE_MS;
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
  issue(employeeId: EmployeeId): Promise<Result<IssuedCredential, DomainError>>;
  revoke(credentialId: CredentialId, reason: string): Promise<Result<Credential, DomainError>>;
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
}
