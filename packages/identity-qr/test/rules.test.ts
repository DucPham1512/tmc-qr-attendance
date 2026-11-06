import { describe, expect, it } from "vitest";
import {
  AnomalyType,
  CredentialStatus,
  DenyReason,
  EmployeeStatus,
  GateMode,
  GateStatus,
  Factory,
  type AccessContext,
  type Credential,
  type Gate,
  type QrClaims,
} from "@tmc/domain";
import { EmployeeStatusRule, InMemoryReplayCache, QrPolicy, ReplayRule, RevocationRule } from "@tmc/identity-qr";
import { activeEmployee, enrolledPhone } from "./helpers.ts";

const gate: Gate = {
  id: "BD-G1",
  factoryId: Factory.BINH_DUONG,
  name: "Main gate lane 1",
  location: "Binh Duong main entrance",
  mode: GateMode.ENTRY,
  status: GateStatus.ACTIVE,
  turnstileId: "TS-1",
};

function context(credential: Credential, claims: QrClaims, at: Date, scanNonce = "nonce-1", gateId = gate.id): AccessContext {
  return { scan: { qrPayload: "<token>", gateId, scanNonce }, at, gate: { ...gate, id: gateId }, claims, credential };
}

async function verifiedScan() {
  const env = await enrolledPhone();
  const qr = await env.phone.generate();
  const validated = await env.validator.validate(qr.payload, env.clock.now());
  if (!validated.ok) throw new Error("token should be valid");
  return { ...env, qr, claims: validated.value };
}

describe("RevocationRule", () => {
  const rule = new RevocationRule();

  it("allows an active credential", async () => {
    const { credential, claims, clock } = await verifiedScan();
    expect(await rule.evaluate(context(credential, claims, clock.now()))).toEqual({ kind: "ALLOW" });
  });

  it("denies a revoked credential (revoked QR scenario) and raises a REVOKED_CREDENTIAL_SCAN alert", async () => {
    const { credential, claims, clock, issuer, credentials } = await verifiedScan();
    await issuer.revoke(credential.id, "phone lost");
    const revoked = (await credentials.findById(credential.id))!;

    expect(await rule.evaluate(context(revoked, claims, clock.now()))).toEqual({
      kind: "DENY",
      reason: DenyReason.CREDENTIAL_REVOKED,
      anomaly: { type: AnomalyType.REVOKED_CREDENTIAL_SCAN, detail: "phone lost" },
    });
  });

  it("denies suspended and expired credentials without a critical alert", async () => {
    const { credential, claims, clock } = await verifiedScan();

    const suspended = await rule.evaluate(context({ ...credential, status: CredentialStatus.SUSPENDED }, claims, clock.now()));
    expect(suspended).toEqual({ kind: "DENY", reason: DenyReason.CREDENTIAL_SUSPENDED });

    const expired = await rule.evaluate(context(credential, claims, credential.expiresAt));
    expect(expired).toEqual({ kind: "DENY", reason: DenyReason.CREDENTIAL_EXPIRED });
  });
});

describe("EmployeeStatusRule", () => {
  it("allows an active employee", async () => {
    const { credential, claims, clock, employees } = await verifiedScan();
    const rule = new EmployeeStatusRule(employees);
    expect(await rule.evaluate(context(credential, claims, clock.now()))).toEqual({ kind: "ALLOW" });
  });

  it("denies a terminated employee whose credential was never revoked", async () => {
    const { credential, claims, clock, employees } = await verifiedScan();
    await employees.save({ ...activeEmployee, status: EmployeeStatus.TERMINATED });
    const rule = new EmployeeStatusRule(employees);

    // The credential alone still looks fine...
    expect(await new RevocationRule().evaluate(context(credential, claims, clock.now()))).toEqual({ kind: "ALLOW" });
    // ...but the employee is no longer allowed in.
    expect(await rule.evaluate(context(credential, claims, clock.now()))).toEqual({
      kind: "DENY",
      reason: DenyReason.EMPLOYEE_INACTIVE,
    });
  });

  it("denies a credential whose employee is unknown", async () => {
    const { credential, claims, clock } = await verifiedScan();
    const rule = new EmployeeStatusRule({ findById: async () => null });
    expect(await rule.evaluate(context(credential, claims, clock.now()))).toMatchObject({
      kind: "DENY",
      reason: DenyReason.EMPLOYEE_INACTIVE,
    });
  });
});

describe("ReplayRule", () => {
  it("allows the first use of a token", async () => {
    const { credential, claims, clock } = await verifiedScan();
    const rule = new ReplayRule(new InMemoryReplayCache());
    expect(await rule.evaluate(context(credential, claims, clock.now()))).toEqual({ kind: "ALLOW" });
  });

  it("denies the same token on a second scan (replay attack) and raises a REPLAYED_QR alert", async () => {
    const { credential, claims, clock } = await verifiedScan();
    const rule = new ReplayRule(new InMemoryReplayCache());

    await rule.evaluate(context(credential, claims, clock.now(), "nonce-1"));
    clock.advance(5_000);
    const replay = await rule.evaluate(context(credential, claims, clock.now(), "nonce-2"));

    expect(replay).toMatchObject({ kind: "DENY", reason: DenyReason.QR_REPLAYED, anomaly: { type: AnomalyType.REPLAYED_QR } });
  });

  it("denies a replay at another gate of the same site", async () => {
    const { credential, claims, clock } = await verifiedScan();
    const rule = new ReplayRule(new InMemoryReplayCache());

    await rule.evaluate(context(credential, claims, clock.now(), "nonce-1", "BD-G1"));
    const elsewhere = await rule.evaluate(context(credential, claims, clock.now(), "nonce-1", "BD-G2"));

    expect(elsewhere).toMatchObject({ kind: "DENY", reason: DenyReason.QR_REPLAYED });
  });

  it("does not treat a kiosk retry of the same scan (same gate + scanNonce) as a replay", async () => {
    const { credential, claims, clock } = await verifiedScan();
    const rule = new ReplayRule(new InMemoryReplayCache());

    await rule.evaluate(context(credential, claims, clock.now(), "nonce-1"));
    const retry = await rule.evaluate(context(credential, claims, clock.now(), "nonce-1"));

    expect(retry).toEqual({ kind: "ALLOW" });
  });

  it("allows a fresh token from the same phone right after", async () => {
    const { credential, claims, clock, phone, validator } = await verifiedScan();
    const rule = new ReplayRule(new InMemoryReplayCache());
    await rule.evaluate(context(credential, claims, clock.now(), "nonce-1"));

    const next = await validator.validate((await phone.generate()).payload, clock.now());
    if (!next.ok) throw new Error("token should be valid");
    expect(await rule.evaluate(context(credential, next.value, clock.now(), "nonce-2"))).toEqual({ kind: "ALLOW" });
  });

  it("forgets tokens after they expire, so the cache does not grow forever", async () => {
    const { credential, claims, clock } = await verifiedScan();
    const cache = new InMemoryReplayCache(0);
    const rule = new ReplayRule(cache);

    await rule.evaluate(context(credential, claims, clock.now()));
    expect(cache.size).toBe(1);

    clock.advance(QrPolicy.TOKEN_TTL_MS);
    await cache.checkAndRemember("other-token", "BD-G1:n", new Date(clock.now().getTime() + 1_000), clock.now());
    expect(cache.size).toBe(1); // expired entry dropped, only the new one is left
  });
});
