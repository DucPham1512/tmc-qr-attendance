import { describe, expect, it } from "vitest";
import { CommandStatus, DeviceHealth } from "@tmc/domain";
import { VendorTurnstileAdapter } from "@tmc/turnstile-adapter";
import { FAST_TIMEOUT_MS, FakeGates, FakeVendorApi, freshClock, gate1 } from "./helpers.ts";

function setup(options: { baseUrl?: string; apiKey?: string } = {}) {
  const clock = freshClock();
  const api = new FakeVendorApi();
  const gates = new FakeGates();
  const adapter = new VendorTurnstileAdapter({
    baseUrl: options.baseUrl ?? api.baseUrl,
    apiKey: options.apiKey ?? "secret-key",
    gates,
    clock,
    timeoutMs: FAST_TIMEOUT_MS,
    fetch: api.fetch,
  });
  return { clock, api, gates, adapter };
}

describe("VendorTurnstileAdapter: request to the vendor API", () => {
  it("sends UNLOCK to the gate's turnstile controller with the API key and the command ID as idempotency key", async () => {
    const { api, adapter } = setup({ baseUrl: "http://turnstile.local/" });
    await adapter.unlock(gate1.id, "BD-G1:n1");

    expect(api.requests).toEqual([
      {
        method: "POST",
        url: "http://turnstile.local/v1/devices/TS-1/commands",
        headers: expect.objectContaining({ authorization: "Bearer secret-key", "idempotency-key": "BD-G1:n1" }),
        body: { command: "UNLOCK", commandId: "BD-G1:n1" },
      },
    ]);
  });

  it("does not call the vendor again for a command already confirmed", async () => {
    const { api, adapter } = setup();
    await adapter.unlock(gate1.id, "BD-G1:n1");
    await adapter.unlock(gate1.id, "BD-G1:n1");
    expect(api.requests).toHaveLength(1);
  });

  it("URL-encodes the device ID", async () => {
    const clock = freshClock();
    const api = new FakeVendorApi();
    api.devices.set("TS/odd id", { online: true, faults: [] });
    const adapter = new VendorTurnstileAdapter({
      baseUrl: api.baseUrl,
      apiKey: "secret-key",
      gates: new FakeGates([{ ...gate1, turnstileId: "TS/odd id" }]),
      clock,
      fetch: api.fetch,
    });
    expect((await adapter.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.UNLOCKED);
    expect(api.requests[0]!.url).toBe("http://turnstile.local/v1/devices/TS%2Fodd%20id/commands");
  });
});

describe("VendorTurnstileAdapter: never UNLOCKED without the controller's confirmation", () => {
  it("returns FAILED for a 2xx answer that does not confirm the command", async () => {
    const { api, adapter } = setup();
    api.mode = "UNCONFIRMED";
    expect(await adapter.unlock(gate1.id, "BD-G1:n1")).toMatchObject({
      status: CommandStatus.FAILED,
      detail: "controller did not confirm the unlock",
    });
  });

  it("returns FAILED when the confirmation names another command", async () => {
    const { clock, gates } = setup();
    const adapter = new VendorTurnstileAdapter({
      baseUrl: "http://x",
      apiKey: "k",
      gates,
      clock,
      fetch: async () => new Response(JSON.stringify({ commandId: "other", result: "EXECUTED" }), { status: 200 }),
    });
    expect((await adapter.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.FAILED);
  });

  it("returns FAILED for a body that is not JSON", async () => {
    const { clock, gates } = setup();
    const adapter = new VendorTurnstileAdapter({
      baseUrl: "http://x",
      apiKey: "k",
      gates,
      clock,
      fetch: async () => new Response("<html>gateway</html>", { status: 200 }),
    });
    expect((await adapter.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.FAILED);
  });
});

describe("VendorTurnstileAdapter: device and network problems are results, not exceptions", () => {
  it("maps an HTTP error to FAILED with the vendor's reason", async () => {
    const { api, adapter } = setup();
    api.mode = "HTTP_500";
    expect(await adapter.unlock(gate1.id, "BD-G1:n1")).toMatchObject({
      status: CommandStatus.FAILED,
      detail: "vendor API answered HTTP 500: internal controller error",
    });
  });

  it("maps a wrong API key to FAILED", async () => {
    const { adapter } = setup({ apiKey: "wrong" });
    expect(await adapter.unlock(gate1.id, "BD-G1:n1")).toMatchObject({ status: CommandStatus.FAILED, detail: expect.stringContaining("401") });
  });

  it("maps a refused connection to FAILED", async () => {
    const { api, adapter } = setup();
    api.mode = "NETWORK_ERROR";
    expect(await adapter.unlock(gate1.id, "BD-G1:n1")).toMatchObject({
      status: CommandStatus.FAILED,
      detail: expect.stringContaining("ECONNREFUSED"),
    });
  });

  it("returns TIMEOUT in time even when the HTTP client ignores the abort signal", async () => {
    const { api, adapter } = setup();
    api.mode = "HANG_IGNORING_ABORT";
    const started = performance.now();
    expect((await adapter.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.TIMEOUT);
    expect(performance.now() - started).toBeLessThan(FAST_TIMEOUT_MS + 100);
  });

  it("returns FAILED when the gate lookup fails", async () => {
    const { gates, adapter, api } = setup();
    gates.failWith = new Error("site database down");
    expect(await adapter.unlock(gate1.id, "BD-G1:n1")).toMatchObject({
      status: CommandStatus.FAILED,
      detail: expect.stringContaining("site database down"),
    });
    expect(api.requests).toEqual([]);
  });

  it("returns FAILED for a gate with no turnstile ID", async () => {
    const { clock, api } = setup();
    const adapter = new VendorTurnstileAdapter({
      baseUrl: api.baseUrl,
      apiKey: "secret-key",
      gates: new FakeGates([{ ...gate1, turnstileId: "" }]),
      clock,
      fetch: api.fetch,
    });
    expect(await adapter.unlock(gate1.id, "BD-G1:n1")).toMatchObject({ status: CommandStatus.FAILED, detail: expect.stringContaining("no turnstile") });
  });
});

describe("VendorTurnstileAdapter: retry after a timeout", () => {
  it("relies on the controller's idempotency key, so a slow first unlock and its retry open the gate once", async () => {
    const { api, adapter } = setup();
    api.mode = "SLOW_THEN_EXECUTE";
    api.slowMs = FAST_TIMEOUT_MS * 2;
    expect((await adapter.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.TIMEOUT); // controller did open

    api.mode = "OK";
    expect((await adapter.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.UNLOCKED);
    expect(api.opens.get("TS-1")).toBe(1);
  });
});

describe("VendorTurnstileAdapter.getHeartbeat", () => {
  it("reads the device status of the gate's controller", async () => {
    const { api, adapter, clock } = setup();
    expect(await adapter.getHeartbeat(gate1.id)).toEqual({ gateId: gate1.id, health: DeviceHealth.ONLINE, checkedAt: clock.now() });
    expect(api.requests[0]).toMatchObject({ method: "GET", url: "http://turnstile.local/v1/devices/TS-1/status" });
  });

  it("is DEGRADED when the controller lists faults, OFFLINE when it says so", async () => {
    const { api, adapter } = setup();
    api.devices.set("TS-1", { online: true, faults: ["door sensor", "low voltage"] });
    expect(await adapter.getHeartbeat(gate1.id)).toMatchObject({ health: DeviceHealth.DEGRADED, detail: "door sensor, low voltage" });

    api.devices.set("TS-1", { online: false, faults: [] });
    expect((await adapter.getHeartbeat(gate1.id)).health).toBe(DeviceHealth.OFFLINE);
  });

  it("is OFFLINE on an HTTP error, a network error or no answer", async () => {
    const { api, adapter } = setup();
    for (const mode of ["HTTP_500", "NETWORK_ERROR", "HANG"] as const) {
      api.mode = mode;
      expect((await adapter.getHeartbeat(gate1.id)).health).toBe(DeviceHealth.OFFLINE);
    }
  });
});

describe("VendorTurnstileAdapter configuration", () => {
  it("requires a base URL and an API key", () => {
    const { clock, gates } = setup();
    expect(() => new VendorTurnstileAdapter({ baseUrl: "", apiKey: "k", gates, clock })).toThrow(/baseUrl/);
    expect(() => new VendorTurnstileAdapter({ baseUrl: "http://x", apiKey: "", gates, clock })).toThrow(/apiKey/);
  });
});
