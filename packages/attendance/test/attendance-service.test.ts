import { describe, expect, it } from "vitest";
import { AttendanceService } from "@tmc/attendance";
import {
  AttendanceStatus,
  DenyReason,
  Direction,
  Factory,
  GateMode,
  GateStatus,
  ManualClock,
  PassageStatus,
  createAccessEvent,
  createPassageEvent,
  denyAccess,
  directionOf,
  grantAccess,
  makeEventId,
  type AccessEvent,
  type Gate,
  type IAccessEventHandler,
  type IAttendanceQuery,
  type IAttendanceRecorder,
  type YearMonth,
} from "@tmc/domain";

const NOVEMBER = { year: 2026, month: 11 };
const T0 = "2026-11-05T01:00:00.000Z";

function access(scanNonce = "scan-1", options: {
  gateId?: string;
  employeeId?: string;
  at?: string;
  direction?: Direction | null;
} = {}): AccessEvent {
  return createAccessEvent(grantAccess({
    scan: { gateId: options.gateId ?? "BD-G1", scanNonce, qrPayload: "synthetic-token" },
    employeeId: options.employeeId ?? "emp-001",
    credentialId: "cred-001",
    at: new Date(options.at ?? T0),
    direction: options.direction ?? undefined,
  }));
}

function setup() {
  const clock = new ManualClock("2026-12-05T00:00:00.000Z");
  return { clock, service: new AttendanceService(clock) };
}

describe("AttendanceService recording and delivery", () => {
  it("implements the three split ports and preserves event/employee/gate and occurrence/recording times", async () => {
    const { service, clock } = setup();
    const recorder: IAttendanceRecorder = service;
    const query: IAttendanceQuery = service;
    const handler: IAccessEventHandler = service;
    const event = access();
    await handler.handle(event);
    await expect(recorder.record(event)).resolves.toEqual({ status: "DUPLICATE", eventId: event.eventId });
    expect(await query.getMonthly(NOVEMBER)).toEqual([{
      id: event.eventId, eventId: makeEventId("BD-G1", "scan-1"), employeeId: "emp-001", gateId: "BD-G1",
      direction: Direction.IN, status: AttendanceStatus.CONFIRMED,
      occurredAt: new Date(T0), recordedAt: clock.now(),
    }]);
  });

  it("inserts once for concurrent copies, including deliveries through handle", async () => {
    const { service } = setup();
    const event = access();
    const results = await Promise.all(Array.from({ length: 25 }, () => service.record(event)));
    expect(results.filter((r) => r.status === "RECORDED")).toHaveLength(1);
    expect(results.filter((r) => r.status === "DUPLICATE")).toHaveLength(24);
    await Promise.all(Array.from({ length: 25 }, () => service.handle(event)));
    expect(await service.getMonthly(NOVEMBER)).toHaveLength(1);
  });

  it("keeps different gates with the same nonce and different nonces at the same gate", async () => {
    const { service } = setup();
    await Promise.all([
      service.record(access("same", { gateId: "BD-G1" })),
      service.record(access("same", { gateId: "BD-G2" })),
      service.record(access("different", { gateId: "BD-G1" })),
    ]);
    expect((await service.getMonthly(NOVEMBER)).map((r) => r.eventId)).toEqual([
      makeEventId("BD-G1", "different"), makeEventId("BD-G1", "same"), makeEventId("BD-G2", "same"),
    ]);
  });

  it.each([false, true])("ignores repeated denied events (known employee: %s) without changing IN/OUT", async (known) => {
    const { service } = setup();
    await service.record(access("before"));
    const denied = createAccessEvent(denyAccess({
      scan: { gateId: "BD-G1", scanNonce: "denied", qrPayload: "invalid-token" },
      at: new Date("2026-11-05T02:00:00Z"),
      ...(known ? { employeeId: "emp-001", credentialId: "cred-001" } : {}),
    }, DenyReason.CREDENTIAL_REVOKED));
    const expected = { status: "IGNORED", eventId: denied.eventId, reason: denied.reason };
    await expect(service.record(denied)).resolves.toEqual(expected);
    await expect(service.record(denied)).resolves.toEqual(expected);
    await service.handle(denied);
    await service.record(access("after", { at: "2026-11-05T03:00:00Z" }));
    expect((await service.getMonthly(NOVEMBER)).map((r) => r.direction)).toEqual([Direction.IN, Direction.OUT]);
  });

  it("does not mutate state for an invalid granted event", async () => {
    const { service } = setup();
    const event = access();
    await expect(service.record({ ...event, employeeId: null })).rejects.toMatchObject({ code: "INVALID_EVENT" });
    await expect(service.record(event)).resolves.toMatchObject({ status: "RECORDED" });
  });

  it("keeps input and returned Date mutation out of stored state", async () => {
    const { service } = setup();
    const event = access();
    const result = await service.record(event);
    event.occurredAt.setTime(0);
    if (result.status !== "RECORDED") throw new Error("expected record");
    result.record.occurredAt.setTime(0);
    result.record.recordedAt.setTime(0);
    const rows = await service.getMonthly(NOVEMBER);
    rows[0]!.occurredAt.setTime(0);
    rows[0]!.recordedAt.setTime(0);
    expect((await service.getMonthly(NOVEMBER))[0]).toMatchObject({
      occurredAt: new Date(T0), recordedAt: new Date("2026-12-05T00:00:00Z"),
    });
  });
});

