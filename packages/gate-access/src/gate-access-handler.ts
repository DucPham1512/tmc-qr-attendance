// GateAccessHandler: decide -> publish event -> unlock for one scan. See docs/gate-access.md.
import {
  AccessOutcome,
  CommandStatus,
  DomainError,
  PassageStatus,
  createAccessEvent,
  createPassageEvent,
  makeEventId,
  makePassageEventId,
  type AccessDecision,
  type AccessEvent,
  type DomainEvent,
  type EventId,
  type IClock,
  type IEventPublisher,
  type ITurnstileAdapter,
  type PublishResult,
  type ScanRequest,
} from "@tmc/domain";
import type { IPassageObserver } from "./anti-passback.ts";
import type { AccessPolicyEngine } from "./policy-engine.ts";

export interface ScanOutcome {
  readonly decision: AccessDecision;
  readonly unlock: CommandStatus | null;
  readonly opened: boolean;
  readonly retried: boolean;
}

export interface GateAccessHandlerOptions {
  readonly observers?: readonly IPassageObserver[];
}

export class GateAccessHandler {
  private readonly observers: readonly IPassageObserver[];

  constructor(
    private readonly policy: Pick<AccessPolicyEngine, "decide">,
    private readonly events: IEventPublisher,
    private readonly turnstile: ITurnstileAdapter,
    private readonly clock: IClock,
    options: GateAccessHandlerOptions = {},
  ) {
    this.observers = options.observers ?? [];
  }

  async handleScan(scan: ScanRequest): Promise<ScanOutcome> {
    const eventId = makeEventId(scan.gateId, scan.scanNonce);
    const stored = await this.storedAccess(eventId);
    if (stored) return this.resume(stored);

    const decision = await this.policy.decide(scan, this.clock.now());
    const event = createAccessEvent(decision);
    let published: PublishResult;
    try {
      published = await this.events.publish(event);
    } catch (error) {
      // A concurrent copy of this retry stored a different decision first.
      const winner = await this.storedAccess(eventId).catch(() => null);
      if (winner) return this.resume(winner);
      throw error;
    }
    return this.actuate(event, published.status === "DUPLICATE");
  }

  async reportPassage(
    accessEventId: EventId,
    status: typeof PassageStatus.PASSED | typeof PassageStatus.NOT_PASSED,
  ): Promise<PublishResult> {
    const access = await this.storedAccess(accessEventId);
    if (!access) throw new DomainError("UNKNOWN_EVENT", `no access event ${accessEventId}`);
    if (await this.events.findStored(makePassageEventId(accessEventId))) {
      return { eventId: makePassageEventId(accessEventId), status: "DUPLICATE" };
    }

    const result = await this.events.publish(createPassageEvent(access, status, this.clock.now()));
    if (status === PassageStatus.NOT_PASSED) {
      for (const observer of this.observers) await observer.notPassed(access);
    }
    return result;
  }

  private async resume(access: AccessEvent): Promise<ScanOutcome> {
    if (access.outcome === AccessOutcome.GRANTED) {
      const passage = await this.events.findStored(makePassageEventId(access.eventId));
      if (passage?.kind === "PASSAGE") {
        const unlock = passage.status === PassageStatus.UNLOCK_FAILED ? CommandStatus.FAILED : CommandStatus.UNLOCKED;
        return outcome(access, unlock, true);
      }
    }
    return this.actuate(access, true);
  }

  private async actuate(access: AccessEvent, retried: boolean): Promise<ScanOutcome> {
    if (access.outcome !== AccessOutcome.GRANTED) return outcome(access, null, retried);

    const result = await this.turnstile.unlock(access.gateId, access.eventId);
    if (result.status === CommandStatus.UNLOCKED) {
      for (const observer of this.observers) await observer.unlocked(access);
    } else {
      await this.events.publish(createPassageEvent(access, PassageStatus.UNLOCK_FAILED, this.clock.now()));
    }
    return outcome(access, result.status, retried);
  }

  private async storedAccess(eventId: EventId): Promise<AccessEvent | null> {
    const event: DomainEvent | null = await this.events.findStored(eventId);
    if (event === null) return null;
    if (event.kind !== "ACCESS") throw new DomainError("UNKNOWN_EVENT", `${eventId} is not an access event`);
    return event;
  }
}

function outcome(access: AccessEvent, unlock: CommandStatus | null, retried: boolean): ScanOutcome {
  return {
    decision: decisionOf(access),
    unlock,
    opened: access.outcome === AccessOutcome.GRANTED && unlock === CommandStatus.UNLOCKED,
    retried,
  };
}

export function decisionOf(event: AccessEvent): AccessDecision {
  return {
    eventId: event.eventId,
    gateId: event.gateId,
    outcome: event.outcome,
    reason: event.reason,
    employeeId: event.employeeId,
    credentialId: event.credentialId,
    direction: event.direction,
    anomalies: [...event.anomalies],
    decidedAt: event.occurredAt,
  };
}
