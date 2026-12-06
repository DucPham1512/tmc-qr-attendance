// What the person at the gate reads. Short, plain Vietnamese; the code stays visible for the guard.
import type { DenyReason } from "@tmc/domain";

export const DENY_TEXT: Record<DenyReason, string> = {
  MALFORMED_QR: "Cannot read the QR code",
  INVALID_SIGNATURE: "Invalid QR code",
  QR_EXPIRED: "QR code expired, reopen the app for a new one",
  CREDENTIAL_NOT_FOUND: "This code is not registered",
  QR_REPLAYED: "This code has already been used",
  CREDENTIAL_REVOKED: "Card revoked, please contact HR",
  CREDENTIAL_SUSPENDED: "Card is suspended",
  CREDENTIAL_EXPIRED: "Card expired, please re-enrol",
  EMPLOYEE_INACTIVE: "Employee is not active",
  ANTI_PASSBACK: "Entry/exit does not match your last scan",
  UNKNOWN_GATE: "Gate is not configured",
  GATE_UNAVAILABLE: "Gate unavailable, please use another gate",
  TURNSTILE_FAILURE: "Turnstile controller error",
};

export const MODE_TEXT: Record<string, string> = {
  ENTRY: "Entry",
  EXIT: "Exit",
  BIDIRECTIONAL: "Two-way",
};

export const DIRECTION_TEXT: Record<string, string> = { IN: "IN", OUT: "OUT" };

export const ANOMALY_TEXT: Record<string, string> = {
  REVOKED_CREDENTIAL_SCAN: "Scan with a revoked card",
  REPLAYED_QR: "QR code reused",
  RAPID_SUCCESSIVE_SCAN: "Unusually rapid scans",
  UNFULFILLED_PASSAGE: "Gate opened but nobody passed",
  FORCED_OPEN: "Gate forced open",
  OFFLINE_ACCEPTANCE: "Accepted while offline",
};

export const pad2 = (n: number) => String(n).padStart(2, "0");

/** HH:MM:SS in the browser's local time (the factory runs on UTC+7 like the kiosk). */
export function clockText(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}
