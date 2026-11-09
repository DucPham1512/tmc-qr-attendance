// VendorTurnstileAdapter: ITurnstileAdapter over the existing turnstile control system's HTTP API
// (site cell -> controller, path C2 in the M1 report). Stub: the real vendor API is not available, so the
// protocol below is the one we assume. Only this file changes when the real API is known.
//
// Assumed vendor protocol
//   POST {baseUrl}/v1/devices/{deviceId}/commands
//     headers: Authorization: Bearer <apiKey>, Idempotency-Key: <commandId>
//     body:    { "command": "UNLOCK", "commandId": "<commandId>" }
//     200:     { "commandId": "...", "result": "EXECUTED" }               barrier released (also for a replay)
//              { "commandId": "...", "result": "REJECTED", "reason": "..." } controller refused (jam, fault)
//   GET  {baseUrl}/v1/devices/{deviceId}/status
//     200:     { "deviceId": "...", "online": true, "faults": ["..."] }
//
// The device ID is Gate.turnstileId (FR-2.2), read through IGateRepository.
import {
  CommandStatus,
  DeviceHealth,
  Policy,
  requireNonEmpty,
  type CommandResult,
  type DeviceStatus,
  type GateId,
  type IClock,
  type IGateRepository,
  type ITurnstileAdapter,
} from "@tmc/domain";
import { CommandLedger, DEFAULT_LEDGER_CAPACITY } from "./command-ledger.ts";
import { TIMED_OUT, describeError, withDeadline } from "./deadline.ts";

/** The part of `fetch` the adapter uses, so tests can pass a fake vendor API. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface VendorTurnstileOptions {
  /** e.g. "http://10.20.0.5:8080" (controller on the OT VLAN). */
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly gates: Pick<IGateRepository, "findById">;
  readonly clock: IClock;
  /** Time budget of one call. Default Policy.TURNSTILE_COMMAND_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  /** Default: the global fetch of Node 22. */
  readonly fetch?: FetchLike;
  readonly ledgerCapacity?: number;
}

type Outcome = { readonly status: CommandStatus; readonly detail?: string };

export class VendorTurnstileAdapter implements ITurnstileAdapter {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly gates: Pick<IGateRepository, "findById">;
  private readonly clock: IClock;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;
  private readonly ledger: CommandLedger;

  constructor(options: VendorTurnstileOptions) {
    this.baseUrl = requireNonEmpty(options.baseUrl, "baseUrl").replace(/\/+$/, "");
    this.apiKey = requireNonEmpty(options.apiKey, "apiKey");
    this.gates = options.gates;
    this.clock = options.clock;
    this.timeoutMs = options.timeoutMs ?? Policy.TURNSTILE_COMMAND_TIMEOUT_MS;
    this.fetchFn = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.ledger = new CommandLedger(options.clock, options.ledgerCapacity ?? DEFAULT_LEDGER_CAPACITY);
  }

  async unlock(gateId: GateId, commandId: string): Promise<CommandResult> {
    requireNonEmpty(gateId, "gateId");
    requireNonEmpty(commandId, "commandId");
    return this.ledger.run(gateId, commandId, () => this.sendUnlock(gateId, commandId));
  }

  async getHeartbeat(gateId: GateId): Promise<DeviceStatus> {
    requireNonEmpty(gateId, "gateId");
    const outcome = await withDeadline(this.timeoutMs, (signal) => this.fetchStatus(gateId, signal)).catch(
      (error: unknown): Outcome => ({ status: CommandStatus.FAILED, detail: `heartbeat failed: ${describeError(error)}` }),
    );
    const checkedAt = this.clock.now();
    if (outcome === TIMED_OUT) {
      return { gateId, health: DeviceHealth.OFFLINE, checkedAt, detail: `no answer within ${this.timeoutMs} ms` };
    }
    if ("health" in outcome) return { gateId, checkedAt, ...outcome };
    return { gateId, health: DeviceHealth.OFFLINE, checkedAt, ...(outcome.detail ? { detail: outcome.detail } : {}) };
  }

