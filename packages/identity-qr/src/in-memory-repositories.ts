// In-memory stores for the demo and tests. A PostgreSQL version would implement the same domain ports.
import {
  CredentialStatus,
  DomainError,
  revokeCredential,
  type Credential,
  type CredentialId,
  type Employee,
  type EmployeeId,
  type IClock,
  type ICredentialRepository,
  type IEmployeeRepository,
} from "@tmc/domain";

/** Plays the central credential database: always current, so `dataAsOf` is now. */
export class InMemoryCredentialRepository implements ICredentialRepository {
  private readonly byId = new Map<CredentialId, Credential>();

  constructor(private readonly clock: IClock) {}

  async findById(id: CredentialId): Promise<Credential | null> {
    return this.byId.get(id) ?? null;
  }

  async findByEmployee(employeeId: EmployeeId): Promise<readonly Credential[]> {
    return [...this.byId.values()].filter((c) => c.employeeId === employeeId);
  }

  async dataAsOf(): Promise<Date> {
    return this.clock.now();
  }

  async save(credential: Credential): Promise<void> {
    this.byId.set(credential.id, credential); // entities are immutable, so storing the reference is safe
  }

  async replaceActive(credential: Credential, revokedAt: Date, reason: string): Promise<void> {
    if (credential.status !== CredentialStatus.ACTIVE) {
      throw new DomainError("INVALID_ARGUMENT", `replaceActive needs an ACTIVE credential, got ${credential.status}`);
    }
    // No await from here on: the whole swap runs in one turn of the JS event loop, so it is atomic.
    for (const previous of this.byId.values()) {
      if (previous.employeeId !== credential.employeeId || previous.status === CredentialStatus.REVOKED) continue;
      const revoked = revokeCredential(previous, revokedAt, reason);
      if (revoked.ok) this.byId.set(previous.id, revoked.value);
    }
    this.byId.set(credential.id, credential);
  }
}

export class InMemoryEmployeeRepository implements IEmployeeRepository {
  private readonly byId = new Map<EmployeeId, Employee>();

  constructor(initial: readonly Employee[] = []) {
    for (const employee of initial) this.byId.set(employee.id, employee);
  }

  async findById(id: EmployeeId): Promise<Employee | null> {
    return this.byId.get(id) ?? null;
  }

  async save(employee: Employee): Promise<void> {
    this.byId.set(employee.id, employee);
  }
}
