// LSP: the same ITurnstileAdapter contract (@tmc/domain ports.ts) checked against every implementation.
import { describe, expect, it } from "vitest";
import { CommandStatus, DeviceHealth, type ITurnstileAdapter, type ManualClock } from "@tmc/domain";
import { SimulatedFault, SimulatedTurnstile, VendorTurnstileAdapter } from "@tmc/turnstile-adapter";
import { FAST_TIMEOUT_MS, FakeGates, FakeVendorApi, freshClock, gate1, gate2 } from "./helpers.ts";

interface Subject {
  readonly clock: ManualClock;
  readonly adapter: ITurnstileAdapter;
  /** Physical openings seen by the controller. */
  opens(): number;
  jam(): void;
  makeUnreachable(): void;
  heal(): void;
}

const implementations: ReadonlyArray<[string, () => Subject]> = [
  [
    "SimulatedTurnstile",
    () => {
      const clock = freshClock();
      const sim = new SimulatedTurnstile(clock, { gates: [gate1.id, gate2.id], timeoutMs: FAST_TIMEOUT_MS });
      return {
        clock,
        adapter: sim,
        opens: () => sim.opens(),
        jam: () => sim.setFault(gate1.id, SimulatedFault.JAMMED),
        makeUnreachable: () => sim.setFault(gate1.id, SimulatedFault.UNREACHABLE),
        heal: () => sim.setFault(gate1.id, SimulatedFault.NONE),
      };
    },
  ],
  [
    "VendorTurnstileAdapter",
    () => {
      const clock = freshClock();
      const api = new FakeVendorApi();
      const adapter = new VendorTurnstileAdapter({
        baseUrl: api.baseUrl,
        apiKey: "secret-key",
        gates: new FakeGates(),
        clock,
        timeoutMs: FAST_TIMEOUT_MS,
        fetch: api.fetch,
      });
      return {
        clock,
        adapter,
        opens: () => api.totalOpens(),
        jam: () => {
          api.mode = "REJECT";
          api.devices.set("TS-1", { online: true, faults: ["barrier jammed"] });
        },
        makeUnreachable: () => (api.mode = "HANG"),
        heal: () => {
          api.mode = "OK";
          api.devices.set("TS-1", { online: true, faults: [] });
        },
      };
    },
  ],
];

describe.each(implementations)("ITurnstileAdapter contract: %s", (_name, make) => {
  it("unlocks and confirms the command", async () => {
    const { adapter, clock, opens } = make();
    const result = await adapter.unlock(gate1.id, "BD-G1:n1");
    expect(result).toEqual({ commandId: "BD-G1:n1", gateId: gate1.id, status: CommandStatus.UNLOCKED, completedAt: clock.now() });
    expect(opens()).toBe(1);
  });

  it("is idempotent per commandId: a repeated command does not open the gate twice", async () => {
    const { adapter, opens } = make();
    const first = await adapter.unlock(gate1.id, "BD-G1:n1");
    const again = await adapter.unlock(gate1.id, "BD-G1:n1");
    expect(again).toEqual(first);
    expect(opens()).toBe(1);
  });

  it("opens once when two copies of the same command arrive at the same time", async () => {
    const { adapter, opens } = make();
    const [a, b] = await Promise.all([adapter.unlock(gate1.id, "BD-G1:n1"), adapter.unlock(gate1.id, "BD-G1:n1")]);
    expect([a.status, b.status]).toEqual([CommandStatus.UNLOCKED, CommandStatus.UNLOCKED]);
    expect(opens()).toBe(1);
  });

  it("opens again for a different command", async () => {
    const { adapter, opens } = make();
    await adapter.unlock(gate1.id, "BD-G1:n1");
    await adapter.unlock(gate1.id, "BD-G1:n2");
    expect(opens()).toBe(2);
  });

  it("returns TIMEOUT within the time budget when the controller does not answer (never throws)", async () => {
    const { adapter, makeUnreachable, opens } = make();
    makeUnreachable();
    const started = performance.now();
    const result = await adapter.unlock(gate1.id, "BD-G1:n1");
    const elapsed = performance.now() - started;

    expect(result.status).toBe(CommandStatus.TIMEOUT);
    expect(elapsed).toBeLessThan(FAST_TIMEOUT_MS + 100);
    expect(opens()).toBe(0);
  });

  it("returns FAILED when the controller cannot release the barrier, and a later retry can still unlock", async () => {
    const { adapter, jam, heal, opens } = make();
    jam();
    const failed = await adapter.unlock(gate1.id, "BD-G1:n1");
    expect(failed).toMatchObject({ status: CommandStatus.FAILED, detail: expect.stringContaining("jammed") });
    expect(opens()).toBe(0);

    heal();
    expect((await adapter.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.UNLOCKED); // FAILED is not remembered
    expect(opens()).toBe(1);
  });

  it("returns FAILED for a gate without a turnstile controller", async () => {
    const { adapter } = make();
    expect(await adapter.unlock("LA-G9", "LA-G9:n1")).toMatchObject({ status: CommandStatus.FAILED, gateId: "LA-G9" });
  });

  it("refuses a command ID already used for another gate", async () => {
    const { adapter, opens } = make();
    await adapter.unlock(gate1.id, "cmd-1");
    const reused = await adapter.unlock(gate2.id, "cmd-1");
    expect(reused).toMatchObject({ status: CommandStatus.FAILED, gateId: gate2.id, detail: expect.stringContaining(gate1.id) });
    expect(opens()).toBe(1);
  });

  it("reports device health: ONLINE, DEGRADED when jammed, OFFLINE when unreachable or unknown", async () => {
    const { adapter, clock, jam, makeUnreachable, heal } = make();
    expect(await adapter.getHeartbeat(gate1.id)).toEqual({ gateId: gate1.id, health: DeviceHealth.ONLINE, checkedAt: clock.now() });
    expect((await adapter.getHeartbeat("LA-G9")).health).toBe(DeviceHealth.OFFLINE);

    makeUnreachable();
    expect((await adapter.getHeartbeat(gate1.id)).health).toBe(DeviceHealth.OFFLINE);
    heal();
    jam();
    expect((await adapter.getHeartbeat(gate1.id)).health).toBe(DeviceHealth.DEGRADED);
  });

  it("throws only for programming errors (empty IDs)", async () => {
    const { adapter } = make();
    await expect(adapter.unlock("", "x")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(adapter.unlock(gate1.id, " ")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(adapter.getHeartbeat("")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});
