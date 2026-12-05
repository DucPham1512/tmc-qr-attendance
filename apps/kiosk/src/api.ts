// HTTP client of the kiosk simulator. Shapes follow apps/site-api/src/app.ts (dates arrive as ISO strings).
import type { AccessOutcome, AnomalyType, AttendanceStatus, CommandStatus, DenyReason, DeviceHealth, Direction, GateMode, Severity } from "@tmc/domain";

export interface GateView {
  readonly id: string;
  readonly name: string;
  readonly location: string;
  readonly mode: GateMode;
  readonly status: string;
  readonly turnstileId: string;
  readonly turnstile: { readonly health: DeviceHealth; readonly detail?: string };
}

export interface ScanResult {
  readonly decision: {
    readonly eventId: string;
    readonly gateId: string;
    readonly outcome: AccessOutcome;
    readonly reason: DenyReason | null;
    readonly employeeId: string | null;
    readonly direction: Direction | null;
    readonly anomalies: readonly { readonly type: AnomalyType; readonly detail?: string }[];
    readonly decidedAt: string;
  };
  readonly unlock: CommandStatus | null;
  readonly opened: boolean;
  readonly retried: boolean;
  readonly elapsedMs: number;
}

export interface AlertView {
  readonly anomaly: { readonly type: AnomalyType; readonly detail?: string };
  readonly severity: Severity;
  readonly gateId: string;
  readonly employeeId: string | null;
  readonly eventId: string | null;
  readonly raisedAt: string;
}

export interface AttendanceView {
  readonly id: string;
  readonly eventId: string;
  readonly employeeId: string;
  readonly gateId: string;
  readonly direction: Direction;
  readonly occurredAt: string;
  readonly status: AttendanceStatus;
}

export interface PipelineView {
  readonly outbox: Record<string, number>;
  readonly queues: Record<string, { readonly pending: number; readonly deadLetters: number }>;
  readonly pendingPassages: number;
}

/** Error answer of the site-api (`{ error, message }`), or a network failure (`status` 0). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 8_000): Promise<T> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: abort.signal,
    });
  } catch {
    throw new ApiError(0, abort.signal.aborted ? "TIMEOUT" : "NETWORK", abort.signal.aborted ? "no answer in time" : "site-api unreachable");
  } finally {
    clearTimeout(timer);
  }
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const err = (data ?? {}) as { error?: string; message?: string };
    throw new ApiError(res.status, err.error ?? `HTTP_${res.status}`, err.message ?? res.statusText);
  }
  return data as T;
}

export const api = {
  gates: () => call<{ gates: GateView[] }>("GET", "/api/gates").then((r) => r.gates),
  scan: (qrPayload: string, gateId: string, scanNonce: string) => call<ScanResult>("POST", "/api/scans", { qrPayload, gateId, scanNonce }),
  passage: (eventId: string, status: "PASSED" | "NOT_PASSED") =>
    call<{ status: string }>("POST", `/api/scans/${encodeURIComponent(eventId)}/passage`, { status }),
  demoQr: (employeeId: string) =>
    call<{ payload: string; expiresAt: string }>("POST", `/api/demo/employees/${encodeURIComponent(employeeId)}/qr`),
  setFault: (gateId: string, fault: string) => call<unknown>("POST", `/api/demo/gates/${encodeURIComponent(gateId)}/fault`, { fault }),
  alerts: () => call<{ alerts: AlertView[] }>("GET", "/api/alerts?limit=30").then((r) => r.alerts),
  attendance: (period: string) => call<{ records: AttendanceView[] }>("GET", `/api/attendance?period=${period}`).then((r) => r.records),
  pipeline: () => call<PipelineView>("GET", "/api/pipeline"),
};

/**
 * One nonce per physical scan, reused on retries (ScanRequest.scanNonce). crypto.randomUUID only exists on
 * https / localhost, so a kiosk opened over the LAN falls back to getRandomValues.
 */
export function newScanNonce(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
