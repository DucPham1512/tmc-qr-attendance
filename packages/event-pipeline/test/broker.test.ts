import { describe, expect, it } from "vitest";
import { ManualClock, toEventMessage, type DomainEventMessage } from "@tmc/domain";
import { BrokerUnavailableError, DEFAULT_CONSUMER_RETRY, InMemoryBroker, retryDelayMs, type RetryPolicy } from "@tmc/event-pipeline";
import type { DomainEvent, IAccessEventHandler } from "@tmc/domain";
import { accessEvent, RecordingHandler, T0 } from "./helpers.ts";

const retry: RetryPolicy = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000 };

function setup() {
  const clock = new ManualClock(T0);
  return { clock, broker: new InMemoryBroker(clock, { queues: ["attendance", "audit"], retry }) };
}

const message = (nonce = "n-1"): DomainEventMessage => toEventMessage(accessEvent(nonce));

describe("InMemoryBroker", () => {
  it("delivers each message to every subscriber (one queue per consumer)", async () => {
    const { broker } = setup();
    const attendance = new RecordingHandler();
    const audit = new RecordingHandler();
    broker.subscribe("attendance", attendance);
    broker.subscribe("audit", audit);

    await broker.publish(message());
    expect(await broker.dispatchOnce()).toEqual({ delivered: 2, retried: 0, deadLettered: 0 });

    expect(attendance.deliveries[0]).toEqual(accessEvent()); // parsed back into a domain event, dates included
    expect(audit.deliveries).toHaveLength(1);
  });

  it("refuses messages while unavailable (lost connection)", async () => {
    const { broker } = setup();
    broker.setAvailable(false);
    await expect(broker.publish(message())).rejects.toBeInstanceOf(BrokerUnavailableError);
  });

  it("retries a failing consumer with backoff and delivers once it recovers", async () => {
    const { broker, clock } = setup();
    const consumer = new RecordingHandler(2); // fails twice
    broker.subscribe("attendance", consumer);
    await broker.publish(message());

    expect(await broker.dispatchOnce()).toMatchObject({ retried: 1 });
    expect(await broker.dispatchOnce()).toEqual({ delivered: 0, retried: 0, deadLettered: 0 }); // backoff not over
    clock.advance(100);
    expect(await broker.dispatchOnce()).toMatchObject({ retried: 1 });
    clock.advance(200);
    expect(await broker.dispatchOnce()).toMatchObject({ delivered: 1 });
    expect(consumer.deliveries).toHaveLength(1);
    expect(broker.pending("attendance")).toBe(0);
  });

  it("a failing consumer does not hold up the other consumers", async () => {
    const { broker } = setup();
    broker.subscribe("attendance", new RecordingHandler(1));
    const audit = new RecordingHandler();
    broker.subscribe("audit", audit);

    await broker.publish(message());
    await broker.dispatchOnce();

    expect(audit.deliveries).toHaveLength(1);
    expect(broker.pending("attendance")).toBe(1);
  });

  it("moves a message to the dead-letter queue after maxAttempts, with the last error", async () => {
    const { broker, clock } = setup();
    broker.subscribe("attendance", new RecordingHandler(99));
    await broker.publish(message());

    for (let i = 0; i < retry.maxAttempts; i++) {
      await broker.dispatchOnce();
      clock.advance(retry.maxDelayMs);
    }

    expect(broker.pending("attendance")).toBe(0);
    expect(broker.deadLetters("attendance")).toEqual([
      expect.objectContaining({ eventId: "BD-G1:n-1", attempts: 3, lastError: "Error: database down" }),
    ]);
  });

  it("dead-letters a message that cannot be parsed at once (poison message)", async () => {
    const { broker } = setup();
    const consumer = new RecordingHandler();
    broker.subscribe("attendance", consumer);

    await broker.publish({ ...message(), outcome: "MAYBE" } as unknown as DomainEventMessage);
    expect(await broker.dispatchOnce()).toEqual({ delivered: 0, retried: 0, deadLettered: 1 });
    expect(consumer.deliveries).toHaveLength(0);
    expect(broker.deadLetters("attendance")[0]?.lastError).toContain("outcome has unknown value");
  });

  it("lets an operator requeue a dead letter after fixing the cause", async () => {
    const { broker, clock } = setup();
    const consumer = new RecordingHandler(retry.maxAttempts);
    broker.subscribe("attendance", consumer);
    await broker.publish(message());
    for (let i = 0; i < retry.maxAttempts; i++) {
      await broker.dispatchOnce();
      clock.advance(retry.maxDelayMs);
    }

    expect(broker.requeueDeadLetter("attendance", "BD-G1:n-1")).toBe(true);
    await broker.dispatchOnce();

    expect(consumer.deliveries).toHaveLength(1);
    expect(broker.deadLetters("attendance")).toHaveLength(0);
    expect(broker.requeueDeadLetter("attendance", "BD-G1:n-1")).toBe(false);
  });

  it("rejects a second consumer on the same queue and unknown queues", () => {
    const { broker } = setup();
    broker.subscribe("attendance", new RecordingHandler());
    expect(() => broker.subscribe("attendance", new RecordingHandler())).toThrow();
    expect(() => broker.subscribe("nobody", new RecordingHandler())).toThrow();
    expect(() => broker.pending("nobody")).toThrow();
  });

  it("keeps a message published before the consumer subscribes and delivers it once", async () => {
    const { broker } = setup();
    await broker.publish(message());
    expect(await broker.dispatchOnce()).toEqual({ delivered: 0, retried: 0, deadLettered: 0 });
    expect(broker.pending("attendance")).toBe(1);

    const attendance = new RecordingHandler();
    broker.subscribe("attendance", attendance);
    await broker.dispatchOnce();
    await broker.dispatchOnce();
    expect(attendance.deliveries).toHaveLength(1);
  });

  it("a queue declared later receives messages published from then on", async () => {
    const { broker } = setup();
    broker.declareQueue("alerts");
    await broker.publish(message());
    expect(broker.pending("alerts")).toBe(1);
  });

  it("a consumer that never finishes does not stop the others, and its message is retried", async () => {
    const clock = new ManualClock(T0);
    const broker = new InMemoryBroker(clock, { queues: ["audit", "attendance"], retry, handlerTimeoutMs: 20 });
    const hung: IAccessEventHandler = { handle: (_event: DomainEvent) => new Promise<void>(() => {}) };
    broker.subscribe("audit", hung); // dispatched first
    const attendance = new RecordingHandler();
    broker.subscribe("attendance", attendance);

    await broker.publish(message("n-1"));
    expect(await broker.dispatchOnce()).toEqual({ delivered: 1, retried: 1, deadLettered: 0 });
    expect(attendance.deliveries).toHaveLength(1);
    expect(broker.pending("audit")).toBe(1); // back in its queue, not lost

    await broker.publish(message("n-2"));
    await broker.dispatchOnce(); // later rounds keep working for attendance
    expect(attendance.deliveries).toHaveLength(2);

    for (let i = 0; i < retry.maxAttempts; i++) {
      clock.advance(retry.maxDelayMs);
      await broker.dispatchOnce();
    }
    expect(broker.deadLetters("audit").map((d) => d.lastError)).toEqual([
      expect.stringContaining("HandlerTimeoutError"),
      expect.stringContaining("HandlerTimeoutError"),
    ]);
  });

  it("with the default policy, a consumer database outage of a few seconds does not dead-letter events", async () => {
    const clock = new ManualClock(T0);
    const broker = new InMemoryBroker(clock, { queues: ["attendance"] });
    const recoversAt = new Date(T0).getTime() + 4_000;
    const deliveries: DomainEvent[] = [];
    broker.subscribe("attendance", {
      async handle(event) {
        if (clock.now().getTime() < recoversAt) throw new Error("database restarting");
        deliveries.push(event);
      },
    });

    await broker.publish(message());
    for (let i = 0; i < 80; i++) {
      // every 100 ms for 8 s, like the running app's poller
      await broker.dispatchOnce();
      clock.advance(100);
    }
    expect(broker.deadLetters("attendance")).toHaveLength(0);
    expect(deliveries).toHaveLength(1);
  });

  it("the default consumer policy dead-letters only after about 4 minutes of failures", () => {
    const delays = Array.from({ length: DEFAULT_CONSUMER_RETRY.maxAttempts - 1 }, (_, i) =>
      retryDelayMs(DEFAULT_CONSUMER_RETRY, i + 1),
    );
    expect(delays.reduce((a, b) => a + b, 0)).toBe(243_000);
  });

  it("refuses messages when no queue is declared, so the relay keeps them PENDING", async () => {
    const broker = new InMemoryBroker(new ManualClock(T0), { queues: [] });
    await expect(broker.publish(message())).rejects.toBeInstanceOf(BrokerUnavailableError);
  });
});
