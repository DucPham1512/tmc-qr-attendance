// The phone side of ADR-09: enrolment, the secret key kept on this device only, a clock synced to the
// server, and the HTTP calls the page needs. localStorage stands in for the phone's secure key store.
import { SystemClock, type IClock } from "@tmc/domain";
import { OffsetClock, type PhoneCredential } from "@tmc/identity-qr";

const STORE_KEY = "tmc.phone.credential";

export interface StoredPhone extends PhoneCredential {
  readonly enrolledAt: string;
}

export function loadPhone(): StoredPhone | null {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<StoredPhone>;
    if (typeof value.credentialId !== "string" || typeof value.employeeId !== "string" || typeof value.secretKey !== "string") return null;
    return value as StoredPhone;
  } catch {
    return null;
  }
}

export function savePhone(phone: StoredPhone): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(phone));
  } catch {
    /* private mode: the phone stays enrolled until the tab closes */
  }
}

export function forgetPhone(): void {
  try {
    localStorage.removeItem(STORE_KEY);
  } catch {
    /* nothing stored */
  }
}

export class PhoneApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: "GET" | "POST", path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { method });
  } catch {
    throw new PhoneApiError(0, "NETWORK", "không kết nối được máy chủ");
  }
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const err = (data ?? {}) as { error?: string; message?: string };
    throw new PhoneApiError(res.status, err.error ?? `HTTP_${res.status}`, err.message ?? res.statusText);
  }
  return data as T;
}

/** POST /api/employees/:id/credentials: a new key pair; the server keeps only the public key. */
export async function enrol(employeeId: string): Promise<StoredPhone> {
  const body = await call<{ credential: { id: string }; secretKey: string }>("POST", `/api/employees/${encodeURIComponent(employeeId)}/credentials`);
  return { credentialId: body.credential.id, employeeId, secretKey: body.secretKey, enrolledAt: new Date().toISOString() };
}

export type CredentialState = "ACTIVE" | "SUSPENDED" | "REVOKED" | "UNKNOWN";

/** Whether the gates still accept this phone's credential (it may have been revoked by HR or by enrolling another phone). */
export async function credentialState(phone: PhoneCredential): Promise<{ state: CredentialState; reason?: string }> {
  const body = await call<{ credentials: { id: string; status: CredentialState; statusReason?: string }[] }>(
    "GET",
    `/api/employees/${encodeURIComponent(phone.employeeId)}/credentials`,
  );
  const mine = body.credentials.find((c) => c.id === phone.credentialId);
  return mine ? { state: mine.status, reason: mine.statusReason } : { state: "UNKNOWN" };
}

/**
 * A clock that agrees with the site-api (OffsetClock, ADR-09): a phone running behind would otherwise make
 * tokens the gate already sees as expired. The request's midpoint is taken as the moment the server answered.
 */
export async function syncedClock(): Promise<OffsetClock> {
  const base: IClock = new SystemClock();
  const sent = Date.now();
  const body = await call<{ now: string }>("GET", "/api/time");
  const received = Date.now();
  return OffsetClock.syncedTo(base, new Date(body.now), new Date((sent + received) / 2));
}

/** Token IDs: crypto.randomUUID exists only on https / localhost. */
export function newTokenId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
