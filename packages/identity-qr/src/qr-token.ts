// Wire format of one dynamic QR token (ADR-09), shared by the phone-side generator and the gate-side validator.
//
//   TMC1.<base64url(JSON claims)>.<base64url(Ed25519 signature)>
//
// The signature covers the bytes of "TMC1.<claims part>", so neither the version nor any claim can be changed.
// Browser-safe on purpose (no Node Buffer): the employee QR page runs the generator in the browser.
import { etc, signAsync, verifyAsync } from "@noble/ed25519";
import type { CredentialId, EmployeeId } from "@tmc/domain";

export const QR_TOKEN_VERSION = "TMC1";

/** Timing policy of dynamic QR tokens (ADR-09). */
export const QrPolicy = {
  /** Lifetime of one token. Short, so a photographed or shared QR is useless a minute later. */
  TOKEN_TTL_MS: 60_000,
  /** How often the employee page shows a new token: a displayed token always has >= 30 s left. */
  REFRESH_INTERVAL_MS: 30_000,
  /** The gate refuses tokens whose own validity window is longer than this (a phone cannot mint long-lived QRs). */
  MAX_TOKEN_WINDOW_MS: 60_000,
  /**
   * Tolerated drift of the phone clock ahead of the gate clock. A phone clock BEHIND the gate is not
   * tolerated here (it would extend a token's life); the generator corrects it with OffsetClock.
   */
  PHONE_CLOCK_SKEW_MS: 30_000,
  /** Longer payloads are rejected before any parsing. */
  MAX_PAYLOAD_LENGTH: 1_024,
} as const;

/** Content of a token. Times are epoch milliseconds in the encoded form. */
export interface QrTokenClaims {
  readonly credentialId: CredentialId;
  readonly employeeId: EmployeeId;
  /** Random per token (UUID). Second use of the same tokenId at a gate is a replay. */
  readonly tokenId: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
}

/** A token split into its parts. The claims are NOT trusted until `verifyQrSignature` returns true. */
export interface ParsedQrToken {
  readonly claims: QrTokenClaims;
  readonly signedPart: string;
  readonly signature: Uint8Array;
}

export class MalformedQrError extends Error {
  override readonly name = "MalformedQrError";
}

interface EncodedClaims {
  readonly cid: string;
  readonly eid: string;
  readonly tid: string;
  readonly iat: number;
  readonly exp: number;
}

/** Signs the claims with the credential's secret key (hex) and returns the QR payload. */
export async function encodeQrToken(claims: QrTokenClaims, secretKeyHex: string): Promise<string> {
  const encoded: EncodedClaims = {
    cid: claims.credentialId,
    eid: claims.employeeId,
    tid: claims.tokenId,
    iat: claims.issuedAt.getTime(),
    exp: claims.expiresAt.getTime(),
  };
  const signedPart = `${QR_TOKEN_VERSION}.${bytesToBase64Url(utf8(JSON.stringify(encoded)))}`;
  const signature = await signAsync(utf8(signedPart), etc.hexToBytes(secretKeyHex));
  return `${signedPart}.${bytesToBase64Url(signature)}`;
}

/** Splits and decodes a QR payload. Throws MalformedQrError; never checks the signature or the time window. */
export function parseQrToken(payload: string): ParsedQrToken {
  if (typeof payload !== "string" || payload.length === 0) throw new MalformedQrError("empty payload");
  if (payload.length > QrPolicy.MAX_PAYLOAD_LENGTH) throw new MalformedQrError("payload too long");

  const parts = payload.split(".");
  if (parts.length !== 3) throw new MalformedQrError("expected 3 dot-separated parts");
  const [version, claimsPart, signaturePart] = parts as [string, string, string];
  if (version !== QR_TOKEN_VERSION) throw new MalformedQrError(`unknown version ${JSON.stringify(version)}`);

  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64UrlToBytes(claimsPart)));
  } catch {
    throw new MalformedQrError("claims are not base64url JSON");
  }

  const signature = base64UrlToBytes(signaturePart);
  if (signature.length !== 64) throw new MalformedQrError("signature must be 64 bytes");

  return { claims: decodeClaims(raw), signedPart: `${version}.${claimsPart}`, signature };
}

/** True when `token` was signed by the secret key matching `publicKeyHex`. Never throws. */
export async function verifyQrSignature(token: ParsedQrToken, publicKeyHex: string): Promise<boolean> {
  try {
    return await verifyAsync(token.signature, utf8(token.signedPart), etc.hexToBytes(publicKeyHex), { zip215: false });
  } catch {
    return false; // bad key or signature encoding: treat as an invalid signature
  }
}

function decodeClaims(raw: unknown): QrTokenClaims {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new MalformedQrError("claims must be an object");
  const c = raw as Record<string, unknown>;
  const text = (field: string): string => {
    const value = c[field];
    if (typeof value !== "string" || value.trim() === "") throw new MalformedQrError(`${field} must be a non-empty string`);
    return value;
  };
  const time = (field: string): Date => {
    const value = c[field];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new MalformedQrError(`${field} must be epoch milliseconds`);
    }
    return new Date(value);
  };
  const issuedAt = time("iat");
  const expiresAt = time("exp");
  if (expiresAt.getTime() <= issuedAt.getTime()) throw new MalformedQrError("exp must be after iat");
  return { credentialId: text("cid"), employeeId: text("eid"), tokenId: text("tid"), issuedAt, expiresAt };
}

// ---------- byte helpers (work in Node and in the browser) ----------

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) throw new MalformedQrError("invalid base64url");
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
