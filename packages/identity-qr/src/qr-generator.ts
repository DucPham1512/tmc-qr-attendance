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

/**
 * A clock shifted by a fixed offset. The phone sets a token's `iat`/`exp` from its own clock and the gate
 * checks them against its clock, so a phone that runs behind produces tokens the gate sees as already
 * expired (30 s behind: rejected for part of every refresh cycle; 60 s behind: always). The gate stays
 * strict on purpose (loosening `exp` would also lengthen how long a photographed QR works). Instead the
 * employee QR page reads the server time once and corrects the phone clock with this class.
 */
export class OffsetClock implements IClock {
  constructor(
    private readonly base: IClock,
    /** Added to `base.now()`: server time minus phone time. */
    readonly offsetMs: number,
  ) {}

  /** Clock that agrees with `serverNow`, measured when `phoneNow` was read from `base`. */
  static syncedTo(base: IClock, serverNow: Date, phoneNow: Date = base.now()): OffsetClock {
    return new OffsetClock(base, serverNow.getTime() - phoneNow.getTime());
  }

  now(): Date {
    return new Date(this.base.now().getTime() + this.offsetMs);
  }
}

/**
 * Pass a clock synced to the server (OffsetClock.syncedTo), not the raw phone clock: see OffsetClock.
 */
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
