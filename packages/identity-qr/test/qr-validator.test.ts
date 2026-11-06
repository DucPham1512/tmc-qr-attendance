import { describe, expect, it } from "vitest";
import { DenyReason, ManualClock, Policy } from "@tmc/domain";
import { DynamicQrGenerator, encodeQrToken, OffsetClock, parseQrToken, QrPolicy } from "@tmc/identity-qr";
import { etc, keygenAsync } from "@noble/ed25519";
import { enrolledPhone } from "./helpers.ts";

/** Re-encodes the claims part of a token without re-signing it. */
function tamperClaims(payload: string, change: (claims: Record<string, unknown>) => void): string {
  const [version, claimsPart, signature] = payload.split(".") as [string, string, string];
  const claims = JSON.parse(Buffer.from(claimsPart, "base64url").toString("utf8"));
  change(claims);
  return [version, Buffer.from(JSON.stringify(claims)).toString("base64url"), signature].join(".");
}

describe("DynamicQrValidator — valid token", () => {
  it("accepts a fresh token from the enrolled phone and returns its claims", async () => {
    const { phone, validator, clock, credential } = await enrolledPhone();
    const qr = await phone.generate();

    const result = await validator.validate(qr.payload, clock.now());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toMatchObject({ credentialId: credential.id, employeeId: "emp-001", tokenId: qr.claims.tokenId });
    }
  });

  it("each generated token has its own tokenId", async () => {
    const { phone } = await enrolledPhone();
    const a = await phone.generate();
    const b = await phone.generate();
    expect(a.claims.tokenId).not.toBe(b.claims.tokenId);
    expect(a.payload).not.toBe(b.payload);
  });

  it("does not judge credential status: a revoked credential is refused by RevocationRule, not here", async () => {
    const { phone, validator, clock, issuer, credential } = await enrolledPhone();
    const qr = await phone.generate();
    await issuer.revoke(credential.id, "phone lost");
    expect((await validator.validate(qr.payload, clock.now())).ok).toBe(true);
  });

  it("validates well within the kiosk response budget (NFR-1)", async () => {
    const { phone, validator, clock } = await enrolledPhone();
    const qr = await phone.generate();
    const start = performance.now();
    for (let i = 0; i < 20; i++) await validator.validate(qr.payload, clock.now());
    const perScanMs = (performance.now() - start) / 20;
    expect(perScanMs).toBeLessThan(Policy.KIOSK_RESPONSE_BUDGET_MS / 20); // < 100 ms per scan
  });
});

