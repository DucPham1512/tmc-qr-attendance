// Vocabulary shared by validator, access rules, events, alerts and the kiosk UI.

/** Why a scan was refused. The kiosk shows red; security sees the code. */
export const DenyReason = {
  // Identity & QR (ICredentialValidator)
  MALFORMED_QR: "MALFORMED_QR",
  INVALID_SIGNATURE: "INVALID_SIGNATURE",
  QR_EXPIRED: "QR_EXPIRED", // outside the dynamic token's validity window
  CREDENTIAL_NOT_FOUND: "CREDENTIAL_NOT_FOUND",
  // Access rules (IAccessRule chain)
  QR_REPLAYED: "QR_REPLAYED", // same dynamic token used twice
  CREDENTIAL_REVOKED: "CREDENTIAL_REVOKED",
  CREDENTIAL_SUSPENDED: "CREDENTIAL_SUSPENDED",
  CREDENTIAL_EXPIRED: "CREDENTIAL_EXPIRED",
  EMPLOYEE_INACTIVE: "EMPLOYEE_INACTIVE",
  ANTI_PASSBACK: "ANTI_PASSBACK",
  // Gate / device
  UNKNOWN_GATE: "UNKNOWN_GATE",
  GATE_UNAVAILABLE: "GATE_UNAVAILABLE",
  TURNSTILE_FAILURE: "TURNSTILE_FAILURE",
} as const;
export type DenyReason = (typeof DenyReason)[keyof typeof DenyReason];

/** Things security must know about (FR-7), whether the scan was granted or denied. */
export const AnomalyType = {
  REVOKED_CREDENTIAL_SCAN: "REVOKED_CREDENTIAL_SCAN",
  REPLAYED_QR: "REPLAYED_QR",
  RAPID_SUCCESSIVE_SCAN: "RAPID_SUCCESSIVE_SCAN", // FR-7.1 impossible transit window
  UNFULFILLED_PASSAGE: "UNFULFILLED_PASSAGE", // FR-7.3 no passage within 10 s
  FORCED_OPEN: "FORCED_OPEN",
  OFFLINE_ACCEPTANCE: "OFFLINE_ACCEPTANCE", // ADR-03: accepted by an edge node while offline
} as const;
export type AnomalyType = (typeof AnomalyType)[keyof typeof AnomalyType];

export interface Anomaly {
  readonly type: AnomalyType;
  readonly detail?: string;
}

export const Severity = {
  INFO: "INFO",
  WARNING: "WARNING",
  CRITICAL: "CRITICAL",
} as const;
export type Severity = (typeof Severity)[keyof typeof Severity];

export function severityOf(type: AnomalyType): Severity {
  switch (type) {
    case AnomalyType.REVOKED_CREDENTIAL_SCAN:
    case AnomalyType.REPLAYED_QR:
    case AnomalyType.FORCED_OPEN:
      return Severity.CRITICAL;
    case AnomalyType.RAPID_SUCCESSIVE_SCAN:
    case AnomalyType.UNFULFILLED_PASSAGE:
      return Severity.WARNING;
    case AnomalyType.OFFLINE_ACCEPTANCE:
      return Severity.INFO;
  }
}
