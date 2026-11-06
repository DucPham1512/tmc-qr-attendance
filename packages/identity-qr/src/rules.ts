// Access rules owned by Identity & QR, plugged into the Gate Access rule chain (IAccessRule, OCP).
// Suggested chain order: RevocationRule -> EmployeeStatusRule -> ReplayRule -> anti-passback.
import {
  AnomalyType,
  credentialDenyReason,
  CredentialStatus,
  DenyReason,
  isEmployeeActive,
  makeEventId,
  RuleResults,
  type AccessContext,
  type EventId,
  type IAccessRule,
  type IEmployeeRepository,
  type RuleResult,
} from "@tmc/domain";

/** Refuses revoked, suspended and expired credentials. A revoked credential also raises a security alert (FR-7). */
export class RevocationRule implements IAccessRule {
  readonly name = "revocation";

  async evaluate({ credential, at }: AccessContext): Promise<RuleResult> {
    const reason = credentialDenyReason(credential, at);
    if (reason === null) return RuleResults.allow();
    if (credential.status === CredentialStatus.REVOKED) {
      return RuleResults.deny(reason, { type: AnomalyType.REVOKED_CREDENTIAL_SCAN, detail: credential.statusReason });
    }
    return RuleResults.deny(reason);
  }
}

/**
 * Refuses scans by employees who are not ACTIVE (terminated, on leave...), even when their credential
 * was never revoked. Employee status is otherwise checked only at enrolment, so without this rule a
 * terminated employee's phone keeps opening the gate until the credential expires (fail-secure).
 * An unknown employee is refused too. Under ADR-08 the site cell's Employee holds only a pseudonymous
 * ID and a status, so this lookup needs no personal data.
 */
export class EmployeeStatusRule implements IAccessRule {
  readonly name = "employee-status";

  constructor(private readonly employees: Pick<IEmployeeRepository, "findById">) {}

  async evaluate({ credential }: AccessContext): Promise<RuleResult> {
    // credential.employeeId, not claims.employeeId: the validator has already checked that they match.
    const employee = await this.employees.findById(credential.employeeId);
    if (employee && isEmployeeActive(employee)) return RuleResults.allow();
    return RuleResults.deny(DenyReason.EMPLOYEE_INACTIVE);
  }
}

// ---------- Replay protection ----------

export type ReplayCheck = "FIRST_USE" | "SAME_SCAN" | "REPLAYED";

/**
 * Remembers which scan first used each token. Must be atomic per tokenId and shared by every gate
 * that one validator serves (here: one site cell). A Redis/PostgreSQL version would implement this too.
 */
export interface IReplayCache {
  /**
   * FIRST_USE: the token is now bound to `eventId`.
   * SAME_SCAN: the token was already bound to this same `eventId` (the kiosk retried the same scan).
   * REPLAYED: the token was already used by a different scan.
   * The entry may be dropped after `keepUntil` (the token's expiry: the validator refuses it after that).
   */
  checkAndRemember(tokenId: string, eventId: EventId, keepUntil: Date, now: Date): Promise<ReplayCheck>;
}

export class InMemoryReplayCache implements IReplayCache {
  private readonly entries = new Map<string, { readonly eventId: EventId; readonly keepUntilMs: number }>();
  private lastPurgeMs = Number.NEGATIVE_INFINITY;

  constructor(private readonly purgeEveryMs: number = 60_000) {}

  async checkAndRemember(tokenId: string, eventId: EventId, keepUntil: Date, now: Date): Promise<ReplayCheck> {
    // No await before the map update: check-and-set is atomic on the single JS thread.
    this.purgeExpired(now.getTime());
    const seen = this.entries.get(tokenId);
    if (seen) return seen.eventId === eventId ? "SAME_SCAN" : "REPLAYED";
    this.entries.set(tokenId, { eventId, keepUntilMs: keepUntil.getTime() });
    return "FIRST_USE";
  }

  /** Number of remembered tokens (for tests and monitoring). */
  get size(): number {
    return this.entries.size;
  }

  private purgeExpired(nowMs: number): void {
    if (nowMs - this.lastPurgeMs < this.purgeEveryMs) return;
    this.lastPurgeMs = nowMs;
    for (const [tokenId, entry] of this.entries) {
      if (entry.keepUntilMs <= nowMs) this.entries.delete(tokenId);
    }
  }
}

/**
 * A dynamic token works once. The token is consumed as soon as this rule runs (fail-secure: even if a
 * later rule denies, the same QR cannot be tried again).
 *
 * A retry of the SAME scan (same gateId + scanNonce) is not counted as a replay, but that alone does NOT
 * make a retry get the same answer: the other rules run again and can decide differently (after a grant,
 * anti-passback sees the employee as already inside and denies). Gate Access must therefore not re-run
 * the rule chain for a retry. It answers with the decision already stored under
 * makeEventId(gateId, scanNonce) (IEventPublisher.findStored, added with the event pipeline, PR #2), and
 * runs the rules only when nothing is stored yet. SAME_SCAN covers the remaining case: a retry that
 * arrives after this rule ran but before the decision was stored.
 */
export class ReplayRule implements IAccessRule {
  readonly name = "replay";

  constructor(private readonly cache: IReplayCache) {}

  async evaluate({ scan, claims, at }: AccessContext): Promise<RuleResult> {
    const eventId = makeEventId(scan.gateId, scan.scanNonce);
    const check = await this.cache.checkAndRemember(claims.tokenId, eventId, claims.expiresAt, at);
    if (check !== "REPLAYED") return RuleResults.allow();
    return RuleResults.deny(DenyReason.QR_REPLAYED, {
      type: AnomalyType.REPLAYED_QR,
      detail: `token ${claims.tokenId} already used`,
    });
  }
}
