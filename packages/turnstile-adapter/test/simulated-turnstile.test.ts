import { describe, expect, it } from "vitest";
import { CommandStatus, DeviceHealth, Policy } from "@tmc/domain";
import { SimulatedFault, SimulatedTurnstile } from "@tmc/turnstile-adapter";
import { FAST_TIMEOUT_MS, freshClock, gate1, gate2 } from "./helpers.ts";

describe("SimulatedTurnstile", () => {
  it("accepts any gate when no gate list is given", async () => {
    const sim = new SimulatedTurnstile(freshClock());
    expect((await sim.unlock("ANY-GATE", "ANY-GATE:n1")).status).toBe(CommandStatus.UNLOCKED);
    expect((await sim.getHeartbeat("ANY-GATE")).health).toBe(DeviceHealth.ONLINE);
  });

  it("counts openings per gate and records every request, repeats included", async () => {
    const clock = freshClock();
    const sim = new SimulatedTurnstile(clock);
    await sim.unlock(gate1.id, "BD-G1:n1");
    clock.advance(1_000);
    await sim.unlock(gate1.id, "BD-G1:n1"); // retry
    await sim.unlock(gate2.id, "BD-G2:n1");

    expect(sim.opens(gate1.id)).toBe(1);
    expect(sim.opens(gate2.id)).toBe(1);
    expect(sim.opens()).toBe(2);
    expect(sim.commands.map((c) => c.commandId)).toEqual(["BD-G1:n1", "BD-G1:n1", "BD-G2:n1"]);
    expect(sim.commands[1]!.receivedAt).toEqual(new Date("2026-11-06T01:00:01.000Z"));
  });

  it("answers the retry with the original result, including its completion time", async () => {
    const clock = freshClock();
    const sim = new SimulatedTurnstile(clock);
    const first = await sim.unlock(gate1.id, "BD-G1:n1");
    clock.advance(5_000);
    expect(await sim.unlock(gate1.id, "BD-G1:n1")).toEqual(first);
  });

  it("keeps faults per gate", async () => {
    const sim = new SimulatedTurnstile(freshClock(), { timeoutMs: FAST_TIMEOUT_MS });
    sim.setFault(gate1.id, SimulatedFault.JAMMED);
    expect((await sim.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.FAILED);
    expect((await sim.unlock(gate2.id, "BD-G2:n1")).status).toBe(CommandStatus.UNLOCKED);
    expect(await sim.getHeartbeat(gate1.id)).toMatchObject({ health: DeviceHealth.DEGRADED, detail: "barrier jammed" });
  });

  it("answers after the simulated latency when it fits the budget", async () => {
    const sim = new SimulatedTurnstile(freshClock(), { latencyMs: 10, timeoutMs: FAST_TIMEOUT_MS });
    const started = performance.now();
    expect((await sim.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.UNLOCKED);
    expect(performance.now() - started).toBeGreaterThanOrEqual(8);
  });

  it("times out without opening when the controller is slower than the budget", async () => {
    const sim = new SimulatedTurnstile(freshClock(), { timeoutMs: FAST_TIMEOUT_MS });
    sim.setLatency(FAST_TIMEOUT_MS * 2);
    const result = await sim.unlock(gate1.id, "BD-G1:n1");
    expect(result).toMatchObject({ status: CommandStatus.TIMEOUT, detail: `no answer within ${FAST_TIMEOUT_MS} ms` });
    expect(sim.opens()).toBe(0);
    expect((await sim.getHeartbeat(gate1.id)).health).toBe(DeviceHealth.DEGRADED);

    sim.setLatency(0);
    expect((await sim.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.UNLOCKED); // TIMEOUT is not remembered
  });

  it("uses the 300 ms budget of the LSP contract by default", async () => {
    const sim = new SimulatedTurnstile(freshClock());
    sim.setFault(gate1.id, SimulatedFault.UNREACHABLE);
    const started = performance.now();
    expect((await sim.unlock(gate1.id, "BD-G1:n1")).status).toBe(CommandStatus.TIMEOUT);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(Policy.TURNSTILE_COMMAND_TIMEOUT_MS - 20);
    expect(elapsed).toBeLessThan(Policy.TURNSTILE_COMMAND_TIMEOUT_MS + 150);
  });

  it("rejects invalid timing options", () => {
    expect(() => new SimulatedTurnstile(freshClock(), { latencyMs: -1 })).toThrow(RangeError);
    expect(() => new SimulatedTurnstile(freshClock()).setLatency(Number.NaN)).toThrow(RangeError);
  });
});