describe("IN/OUT projection", () => {
  it("preserves gate-derived directions even for repeated entry or an exit with no history", async () => {
    const { service } = setup();
    const gate: Gate = {
      id: "BD-G1", factoryId: Factory.BINH_DUONG, name: "Entry", location: "North",
      mode: GateMode.ENTRY, status: GateStatus.ACTIVE, turnstileId: "turnstile-1",
    };
    await service.record(access("1", { direction: directionOf({ ...gate, mode: GateMode.EXIT }) }));
    await service.record(access("2", { direction: directionOf(gate) }));
    await service.record(access("3", { direction: directionOf(gate) }));
    expect((await service.getMonthly(NOVEMBER)).map((r) => r.direction)).toEqual([Direction.OUT, Direction.IN, Direction.IN]);
  });

  it("alternates bidirectional scans per employee across gates and months", async () => {
    const { service } = setup();
    await service.record(access("1", { at: "2026-10-31T16:59:59Z" }));
    await Promise.all([
      service.record(access("2", { gateId: "BD-G2" })),
      service.record(access("3", { employeeId: "emp-002" })),
      service.record(access("4", { at: "2026-11-05T02:00:00Z" })),
    ]);
    expect((await service.getMonthly(NOVEMBER, "emp-001")).map((r) => r.direction)).toEqual([Direction.OUT, Direction.IN]);
    expect((await service.getMonthly(NOVEMBER, "emp-002"))[0]!.direction).toBe(Direction.IN);
  });

  it("uses occurrence order when older access events arrive late", async () => {
    const { service } = setup();
    await service.record(access("later", { at: "2026-11-05T02:00:00Z" }));
    await service.record(access("earlier"));
    expect((await service.getMonthly(NOVEMBER)).map((r) => [r.eventId, r.direction])).toEqual([
      ["BD-G1:earlier", Direction.IN], ["BD-G1:later", Direction.OUT],
    ]);
  });

  it("breaks equal timestamp ties by event ID consistently in either delivery order", async () => {
    const left = setup().service;
    const right = setup().service;
    await left.record(access("b"));
    await left.record(access("a"));
    await right.record(access("a"));
    await right.record(access("b"));
    expect(await left.getMonthly(NOVEMBER)).toEqual(await right.getMonthly(NOVEMBER));
    expect((await left.getMonthly(NOVEMBER)).map((r) => r.direction)).toEqual([Direction.IN, Direction.OUT]);
  });
});

