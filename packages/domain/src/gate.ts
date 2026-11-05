// GATE STATION entity (ERD 5.5, FR-2) and its repository port.
import type { FactoryId, GateId } from "./shared.ts";

export const Direction = {
  IN: "IN",
  OUT: "OUT",
} as const;
export type Direction = (typeof Direction)[keyof typeof Direction];

/** Which way a lane is used. A bidirectional lane leaves IN/OUT detection to Attendance (FR-3.2). */
export const GateMode = {
  ENTRY: "ENTRY",
  EXIT: "EXIT",
  BIDIRECTIONAL: "BIDIRECTIONAL",
} as const;
export type GateMode = (typeof GateMode)[keyof typeof GateMode];

export const GateStatus = {
  ACTIVE: "ACTIVE",
  MAINTENANCE: "MAINTENANCE",
  DISABLED: "DISABLED",
} as const;
export type GateStatus = (typeof GateStatus)[keyof typeof GateStatus];

export interface Gate {
  readonly id: GateId;
  readonly factoryId: FactoryId;
  readonly name: string;
  readonly location: string;
  readonly mode: GateMode;
  readonly status: GateStatus;
  /** FR-2.2: the turnstile controller this gate station drives through ITurnstileAdapter. */
  readonly turnstileId: string;
}

/** Direction implied by the lane itself, or `null` for a bidirectional lane. */
export function directionOf(gate: Gate): Direction | null {
  switch (gate.mode) {
    case GateMode.ENTRY:
      return Direction.IN;
    case GateMode.EXIT:
      return Direction.OUT;
    case GateMode.BIDIRECTIONAL:
      return null;
  }
}

export function gateAcceptsScans(gate: Gate): boolean {
  return gate.status === GateStatus.ACTIVE;
}

export interface IGateRepository {
  findById(id: GateId): Promise<Gate | null>;
  findAll(): Promise<readonly Gate[]>;
  save(gate: Gate): Promise<void>;
}
