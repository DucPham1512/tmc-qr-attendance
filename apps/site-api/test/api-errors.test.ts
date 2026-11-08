// HTTP error mapping and input validation of the site API.
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { setup } from "./helpers.ts";

describe("POST /api/scans input", () => {
  it.each([
    [{}, "qrPayload"],
    [{ qrPayload: "x", gateId: "BD-G1" }, "scanNonce"],
    [{ qrPayload: 42, gateId: "BD-G1", scanNonce: "n" }, "qrPayload"],
    [{ qrPayload: "x", gateId: " ", scanNonce: "n" }, "gateId"],
    [{ qrPayload: "x".repeat(3_000), gateId: "BD-G1", scanNonce: "n" }, "qrPayload"],
  ])("400 for %j", async (body, field) => {
    const { app } = await setup();
    const res = await request(app).post("/api/scans").send(body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "INVALID_ARGUMENT", message: expect.stringContaining(field) });
  });

  it("400 for a gate ID with ':' (it would break event IDs)", async () => {
    const { scan } = await setup();
    expect((await scan("x", "BD:G1")).status).toBe(400);
  });

  it("400 for a body that is not JSON", async () => {
    const { app } = await setup();
    const res = await request(app).post("/api/scans").set("content-type", "application/json").send("{oops");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("INVALID_JSON");
  });

  it("answers garbage QR and unknown gates with a DENIED decision (200), not an error", async () => {
    const { scan, qr } = await setup();
    expect((await scan("not-a-qr", "BD-G1")).body.decision.reason).toBe("MALFORMED_QR");
    expect((await scan(await qr("E001"), "XX-G9")).body.decision.reason).toBe("UNKNOWN_GATE");
  });

  it("503 when the outbox cannot store the event: the gate stays locked", async () => {
    const { scan, qr, container } = await setup();
    vi.spyOn(container.pipeline.outbox, "add").mockRejectedValueOnce(new Error("site database down"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await scan(await qr("E001"), "BD-G1");
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: "UNAVAILABLE", message: expect.stringContaining("try again") });
    expect(container.simulator!.opens()).toBe(0);
  });
});

describe("POST /api/scans/:eventId/passage", () => {
  it("400 for a bad status, 404 for an unknown scan, 409 for a denied scan", async () => {
    const { passage, scan, app } = await setup();
    await scan("garbage", "BD-G1", "denied");

    expect((await request(app).post("/api/scans/BD-G1:x/passage").send({ status: "MAYBE" })).status).toBe(400);
    expect((await passage("BD-G1:unknown", "PASSED")).status).toBe(404);
    expect((await passage("BD-G1:denied", "PASSED")).status).toBe(409);
  });

  it("is idempotent", async () => {
    const { passage, scan, qr } = await setup();
    const res = await scan(await qr("E001"), "BD-G1");
    await passage(res.body.decision.eventId, "PASSED");
    expect((await passage(res.body.decision.eventId, "PASSED")).body.status).toBe("DUPLICATE");
  });
});

describe("Credentials", () => {
  it("404 / 409 for issue and revoke", async () => {
    const { app } = await setup();
    expect((await request(app).post("/api/employees/E999/credentials")).status).toBe(404);
    expect((await request(app).post("/api/credentials/cred-nope/revoke")).status).toBe(404);

    const { credentials } = (await request(app).get("/api/employees/E001/credentials")).body;
    await request(app).post(`/api/credentials/${credentials[0].id}/revoke`).expect(200);
    const again = await request(app).post(`/api/credentials/${credentials[0].id}/revoke`);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("ALREADY_REVOKED");
  });
});

describe("Other routes", () => {
  it("400 for a bad attendance period", async () => {
    const { app } = await setup();
    for (const period of ["", "2026-13", "11-2026"]) {
      const res = await request(app).get("/api/attendance").query({ period });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("INVALID_PERIOD");
    }
  });

  it("404 for an unknown route, a phone that does not exist, or an invalid fault", async () => {
    const { app } = await setup();
    expect((await request(app).get("/api/nope")).status).toBe(404);
    expect((await request(app).post("/api/demo/employees/E999/qr")).status).toBe(404);
    expect((await request(app).post("/api/demo/gates/BD-G1/fault").send({ fault: "ON_FIRE" })).status).toBe(400);
  });

  it("lists the gates with their turnstile health (UC-14)", async () => {
    const { app } = await setup();
    const { gates } = (await request(app).get("/api/gates").expect(200)).body;
    expect(gates.map((g: { id: string; turnstile: { health: string } }) => [g.id, g.turnstile.health])).toEqual([
      ["BD-G1", "ONLINE"],
      ["BD-G2", "ONLINE"],
      ["BD-G3", "ONLINE"],
    ]);
  });
});

describe("Demo mode off", () => {
  it("has no demo routes, no seeded data and no demo phones", async () => {
    const { app, container } = await setup({ config: { demoMode: false } });
    expect(container.phones).toBeNull();
    expect((await request(app).post("/api/demo/employees/E001/qr")).status).toBe(404);
    expect((await request(app).get("/api/gates")).body.gates).toEqual([]);
  });
});
