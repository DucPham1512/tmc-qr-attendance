// Gate side: ICredentialValidator for dynamic QR tokens (UC-01 step "validate QR", ADR-09).
//
// Checks, in order: format -> credential known -> Ed25519 signature -> token validity window.
// It does NOT check credential status or replay: those are access rules (RevocationRule, ReplayRule),
// so the site cell and an edge node get the same revocation and replay behaviour from Gate Access.
import {
  DenyReason,
  err,
  ok,
  type ICredentialStore,
  type ICredentialValidator,
  type QrClaims,
  type ValidationFailure,
  type ValidationResult,
} from "@tmc/domain";
import { MalformedQrError, parseQrToken, QrPolicy, verifyQrSignature, type ParsedQrToken } from "./qr-token.ts";

export interface QrValidatorOptions {
  readonly maxTokenWindowMs?: number;
  readonly phoneClockSkewMs?: number;
}

export class DynamicQrValidator implements ICredentialValidator {
  private readonly maxTokenWindowMs: number;
  private readonly phoneClockSkewMs: number;

  constructor(
    private readonly credentials: ICredentialStore,
    options: QrValidatorOptions = {},
  ) {
    this.maxTokenWindowMs = options.maxTokenWindowMs ?? QrPolicy.MAX_TOKEN_WINDOW_MS;
    this.phoneClockSkewMs = options.phoneClockSkewMs ?? QrPolicy.PHONE_CLOCK_SKEW_MS;
  }

  async validate(qrPayload: string, at: Date): Promise<ValidationResult> {
    let token: ParsedQrToken;
    try {
      token = parseQrToken(qrPayload);
    } catch (e) {
      if (e instanceof MalformedQrError) return fail({ reason: DenyReason.MALFORMED_QR, detail: e.message });
      throw e;
    }

    // Until the signature is verified the claims are attacker-controlled, so failures before that point
    // do not carry claims: a forged token must not be able to put another employee's name on an event.
    const credential = await this.credentials.findById(token.claims.credentialId);
    if (!credential) return fail({ reason: DenyReason.CREDENTIAL_NOT_FOUND });

    if (!(await verifyQrSignature(token, credential.publicKey))) {
      return fail({ reason: DenyReason.INVALID_SIGNATURE });
    }
    if (credential.employeeId !== token.claims.employeeId) {
      return fail({ reason: DenyReason.INVALID_SIGNATURE, detail: "employeeId does not match the credential" });
    }

    const claims: QrClaims = { ...token.claims };
    const issuedAtMs = claims.issuedAt.getTime();
    const expiresAtMs = claims.expiresAt.getTime();
    const nowMs = at.getTime();

    if (expiresAtMs - issuedAtMs > this.maxTokenWindowMs) {
      return fail({ reason: DenyReason.MALFORMED_QR, detail: "token validity window too long", claims });
    }
    if (issuedAtMs - nowMs > this.phoneClockSkewMs) {
      return fail({ reason: DenyReason.QR_EXPIRED, detail: "token is not valid yet", claims });
    }
    if (nowMs >= expiresAtMs) {
      return fail({ reason: DenyReason.QR_EXPIRED, detail: "token has expired", claims });
    }
    return ok(claims);
  }
}

function fail(failure: ValidationFailure): ValidationResult {
  return err(failure);
}
