import { describe, expect, it } from "vitest";
import {
  CredentialStatus,
  DenyReason,
  credentialDenyReason,
  isSnapshotFresh,
  reinstateCredential,
  revokeCredential,
  suspendCredential,
  type Credential,
} from "@tmc/domain";

const active: Credential = {
  id: "cred-1",
  employeeId: "emp-001",
  publicKey: "ab".repeat(32),
  status: CredentialStatus.ACTIVE,
  issuedAt: new Date("2026-01-01T00:00:00Z"),
  expiresAt: new Date("2027-01-01T00:00:00Z"),
};
const now = new Date("2026-06-01T08:00:00Z");

describe("credentialDenyReason", () => {
  it("accepts an active, unexpired credential", () => {
    expect(credentialDenyReason(active, now)).toBeNull();
  });

  it("refuses revoked, suspended and expired credentials", () => {
    expect(credentialDenyReason({ ...active, status: CredentialStatus.REVOKED }, now)).toBe(DenyReason.CREDENTIAL_REVOKED);
    expect(credentialDenyReason({ ...active, status: CredentialStatus.SUSPENDED }, now)).toBe(
      DenyReason.CREDENTIAL_SUSPENDED,
    );
    expect(credentialDenyReason(active, active.expiresAt)).toBe(DenyReason.CREDENTIAL_EXPIRED);
  });
});

describe("credential lifecycle (UC-06)", () => {
  it("revokes once and records when and why", () => {
    const result = revokeCredential(active, now, "phone lost");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ status: "REVOKED", revokedAt: now, statusReason: "phone lost" });
    expect(active.status).toBe("ACTIVE"); // original is not mutated

    const again = revokeCredential(result.value, now, "again");
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe("ALREADY_REVOKED");
  });

  it("suspends and reinstates (Alt-1), but cannot reinstate a revoked credential", () => {
    const suspended = suspendCredential(active, "investigation");
    expect(suspended.ok).toBe(true);
    if (!suspended.ok) return;

    const reinstated = reinstateCredential(suspended.value);
    expect(reinstated.ok).toBe(true);
    if (reinstated.ok) {
      expect(reinstated.value.status).toBe("ACTIVE");
      expect(reinstated.value.statusReason).toBeUndefined();
    }

    const notSuspended = reinstateCredential({ ...active, status: CredentialStatus.REVOKED });
    expect(notSuspended).toEqual({
      ok: false,
      error: { code: "NOT_SUSPENDED", credentialId: "cred-1", status: "REVOKED" },
    });
  });

  it("revokes a suspended credential (intended: suspension can end in revocation)", () => {
    const suspended = suspendCredential(active, "investigation");
    if (!suspended.ok) throw new Error("setup failed");
    const revoked = revokeCredential(suspended.value, now, "confirmed misuse");
    expect(revoked.ok && revoked.value.status).toBe("REVOKED");
  });

  it("returns lifecycle failures as values, not DomainError instances", () => {
    const result = suspendCredential({ ...active, status: CredentialStatus.SUSPENDED }, "again");
    expect(result).toEqual({
      ok: false,
      error: { code: "NOT_ACTIVE", credentialId: "cred-1", status: "SUSPENDED" },
    });
  });
});

describe("isSnapshotFresh (ADR-03)", () => {
  it("accepts a snapshot up to 72 hours old and refuses an older one", () => {
    const h72 = 72 * 60 * 60 * 1000;
    expect(isSnapshotFresh(new Date(now.getTime() - h72), now)).toBe(true);
    expect(isSnapshotFresh(new Date(now.getTime() - h72 - 1), now)).toBe(false);
  });

  it("refuses a snapshot dated beyond the clock-skew tolerance in the future", () => {
    const skew = 5 * 60 * 1000;
    expect(isSnapshotFresh(new Date(now.getTime() + skew), now)).toBe(true);
    expect(isSnapshotFresh(new Date(now.getTime() + skew + 1), now)).toBe(false);
  });
});
