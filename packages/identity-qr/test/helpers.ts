// Shared setup: one active employee with an enrolled phone, on a manual clock.
import { EmployeeStatus, Factory, ManualClock, type Employee } from "@tmc/domain";
import {
  CredentialIssuer,
  DynamicQrGenerator,
  DynamicQrValidator,
  InMemoryCredentialRepository,
  InMemoryEmployeeRepository,
} from "@tmc/identity-qr";

export const T0 = "2026-11-06T01:00:00.000Z"; // 08:00 in Vietnam

export const activeEmployee: Employee = {
  id: "emp-001",
  factoryId: Factory.BINH_DUONG,
  department: "Assembly",
  status: EmployeeStatus.ACTIVE,
};

export async function enrolledPhone() {
  const clock = new ManualClock(T0);
  const employees = new InMemoryEmployeeRepository([activeEmployee]);
  const credentials = new InMemoryCredentialRepository(clock);
  let n = 0;
  const issuer = new CredentialIssuer(employees, credentials, clock, { newCredentialId: () => `cred-${++n}` });

  const issued = await issuer.issue(activeEmployee.id);
  if (!issued.ok) throw new Error(`enrolment failed: ${issued.error.code}`);
  const { credential, secretKey } = issued.value;

  const phone = new DynamicQrGenerator({ credentialId: credential.id, employeeId: credential.employeeId, secretKey }, clock);
  const validator = new DynamicQrValidator(credentials);
  return { clock, employees, credentials, issuer, credential, secretKey, phone, validator };
}
