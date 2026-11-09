// Security alerts (FR-7.2): a consumer of the broker's "alerts" queue that turns anomalies into
// SecurityAlerts and sends them to every IAlertChannel (OCP: guard console, SMS, e-mail are channels).
import {
  AnomalyType,
  PassageStatus,
  severityOf,
  type DomainEvent,
  type IAccessEventHandler,
  type IAlertChannel,
  type IEventPublisher,
  type SecurityAlert,
} from "@tmc/domain";

export class SecurityAlertHandler implements IAccessEventHandler {
  constructor(
    private readonly channels: readonly IAlertChannel[],
    private readonly events: Pick<IEventPublisher, "findStored">,
  ) {}

  async handle(event: DomainEvent): Promise<void> {
    for (const alert of await this.alertsFor(event)) {
      for (const channel of this.channels) await channel.send(alert);
    }
  }

  private async alertsFor(event: DomainEvent): Promise<SecurityAlert[]> {
    if (event.kind === "ACCESS") {
      return event.anomalies.map((anomaly) => ({
        anomaly,
        severity: severityOf(anomaly.type),
        gateId: event.gateId,
        employeeId: event.employeeId,
        eventId: event.eventId,
        raisedAt: event.occurredAt,
      }));
    }
    if (event.status === PassageStatus.PASSED) return [];
    // FR-7.3: unlocked but nobody passed, or the unlock failed. The passage event has no employee: look it up.
    const access = await this.events.findStored(event.accessEventId);
    const type = AnomalyType.UNFULFILLED_PASSAGE;
    return [
      {
        anomaly: { type, detail: event.status === PassageStatus.UNLOCK_FAILED ? "turnstile did not unlock" : "no passage after unlock" },
        severity: severityOf(type),
        gateId: event.gateId,
        employeeId: access?.kind === "ACCESS" ? access.employeeId : null,
        eventId: event.accessEventId,
        raisedAt: event.occurredAt,
      },
    ];
  }
}

/**
 * Stand-in for the guard console: keeps the latest alerts for GET /api/alerts.
 * Delivery is at-least-once, so the same alert (event + anomaly type) is kept once.
 */
export class InMemoryAlertChannel implements IAlertChannel {
  private readonly alerts: SecurityAlert[] = [];
  private readonly seen = new Set<string>();

  constructor(private readonly capacity = 200) {}

  async send(alert: SecurityAlert): Promise<void> {
    const key = `${alert.eventId ?? "-"}|${alert.anomaly.type}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.alerts.push(alert);
    if (this.alerts.length > this.capacity) {
      const dropped = this.alerts.shift()!;
      this.seen.delete(`${dropped.eventId ?? "-"}|${dropped.anomaly.type}`);
    }
  }

  /** Newest first. */
  recent(limit = 50): readonly SecurityAlert[] {
    return this.alerts.slice(-limit).reverse();
  }
}

export class ConsoleAlertChannel implements IAlertChannel {
  constructor(private readonly log: (line: string) => void = (line) => console.warn(line)) {}

  async send(alert: SecurityAlert): Promise<void> {
    const who = alert.employeeId ?? "unknown employee";
    const detail = alert.anomaly.detail ? ` (${alert.anomaly.detail})` : "";
    this.log(`[ALERT ${alert.severity}] ${alert.anomaly.type} at ${alert.gateId}, ${who}${detail}`);
  }
}
