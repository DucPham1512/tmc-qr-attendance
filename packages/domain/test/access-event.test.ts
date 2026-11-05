import { describe, expect, it } from "vitest";
import {
  AnomalyType,
  DenyReason,
  Direction,
  DomainError,
  EventOrigin,
  PassageStatus,
  createAccessEvent,
  createPassageEvent,
  denyAccess,
  fromAccessEventMessage,
  fromEventMessage,
  fromPassageEventMessage,
  grantAccess,
  toAccessEventMessage,
  toEventMessage,
  toPassageEventMessage,
} from "@tmc/domain";

const scan = { qrPayload: "token", gateId: "BD-G01", scanNonce: "n-1" };
const at = new Date("2026-11-05T00:30:00.000Z");

const granted = createAccessEvent(
  grantAccess({ scan, at, employeeId: "emp-001", credentialId: "cred-1", direction: Direction.IN }),
);
const grantedMessage = toAccessEventMessage(granted);

describe("createAccessEvent", () => {
  it("copies the decision, including the credential, and defaults the origin to the site cell", () => {
    expect(granted).toMatchObject({
      kind: "ACCESS",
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

describe("createPassageEvent", () => {
  it("links to the granted access event with a stable ID", () => {
    const passage = createPassageEvent(granted, PassageStatus.NOT_PASSED, new Date("2026-11-05T00:30:10Z"));
    expect(passage).toEqual({
      kind: "PASSAGE",
      schemaVersion: 1,
      eventId: "BD-G01:n-1:passage",
      accessEventId: "BD-G01:n-1",
      gateId: "BD-G01",
      status: "NOT_PASSED",
      occurredAt: new Date("2026-11-05T00:30:10Z"),
    });
  });

  it("refuses a denied access event", () => {
    const denied = createAccessEvent(denyAccess({ scan, at }, DenyReason.MALFORMED_QR));
    expect(() => createPassageEvent(denied, PassageStatus.PASSED, at)).toThrow(DomainError);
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
    expect(grantedMessage.occurredAt).toBe("2026-11-05T00:30:00.000Z");
  });

  const { credentialId: _omitted, ...withoutCredentialId } = grantedMessage;

  it.each([
    ["not an object", null],
    ["wrong kind", { ...grantedMessage, kind: "PASSAGE" }],
    ["wrong schema version", { ...grantedMessage, schemaVersion: 2 }],
    ["missing eventId", { ...grantedMessage, eventId: "" }],
    ["blank eventId", { ...grantedMessage, eventId: " " }],
    ["unknown outcome", { ...grantedMessage, outcome: "MAYBE" }],
    ["granted with a reason", { ...grantedMessage, reason: "ANTI_PASSBACK" }],
    ["denied without a reason", { ...grantedMessage, outcome: "DENIED" }],
    ["granted without an employee", { ...grantedMessage, employeeId: null }],
    ["granted without a credential", { ...grantedMessage, credentialId: null }],
    ["credentialId missing", withoutCredentialId],
    ["unknown origin", { ...grantedMessage, origin: "MARS" }],
    ["anomalies not an array", { ...grantedMessage, anomalies: "none" }],
    ["bad anomaly", { ...grantedMessage, anomalies: [{ type: "UFO" }] }],
    ["bad date", { ...grantedMessage, occurredAt: "yesterday" }],
  ])("rejects a message with %s", (_label, message) => {
    expect(() => fromAccessEventMessage(message)).toThrow(DomainError);
  });
});

describe("passage event wire format", () => {
  const passage = createPassageEvent(granted, PassageStatus.UNLOCK_FAILED, at);
  const passageMessage = toPassageEventMessage(passage);

  it("round-trips through JSON", () => {
    expect(fromPassageEventMessage(JSON.parse(JSON.stringify(passageMessage)))).toEqual(passage);
  });

  it.each([
    ["unknown status", { ...passageMessage, status: "MAYBE" }],
    ["eventId not derived from accessEventId", { ...passageMessage, eventId: "BD-G01:other:passage" }],
    ["bad date", { ...passageMessage, occurredAt: "soon" }],
  ])("rejects a message with %s", (_label, message) => {
    expect(() => fromPassageEventMessage(message)).toThrow(DomainError);
  });
});

describe("fromEventMessage", () => {
  it("dispatches on kind", () => {
    const passage = createPassageEvent(granted, PassageStatus.PASSED, at);
    expect(fromEventMessage(JSON.parse(JSON.stringify(toEventMessage(granted))))).toEqual(granted);
    expect(fromEventMessage(JSON.parse(JSON.stringify(toEventMessage(passage))))).toEqual(passage);
  });

  it("rejects an unknown kind", () => {
    expect(() => fromEventMessage({ ...grantedMessage, kind: "OTHER" })).toThrow(DomainError);
    expect(() => fromEventMessage(null)).toThrow(DomainError);
  });
});
