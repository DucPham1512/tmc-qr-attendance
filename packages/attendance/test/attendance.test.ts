import { describe, expect, it } from "vitest";
import {
  AttendanceStatus,
  DenyReason,
  Direction,
  ManualClock,
  PassageStatus,
  createAccessEvent,
  createPassageEvent,
  denyAccess,
  grantAccess,
  type AccessEvent,
} from "@tmc/domain";
import {
  AttendanceEventHandler,
  AttendanceQueryService,
  AttendanceRecorder,
  InMemoryAttendanceRepository,
  summarizeDays,
} from "@tmc/attendance";

const T0 = "2026-11-06T01:00:00.000Z"; // 08:00 in Vietnam

function setup() {
  const clock = new ManualClock(T0);
  const repo = new InMemoryAttendanceRepository();
  const recorder = new AttendanceRecorder(repo, clock);
  const query = new AttendanceQueryService(repo);
  return { clock, repo, recorder, query };
}

function granted(nonce: string, at: string, options: { gateId?: string; direction?: Direction | null; employeeId?: string } = {}): AccessEvent {
  const employeeId = options.employeeId ?? "E001";
  return createAccessEvent(
    grantAccess({
      scan: { qrPayload: "x", gateId: options.gateId ?? "BD-G1", scanNonce: nonce },
      at: new Date(at),
      employeeId,
      credentialId: `cred-${employeeId}`,
      direction: options.direction === undefined ? Direction.IN : options.direction,
    }),
  );
}

describe("AttendanceRecorder.record", () => {
  it("records a granted access event as CONFIRMED with the lane's direction", async () => {
    const { recorder, clock } = setup();
    const result = await recorder.record(granted("n1", T0));
    expect(result).toEqual({
      status: "RECORDED",
      record: {
        id: "att:BD-G1:n1",
        eventId: "BD-G1:n1",
        employeeId: "E001",
        gateId: "BD-G1",
        direction: Direction.IN,
        occurredAt: new Date(T0),
        recordedAt: clock.now(),
        status: AttendanceStatus.CONFIRMED,
      },
    });
  });

  it("is idempotent: the same event delivered twice gives one record (ADR-05)", async () => {
    const { recorder, repo } = setup();
    const event = granted("n1", T0);
    await recorder.record(event);
    expect(await recorder.record(event)).toEqual({ status: "DUPLICATE", eventId: "BD-G1:n1" });
    expect(repo.size).toBe(1);
  });

  it("keeps one record when copies of the same event are handled at the same time", async () => {
    const { recorder, repo } = setup();
    const event = granted("n1", T0);
    const results = await Promise.all([recorder.record(event), recorder.record(event), recorder.record(event)]);
    expect(results.map((r) => r.status).sort()).toEqual(["DUPLICATE", "DUPLICATE", "RECORDED"]);
    expect(repo.size).toBe(1);
  });

  it("ignores denied access events", async () => {
    const { recorder, repo } = setup();
    const denied = createAccessEvent(
      denyAccess({ scan: { qrPayload: "x", gateId: "BD-G1", scanNonce: "n1" }, at: new Date(T0) }, DenyReason.QR_REPLAYED),
    );
    expect(await recorder.record(denied)).toMatchObject({ status: "IGNORED", reason: expect.stringContaining("QR_REPLAYED") });
    expect(repo.size).toBe(0);
  });

  it("detects IN / OUT on a bidirectional lane from the previous confirmed passage (FR-3.2)", async () => {
    const { recorder } = setup();
    const lane = { gateId: "BD-G3", direction: null };
    const first = await recorder.record(granted("n1", "2026-11-06T01:00:00Z", lane));
    const second = await recorder.record(granted("n2", "2026-11-06T10:00:00Z", lane));
    const third = await recorder.record(granted("n3", "2026-11-07T01:00:00Z", lane)); // 15 h later: still OUT->IN
    expect([first, second, third].map((r) => (r.status === "RECORDED" ? r.record.direction : null))).toEqual([
      Direction.IN,
      Direction.OUT,
      Direction.IN,
    ]);
  });

  it("starts with IN when the last passage is older than the look-back window (forgot to scan out)", async () => {
    const { recorder } = setup();
    const lane = { gateId: "BD-G3", direction: null };
    await recorder.record(granted("n1", "2026-11-05T01:00:00Z", lane));
    const next = await recorder.record(granted("n2", "2026-11-06T01:00:00Z", lane)); // 24 h later
    expect(next).toMatchObject({ record: { direction: Direction.IN } });
  });

  it("does not count an UNFULFILLED passage when detecting the direction", async () => {
    const { recorder } = setup();
    const lane = { gateId: "BD-G3", direction: null };
    const entry = granted("n1", "2026-11-06T01:00:00Z", lane);
    await recorder.record(entry);
    await recorder.resolvePassage(createPassageEvent(entry, PassageStatus.NOT_PASSED, new Date("2026-11-06T01:00:10Z")));
    const retry = await recorder.record(granted("n2", "2026-11-06T01:01:00Z", lane));
    expect(retry).toMatchObject({ record: { direction: Direction.IN } });
  });
});