describe("DynamicQrValidator — refused tokens", () => {
  it("MALFORMED_QR for garbage, static QR strings and broken encodings, without claims", async () => {
    const { validator, clock } = await enrolledPhone();
    for (const payload of ["", "hello", "EMP-001", "TMC1.a.b", "TMC2.e30.AAAA", "TMC1.!!!.???", "x".repeat(2_000)]) {
      const result = await validator.validate(payload, clock.now());
      expect(result.ok, payload).toBe(false);
      if (!result.ok) {
        expect(result.error.reason).toBe(DenyReason.MALFORMED_QR);
        expect(result.error.claims).toBeUndefined();
      }
    }
  });

  it("INVALID_SIGNATURE when a claim is changed after signing (e.g. extended expiry)", async () => {
    const { phone, validator, clock } = await enrolledPhone();
    const qr = await phone.generate();
    const forged = tamperClaims(qr.payload, (c) => {
      c.exp = (c.exp as number) + 3_600_000;
    });

    const result = await validator.validate(forged, clock.now());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe(DenyReason.INVALID_SIGNATURE);
      expect(result.error.claims).toBeUndefined(); // unverified claims never reach events
    }
  });

  it("INVALID_SIGNATURE when the token is signed with another key (attacker knows the credential ID)", async () => {
    const { phone, validator, clock } = await enrolledPhone();
    const genuine = await phone.generate();
    const attackerKey = etc.bytesToHex((await keygenAsync()).secretKey);
    const forged = await encodeQrToken({ ...genuine.claims, tokenId: "attacker-1" }, attackerKey);

    const result = await validator.validate(forged, clock.now());
    expect(!result.ok && result.error.reason).toBe(DenyReason.INVALID_SIGNATURE);
  });

  it("INVALID_SIGNATURE when a validly signed token names another employee", async () => {
    const { phone, validator, clock, secretKey } = await enrolledPhone();
    const genuine = await phone.generate();
    const other = await encodeQrToken({ ...genuine.claims, employeeId: "emp-999" }, secretKey);

    const result = await validator.validate(other, clock.now());
    expect(!result.ok && result.error.reason).toBe(DenyReason.INVALID_SIGNATURE);
  });

  it("CREDENTIAL_NOT_FOUND for an unknown credential ID", async () => {
    const { phone, validator, clock } = await enrolledPhone();
    const qr = await phone.generate();
    const unknown = tamperClaims(qr.payload, (c) => {
      c.cid = "cred-does-not-exist";
    });

    const result = await validator.validate(unknown, clock.now());
    expect(!result.ok && result.error.reason).toBe(DenyReason.CREDENTIAL_NOT_FOUND);
  });

  it("QR_EXPIRED once the token lifetime is over (a screenshot is useless a minute later), with claims", async () => {
    const { phone, validator, clock } = await enrolledPhone();
    const qr = await phone.generate();

    clock.advance(QrPolicy.TOKEN_TTL_MS - 1);
    expect((await validator.validate(qr.payload, clock.now())).ok).toBe(true);

    clock.advance(1);
    const result = await validator.validate(qr.payload, clock.now());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.reason).toBe(DenyReason.QR_EXPIRED);
      expect(result.error.claims?.employeeId).toBe("emp-001");
    }
  });

  it("tolerates a phone clock slightly ahead, but refuses tokens from too far in the future", async () => {
    const { phone, validator, clock } = await enrolledPhone();
    const gateNow = clock.now();

    clock.advance(QrPolicy.PHONE_CLOCK_SKEW_MS);
    const slightlyAhead = await phone.generate();
    expect((await validator.validate(slightlyAhead.payload, gateNow)).ok).toBe(true);

    clock.advance(1);
    const tooFarAhead = await phone.generate();
    const result = await validator.validate(tooFarAhead.payload, gateNow);
    expect(!result.ok && result.error.reason).toBe(DenyReason.QR_EXPIRED);
  });

  it("accepts tokens from a phone 40 s behind once its clock is synced to the server", async () => {
    const { validator, clock: gateClock, credential, secretKey } = await enrolledPhone();
    const phoneClock = new ManualClock(new Date(gateClock.now().getTime() - 40_000)); // phone runs 40 s slow
    const phoneCredential = { credentialId: credential.id, employeeId: credential.employeeId, secretKey };

    const raw = new DynamicQrGenerator(phoneCredential, phoneClock);
    const synced = new DynamicQrGenerator(phoneCredential, OffsetClock.syncedTo(phoneClock, gateClock.now()));
    const rawQr = await raw.generate();
    const syncedQr = await synced.generate();

    // The code has been on screen for a full refresh interval when the employee reaches the gate.
    gateClock.advance(QrPolicy.REFRESH_INTERVAL_MS);
    phoneClock.advance(QrPolicy.REFRESH_INTERVAL_MS);

    const rawResult = await validator.validate(rawQr.payload, gateClock.now());
    expect(!rawResult.ok && rawResult.error.reason).toBe(DenyReason.QR_EXPIRED);
    expect((await validator.validate(syncedQr.payload, gateClock.now())).ok).toBe(true);
  });

  it("refuses a correctly signed token whose validity window is longer than policy allows", async () => {
    const { phone, validator, clock, secretKey } = await enrolledPhone();
    const genuine = await phone.generate();
    const longLived = await encodeQrToken(
      { ...genuine.claims, expiresAt: new Date(genuine.claims.issuedAt.getTime() + 24 * 3_600_000) },
      secretKey,
    );

    const result = await validator.validate(longLived, clock.now());
    expect(!result.ok && result.error.reason).toBe(DenyReason.MALFORMED_QR);
  });
});

describe("token format", () => {
  it("round-trips the claims", async () => {
    const { phone } = await enrolledPhone();
    const qr = await phone.generate();
    const parsed = parseQrToken(qr.payload);
    expect(parsed.claims).toEqual(qr.claims);
    expect(qr.payload.startsWith("TMC1.")).toBe(true);
  });

  it("keeps the payload short enough for a QR code", async () => {
    const { phone } = await enrolledPhone();
    expect((await phone.generate()).payload.length).toBeLessThan(400);
  });
});
