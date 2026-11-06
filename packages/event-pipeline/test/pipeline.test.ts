// End-to-end through the whole pipeline: Gate Access publishes, Attendance-like consumer receives.
import { describe, expect, it } from "vitest";
import { ManualClock, toEventMessage } from "@tmc/domain";
import {
  createInMemoryEventPipeline,
  DEFAULT_CONSUMER_RETRY,
  DEFAULT_RELAY_RETRY,
  retryDelayMs,
} from "@tmc/event-pipeline";
import { accessEvent, IdempotentAttendanceFake, passageEvent, T0 } from "./helpers.ts";

describe("in-memory event pipeline", () => {
  it("delivers a check-in (access + passage) to the consumer", async () => {
    const pipeline = createInMemoryEventPipeline(new ManualClock(T0), { queues: ["attendance"] });
    const attendance = new IdempotentAttendanceFake();
    pipeline.broker.subscribe("attendance", attendance);

    const access = accessEvent();
    await pipeline.publisher.publish(access);
    await pipeline.publisher.publish(passageEvent(access));
    await pipeline.flush();

    expect(attendance.records.get("BD-G1:n-1")).toEqual({ employeeId: "emp-001", passed: true });
  });

  it("duplicate delivery of the same event produces only one record (demo scenario 4)", async () => {
    const pipeline = createInMemoryEventPipeline(new ManualClock(T0), { queues: ["attendance"] });
    const attendance = new IdempotentAttendanceFake();
    pipeline.broker.subscribe("attendance", attendance);

    await pipeline.publisher.publish(accessEvent());
    await pipeline.flush();
    await pipeline.broker.publish(toEventMessage(accessEvent())); // the broker redelivers the same event
    await pipeline.flush();

    expect(attendance.handled).toBe(2);
    expect(attendance.records.size).toBe(1);
  });

  it("copes with a passage event that arrives before its access event", async () => {
    const clock = new ManualClock(T0);
    const pipeline = createInMemoryEventPipeline(clock, { queues: ["attendance"] });
    const attendance = new IdempotentAttendanceFake();
    pipeline.broker.subscribe("attendance", attendance);

    const access = accessEvent();
    await pipeline.broker.publish(toEventMessage(passageEvent(access))); // out of order
    await pipeline.flush();
    expect(pipeline.broker.pending("attendance")).toBe(1); // waiting for a retry

    await pipeline.broker.publish(toEventMessage(access));
    clock.advance(retryDelayMs(DEFAULT_CONSUMER_RETRY, 1));
    await pipeline.flush(); // access recorded; the passage was still ahead of it in the queue and failed once more
    expect(attendance.records.get("BD-G1:n-1")?.passed).toBe(false);

    clock.advance(retryDelayMs(DEFAULT_CONSUMER_RETRY, 2));
    await pipeline.flush();
    expect(attendance.records.get("BD-G1:n-1")?.passed).toBe(true);
    expect(pipeline.broker.deadLetters("attendance")).toHaveLength(0);
  });

  it("delivers events the gate published before Attendance subscribed (startup order)", async () => {
    const pipeline = createInMemoryEventPipeline(new ManualClock(T0), { queues: ["attendance"] });
    await pipeline.publisher.publish(accessEvent());
    await pipeline.flush();
    expect(await pipeline.outbox.countByStatus()).toEqual({ PENDING: 0, PUBLISHED: 1 });

    const attendance = new IdempotentAttendanceFake();
    pipeline.broker.subscribe("attendance", attendance);
    await pipeline.flush();
    expect(attendance.records.size).toBe(1);
  });

  it("an outage between gate and broker delays events but loses none", async () => {
    const clock = new ManualClock(T0);
    const pipeline = createInMemoryEventPipeline(clock, { queues: ["attendance"] });
    const attendance = new IdempotentAttendanceFake();
    pipeline.broker.subscribe("attendance", attendance);

    pipeline.broker.setAvailable(false);
    for (let i = 1; i <= 5; i++) await pipeline.publisher.publish(accessEvent(`n-${i}`));
    await pipeline.flush();
    expect(attendance.records.size).toBe(0);

    pipeline.broker.setAvailable(true);
    for (let i = 0; i < 5; i++) {
      clock.advance(DEFAULT_RELAY_RETRY.maxDelayMs);
      await pipeline.flush();
    }
    expect(attendance.records.size).toBe(5);
  });
});
