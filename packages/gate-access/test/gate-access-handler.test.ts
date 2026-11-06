import { describe, expect, it } from "vitest";
import {
  CommandStatus,
  DenyReason,
  DomainError,
  PassageStatus,
  RuleResults,
  makePassageEventId,
  type ScanRequest,
} from "@tmc/domain";
import {
  AccessPolicyEngine,
  AntiPassbackRule,
  GateAccessHandler,
  InMemoryGateRepository,
  InMemoryPresenceStore,
} from "@tmc/gate-access";
import {
  FakeCredentialStore,
  FakePublisher,
  FakeTurnstile,
  FakeValidator,
  credentialFor,
  entryGate,
  exitGate,
  freshClock,
} from "./fakes.ts";

/** The real engine and anti-passback rule, with fakes for every port. */
function setup() {
  const clock = freshClock();
  const log: string[] = [];
  const events = new FakePublisher(log);
  const turnstile = new FakeTurnstile(clock, log);
  const antiPassback = new AntiPassbackRule(new InMemoryPresenceStore());
  let decisions = 0;
  const engine = new AccessPolicyEngine({
    rules: [antiPassback],
    validator: new FakeValidator(clock),
    credentials: new FakeCredentialStore(clock, [credentialFor("emp-001")]),
    gates: new InMemoryGateRepository([entryGate, exitGate]),
  });
  const policy = {
    decide: (scan: ScanRequest, at: Date) => {
      decisions++;
      return engine.decide(scan, at);
    },
  };
  const handler = new GateAccessHandler(policy, events, turnstile, clock, { observers: [antiPassback] });
  return { clock, log, events, turnstile, handler, policy, decisions: () => decisions };
}

const scanAt = (gateId: string, scanNonce: string, token = scanNonce): ScanRequest => ({
  qrPayload: `ok:emp-001:${token}`,
  gateId,
  scanNonce,
});

describe("GateAccessHandler.handleScan", () => {
  it("publishes the event BEFORE unlocking (event first, P4) and uses the event ID as command ID", async () => {
    const { handler, log } = setup();

    const result = await handler.handleScan(scanAt(entryGate.id, "n1"));

    expect(result).toMatchObject({ opened: true, unlock: CommandStatus.UNLOCKED, retried: false });
    expect(result.decision).toMatchObject({ outcome: "GRANTED", employeeId: "emp-001", eventId: "BD-G1:n1" });
    expect(log).toEqual(["publish ACCESS BD-G1:n1", "unlock BD-G1:n1"]);
  });

  it("publishes a denied scan and never touches the turnstile", async () => {
    const { handler, log } = setup();

    const result = await handler.handleScan({ qrPayload: "garbage", gateId: entryGate.id, scanNonce: "n1" });

    expect(result).toMatchObject({ opened: false, unlock: null, decision: { outcome: "DENIED", reason: DenyReason.MALFORMED_QR } });
    expect(log).toEqual(["publish ACCESS BD-G1:n1"]);
  });

  it("keeps the gate locked when the event cannot be stored", async () => {
    const { handler, events, turnstile } = setup();
    events.failNext = new Error("site database down");

    await expect(handler.handleScan(scanAt(entryGate.id, "n1"))).rejects.toThrow("site database down");
    expect(turnstile.commands).toEqual([]);
  });

  it("rejects a malformed gate ID before doing anything", async () => {
    const { handler, decisions } = setup();
    await expect(handler.handleScan(scanAt("BD:G1", "n1"))).rejects.toThrow(DomainError);
    expect(decisions()).toBe(0);
  });
});

describe("GateAccessHandler: kiosk retries (same gateId + scanNonce)", () => {
  it("answers a retry of a granted entry with the stored decision instead of deciding again", async () => {
    const { handler, turnstile, decisions } = setup();
    const first = await handler.handleScan(scanAt(entryGate.id, "n1"));

    // Deciding again would be denied by anti-passback (the employee is already inside) and conflict
    // with the stored event. The retry must get the original answer.
    const retry = await handler.handleScan(scanAt(entryGate.id, "n1"));

    expect(retry).toMatchObject({ opened: true, retried: true });
    expect(retry.decision).toEqual(first.decision);
    expect(decisions()).toBe(1);
    expect(turnstile.opens).toBe(1); // the repeated unlock command did not open the gate twice
  });

  it("finishes the unlock when the first attempt stored the event but never reached the turnstile", async () => {
    const { handler, policy, events, turnstile, clock } = setup();
    const crashing = new GateAccessHandler(
      policy,
      events,
      { unlock: () => Promise.reject(new Error("process crashed")), getHeartbeat: (g) => turnstile.getHeartbeat(g) },
      clock,
    );
    await expect(crashing.handleScan(scanAt(entryGate.id, "n1"))).rejects.toThrow("process crashed");
    expect(turnstile.opens).toBe(0);

    const retry = await handler.handleScan(scanAt(entryGate.id, "n1"));
    expect(retry).toMatchObject({ opened: true, retried: true, decision: { outcome: "GRANTED" } });
    expect(turnstile.opens).toBe(1);
  });

  it("answers a retry of a denied scan with the same denial", async () => {
    const { handler, turnstile } = setup();
    await handler.handleScan({ qrPayload: "garbage", gateId: entryGate.id, scanNonce: "n1" });

    const retry = await handler.handleScan({ qrPayload: "garbage", gateId: entryGate.id, scanNonce: "n1" });
    expect(retry).toMatchObject({ retried: true, opened: false, decision: { reason: DenyReason.MALFORMED_QR } });
    expect(turnstile.commands).toEqual([]);
  });

  /** Two copies of one retry that both pass the stored-event lookup before either publishes. */
  async function race(offsetMs: number) {
    const { events, turnstile, clock } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let copies = 0;
    const slowPolicy = {
      decide: async (scan: ScanRequest, at: Date) => {
        const decidedAt = new Date(at.getTime() + offsetMs * copies++);
        await gate;
        return new AccessPolicyEngine({
          rules: [{ name: "allow", evaluate: async () => RuleResults.allow() }],
          validator: new FakeValidator(clock),
          credentials: new FakeCredentialStore(clock, [credentialFor("emp-001")]),
          gates: new InMemoryGateRepository([entryGate]),
        }).decide(scan, decidedAt);
      },
    };
    const handler = new GateAccessHandler(slowPolicy, events, turnstile, clock);
    const a = handler.handleScan(scanAt(entryGate.id, "n1"));
    const b = handler.handleScan(scanAt(entryGate.id, "n1"));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    return { ra, rb, turnstile };
  }

  it("answers from the winner when racing copies decided differently (EVENT_ID_CONFLICT)", async () => {
    const { ra, rb, turnstile } = await race(1);
    expect(rb.decision).toEqual(ra.decision);
    expect([ra.retried, rb.retried].sort()).toEqual([false, true]);
    expect(turnstile.opens).toBe(1);
  });

  it("treats a racing copy with the identical decision (DUPLICATE) as a retry", async () => {
    const { ra, rb, turnstile } = await race(0);
    expect(rb.decision).toEqual(ra.decision);
    expect([ra.retried, rb.retried].sort()).toEqual([false, true]);
    expect(turnstile.opens).toBe(1);
  });
});