describe("AttendanceRecorder.resolvePassage (UC-01 Exc-2)", () => {
  it.each([
    [PassageStatus.PASSED, AttendanceStatus.CONFIRMED],
    [PassageStatus.NOT_PASSED, AttendanceStatus.UNFULFILLED],
    [PassageStatus.UNLOCK_FAILED, AttendanceStatus.UNFULFILLED],
  ])("%s -> %s", async (passage, expected) => {
    const { recorder, repo } = setup();
    const access = granted("n1", T0);
    await recorder.record(access);
    const result = await recorder.resolvePassage(createPassageEvent(access, passage, new Date(T0)));
    expect(result).toMatchObject({ status: "RECORDED", record: { status: expected } });
    expect((await repo.findByEventId("BD-G1:n1"))?.status).toBe(expected);
  });

  it("is idempotent on the passage event ID", async () => {
    const { recorder } = setup();
    const access = granted("n1", T0);
    await recorder.record(access);
    const passage = createPassageEvent(access, PassageStatus.NOT_PASSED, new Date(T0));
    await recorder.resolvePassage(passage);
    expect(await recorder.resolvePassage(passage)).toEqual({ status: "DUPLICATE", eventId: "BD-G1:n1:passage" });
  });

  it("throws when the passage arrives before its access event, so the broker retries", async () => {
    const { recorder } = setup();
    const passage = createPassageEvent(granted("n1", T0), PassageStatus.PASSED, new Date(T0));
    await expect(recorder.resolvePassage(passage)).rejects.toMatchObject({ code: "ACCESS_NOT_RECORDED" });
  });
});

describe("AttendanceEventHandler", () => {
  it("routes access and passage events to the recorder and reports each result", async () => {
    const { recorder, repo } = setup();
    const seen: string[] = [];
    const handler = new AttendanceEventHandler(recorder, (event, result) => seen.push(`${event.kind}:${result.status}`));
    const access = granted("n1", T0);
    await handler.handle(access);
    await handler.handle(access);
    await handler.handle(createPassageEvent(access, PassageStatus.NOT_PASSED, new Date(T0)));
    expect(seen).toEqual(["ACCESS:RECORDED", "ACCESS:DUPLICATE", "PASSAGE:RECORDED"]);
    expect((await repo.findByEventId("BD-G1:n1"))?.status).toBe(AttendanceStatus.UNFULFILLED);
  });
});

describe("AttendanceQueryService.getMonthly", () => {
  it("cuts months in factory local time (UTC+7)", async () => {
    const { recorder, query } = setup();
    await recorder.record(granted("oct", "2026-10-31T16:59:59Z")); // 23:59:59 on 31 Oct in Vietnam
    await recorder.record(granted("nov", "2026-10-31T17:00:00Z")); // 00:00 on 1 Nov in Vietnam
    await recorder.record(granted("dec", "2026-11-30T17:00:00Z")); // 00:00 on 1 Dec in Vietnam

    const november = await query.getMonthly({ year: 2026, month: 11 });
    expect(november.map((r) => r.eventId)).toEqual(["BD-G1:nov"]);
  });

  it("filters by employee and returns the records oldest first", async () => {
    const { recorder, query } = setup();
    await recorder.record(granted("b", "2026-11-06T10:00:00Z", { employeeId: "E001", direction: Direction.OUT }));
    await recorder.record(granted("a", "2026-11-06T01:00:00Z", { employeeId: "E001" }));
    await recorder.record(granted("c", "2026-11-06T01:05:00Z", { employeeId: "E002" }));

    const mine = await query.getMonthly({ year: 2026, month: 11 }, "E001");
    expect(mine.map((r) => r.eventId)).toEqual(["BD-G1:a", "BD-G1:b"]);
  });
});

describe("summarizeDays", () => {
  it("gives first IN, last OUT and counts per employee and local day", async () => {
    const { recorder, query } = setup();
    await recorder.record(granted("in1", "2026-11-06T00:55:00Z"));
    await recorder.record(granted("out1", "2026-11-06T05:00:00Z", { direction: Direction.OUT }));
    await recorder.record(granted("in2", "2026-11-06T06:00:00Z"));
    await recorder.record(granted("out2", "2026-11-06T10:05:00Z", { direction: Direction.OUT }));
    const ghost = granted("ghost", "2026-11-06T11:00:00Z");
    await recorder.record(ghost);
    await recorder.resolvePassage(createPassageEvent(ghost, PassageStatus.NOT_PASSED, new Date("2026-11-06T11:00:10Z")));

    const days = summarizeDays(await query.getMonthly({ year: 2026, month: 11 }));
    expect(days).toEqual([
      {
        employeeId: "E001",
        date: "2026-11-06",
        firstIn: new Date("2026-11-06T00:55:00Z"),
        lastOut: new Date("2026-11-06T10:05:00Z"),
        passages: 4,
        unfulfilled: 1,
      },
    ]);
  });
});

