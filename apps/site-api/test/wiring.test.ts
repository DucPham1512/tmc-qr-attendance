// Composition root, configuration and the check-in service's passage timer, tested on their own.
import { describe, expect, it, vi } from "vitest";
import type { PublishResult } from "@tmc/domain";
import { SimulatedTurnstile, VendorTurnstileAdapter } from "@tmc/turnstile-adapter";
import type { ScanOutcome } from "@tmc/gate-access";
import { CheckInService, ManualScheduler } from "../src/check-in-service.ts";
import { buildContainer } from "../src/composition-root.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { settle } from "./helpers.ts";

describe("loadConfig", () => {
  it("defaults to the simulator in demo mode on port 3000", () => {
    expect(loadConfig({})).toEqual({ port: 3000, turnstile: { mode: "simulator" }, qrTokenTtlMs: 60_000, demoMode: true });
  });

  it("reads the vendor adapter settings", () => {
    const config = loadConfig({
      SITE_API_PORT: "8080",
      TURNSTILE_MODE: "vendor",
      TURNSTILE_API_URL: "http://10.20.0.5:8080",
      TURNSTILE_API_KEY: "k",
      QR_TOKEN_TTL_SECONDS: "45",
      DEMO_MODE: "false",
    });
    expect(config).toEqual({
      port: 8080,
      turnstile: { mode: "vendor", baseUrl: "http://10.20.0.5:8080", apiKey: "k" },
      qrTokenTtlMs: 45_000,
      demoMode: false,
    });
  });

  it.each([
    [{ TURNSTILE_MODE: "vendor" }, /TURNSTILE_API_URL/],
    [{ TURNSTILE_MODE: "magic" }, /TURNSTILE_MODE/],
    [{ SITE_API_PORT: "abc" }, /SITE_API_PORT/],
    [{ QR_TOKEN_TTL_SECONDS: "120" }, /QR_TOKEN_TTL_SECONDS/], // the gate refuses tokens valid longer than 60 s
    [{ DEMO_MODE: "yes" }, /DEMO_MODE/],
  ])("refuses %j", (env, message) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(message);
  });
});

describe("buildContainer", () => {
  it("uses the simulator by default and the vendor adapter when configured", async () => {
    expect((await buildContainer()).turnstile).toBeInstanceOf(SimulatedTurnstile);
    const vendor = await buildContainer({ config: { turnstile: { mode: "vendor", baseUrl: "http://x", apiKey: "k" } } });
    expect(vendor.turnstile).toBeInstanceOf(VendorTurnstileAdapter);
    expect(vendor.simulator).toBeNull();
  });

  it("enrols a demo phone for every seeded employee", async () => {
    const container = await buildContainer();
    for (const id of ["E001", "E002", "E003", "E004"]) expect(container.phones!.credentialOf(id)).toMatch(/^cred-/);
  });
});

describe("CheckInService passage timer", () => {
  function fakeGateAccess(opened: boolean) {
    const reports: string[] = [];
    const outcome = (eventId: string): ScanOutcome => ({
      decision: {
        eventId,
        gateId: "G",
        outcome: "GRANTED",
        reason: null,
        employeeId: "E",
        credentialId: "C",
        direction: "IN",
        anomalies: [],
        decidedAt: new Date(),
      },
      unlock: opened ? "UNLOCKED" : "FAILED",
      opened,
      retried: false,
    });
    return {
      reports,
      handleScan: vi.fn(async (scan: { gateId: string; scanNonce: string }) => outcome(`${scan.gateId}:${scan.scanNonce}`)),
      reportPassage: vi.fn(async (eventId: string, status: string): Promise<PublishResult> => {
        reports.push(`${eventId} ${status}`);
        return { eventId: `${eventId}:passage`, status: "STORED" };
      }),
    };
  }

  it("reports NOT_PASSED when the timer fires", async () => {
    const gate = fakeGateAccess(true);
    const scheduler = new ManualScheduler();
    const service = new CheckInService(gate, scheduler);
    await service.scan({ qrPayload: "q", gateId: "G", scanNonce: "1" });
    scheduler.runAll();
    await settle();
    expect(gate.reports).toEqual(["G:1 NOT_PASSED"]);
    expect(service.pendingPassages).toBe(0);
  });

  it("arms no timer when the gate did not open, and one timer per scan on retries", async () => {
    const scheduler = new ManualScheduler();
    await new CheckInService(fakeGateAccess(false), scheduler).scan({ qrPayload: "q", gateId: "G", scanNonce: "1" });
    expect(scheduler.pending).toBe(0);

    const service = new CheckInService(fakeGateAccess(true), scheduler);
    await service.scan({ qrPayload: "q", gateId: "G", scanNonce: "1" });
    await service.scan({ qrPayload: "q", gateId: "G", scanNonce: "1" });
    expect(scheduler.pending).toBe(1);
  });

  it("logs, and does not crash, when the timeout report fails", async () => {
    const gate = fakeGateAccess(true);
    gate.reportPassage.mockRejectedValueOnce(new Error("outbox down"));
    const onError = vi.fn();
    const scheduler = new ManualScheduler();
    const service = new CheckInService(gate, scheduler, { onError });
    await service.scan({ qrPayload: "q", gateId: "G", scanNonce: "1" });
    scheduler.runAll();
    await settle();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), "passage timeout of G:1");
  });

  it("stop() cancels pending timers", async () => {
    const scheduler = new ManualScheduler();
    const service = new CheckInService(fakeGateAccess(true), scheduler);
    await service.scan({ qrPayload: "q", gateId: "G", scanNonce: "1" });
    service.stop();
    expect(scheduler.pending).toBe(0);
    expect(service.pendingPassages).toBe(0);
  });
});
