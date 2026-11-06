import { describe, expect, it } from "vitest";
import { CredentialStatus, EmployeeStatus } from "@tmc/domain";
import { getPublicKeyAsync, etc } from "@noble/ed25519";
import { DynamicQrGenerator } from "@tmc/identity-qr";
import { activeEmployee, enrolledPhone } from "./helpers.ts";

describe("CredentialIssuer.issue (enrolment)", () => {
  it("creates an ACTIVE credential holding only the public key; the secret key goes to the phone", async () => {
    const { credential, secretKey, credentials, clock } = await enrolledPhone();

    expect(credential).toMatchObject({ employeeId: "emp-001", status: CredentialStatus.ACTIVE, issuedAt: clock.now() });
    expect(credential.expiresAt.getTime()).toBeGreaterThan(clock.now().getTime());
    expect(credential.publicKey).toBe(etc.bytesToHex(await getPublicKeyAsync(etc.hexToBytes(secretKey))));
    expect(JSON.stringify(await credentials.findById(credential.id))).not.toContain(secretKey);
  });

  it("refuses unknown and inactive employees", async () => {
    const { issuer, employees } = await enrolledPhone();

    const unknown = await issuer.issue("emp-404");
    expect(!unknown.ok && unknown.error.code).toBe("EMPLOYEE_NOT_FOUND");

    await employees.save({ ...activeEmployee, id: "emp-002", status: EmployeeStatus.TERMINATED });
    const inactive = await issuer.issue("emp-002");
    expect(!inactive.ok && inactive.error.code).toBe("EMPLOYEE_INACTIVE");
  });

  it("re-enrolment (new or lost phone) revokes the previous credential, so the old phone stops working", async () => {
    const { issuer, credentials, credential: oldCredential, validator, clock, phone: oldPhone } = await enrolledPhone();

    const reissued = await issuer.issue("emp-001");
    expect(reissued.ok).toBe(true);
    if (!reissued.ok) return;

    expect((await credentials.findById(oldCredential.id))?.status).toBe(CredentialStatus.REVOKED);
    expect(reissued.value.credential.status).toBe(CredentialStatus.ACTIVE);

    const newPhone = new DynamicQrGenerator(
      { credentialId: reissued.value.credential.id, employeeId: "emp-001", secretKey: reissued.value.secretKey },
      clock,
    );
    expect((await validator.validate((await newPhone.generate()).payload, clock.now())).ok).toBe(true);
    // The old phone's token still has a valid signature; RevocationRule refuses it at the gate.
    const old = await validator.validate((await oldPhone.generate()).payload, clock.now());
    expect(old.ok && old.value.credentialId).toBe(oldCredential.id);
  });
});

describe("CredentialIssuer.issue: atomic swap", () => {
  it("two enrolments at the same time leave exactly one ACTIVE credential", async () => {
    const { issuer, credentials } = await enrolledPhone();

    const [a, b] = await Promise.all([issuer.issue("emp-001"), issuer.issue("emp-001")]);
    expect(a.ok && b.ok).toBe(true);

    const active = (await credentials.findByEmployee("emp-001")).filter((c) => c.status === CredentialStatus.ACTIVE);
    expect(active).toHaveLength(1);
  });

  it("keeps the old credential when storing the new one fails", async () => {
    const { issuer, credentials, credential: old } = await enrolledPhone();
    credentials.replaceActive = async () => {
      throw new Error("database down");
    };

    await expect(issuer.issue("emp-001")).rejects.toThrow("database down");
    expect((await credentials.findById(old.id))?.status).toBe(CredentialStatus.ACTIVE);
  });

  it("refuses to store a credential that is not ACTIVE", async () => {
    const { credentials, credential } = await enrolledPhone();
    await expect(
      credentials.replaceActive({ ...credential, id: "cred-x", status: CredentialStatus.SUSPENDED }, new Date(), "x"),
    ).rejects.toThrow(/ACTIVE/);
  });
});

describe("CredentialIssuer.revoke (UC-06)", () => {
  it("revokes and records when and why", async () => {
    const { issuer, credentials, credential, clock } = await enrolledPhone();
    clock.advance(60_000);

    const result = await issuer.revoke(credential.id, "phone stolen");

    expect(result.ok).toBe(true);
    expect(await credentials.findById(credential.id)).toMatchObject({
      status: CredentialStatus.REVOKED,
      revokedAt: clock.now(),
      statusReason: "phone stolen",
    });
  });

  it("returns CREDENTIAL_NOT_FOUND and ALREADY_REVOKED as values", async () => {
    const { issuer, credential } = await enrolledPhone();

    const missing = await issuer.revoke("cred-404", "x");
    expect(!missing.ok && missing.error.code).toBe("CREDENTIAL_NOT_FOUND");

    await issuer.revoke(credential.id, "first");
    const again = await issuer.revoke(credential.id, "second");
    expect(!again.ok && again.error.code).toBe("ALREADY_REVOKED");
  });
});
