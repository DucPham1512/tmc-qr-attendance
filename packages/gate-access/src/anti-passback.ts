// Anti-passback rule and its state. See docs/gate-access.md.
import {
  AnomalyType,
  DenyReason,
  Direction,
  RuleResults,
  directionOf,
  type AccessContext,
  type AccessEvent,
  type EmployeeId,
  type EventId,
  type GateId,
  type IAccessRule,
  type RuleResult,
} from "@tmc/domain";

export interface Presence {
  readonly eventId: EventId;
  readonly gateId: GateId;
  readonly direction: Direction | null;
  readonly at: Date;
}

export interface IPresenceStore {
  get(employeeId: EmployeeId): Promise<Presence | null>;
  /** Idempotent per eventId. */
  set(employeeId: EmployeeId, presence: Presence): Promise<void>;
  /** Undoes the current passage if it belongs to `eventId`. */
  revert(employeeId: EmployeeId, eventId: EventId): Promise<void>;
}

export class InMemoryPresenceStore implements IPresenceStore {
  private readonly byEmployee = new Map<EmployeeId, { current: Presence; previous: Presence | null }>();

  async get(employeeId: EmployeeId): Promise<Presence | null> {
    return this.byEmployee.get(employeeId)?.current ?? null;
  }

  async set(employeeId: EmployeeId, presence: Presence): Promise<void> {
    const entry = this.byEmployee.get(employeeId);
    if (entry?.current.eventId === presence.eventId) return;
    this.byEmployee.set(employeeId, { current: presence, previous: entry?.current ?? null });
  }

  async revert(employeeId: EmployeeId, eventId: EventId): Promise<void> {
    const entry = this.byEmployee.get(employeeId);
    if (entry?.current.eventId !== eventId) return;
    if (entry.previous) this.byEmployee.set(employeeId, { current: entry.previous, previous: null });
    else this.byEmployee.delete(employeeId);
  }
}

/** Told by GateAccessHandler what happened at the turnstile after a GRANTED decision. */
export interface IPassageObserver {
  unlocked(event: AccessEvent): Promise<void>;
  notPassed(event: AccessEvent): Promise<void>;
}

export const AntiPassbackPolicy = {
  MIN_TRANSIT_MS: 30_000,
  RESET_AFTER_MS: 16 * 60 * 60 * 1_000,
} as const;

export interface AntiPassbackOptions {
  readonly minTransitMs?: number;
  readonly resetAfterMs?: number;
}

export class AntiPassbackRule implements IAccessRule, IPassageObserver {
  readonly name = "anti-passback";
  private readonly minTransitMs: number;
  private readonly resetAfterMs: number;

  constructor(
    private readonly presence: IPresenceStore,
    options: AntiPassbackOptions = {},
  ) {
    this.minTransitMs = options.minTransitMs ?? AntiPassbackPolicy.MIN_TRANSIT_MS;
    this.resetAfterMs = options.resetAfterMs ?? AntiPassbackPolicy.RESET_AFTER_MS;
  }

  async evaluate({ credential, gate, at }: AccessContext): Promise<RuleResult> {
    const last = await this.presence.get(credential.employeeId);
    if (!last) return RuleResults.allow();

    const sinceMs = at.getTime() - last.at.getTime();
    const rapid =
      last.gateId !== gate.id && sinceMs < this.minTransitMs
        ? { type: AnomalyType.RAPID_SUCCESSIVE_SCAN, detail: `${sinceMs} ms after a passage at ${last.gateId}` }
        : undefined;

    const enteringAgain = directionOf(gate) === Direction.IN && last.direction === Direction.IN;
    if (enteringAgain && sinceMs < this.resetAfterMs) return RuleResults.deny(DenyReason.ANTI_PASSBACK, rapid);
    return rapid ? RuleResults.flag(rapid) : RuleResults.allow();
  }

  async unlocked(event: AccessEvent): Promise<void> {
    if (event.employeeId === null) return;
    await this.presence.set(event.employeeId, {
      eventId: event.eventId,
      gateId: event.gateId,
      direction: event.direction,
      at: event.occurredAt,
    });
  }

  async notPassed(event: AccessEvent): Promise<void> {
    if (event.employeeId === null) return;
    await this.presence.revert(event.employeeId, event.eventId);
  }
}
