// In-memory stores for the demo and tests. A PostgreSQL version would implement the same domain ports.
import type {
  Credential,
  CredentialId,
  Employee,
  EmployeeId,
  IClock,
  ICredentialRepository,
  IEmployeeRepository,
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
