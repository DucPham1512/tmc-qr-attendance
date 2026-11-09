// DEMO ONLY: employees' phones simulated inside the server, so the kiosk can be tried without a phone.
// In the real design the secret key exists only on the phone (ADR-09); this class is created only when
// SiteConfig.demoMode is on.
import type { EmployeeId, IClock, ICredentialIssuer } from "@tmc/domain";
import { DynamicQrGenerator, type GeneratedQr, type PhoneCredential } from "@tmc/identity-qr";

export class DemoPhones {
  private readonly phones = new Map<EmployeeId, PhoneCredential>();

  constructor(
    private readonly issuer: ICredentialIssuer,
    private readonly clock: IClock,
    private readonly ttlMs: number,
  ) {}

  /** Enrols a new phone (revokes the employee's previous credential). `false` if the employee cannot be enrolled. */
  async enrol(employeeId: EmployeeId): Promise<boolean> {
    const issued = await this.issuer.issue(employeeId);
    if (!issued.ok) return false;
    this.remember({ credentialId: issued.value.credential.id, employeeId, secretKey: issued.value.secretKey });
    return true;
  }

  /** Keeps a phone provisioned elsewhere (POST /api/employees/:id/credentials in demo mode). */
  remember(phone: PhoneCredential): void {
    this.phones.set(phone.employeeId, phone);
  }

  /** A fresh dynamic QR token from the employee's phone, or `null` if that employee has no phone. */
  async generate(employeeId: EmployeeId): Promise<GeneratedQr | null> {
    const phone = this.phones.get(employeeId);
    if (!phone) return null;
    return new DynamicQrGenerator(phone, this.clock, this.ttlMs).generate();
  }

  credentialOf(employeeId: EmployeeId): string | null {
    return this.phones.get(employeeId)?.credentialId ?? null;
  }
}
