// End-to-end over HTTP: kiosk -> Gate Access -> Identity & QR -> Turnstile -> outbox/broker -> Attendance.
// Every module is the real one, wired by the composition root. These are the README demo scenarios.
import request from "supertest";
import { describe, expect, it } from "vitest";
import { Policy, toEventMessage } from "@tmc/domain";
import { setup, settle } from "./helpers.ts";

describe("Check-in flow (UC-01)", () => {
  it("1. normal check-in: green within the time budget, then one CONFIRMED IN record", async () => {
    const { qr, scan, passage, attendance, flush, container } = await setup();
    const res = await scan(await qr("E001"), "BD-G1");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      opened: true,
      retried: false,
      unlock: "UNLOCKED",
      decision: { outcome: "GRANTED", employeeId: "E001", direction: "IN", eventId: "BD-G1:n1", reason: null },
    });
    expect(res.body.elapsedMs).toBeLessThan(Policy.KIOSK_RESPONSE_BUDGET_MS);
    expect(container.simulator!.opens("BD-G1")).toBe(1);

    expect((await passage("BD-G1:n1", "PASSED")).body).toEqual({ eventId: "BD-G1:n1:passage", status: "STORED" });
    await flush();
    const { records, days } = await attendance("E001");
    expect(records).toEqual([expect.objectContaining({ eventId: "BD-G1:n1", direction: "IN", status: "CONFIRMED", gateId: "BD-G1" })]);
    expect(days).toEqual([expect.objectContaining({ employeeId: "E001", date: "2026-11-06", passages: 1, unfulfilled: 0 })]);
  });

  it("2. replayed QR: the second use is refused and security is alerted", async () => {
    const { qr, scan, flush, app, attendance } = await setup();
    const photo = await qr("E001");
    expect((await scan(photo, "BD-G1")).body.opened).toBe(true);

    const replay = await scan(photo, "BD-G3");
    expect(replay.body).toMatchObject({ opened: false, unlock: null, decision: { outcome: "DENIED", reason: "QR_REPLAYED" } });

    await flush();
    const alerts = (await request(app).get("/api/alerts").expect(200)).body.alerts;
    expect(alerts).toContainEqual(
      expect.objectContaining({ severity: "CRITICAL", gateId: "BD-G3", employeeId: "E001", anomaly: expect.objectContaining({ type: "REPLAYED_QR" }) }),
    );
    expect((await attendance("E001")).records).toHaveLength(1); // the denied scan is not attendance
  });

  it("3. revoked QR: refused with CREDENTIAL_REVOKED and an alert", async () => {
    const { qr, scan, flush, app } = await setup();
    const { credentials } = (await request(app).get("/api/employees/E002/credentials").expect(200)).body;
    const active = credentials.find((c: { status: string }) => c.status === "ACTIVE");
    expect(active.publicKey).toBeUndefined();

    const revoked = await request(app).post(`/api/credentials/${active.id}/revoke`).send({ reason: "phone lost" }).expect(200);
    expect(revoked.body.credential).toMatchObject({ status: "REVOKED", statusReason: "phone lost" });

    const res = await scan(await qr("E002"), "BD-G1");
    expect(res.body).toMatchObject({ opened: false, decision: { reason: "CREDENTIAL_REVOKED", employeeId: "E002" } });
    await flush();
    const alerts = (await request(app).get("/api/alerts")).body.alerts;
    expect(alerts.map((a: { anomaly: { type: string } }) => a.anomaly.type)).toContain("REVOKED_CREDENTIAL_SCAN");
  });

  it("4. duplicate access event delivered again: still one attendance record", async () => {
    const { qr, scan, flush, container, attendance } = await setup();
    const res = await scan(await qr("E001"), "BD-G1");
    await flush();

    const stored = await container.pipeline.publisher.findStored(res.body.decision.eventId);
    await container.pipeline.broker.publish(toEventMessage(stored!));
    await container.pipeline.broker.publish(toEventMessage(stored!));
    await flush();

    expect((await attendance("E001")).records).toHaveLength(1);
    expect(container.pipeline.broker.deadLetters("attendance")).toEqual([]);
  });

  it("5. kiosk retry with the same scan nonce: same answer, the gate opens once", async () => {
    const { qr, scan, container } = await setup();
    const payload = await qr("E001");
    const first = await scan(payload, "BD-G1", "same-scan");
    const retry = await scan(payload, "BD-G1", "same-scan");

    expect(retry.body).toMatchObject({ opened: true, retried: true, decision: { eventId: first.body.decision.eventId, outcome: "GRANTED" } });
    expect(container.simulator!.opens("BD-G1")).toBe(1);
  });

  it("refuses a second entry without an exit (anti-passback), and allows it after the exit", async () => {
    const { qr, scan, passage, clock } = await setup();
    const entry = await scan(await qr("E001"), "BD-G1");
    await passage(entry.body.decision.eventId, "PASSED");
    clock.advance(60_000);

    expect((await scan(await qr("E001"), "BD-G1")).body.decision.reason).toBe("ANTI_PASSBACK");
    const exit = await scan(await qr("E001"), "BD-G2");
    expect(exit.body).toMatchObject({ opened: true, decision: { direction: "OUT" } });
    await passage(exit.body.decision.eventId, "PASSED");
    clock.advance(60_000);
    expect((await scan(await qr("E001"), "BD-G1")).body.opened).toBe(true);
  });

  it("detects IN then OUT on the bidirectional lane", async () => {
    const { qr, scan, passage, flush, clock, attendance } = await setup();
    const a = await scan(await qr("E003"), "BD-G3");
    await passage(a.body.decision.eventId, "PASSED");
    clock.advance(4 * 60 * 60 * 1_000);
    const b = await scan(await qr("E003"), "BD-G3");
    await passage(b.body.decision.eventId, "PASSED");
    await flush();
    expect((await attendance("E003")).records.map((r) => r["direction"])).toEqual(["IN", "OUT"]);
  });
});

