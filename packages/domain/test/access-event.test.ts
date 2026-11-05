import { describe, expect, it } from "vitest";
import {
  AnomalyType,
  DenyReason,
  Direction,
  DomainError,
  EventOrigin,
  createAccessEvent,
  denyAccess,
  fromAccessEventMessage,
  grantAccess,
  toAccessEventMessage,
} from "@tmc/domain";

const scan = { qrPayload: "token", gateId: "BD-G01", scanNonce: "n-1" };
const at = new Date("2026-11-05T00:30:00.000Z");

const granted = createAccessEvent(grantAccess({ scan, at, employeeId: "emp-001", direction: Direction.IN }), {
  credentialId: "cred-1",
});

describe("createAccessEvent", () => {
  it("copies the decision and defaults the origin to the site cell", () => {
    expect(granted).toMatchObject({
      schemaVersion: 1,
      eventId: "BD-G01:n-1",
      employeeId: "emp-001",
      credentialId: "cred-1",
      outcome: "GRANTED",
      occurredAt: at,
      origin: EventOrigin.SITE_CELL,
    });
  });
});

describe("access event wire format", () => {
  it("round-trips through JSON", () => {
    const denied = createAccessEvent(
      denyAccess(
        { scan, at, employeeId: "emp-001", anomalies: [{ type: AnomalyType.REVOKED_CREDENTIAL_SCAN, detail: "x" }] },
        DenyReason.CREDENTIAL_REVOKED,
      ),
      { origin: EventOrigin.EDGE_NODE },
    );
    for (const event of [granted, denied]) {
      const json = JSON.stringify(toAccessEventMessage(event));
      expect(fromAccessEventMessage(JSON.parse(json))).toEqual(event);
    }
  });

  it("serialises the timestamp as ISO-8601 UTC", () => {
    expect(toAccessEventMessage(granted).occurredAt).toBe("2026-11-05T00:30:00.000Z");
  });

  it.each([
    ["not an object", null],
    ["wrong schema version", { ...toAccessEventMessage(granted), schemaVersion: 2 }],
    ["missing eventId", { ...toAccessEventMessage(granted), eventId: "" }],
    ["unknown outcome", { ...toAccessEventMessage(granted), outcome: "MAYBE" }],
    ["granted with a reason", { ...toAccessEventMessage(granted), reason: "ANTI_PASSBACK" }],
    ["denied without a reason", { ...toAccessEventMessage(granted), outcome: "DENIED" }],
    ["bad anomaly", { ...toAccessEventMessage(granted), anomalies: [{ type: "UFO" }] }],
    ["bad date", { ...toAccessEventMessage(granted), occurredAt: "yesterday" }],
  ])("rejects a message with %s", (_label, message) => {
    expect(() => fromAccessEventMessage(message)).toThrow(DomainError);
  });
});