describe("GateAccessHandler: turnstile failures", () => {
  it("publishes UNLOCK_FAILED when the turnstile does not unlock, and shows red", async () => {
    const { handler, turnstile, log } = setup();
    turnstile.status = CommandStatus.TIMEOUT;

    const result = await handler.handleScan(scanAt(entryGate.id, "n1"));

    expect(result).toMatchObject({ opened: false, unlock: CommandStatus.TIMEOUT, decision: { outcome: "GRANTED" } });
    expect(log).toEqual(["publish ACCESS BD-G1:n1", "unlock BD-G1:n1", "publish PASSAGE BD-G1:n1:passage"]);
  });

  it("does not count a failed unlock as an entry, so the employee can scan a new QR", async () => {
    const { handler, turnstile } = setup();
    turnstile.status = CommandStatus.FAILED;
    await handler.handleScan(scanAt(entryGate.id, "n1"));

    turnstile.status = CommandStatus.UNLOCKED;
    const again = await handler.handleScan(scanAt(entryGate.id, "n2"));
    expect(again).toMatchObject({ opened: true, decision: { outcome: "GRANTED" } });
  });

  it("answers a retry after a failed unlock from the stored outcome, without unlocking again", async () => {
    const { handler, turnstile } = setup();
    turnstile.status = CommandStatus.FAILED;
    await handler.handleScan(scanAt(entryGate.id, "n1"));
    turnstile.status = CommandStatus.UNLOCKED;

    const retry = await handler.handleScan(scanAt(entryGate.id, "n1"));
    expect(retry).toMatchObject({ retried: true, opened: false, unlock: CommandStatus.FAILED });
    expect(turnstile.commands).toHaveLength(1);
  });
});

describe("GateAccessHandler.reportPassage (UC-01 Exc-2)", () => {
  it("publishes NOT_PASSED and forgets the entry, so the employee is not blocked by anti-passback", async () => {
    const { handler, events } = setup();
    const first = await handler.handleScan(scanAt(entryGate.id, "n1"));

    const reported = await handler.reportPassage(first.decision.eventId, PassageStatus.NOT_PASSED);
    expect(reported).toEqual({ eventId: makePassageEventId("BD-G1:n1"), status: "STORED" });
    expect(await events.findStored(makePassageEventId("BD-G1:n1"))).toMatchObject({ status: PassageStatus.NOT_PASSED });

    const again = await handler.handleScan(scanAt(entryGate.id, "n2"));
    expect(again.decision.outcome).toBe("GRANTED");
  });

  it("keeps the entry after PASSED, and a later retry of that scan does not unlock again", async () => {
    const { handler, turnstile } = setup();
    await handler.handleScan(scanAt(entryGate.id, "n1"));
    await handler.reportPassage("BD-G1:n1", PassageStatus.PASSED);

    expect((await handler.handleScan(scanAt(entryGate.id, "n2"))).decision.reason).toBe(DenyReason.ANTI_PASSBACK);
    const retry = await handler.handleScan(scanAt(entryGate.id, "n1"));
    expect(retry).toMatchObject({ retried: true, opened: true });
    expect(turnstile.commands).toEqual(["BD-G1:n1"]);
  });

  it("is idempotent and refuses unknown or denied scans", async () => {
    const { handler } = setup();
    await handler.handleScan(scanAt(entryGate.id, "n1"));
    await handler.handleScan({ qrPayload: "garbage", gateId: entryGate.id, scanNonce: "n2" });

    await handler.reportPassage("BD-G1:n1", PassageStatus.PASSED);
    expect((await handler.reportPassage("BD-G1:n1", PassageStatus.NOT_PASSED)).status).toBe("DUPLICATE");
    await expect(handler.reportPassage("BD-G1:missing", PassageStatus.PASSED)).rejects.toMatchObject({ code: "UNKNOWN_EVENT" });
    await expect(handler.reportPassage("BD-G1:n2", PassageStatus.PASSED)).rejects.toMatchObject({ code: "NOT_GRANTED" });
  });
});
