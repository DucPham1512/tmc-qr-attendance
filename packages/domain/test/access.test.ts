import { describe, expect, it } from "vitest";
import {
  AnomalyType,
  DenyReason,
  Direction,
  DomainError,
  GateMode,
  GateStatus,
  RuleResults,
  denyAccess,
  directionOf,
  gateAcceptsScans,
  grantAccess,
  makeEventId,
  type Gate,
  type ScanRequest,
} from "@tmc/domain";

const gate: Gate = {
  id: "BD-G01",
  factoryId: "BD",
  name: "Main gate lane 1",
  location: "Binh Duong main entrance",
  mode: GateMode.ENTRY,
  status: GateStatus.ACTIVE,
  turnstileId: "ts-01",
};
const scan: ScanRequest = { qrPayload: "token", gateId: gate.id, scanNonce: "n-123" };
const at = new Date("2026-11-05T00:30:00Z");

describe("makeEventId", () => {
  it("is stable for the same gate and nonce (idempotency key)", () => {
    expect(makeEventId("BD-G01", "n-123")).toBe("BD-G01:n-123");
    expect(makeEventId("BD-G01", "n-123")).toBe(makeEventId("BD-G01", "n-123"));
  });

  it("rejects empty parts", () => {
    expect(() => makeEventId("", "n")).toThrow(DomainError);
    expect(() => makeEventId("g", " ")).toThrow(DomainError);
  });

  it("rejects ':' in the gate ID so two scans cannot share an ID", () => {
    expect(() => makeEventId("a:b", "c")).toThrow(DomainError);
  });
});

describe("gate rules", () => {
  it("derives direction from the lane mode", () => {
    expect(directionOf(gate)).toBe(Direction.IN);
    expect(directionOf({ ...gate, mode: GateMode.EXIT })).toBe(Direction.OUT);
    expect(directionOf({ ...gate, mode: GateMode.BIDIRECTIONAL })).toBeNull();
  });

  it("accepts scans only when active", () => {
    expect(gateAcceptsScans(gate)).toBe(true);
    expect(gateAcceptsScans({ ...gate, status: GateStatus.MAINTENANCE })).toBe(false);
  });
});

describe("access decisions", () => {
  it("builds a granted decision with the gate-generated event ID", () => {
    const decision = grantAccess({ scan, at, employeeId: "emp-001", credentialId: "cred-1", direction: Direction.IN });
    expect(decision).toEqual({
      eventId: "BD-G01:n-123",
      gateId: "BD-G01",
      outcome: "GRANTED",
      reason: null,
      employeeId: "emp-001",
      credentialId: "cred-1",
      direction: "IN",
      anomalies: [],
      decidedAt: at,
    });
  });

  it("builds a denied decision that keeps anomalies and allows an unknown employee", () => {
    const anomaly = { type: AnomalyType.REPLAYED_QR };
    const decision = denyAccess({ scan, at, anomalies: [anomaly] }, DenyReason.QR_REPLAYED);
    expect(decision.outcome).toBe("DENIED");
    expect(decision.reason).toBe("QR_REPLAYED");
    expect(decision.employeeId).toBeNull();
    expect(decision.credentialId).toBeNull();
    expect(decision.anomalies).toEqual([anomaly]);
  });

  it("does not compile a grant without an employee and a credential", () => {
    // @ts-expect-error credentialId is required on a grant
    grantAccess({ scan, at, employeeId: "emp-001" });
    // @ts-expect-error employeeId is required on a grant
    grantAccess({ scan, at, credentialId: "cred-1" });
  });

  it("offers rule result helpers", () => {
    expect(RuleResults.allow()).toEqual({ kind: "ALLOW" });
    expect(RuleResults.deny(DenyReason.ANTI_PASSBACK)).toEqual({ kind: "DENY", reason: "ANTI_PASSBACK" });
    expect(RuleResults.flag({ type: AnomalyType.RAPID_SUCCESSIVE_SCAN })).toEqual({
      kind: "FLAG",
      anomaly: { type: "RAPID_SUCCESSIVE_SCAN" },
    });
  });
});
