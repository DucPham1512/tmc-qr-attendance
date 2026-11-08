import { describe, expect, it } from "vitest";
import {
  AnomalyType,
  DenyReason,
  Direction,
  GateMode,
  GateStatus,
  Policy,
  RuleResults,
  type IAccessRule,
  type RuleResult,
} from "@tmc/domain";
import { AccessPolicyEngine, InMemoryGateRepository } from "@tmc/gate-access";
import { FakeCredentialStore, FakeValidator, credentialFor, entryGate, exitGate, freshClock } from "./fakes.ts";

function rule(name: string, result: RuleResult, seen: string[] = []): IAccessRule {
  return {
    name,
    async evaluate() {
      seen.push(name);
      return result;
    },
  };
}

function setup(rules: IAccessRule[] = []) {
  const clock = freshClock();
  const validator = new FakeValidator(clock);
  const credentials = new FakeCredentialStore(clock, [credentialFor("emp-001")]);
  const gates = new InMemoryGateRepository([
    entryGate,
    exitGate,
    { ...entryGate, id: "BD-G9", mode: GateMode.BIDIRECTIONAL },
    { ...entryGate, id: "BD-G8", status: GateStatus.MAINTENANCE },
  ]);
  const engine = new AccessPolicyEngine({ rules, validator, credentials, gates });
  const scan = (gateId = entryGate.id, qrPayload = "ok:emp-001:tok-1", scanNonce = "nonce-1") => ({ qrPayload, gateId, scanNonce });
  return { clock, validator, credentials, engine, scan };
}

describe("AccessPolicyEngine: grant", () => {
  it("grants a valid token, names the employee and credential, and takes the direction from the lane", async () => {
    const { engine, scan, clock } = setup([rule("allow", RuleResults.allow())]);

    expect(await engine.decide(scan(), clock.now())).toEqual({
      eventId: "BD-G1:nonce-1",
      gateId: "BD-G1",
      outcome: "GRANTED",
      reason: null,
      employeeId: "emp-001",
      credentialId: "cred-emp-001",
      direction: Direction.IN,
      anomalies: [],
      decidedAt: clock.now(),
    });
    expect((await engine.decide(scan(exitGate.id), clock.now())).direction).toBe(Direction.OUT);
    expect((await engine.decide(scan("BD-G9"), clock.now())).direction).toBeNull();
  });

  it("grants with the anomaly of a FLAG rule", async () => {
    const anomaly = { type: AnomalyType.RAPID_SUCCESSIVE_SCAN };
    const { engine, scan, clock } = setup([rule("flag", RuleResults.flag(anomaly))]);

    const decision = await engine.decide(scan(), clock.now());
    expect(decision).toMatchObject({ outcome: "GRANTED", anomalies: [anomaly] });
  });
});

describe("AccessPolicyEngine: gate and data checks come first", () => {
  it("denies an unknown gate and a gate under maintenance without reading the token", async () => {
    const { engine, scan, clock, validator } = setup();

    expect(await engine.decide(scan("BD-NOPE"), clock.now())).toMatchObject({ outcome: "DENIED", reason: DenyReason.UNKNOWN_GATE });
    expect(await engine.decide(scan("BD-G8"), clock.now())).toMatchObject({ outcome: "DENIED", reason: DenyReason.GATE_UNAVAILABLE });
    expect(validator.calls).toBe(0);
  });

  it("stays locked when the credential data is older than 72 h (ADR-03, fail-secure)", async () => {
    const { engine, scan, clock, credentials, validator } = setup();
    clock.advance(Policy.CREDENTIAL_SNAPSHOT_MAX_AGE_MS + 1);

    const decision = await engine.decide(scan(), clock.now());
    expect(decision).toMatchObject({ outcome: "DENIED", reason: DenyReason.GATE_UNAVAILABLE });
    expect(validator.calls).toBe(0);

    credentials.dataAsOfDate = clock.now(); // data refreshed
    expect((await engine.decide(scan(), clock.now())).outcome).toBe("GRANTED");
  });
});

describe("AccessPolicyEngine: token and credential", () => {
  it("denies with the validator's reason and no employee when the token could not be read", async () => {
    const { engine, scan, clock } = setup();
    const decision = await engine.decide(scan(entryGate.id, "garbage"), clock.now());
    expect(decision).toMatchObject({ outcome: "DENIED", reason: DenyReason.MALFORMED_QR, employeeId: null, credentialId: null });
  });

  it("names the employee when the validator verified the token but refused it (e.g. expired)", async () => {
    const { engine, scan, clock, validator } = setup();
    const claims = { credentialId: "cred-emp-001", employeeId: "emp-001", tokenId: "t", issuedAt: clock.now(), expiresAt: clock.now() };
    validator.failure = { reason: DenyReason.QR_EXPIRED, claims };

    const decision = await engine.decide(scan(entryGate.id, "expired"), clock.now());
    expect(decision).toMatchObject({ reason: DenyReason.QR_EXPIRED, employeeId: "emp-001", credentialId: "cred-emp-001" });
  });

  it("denies a verified token whose credential is no longer in the store", async () => {
    const { engine, scan, clock } = setup();
    const decision = await engine.decide(scan(entryGate.id, "ok:emp-404:tok-1"), clock.now());
    expect(decision).toMatchObject({ outcome: "DENIED", reason: DenyReason.CREDENTIAL_NOT_FOUND, employeeId: "emp-404" });
  });
});

describe("AccessPolicyEngine: rule chain (OCP)", () => {
  it("runs rules in order and stops at the first DENY, keeping earlier anomalies", async () => {
    const seen: string[] = [];
    const flagged = { type: AnomalyType.RAPID_SUCCESSIVE_SCAN };
    const denied = { type: AnomalyType.REPLAYED_QR };
    const { engine, scan, clock } = setup([
      rule("a", RuleResults.flag(flagged), seen),
      rule("b", RuleResults.deny(DenyReason.QR_REPLAYED, denied), seen),
      rule("c", RuleResults.allow(), seen),
    ]);

    const decision = await engine.decide(scan(), clock.now());
    expect(seen).toEqual(["a", "b"]);
    expect(decision).toMatchObject({
      outcome: "DENIED",
      reason: DenyReason.QR_REPLAYED,
      employeeId: "emp-001",
      direction: Direction.IN,
      anomalies: [flagged, denied],
    });
  });

  it("lets a rule's infrastructure error propagate (the caller keeps the gate locked)", async () => {
    const broken: IAccessRule = {
      name: "broken",
      evaluate: async () => {
        throw new Error("replay cache down");
      },
    };
    const { engine, scan, clock } = setup([broken]);
    await expect(engine.decide(scan(), clock.now())).rejects.toThrow("replay cache down");
  });
});
