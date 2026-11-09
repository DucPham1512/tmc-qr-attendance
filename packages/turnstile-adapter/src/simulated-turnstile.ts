// SimulatedTurnstile: ITurnstileAdapter without hardware, for tests, the demo and the kiosk simulator.
import {
  CommandStatus,
  DeviceHealth,
  Policy,
  requireNonEmpty,
  type CommandResult,
  type DeviceStatus,
  type GateId,
  type IClock,
  type ITurnstileAdapter,
} from "@tmc/domain";
import { CommandLedger, DEFAULT_LEDGER_CAPACITY } from "./command-ledger.ts";
import { sleep } from "./deadline.ts";

/** Device problems the simulator can play, per gate (UC-14, demo scenarios). */
export const SimulatedFault = {
  NONE: "NONE",
  /** The controller answers but cannot release the barrier: unlock FAILED, heartbeat DEGRADED. */
  JAMMED: "JAMMED",
  /** The controller does not answer: unlock TIMEOUT after the time budget, heartbeat OFFLINE. */
  UNREACHABLE: "UNREACHABLE",
} as const;
export type SimulatedFault = (typeof SimulatedFault)[keyof typeof SimulatedFault];

export interface SimulatedTurnstileOptions {
  /** Gates that have a controller. Omitted: every gate ID is accepted. */
  readonly gates?: Iterable<GateId>;
  /** Simulated controller response time (real timer). Default 0: answers at once. */
  readonly latencyMs?: number;
  /** Time budget of one unlock. Default Policy.TURNSTILE_COMMAND_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  readonly ledgerCapacity?: number;
}

/** One unlock request as received, repeats included. */
export interface SimulatedCommand {
  readonly gateId: GateId;
  readonly commandId: string;
  readonly receivedAt: Date;
}

export class SimulatedTurnstile implements ITurnstileAdapter {
  private readonly known: ReadonlySet<GateId> | null;
  private readonly faults = new Map<GateId, SimulatedFault>();
  private readonly openCount = new Map<GateId, number>();
  private readonly received: SimulatedCommand[] = [];
  private readonly ledger: CommandLedger;
  private readonly timeoutMs: number;
  private latencyMs: number;

  constructor(
    private readonly clock: IClock,
    options: SimulatedTurnstileOptions = {},
  ) {
    this.known = options.gates ? new Set(options.gates) : null;
    this.latencyMs = nonNegative(options.latencyMs ?? 0, "latencyMs");
    this.timeoutMs = nonNegative(options.timeoutMs ?? Policy.TURNSTILE_COMMAND_TIMEOUT_MS, "timeoutMs");
    this.ledger = new CommandLedger(clock, options.ledgerCapacity ?? DEFAULT_LEDGER_CAPACITY);
  }

  async unlock(gateId: GateId, commandId: string): Promise<CommandResult> {
    requireNonEmpty(gateId, "gateId");
    requireNonEmpty(commandId, "commandId");
    this.received.push({ gateId, commandId, receivedAt: this.clock.now() });
    return this.ledger.run(gateId, commandId, () => this.execute(gateId, commandId));
  }

  async getHeartbeat(gateId: GateId): Promise<DeviceStatus> {
    requireNonEmpty(gateId, "gateId");
    const status = (health: DeviceHealth, detail?: string): DeviceStatus => ({
      gateId,
      health,
      checkedAt: this.clock.now(),
      ...(detail === undefined ? {} : { detail }),
    });
    if (!this.isKnown(gateId)) return status(DeviceHealth.OFFLINE, `no turnstile controller for gate ${gateId}`);
    switch (this.faultOf(gateId)) {
      case SimulatedFault.UNREACHABLE:
        return status(DeviceHealth.OFFLINE, "controller not answering");
      case SimulatedFault.JAMMED:
        return status(DeviceHealth.DEGRADED, "barrier jammed");
      case SimulatedFault.NONE:
        if (this.latencyMs >= this.timeoutMs) {
          return status(DeviceHealth.DEGRADED, `controller answers in ${this.latencyMs} ms (budget ${this.timeoutMs} ms)`);
        }
        return status(DeviceHealth.ONLINE);
    }
  }

  // ---------- Simulation controls ----------

  setFault(gateId: GateId, fault: SimulatedFault): void {
    if (fault === SimulatedFault.NONE) this.faults.delete(gateId);
    else this.faults.set(gateId, fault);
  }

  setLatency(ms: number): void {
    this.latencyMs = nonNegative(ms, "latencyMs");
  }

  /** Physical openings: of one gate, or of all gates. A repeated command is not counted. */
  opens(gateId?: GateId): number {
    if (gateId !== undefined) return this.openCount.get(gateId) ?? 0;
    let total = 0;
    for (const n of this.openCount.values()) total += n;
    return total;
  }

  /** Every unlock request received, repeats included. */
  get commands(): readonly SimulatedCommand[] {
    return [...this.received];
  }

  // ---------- Internals ----------

  private async execute(gateId: GateId, commandId: string): Promise<CommandResult> {
    if (!this.isKnown(gateId)) {
      return this.result(gateId, commandId, CommandStatus.FAILED, `no turnstile controller for gate ${gateId}`);
    }
    if (this.faultOf(gateId) === SimulatedFault.UNREACHABLE || this.latencyMs >= this.timeoutMs) {
      // The controller does not answer in time. The simulator then drops the command (no opening).
      await sleep(this.timeoutMs);
      return this.result(gateId, commandId, CommandStatus.TIMEOUT, `no answer within ${this.timeoutMs} ms`);
    }
    if (this.latencyMs > 0) await sleep(this.latencyMs);
    if (this.faultOf(gateId) === SimulatedFault.JAMMED) {
      return this.result(gateId, commandId, CommandStatus.FAILED, "barrier jammed");
    }
    this.openCount.set(gateId, this.opens(gateId) + 1);
    return this.result(gateId, commandId, CommandStatus.UNLOCKED);
  }

  private result(gateId: GateId, commandId: string, status: CommandStatus, detail?: string): CommandResult {
    return { commandId, gateId, status, completedAt: this.clock.now(), ...(detail === undefined ? {} : { detail }) };
  }

  private isKnown(gateId: GateId): boolean {
    return this.known === null || this.known.has(gateId);
  }

  private faultOf(gateId: GateId): SimulatedFault {
    return this.faults.get(gateId) ?? SimulatedFault.NONE;
  }
}

function nonNegative(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${field} must be a finite number >= 0`);
  return value;
}
