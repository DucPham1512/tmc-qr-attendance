// Test doubles for the turnstile adapter tests. They depend only on @tmc/domain.
import { Factory, GateMode, GateStatus, ManualClock, type Gate, type GateId, type IGateRepository } from "@tmc/domain";
import type { FetchLike } from "@tmc/turnstile-adapter";

export const T0 = "2026-11-06T01:00:00.000Z"; // 08:00 in Vietnam
/** Short budget so timeout tests run fast; the default (300 ms) is tested separately. */
export const FAST_TIMEOUT_MS = 40;

export const gate1: Gate = {
  id: "BD-G1",
  factoryId: Factory.BINH_DUONG,
  name: "Main gate lane 1 (in)",
  location: "Binh Duong main entrance",
  mode: GateMode.ENTRY,
  status: GateStatus.ACTIVE,
  turnstileId: "TS-1",
};
export const gate2: Gate = { ...gate1, id: "BD-G2", name: "Main gate lane 2 (out)", mode: GateMode.EXIT, turnstileId: "TS-2" };

export function freshClock(): ManualClock {
  return new ManualClock(T0);
}

export class FakeGates implements Pick<IGateRepository, "findById"> {
  private readonly byId = new Map<GateId, Gate>();
  failWith: Error | null = null;

  constructor(gates: readonly Gate[] = [gate1, gate2]) {
    for (const g of gates) this.byId.set(g.id, g);
  }

  async findById(id: GateId): Promise<Gate | null> {
    if (this.failWith) throw this.failWith;
    return this.byId.get(id) ?? null;
  }
}

/** How the fake controller behaves for the next requests. */
export type VendorMode =
  | "OK" // executes and confirms
  | "REJECT" // answers 200 REJECTED (jammed barrier)
  | "HTTP_500"
  | "NETWORK_ERROR" // fetch rejects (connection refused)
  | "HANG" // never answers, but stops when the request is aborted
  | "HANG_IGNORING_ABORT" // never answers and ignores the abort signal
  | "UNCONFIRMED" // 200 with a body that does not confirm the command
  | "SLOW_THEN_EXECUTE"; // executes, but answers after `slowMs` (later than the budget)

export interface VendorRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/**
 * In-memory stand-in for the vendor turnstile control system, following the protocol assumed by
 * VendorTurnstileAdapter. The controller itself de-duplicates on Idempotency-Key.
 */
export class FakeVendorApi {
  mode: VendorMode = "OK";
  slowMs = 100;
  readonly requests: VendorRequest[] = [];
  readonly opens = new Map<string, number>(); // deviceId -> physical openings
  readonly devices = new Map<string, { online: boolean; faults: string[] }>([
    ["TS-1", { online: true, faults: [] }],
    ["TS-2", { online: true, faults: [] }],
  ]);
  private readonly executed = new Map<string, string>(); // idempotency key -> deviceId

  constructor(readonly baseUrl = "http://turnstile.local") {}

  totalOpens(): number {
    let n = 0;
    for (const v of this.opens.values()) n += v;
    return n;
  }

  readonly fetch: FetchLike = async (url, init) => {
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    const method = init.method ?? "GET";
    this.requests.push({ method, url, headers, body });

    switch (this.mode) {
      case "NETWORK_ERROR":
        throw new TypeError("fetch failed: connect ECONNREFUSED");
      case "HANG":
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      case "HANG_IGNORING_ABORT":
        return new Promise<Response>(() => {});
      case "HTTP_500":
        return json(500, { reason: "internal controller error" });
      default:
        break;
    }

    const match = /\/v1\/devices\/([^/]+)\/(commands|status)$/.exec(new URL(url).pathname);
    const deviceId = match ? decodeURIComponent(match[1]!) : "";
    const device = this.devices.get(deviceId);
    if (!match || !device) return json(404, { reason: `unknown device ${deviceId}` });
    if (headers["authorization"] !== "Bearer secret-key") return json(401, { reason: "bad api key" });

    if (match[2] === "status") return json(200, { deviceId, ...device });

    const commandId = (body as { commandId?: string } | null)?.commandId ?? "";
    if (this.mode === "UNCONFIRMED") return json(200, { accepted: true });
    if (this.mode === "REJECT") return json(200, { commandId, result: "REJECTED", reason: "barrier jammed" });

    const key = headers["idempotency-key"] ?? "";
    if (!this.executed.has(key)) {
      this.executed.set(key, deviceId);
      this.opens.set(deviceId, (this.opens.get(deviceId) ?? 0) + 1);
    }
    if (this.mode === "SLOW_THEN_EXECUTE") await new Promise((r) => setTimeout(r, this.slowMs));
    return json(200, { commandId, result: "EXECUTED" });
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
