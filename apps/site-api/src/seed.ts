// Demo data of the Binh Duong site cell. Employees are pseudonymous (ADR-08): no names at the site.
import { EmployeeStatus, Factory, GateMode, GateStatus, type Employee, type Gate } from "@tmc/domain";

export const DEMO_GATES: readonly Gate[] = [
  {
    id: "BD-G1",
    factoryId: Factory.BINH_DUONG,
    name: "Main gate lane 1 (in)",
    location: "Binh Duong main entrance",
    mode: GateMode.ENTRY,
    status: GateStatus.ACTIVE,
    turnstileId: "TS-BD-01",
  },
  {
    id: "BD-G2",
    factoryId: Factory.BINH_DUONG,
    name: "Main gate lane 2 (out)",
    location: "Binh Duong main entrance",
    mode: GateMode.EXIT,
    status: GateStatus.ACTIVE,
    turnstileId: "TS-BD-02",
  },
  {
    id: "BD-G3",
    factoryId: Factory.BINH_DUONG,
    name: "Side gate (both ways)",
    location: "Binh Duong warehouse side",
    mode: GateMode.BIDIRECTIONAL,
    status: GateStatus.ACTIVE,
    turnstileId: "TS-BD-03",
  },
];

export const DEMO_EMPLOYEES: readonly Employee[] = [
  { id: "E001", factoryId: Factory.BINH_DUONG, department: "Assembly", status: EmployeeStatus.ACTIVE },
  { id: "E002", factoryId: Factory.BINH_DUONG, department: "Assembly", status: EmployeeStatus.ACTIVE },
  { id: "E003", factoryId: Factory.BINH_DUONG, department: "Warehouse", status: EmployeeStatus.ACTIVE },
  { id: "E004", factoryId: Factory.BINH_DUONG, department: "Quality", status: EmployeeStatus.ACTIVE },
];
