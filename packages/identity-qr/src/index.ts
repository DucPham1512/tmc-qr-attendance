// @tmc/identity-qr — Dynamic QR: token generator (phone mock) and gate-side validator, issue/revoke
// Task C4 (owner: M4). Public API of this module: export only what other modules may use.
// Other modules must import from "@tmc/identity-qr", never from files inside src/ (ADR-01 compliance rule).
//
//   DynamicQrGenerator   phone mock: signs a fresh short-lived token (employee QR page)
//   OffsetClock          corrects the phone clock to server time before generating tokens
//   DynamicQrValidator   ICredentialValidator: format, signature, validity window
//   CredentialIssuer     ICredentialIssuer: enrol a phone key pair, revoke
//   RevocationRule       IAccessRule: revoked / suspended / expired credential
//   EmployeeStatusRule   IAccessRule: employee is not ACTIVE (terminated, on leave)
//   ReplayRule           IAccessRule: a token works once (with IReplayCache)

export { QR_TOKEN_VERSION, QrPolicy, encodeQrToken, parseQrToken, verifyQrSignature, MalformedQrError } from "./qr-token.ts";
export type { QrTokenClaims, ParsedQrToken } from "./qr-token.ts";
export { DynamicQrGenerator, OffsetClock } from "./qr-generator.ts";
export type { PhoneCredential, GeneratedQr } from "./qr-generator.ts";
export { DynamicQrValidator } from "./qr-validator.ts";
export type { QrValidatorOptions } from "./qr-validator.ts";
export { CredentialIssuer } from "./credential-issuer.ts";
export type { CredentialIssuerOptions } from "./credential-issuer.ts";
export { InMemoryCredentialRepository, InMemoryEmployeeRepository } from "./in-memory-repositories.ts";
export { RevocationRule, EmployeeStatusRule, ReplayRule, InMemoryReplayCache } from "./rules.ts";
export type { IReplayCache, ReplayCheck } from "./rules.ts";
