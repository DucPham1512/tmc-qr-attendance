// ICredentialIssuer: enrolment and revocation of dynamic-QR credentials (UC-05, UC-06, ADR-09).
import { etc, keygenAsync } from "@noble/ed25519";
import {
  CredentialStatus,
  err,
  isEmployeeActive,
  ok,
  revokeCredential,
  type Credential,
  type CredentialId,
  type EmployeeId,
  type IClock,
  type ICredentialIssuer,
  type ICredentialRepository,
  type IEmployeeRepository,
  type IssuedCredential,
  type IssueError,
  type Result,
  type RevokeError,
} from "@tmc/domain";

export interface CredentialIssuerOptions {
  /** How long an enrolled phone key stays valid. Default: 1 year. */
  readonly validityMs?: number;
  readonly newCredentialId?: () => CredentialId;
}

const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1_000;

export class CredentialIssuer implements ICredentialIssuer {
  private readonly validityMs: number;
  private readonly newCredentialId: () => CredentialId;

  constructor(
    private readonly employees: IEmployeeRepository,
    private readonly credentials: ICredentialRepository,
    private readonly clock: IClock,
    options: CredentialIssuerOptions = {},
  ) {
    this.validityMs = options.validityMs ?? ONE_YEAR_MS;
    this.newCredentialId = options.newCredentialId ?? (() => `cred-${crypto.randomUUID()}`);
  }

  /**
   * Enrols a new phone key pair. One usable credential per employee: issuing a new one (new or lost phone)
   * revokes the previous ACTIVE/SUSPENDED credentials, so an old phone can no longer open a gate.
   */
  async issue(employeeId: EmployeeId): Promise<Result<IssuedCredential, IssueError>> {
    const employee = await this.employees.findById(employeeId);
    if (!employee) return err({ code: "EMPLOYEE_NOT_FOUND", employeeId });
    if (!isEmployeeActive(employee)) return err({ code: "EMPLOYEE_INACTIVE", employeeId });

    const now = this.clock.now();
    for (const previous of await this.credentials.findByEmployee(employeeId)) {
      if (previous.status === CredentialStatus.REVOKED) continue;
      const revoked = revokeCredential(previous, now, "superseded by a new credential");
      if (revoked.ok) await this.credentials.save(revoked.value);
    }

    const { secretKey, publicKey } = await keygenAsync();
    const credential: Credential = {
      id: this.newCredentialId(),
      employeeId,
      publicKey: etc.bytesToHex(publicKey),
      status: CredentialStatus.ACTIVE,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + this.validityMs),
    };
    await this.credentials.save(credential);
    return ok({ credential, secretKey: etc.bytesToHex(secretKey) });
  }

  async revoke(credentialId: CredentialId, reason: string): Promise<Result<Credential, RevokeError>> {
    const credential = await this.credentials.findById(credentialId);
    if (!credential) return err({ code: "CREDENTIAL_NOT_FOUND", credentialId });

    const revoked = revokeCredential(credential, this.clock.now(), reason);
    if (!revoked.ok) return revoked;
    await this.credentials.save(revoked.value);
    return revoked;
  }
}