describe("event identity and passage checks", () => {
  it("keeps the same nonce at different gates, and different nonces at one gate, as separate records", async () => {
    const { recorder, query } = setup();
    await Promise.all([
      recorder.record(granted("same", T0, { gateId: "BD-G1" })),
      recorder.record(granted("same", T0, { gateId: "BD-G2" })),
      recorder.record(granted("other", T0, { gateId: "BD-G1" })),
    ]);
    expect((await query.getMonthly({ year: 2026, month: 11 })).map((r) => r.eventId)).toEqual([
      "BD-G1:other", "BD-G1:same", "BD-G2:same",
    ]);
  });

  it("accepts a passage retried after it first arrived before its access event", async () => {
    const { recorder, repo } = setup();
    const access = granted("n1", T0);
    const passage = createPassageEvent(access, PassageStatus.NOT_PASSED, new Date(T0));
    await expect(recorder.resolvePassage(passage)).rejects.toMatchObject({ code: "ACCESS_NOT_RECORDED" });
    await recorder.record(access);
    expect(await recorder.resolvePassage(passage)).toMatchObject({ status: "RECORDED" });
    expect(await recorder.resolvePassage(passage)).toMatchObject({ status: "DUPLICATE" });
    expect(await recorder.record(access)).toMatchObject({ status: "DUPLICATE" }); // a replayed access does not reset it
    expect((await repo.findByEventId("BD-G1:n1"))?.status).toBe(AttendanceStatus.UNFULFILLED);
  });

  it("keeps the first passage outcome when a second one reuses its ID", async () => {
    const { recorder, repo } = setup();
    const access = granted("n1", T0);
    await recorder.record(access);
    await recorder.resolvePassage(createPassageEvent(access, PassageStatus.UNLOCK_FAILED, new Date(T0)));
    expect(await recorder.resolvePassage(createPassageEvent(access, PassageStatus.PASSED, new Date(T0)))).toMatchObject({
      status: "DUPLICATE",
    });
    expect((await repo.findByEventId("BD-G1:n1"))?.status).toBe(AttendanceStatus.UNFULFILLED);
  });

  it("rejects a passage with the wrong gate or ID without using up the valid passage", async () => {
    const { recorder } = setup();
    const access = granted("n1", T0);
    await recorder.record(access);
    const passage = createPassageEvent(access, PassageStatus.PASSED, new Date(T0));
    await expect(recorder.resolvePassage({ ...passage, gateId: "BD-G2" })).rejects.toMatchObject({ code: "INVALID_EVENT" });
    await expect(recorder.resolvePassage({ ...passage, eventId: "wrong-id" })).rejects.toMatchObject({ code: "INVALID_EVENT" });
    expect(await recorder.resolvePassage(passage)).toMatchObject({ status: "RECORDED" });
  });

  it("keeps stored records safe from changes to the event's or the returned Dates", async () => {
    const { recorder, query } = setup();
    const event = granted("n1", T0);
    const result = await recorder.record(event);
    if (result.status !== "RECORDED") throw new Error("expected RECORDED");
    event.occurredAt.setTime(0);
    result.record.occurredAt.setTime(0);
    const [row] = await query.getMonthly({ year: 2026, month: 11 });
    row!.recordedAt.setTime(0);
    expect((await query.getMonthly({ year: 2026, month: 11 }))[0]).toMatchObject({
      occurredAt: new Date(T0),
      recordedAt: new Date(T0),
    });
  });
});

describe("AttendanceQueryService.getMonthly boundaries", () => {
  it("includes the first millisecond of the month and excludes the first millisecond of the next", async () => {
    const { recorder, query } = setup();
    await recorder.record(granted("before", "2026-10-31T16:59:59.999Z"));
    await recorder.record(granted("first", "2026-10-31T17:00:00.000Z"));
    await recorder.record(granted("last", "2026-11-30T16:59:59.999Z"));
    await recorder.record(granted("after", "2026-11-30T17:00:00.000Z"));
    expect((await query.getMonthly({ year: 2026, month: 11 })).map((r) => r.eventId)).toEqual(["BD-G1:first", "BD-G1:last"]);
  });

  it.each([
    [{ year: 2026, month: 12 }, "2026-11-30T17:00:00Z", "2026-12-31T17:00:00Z"],
    [{ year: 2028, month: 2 }, "2028-01-31T17:00:00Z", "2028-02-29T17:00:00Z"],
  ] as const)("handles the December rollover and a leap February: %j", async (period, from, to) => {
    const { recorder, query } = setup();
    await recorder.record(granted("first", from));
    await recorder.record(granted("next", to));
    expect((await query.getMonthly(period)).map((r) => r.eventId)).toEqual(["BD-G1:first"]);
  });

  it.each([
    { year: 2026, month: 0 }, { year: 2026, month: 13 }, { year: 2026, month: 1.5 },
    { year: NaN, month: 11 }, { year: 2026.5, month: 11 },
  ])("rejects an invalid period: %j", async (period) => {
    await expect(setup().query.getMonthly(period)).rejects.toMatchObject({ code: "INVALID_PERIOD" });
  });
});
