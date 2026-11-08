import { describe, expect, it } from "vitest";
import {
  AccessOutcome,
  AnomalyType,
  DenyReason,
  Direction,
  EventOrigin,
  GateMode,
  type AccessContext,
  type AccessEvent,
  type Gate,
} from "@tmc/domain";
import { AntiPassbackPolicy, AntiPassbackRule, InMemoryPresenceStore } from "@tmc/gate-access";
import { credentialFor, entryGate, exitGate, freshClock, sideEntryGate } from "./fakes.ts";

const credential = credentialFor("emp-001");

function contextAt(gate: Gate, at: Date): AccessContext {
  return {
    scan: { qrPayload: "<token>", gateId: gate.id, scanNonce: "n" },
    at,
    gate,
    claims: { credentialId: credential.id, employeeId: "emp-001", tokenId: "t", issuedAt: at, expiresAt: at },
    credential,
  };
}

let n = 0;
function passage(gate: Gate, at: Date, direction = gate.mode === GateMode.EXIT ? Direction.OUT : Direction.IN): AccessEvent {
  return {
    kind: "ACCESS",
    schemaVersion: 1,
    eventId: `${gate.id}:p-${++n}`,
    gateId: gate.id,
    employeeId: "emp-001",
    credentialId: credential.id,
    outcome: AccessOutcome.GRANTED,
    reason: null,
    direction,
    anomalies: [],
    occurredAt: at,
    origin: EventOrigin.SITE_CELL,
  };
}

function setup() {
  const clock = freshClock();
  const rule = new AntiPassbackRule(new InMemoryPresenceStore());
  return { clock, rule };
}

describe("AntiPassbackRule", () => {
  it("allows the first entry and an entry after an exit", async () => {
    const { clock, rule } = setup();
    expect(await rule.evaluate(contextAt(entryGate, clock.now()))).toEqual({ kind: "ALLOW" });

    await rule.unlocked(passage(entryGate, clock.now()));
    clock.advance(4 * 3_600_000);
    await rule.unlocked(passage(exitGate, clock.now()));
    clock.advance(3_600_000);

    expect(await rule.evaluate(contextAt(entryGate, clock.now()))).toEqual({ kind: "ALLOW" });
  });

  it("denies a second entry without an exit (QR passed back to someone outside)", async () => {
    const { clock, rule } = setup();
    await rule.unlocked(passage(entryGate, clock.now()));
    clock.advance(10 * 60_000);

    expect(await rule.evaluate(contextAt(entryGate, clock.now()))).toEqual({ kind: "DENY", reason: DenyReason.ANTI_PASSBACK });
  });

  it("never denies an exit, even after an exit (nobody is trapped inside)", async () => {
    const { clock, rule } = setup();
    await rule.unlocked(passage(exitGate, clock.now()));
    clock.advance(10 * 60_000);

    expect(await rule.evaluate(contextAt(exitGate, clock.now()))).toEqual({ kind: "ALLOW" });
  });

  it("flags a scan at another gate within the impossible transit window (FR-7.1)", async () => {
    const { clock, rule } = setup();
    await rule.unlocked(passage(entryGate, clock.now()));
    clock.advance(5_000);

    expect(await rule.evaluate(contextAt(exitGate, clock.now()))).toEqual({
      kind: "FLAG",
      anomaly: { type: AnomalyType.RAPID_SUCCESSIVE_SCAN, detail: "5000 ms after a passage at BD-G1" },
    });

    clock.advance(AntiPassbackPolicy.MIN_TRANSIT_MS);
    expect(await rule.evaluate(contextAt(exitGate, clock.now()))).toEqual({ kind: "ALLOW" });
  });

  it("adds the rapid-scan anomaly to the deny when both apply", async () => {
    const { clock, rule } = setup();
    await rule.unlocked(passage(entryGate, clock.now()));
    clock.advance(5_000);

    expect(await rule.evaluate(contextAt(sideEntryGate, clock.now()))).toMatchObject({
      kind: "DENY",
      reason: DenyReason.ANTI_PASSBACK,
      anomaly: { type: AnomalyType.RAPID_SUCCESSIVE_SCAN },
    });
  });

  it("forgets an old entry after RESET_AFTER_MS (forgot to scan out yesterday)", async () => {
    const { clock, rule } = setup();
    await rule.unlocked(passage(entryGate, clock.now()));
    clock.advance(AntiPassbackPolicy.RESET_AFTER_MS);

    expect(await rule.evaluate(contextAt(entryGate, clock.now()))).toEqual({ kind: "ALLOW" });
  });

  it("does not count an entry that was unlocked but not passed through", async () => {
    const { clock, rule } = setup();
    const exit = passage(exitGate, clock.now());
    await rule.unlocked(exit);
    clock.advance(3_600_000);
    const entry = passage(entryGate, clock.now());
    await rule.unlocked(entry);
    await rule.notPassed(entry);

    expect(await rule.evaluate(contextAt(entryGate, clock.now()))).toEqual({ kind: "ALLOW" });
  });
});

describe("InMemoryPresenceStore", () => {
  it("is idempotent per event and reverts only the current passage", async () => {
    const store = new InMemoryPresenceStore();
    const at = new Date("2026-11-06T01:00:00Z");
    const first = { eventId: "e1", gateId: "BD-G1", direction: Direction.IN, at };
    const second = { eventId: "e2", gateId: "BD-G2", direction: Direction.OUT, at };

    await store.set("emp-001", first);
    await store.set("emp-001", second);
    await store.set("emp-001", second); // retried unlock: must not lose `first` as the previous entry
    await store.revert("emp-001", "e1"); // not current: ignored
    expect(await store.get("emp-001")).toEqual(second);

    await store.revert("emp-001", "e2");
    expect(await store.get("emp-001")).toEqual(first);
    await store.revert("emp-001", "e1");
    expect(await store.get("emp-001")).toBeNull();
  });
});
