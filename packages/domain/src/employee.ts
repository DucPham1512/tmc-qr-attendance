// EMPLOYEE entity (ERD 5.5) and its repository port.
import type { EmployeeId, FactoryId } from "./shared.ts";

export const EmployeeStatus = {
  ACTIVE: "ACTIVE",
  SUSPENDED: "SUSPENDED",
  TERMINATED: "TERMINATED",
} as const;
export type EmployeeStatus = (typeof EmployeeStatus)[keyof typeof EmployeeStatus];

export interface Employee {
  readonly id: EmployeeId;
  readonly factoryId: FactoryId;
  readonly department: string;
  readonly status: EmployeeStatus;
  /** Personal data: exists only in the central database (ADR-08). Site cells and edge nodes leave it undefined. */
  readonly fullName?: string;
}

export function isEmployeeActive(employee: Employee): boolean {
  return employee.status === EmployeeStatus.ACTIVE;
}

export interface IEmployeeRepository {
  findById(id: EmployeeId): Promise<Employee | null>;
  save(employee: Employee): Promise<void>;
}