  // ---------- Unlock ----------

  private async sendUnlock(gateId: GateId, commandId: string): Promise<CommandResult> {
    const outcome = await withDeadline(this.timeoutMs, (signal) => this.postUnlock(gateId, commandId, signal)).catch(
      (error: unknown): Outcome => ({ status: CommandStatus.FAILED, detail: `vendor API unreachable: ${describeError(error)}` }),
    );
    const { status, detail } =
      outcome === TIMED_OUT ? { status: CommandStatus.TIMEOUT, detail: `no answer within ${this.timeoutMs} ms` } : outcome;
    return { commandId, gateId, status, completedAt: this.clock.now(), ...(detail === undefined ? {} : { detail }) };
  }

  private async postUnlock(gateId: GateId, commandId: string, signal: AbortSignal): Promise<Outcome> {
    const device = await this.deviceOf(gateId);
    if ("detail" in device) return { status: CommandStatus.FAILED, detail: device.detail };

    const response = await this.fetchFn(`${this.deviceUrl(device.deviceId)}/commands`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json", "idempotency-key": commandId },
      body: JSON.stringify({ command: "UNLOCK", commandId }),
      signal,
    });
    const body = await readJson(response);
    if (!response.ok) {
      return { status: CommandStatus.FAILED, detail: `vendor API answered HTTP ${response.status}${reasonOf(body)}` };
    }
    // Never UNLOCKED without the controller's explicit confirmation of THIS command.
    if (isRecord(body) && body["commandId"] === commandId && body["result"] === "EXECUTED") {
      return { status: CommandStatus.UNLOCKED };
    }
    if (isRecord(body) && body["result"] === "REJECTED") {
      return { status: CommandStatus.FAILED, detail: `controller rejected the unlock${reasonOf(body)}` };
    }
    return { status: CommandStatus.FAILED, detail: "controller did not confirm the unlock" };
  }

  // ---------- Heartbeat ----------

  private async fetchStatus(gateId: GateId, signal: AbortSignal): Promise<Omit<DeviceStatus, "gateId" | "checkedAt"> | Outcome> {
    const device = await this.deviceOf(gateId);
    if ("detail" in device) return { status: CommandStatus.FAILED, detail: device.detail };

    const response = await this.fetchFn(`${this.deviceUrl(device.deviceId)}/status`, {
      method: "GET",
      headers: this.headers(),
      signal,
    });
    const body = await readJson(response);
    if (!response.ok || !isRecord(body) || typeof body["online"] !== "boolean") {
      return { status: CommandStatus.FAILED, detail: `vendor API answered HTTP ${response.status} without a device status` };
    }
    if (!body["online"]) return { health: DeviceHealth.OFFLINE, detail: "controller reports the device offline" };
    const faults = Array.isArray(body["faults"]) ? body["faults"].filter((f): f is string => typeof f === "string") : [];
    if (faults.length > 0) return { health: DeviceHealth.DEGRADED, detail: faults.join(", ") };
    return { health: DeviceHealth.ONLINE };
  }

  // ---------- Helpers ----------

  private async deviceOf(gateId: GateId): Promise<{ readonly deviceId: string } | { readonly detail: string }> {
    let gate;
    try {
      gate = await this.gates.findById(gateId);
    } catch (error) {
      return { detail: `gate lookup failed: ${describeError(error)}` };
    }
    if (!gate) return { detail: `unknown gate ${gateId}` };
    if (!gate.turnstileId) return { detail: `gate ${gateId} has no turnstile controller` };
    return { deviceId: gate.turnstileId };
  }

  private deviceUrl(deviceId: string): string {
    return `${this.baseUrl}/v1/devices/${encodeURIComponent(deviceId)}`;
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.apiKey}`, accept: "application/json" };
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reasonOf(body: unknown): string {
  return isRecord(body) && typeof body["reason"] === "string" ? `: ${body["reason"]}` : "";
}