describe("passage outcomes", () => {
  it.each([
    [PassageStatus.PASSED, AttendanceStatus.CONFIRMED],
    [PassageStatus.NOT_PASSED, AttendanceStatus.UNFULFILLED],
    [PassageStatus.UNLOCK_FAILED, AttendanceStatus.UNFULFILLED],
  ])("applies %s as %s once, preserving the access identity and timestamps", async (status, expected) => {
    const { service, clock } = setup();
    const event = access();
    await service.record(event);
    const original = (await service.getMonthly(NOVEMBER))[0]!;
    clock.advance(10_000);
    const passage = createPassageEvent(event, status, clock.now());
    const results = await Promise.all(Array.from({ length: 10 }, () => service.resolvePassage(passage)));
    expect(results.filter((r) => r.status === "RECORDED")).toHaveLength(1);
    expect(results.filter((r) => r.status === "DUPLICATE")).toHaveLength(9);
    await service.handle(passage);
    await service.handle(event); // Replayed ACCESS must not reset UNFULFILLED.
    expect(await service.getMonthly(NOVEMBER)).toEqual([{ ...original, status: expected }]);
  });

  it("throws on passage-before-access, then accepts retry and deduplicates it", async () => {
    const { service, clock } = setup();
    const event = access();
    const passage = createPassageEvent(event, PassageStatus.NOT_PASSED, clock.now());
    await expect(service.handle(passage)).rejects.toMatchObject({ code: "UNKNOWN_EVENT" });
    await expect(service.resolvePassage(passage)).rejects.toMatchObject({ code: "UNKNOWN_EVENT" });
    expect(await service.getMonthly(NOVEMBER)).toEqual([]);
    await service.handle(event);
    await service.handle(passage);
    await expect(service.resolvePassage(passage)).resolves.toEqual({ status: "DUPLICATE", eventId: passage.eventId });
    expect((await service.getMonthly(NOVEMBER))[0]!.status).toBe(AttendanceStatus.UNFULFILLED);
  });

  it.each([PassageStatus.NOT_PASSED, PassageStatus.UNLOCK_FAILED])("reprojects later inferred scans after late %s", async (status) => {
    const { service, clock } = setup();
    const first = access("1", { direction: Direction.IN });
    await service.record(first);
    await service.record(access("2", { at: "2026-11-05T02:00:00Z" }));
    await service.record(access("3", { at: "2026-11-05T03:00:00Z" }));
    await service.handle(createPassageEvent(first, status, clock.now()));
    expect((await service.getMonthly(NOVEMBER)).map((r) => r.direction)).toEqual([Direction.IN, Direction.IN, Direction.OUT]);
  });

  it("does not overwrite a passage outcome on a repeated ID with different content", async () => {
    const { service, clock } = setup();
    const event = access();
    await service.record(event);
    await service.handle(createPassageEvent(event, PassageStatus.UNLOCK_FAILED, clock.now()));
    await service.handle(createPassageEvent(event, PassageStatus.PASSED, clock.now()));
    expect((await service.getMonthly(NOVEMBER))[0]!.status).toBe(AttendanceStatus.UNFULFILLED);
  });

  it("rejects a mismatched passage gate or ID without consuming a valid retry", async () => {
    const { service, clock } = setup();
    const event = access();
    await service.record(event);
    const passage = createPassageEvent(event, PassageStatus.PASSED, clock.now());
    await expect(service.resolvePassage({ ...passage, gateId: "BD-G2" })).rejects.toMatchObject({ code: "INVALID_EVENT" });
    await expect(service.resolvePassage({ ...passage, eventId: "wrong-id" })).rejects.toMatchObject({ code: "INVALID_EVENT" });
    await expect(service.resolvePassage(passage)).resolves.toMatchObject({ status: "RECORDED" });
  });
});

describe("monthly query", () => {
  it("uses inclusive UTC+7 start and exclusive end, occurrence time, employee filter and chronological order", async () => {
    const { service, clock } = setup(); // recordedAt is in December, while access is in November.
    const rows = [
      access("end", { at: "2026-11-30T17:00:00.000Z" }),
      access("last", { at: "2026-11-30T16:59:59.999Z" }),
      access("other", { at: "2026-11-15T00:00:00.000Z", employeeId: "emp-002" }),
      access("first", { at: "2026-10-31T17:00:00.000Z" }),
      access("before", { at: "2026-10-31T16:59:59.999Z" }),
    ];
    for (const row of rows) await service.record(row);
    await service.handle(createPassageEvent(rows[1]!, PassageStatus.NOT_PASSED, clock.now()));
    expect((await service.getMonthly(NOVEMBER)).map((r) => r.eventId)).toEqual(["BD-G1:first", "BD-G1:other", "BD-G1:last"]);
    expect((await service.getMonthly(NOVEMBER, "emp-001")).map((r) => r.status)).toEqual([
      AttendanceStatus.CONFIRMED, AttendanceStatus.UNFULFILLED,
    ]);
    expect(await service.getMonthly(NOVEMBER, "unknown")).toEqual([]);
    expect(await service.getMonthly({ year: 2027, month: 1 })).toEqual([]);
  });

  it.each([
    [{ year: 2026, month: 12 }, "2026-11-30T17:00:00Z", "2026-12-31T17:00:00Z"],
    [{ year: 2028, month: 2 }, "2028-01-31T17:00:00Z", "2028-02-29T17:00:00Z"],
  ] as const)("handles December rollover and leap February: %j", async (period, from, to) => {
    const { service } = setup();
    await service.record(access("first", { at: from }));
    await service.record(access("next", { at: to }));
    expect((await service.getMonthly(period)).map((r) => r.eventId)).toEqual(["BD-G1:first"]);
  });

  it.each<YearMonth>([
    { year: 2026, month: 0 }, { year: 2026, month: 13 }, { year: 2026, month: 1.5 },
    { year: NaN, month: 11 }, { year: 2026.5, month: 11 },
  ])("rejects invalid periods: %j", async (period) => {
    await expect(setup().service.getMonthly(period)).rejects.toMatchObject({ code: "INVALID_PERIOD" });
  });
});
