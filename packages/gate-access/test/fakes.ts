// Test doubles for the ports Gate Access depends on. Gate Access tests depend only on @tmc/domain.
import {
  CommandStatus,
  CredentialStatus,
  DomainError,
  Factory,
  GateMode,
  GateStatus,
  ManualClock,
  ok,
  err,
  fromEventMessage,
  toEventMessage,
  type CommandResult,
  type Credential,
  type CredentialId,
  type DeviceStatus,
  type DomainEvent,
  type EmployeeId,
  type EventId,
  type Gate,
  type GateId,
  type ICredentialStore,
  type ICredentialValidator,
  type IEventPublisher,
  type ITurnstileAdapter,
  type PublishResult,
  type QrClaims,
  type ValidationFailure,
  type ValidationResult,
} from "@tmc/domain";

export const T0 = "2026-11-06T01:00:00.000Z"; // 08:00 in Vietnam

export const entryGate: Gate = {
  id: "BD-G1",
  factoryId: Factory.BINH_DUONG,
  name: "Main gate lane 1 (in)",
  location: "Binh Duong main entrance",
  mode: GateMode.ENTRY,
  status: GateStatus.ACTIVE,
  turnstileId: "TS-1",
};
export const exitGate: Gate = { ...entryGate, id: "BD-G2", name: "Main gate lane 2 (out)", mode: GateMode.EXIT, turnstileId: "TS-2" };
export const sideEntryGate: Gate = { ...entryGate, id: "BD-G3", name: "Side gate (in)", turnstileId: "TS-3" };

export function credentialFor(employeeId: EmployeeId, id: CredentialId = `cred-${employeeId}`): Credential {
  return {
    id,
    employeeId,
    publicKey: "ab".repeat(32),
    status: CredentialStatus.ACTIVE,
    issuedAt: new Date("2026-01-01T00:00:00Z"),
    expiresAt: new Date("2027-01-01T00:00:00Z"),
  };
}

/** Payloads are "ok:<employeeId>:<tokenId>" (valid) or anything else (refused with `failure`). */
export class FakeValidator implements ICredentialValidator {
  calls = 0;
  failure: ValidationFailure = { reason: "MALFORMED_QR" };

  constructor(private readonly clock: ManualClock) {}

  async validate(qrPayload: string): Promise<ValidationResult> {
    this.calls++;
    const [tag, employeeId, tokenId] = qrPayload.split(":");
    if (tag !== "ok" || !employeeId || !tokenId) return err(this.failure);
    const issuedAt = this.clock.now();
    const claims: QrClaims = {
      credentialId: `cred-${employeeId}`,
      employeeId,
      tokenId,
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + 60_000),
    };
    return ok(claims);
  }
}

export class FakeCredentialStore implements ICredentialStore {
  private readonly byId = new Map<CredentialId, Credential>();
  dataAsOfDate: Date;

  constructor(clock: ManualClock, credentials: readonly Credential[]) {
    this.dataAsOfDate = clock.now();
    for (const c of credentials) this.byId.set(c.id, c);
  }

  async findById(id: CredentialId): Promise<Credential | null> {
    return this.byId.get(id) ?? null;
  }

  async findByEmployee(employeeId: EmployeeId): Promise<readonly Credential[]> {
    return [...this.byId.values()].filter((c) => c.employeeId === employeeId);
  }

  async dataAsOf(): Promise<Date> {
    return this.dataAsOfDate;
  }
}

/** Same contract as the outbox publisher: DUPLICATE for identical content, throws on a conflict. */
export class FakePublisher implements IEventPublisher {
  readonly stored = new Map<EventId, string>();
  readonly log: string[];
  failNext: Error | null = null;

  constructor(log: string[] = []) {
    this.log = log;
  }

  async publish(event: DomainEvent): Promise<PublishResult> {
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    const payload = JSON.stringify(toEventMessage(event));
    const existing = this.stored.get(event.eventId);
    if (existing === undefined) {
      this.stored.set(event.eventId, payload);
      this.log.push(`publish ${event.kind} ${event.eventId}`);
      return { eventId: event.eventId, status: "STORED" };
    }
    if (existing === payload) return { eventId: event.eventId, status: "DUPLICATE" };
    throw new DomainError("EVENT_ID_CONFLICT", `event ${event.eventId} already stored with different content`);
  }

  async findStored(eventId: EventId): Promise<DomainEvent | null> {
    const payload = this.stored.get(eventId);
    if (payload === undefined) return null;
    return fromEventMessage(JSON.parse(payload));
  }
}

/** Idempotent per commandId, like every ITurnstileAdapter. `opens` counts physical unlocks. */
export class FakeTurnstile implements ITurnstileAdapter {
  status: CommandStatus = CommandStatus.UNLOCKED;
  opens = 0;
  readonly commands: string[] = [];
  private readonly done = new Map<string, CommandResult>();

  constructor(
    private readonly clock: ManualClock,
    private readonly log: string[] = [],
  ) {}

  async unlock(gateId: GateId, commandId: string): Promise<CommandResult> {
    this.commands.push(commandId);
    this.log.push(`unlock ${commandId}`);
    const previous = this.done.get(commandId);
    if (previous) return previous;
    const result: CommandResult = { commandId, gateId, status: this.status, completedAt: this.clock.now() };
    if (result.status === CommandStatus.UNLOCKED) {
      this.opens++;
      this.done.set(commandId, result);
    }
    return result;
  }

  async getHeartbeat(gateId: GateId): Promise<DeviceStatus> {
    return { gateId, health: "ONLINE", checkedAt: this.clock.now() };
  }
}

export function freshClock(): ManualClock {
  return new ManualClock(T0);
}
