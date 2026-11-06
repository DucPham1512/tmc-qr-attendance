// Phone side (mock of the employee mobile app): turns the provisioned secret key into a fresh signed QR token.
// The secret key never leaves the phone; the gate only ever sees the token and holds the public key (ADR-03, ADR-09).
import type { CredentialId, EmployeeId, IClock } from "@tmc/domain";
import { encodeQrToken, QrPolicy, type QrTokenClaims } from "./qr-token.ts";

/** What enrolment (ICredentialIssuer.issue) provisions to the phone. */
export interface PhoneCredential {
  readonly credentialId: CredentialId;
  readonly employeeId: EmployeeId;
  /** Hex Ed25519 secret key from IssuedCredential.secretKey. */
  readonly secretKey: string;
}

export interface GeneratedQr {
  readonly payload: string;
  readonly claims: QrTokenClaims;
}

export class DynamicQrGenerator {
  constructor(
    private readonly credential: PhoneCredential,
    private readonly clock: IClock,
    private readonly ttlMs: number = QrPolicy.TOKEN_TTL_MS,
    private readonly newTokenId: () => string = () => crypto.randomUUID(),
  ) {}

  /** A new token every call: own tokenId, valid from now for `ttlMs`. */
  async generate(): Promise<GeneratedQr> {
    const issuedAt = this.clock.now();
    const claims: QrTokenClaims = {
      credentialId: this.credential.credentialId,
      employeeId: this.credential.employeeId,
      tokenId: this.newTokenId(),
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + this.ttlMs),
    };
    return { payload: await encodeQrToken(claims, this.credential.secretKey), claims };
  }
}