describe("Turnstile and passage problems (UC-01 Exc-2, FR-7.3)", () => {
  it("nobody passes within 10 s: the record becomes UNFULFILLED and security is warned", async () => {
    const { qr, scan, flush, scheduler, container, attendance, app } = await setup();
    const res = await scan(await qr("E001"), "BD-G1");
    expect(container.checkIn.pendingPassages).toBe(1);

    scheduler.runAll(); // the 10-second timer fires
    await settle();
    await flush();

    expect((await attendance("E001")).records).toEqual([expect.objectContaining({ eventId: res.body.decision.eventId, status: "UNFULFILLED" })]);
    const alerts = (await request(app).get("/api/alerts")).body.alerts;
    expect(alerts).toContainEqual(expect.objectContaining({ employeeId: "E001", anomaly: expect.objectContaining({ type: "UNFULFILLED_PASSAGE" }) }));
  });

  it("a passage reported in time cancels the timer", async () => {
    const { qr, scan, passage, scheduler, container } = await setup();
    const res = await scan(await qr("E001"), "BD-G1");
    await passage(res.body.decision.eventId, "PASSED");
    expect(container.checkIn.pendingPassages).toBe(0);
    expect(scheduler.pending).toBe(0);
  });

  it("jammed turnstile: granted but red, record UNFULFILLED, and the employee may scan again", async () => {
    const { qr, scan, flush, app, attendance } = await setup();
    await request(app).post("/api/demo/gates/BD-G1/fault").send({ fault: "JAMMED" }).expect(200);
    const jammed = await scan(await qr("E001"), "BD-G1");
    expect(jammed.body).toMatchObject({ opened: false, unlock: "FAILED", decision: { outcome: "GRANTED" } });

    const gates = (await request(app).get("/api/gates")).body.gates;
    expect(gates.find((g: { id: string }) => g.id === "BD-G1").turnstile.health).toBe("DEGRADED");

    await request(app).post("/api/demo/gates/BD-G1/fault").send({ fault: "NONE" }).expect(200);
    expect((await scan(await qr("E001"), "BD-G1")).body.opened).toBe(true); // a failed unlock is not an entry
    await flush();
    expect((await attendance("E001")).records.map((r) => r["status"])).toEqual(["UNFULFILLED", "CONFIRMED"]);
  });
});

describe("Lost connectivity (assignment issue 1): no attendance record is lost", () => {
  it("keeps events in the outbox while the broker is down and delivers them after it recovers", async () => {
    const { qr, scan, flush, container, clock, app, attendance } = await setup();
    container.pipeline.broker.setAvailable(false);

    expect((await scan(await qr("E001"), "BD-G1")).body.opened).toBe(true);
    expect((await scan(await qr("E002"), "BD-G1")).body.opened).toBe(true);
    await flush();
    expect((await attendance()).records).toHaveLength(0);
    expect((await request(app).get("/api/pipeline")).body.outbox.PENDING).toBe(2);

    container.pipeline.broker.setAvailable(true);
    clock.advance(10_000);
    await flush();
    expect((await attendance()).records).toHaveLength(2);
    expect((await request(app).get("/api/pipeline")).body).toMatchObject({
      outbox: { PENDING: 0, PUBLISHED: 2 },
      queues: { attendance: { pending: 0, deadLetters: 0 }, alerts: { pending: 0, deadLetters: 0 } },
    });
  });
});

describe("Enrolment (UC-05)", () => {
  it("issues a new phone credential, which works, and the old phone stops working", async () => {
    const { qr, scan, app, clock } = await setup();
    const oldPhoneQr = await qr("E004");

    const issued = await request(app).post("/api/employees/E004/credentials").expect(201);
    expect(issued.body.secretKey).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.body.credential).toMatchObject({ employeeId: "E004", status: "ACTIVE" });

    expect((await scan(oldPhoneQr, "BD-G1")).body.decision.reason).toBe("CREDENTIAL_REVOKED");
    clock.advance(60_000);
    expect((await scan(await qr("E004"), "BD-G1")).body.opened).toBe(true); // demo phone now holds the new key
  });
});
