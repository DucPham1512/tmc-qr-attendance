// Broker consumer of the "attendance" queue (ADR-05). At-least-once, unordered delivery:
// the recorder is idempotent on eventId, and a passage that arrives first throws so the broker retries.
import type { DomainEvent, IAccessEventHandler, IAttendanceRecorder, RecordResult } from "@tmc/domain";

export class AttendanceEventHandler implements IAccessEventHandler {
  constructor(
    private readonly recorder: IAttendanceRecorder,
    private readonly onResult?: (event: DomainEvent, result: RecordResult) => void,
  ) {}

  async handle(event: DomainEvent): Promise<void> {
    const result = event.kind === "ACCESS" ? await this.recorder.record(event) : await this.recorder.resolvePassage(event);
    this.onResult?.(event, result);
  }
}
