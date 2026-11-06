import { describe, expect, it } from "vitest";
import { ManualClock } from "@tmc/domain";
import {
  DEFAULT_RETRY_POLICY,
  InMemoryBroker,
  InMemoryOutboxStore,
  OutboxEventPublisher,
  OutboxRelay,
  OutboxStatus,
  retryDelayMs,
} from "@tmc/event-pipeline";
import { accessEvent, RecordingHandler, T0 } from "./helpers.ts";

function setup() {
  const clock = new ManualClock(T0);
  const outbox = new InMemoryOutboxStore();
  const publisher = new OutboxEventPublisher(outbox, clock);
  const broker = new InMemoryBroker(clock, { queues: ["attendance"] });
  const consumer = new RecordingHandler();
  broker.subscribe("attendance", consumer);
  const relay = new OutboxRelay(outbox, broker, clock);
  return { clock, outbox, publisher, broker, consumer, relay };
}

describe("retryDelayMs", () => {
  it("doubles from the base delay and stops at the cap", () => {
    const delays = [1, 2, 3, 4, 5, 6, 7].map((n) => retryDelayMs(DEFAULT_RETRY_POLICY, n));
    expect(delays).toEqual([200, 400, 800, 1_600, 3_200, 5_000, 5_000]);
  });
});

describe("OutboxRelay", () => {
  it("hands pending rows to the broker and marks them PUBLISHED", async () => {
    const { publisher, relay, outbox, broker, consumer } = setup();
    await publisher.publish(accessEvent("n-1"));
    await publisher.publish(accessEvent("n-2"));

    expect(await relay.runOnce()).toEqual({ published: 2, failed: 0 });
    expect(await outbox.countByStatus()).toEqual({ PENDING: 0, PUBLISHED: 2 });

    await broker.dispatchOnce();
    expect(consumer.deliveries.map((e) => e.eventId)).toEqual(["BD-G1:n-1", "BD-G1:n-2"]);
  });

  it("does not send a PUBLISHED row again", async () => {
    const { publisher, relay } = setup();
    await publisher.publish(accessEvent());
    await relay.runOnce();
    expect(await relay.runOnce()).toEqual({ published: 0, failed: 0 });
  });

  it("keeps events while the broker is unreachable and delivers them after it recovers (no loss)", async () => {
    const { publisher, relay, outbox, broker, consumer, clock } = setup();
    await publisher.publish(accessEvent("n-1"));
    await publisher.publish(accessEvent("n-2"));
    broker.setAvailable(false);

    expect(await relay.runOnce()).toEqual({ published: 0, failed: 1 }); // stops at the first failure
    const row = await outbox.findById("BD-G1:n-1");
    expect(row).toMatchObject({ status: OutboxStatus.PENDING, attempts: 1, lastError: expect.stringContaining("unreachable") });
    expect((await outbox.findById("BD-G1:n-2"))?.attempts).toBe(0); // the other row did not use up an attempt

    // Still down after the backoff: attempts keep growing, nothing is dropped.
    for (let i = 0; i < 10; i++) {
      clock.advance(DEFAULT_RETRY_POLICY.maxDelayMs);
      await relay.runOnce();
    }
    expect((await outbox.findById("BD-G1:n-1"))?.attempts).toBe(11);
    expect(await outbox.countByStatus()).toEqual({ PENDING: 2, PUBLISHED: 0 });

    broker.setAvailable(true);
    clock.advance(DEFAULT_RETRY_POLICY.maxDelayMs);
    expect(await relay.runOnce()).toEqual({ published: 2, failed: 0 });
    await broker.dispatchOnce();
    expect(consumer.deliveries).toHaveLength(2);
  });

  it("waits for the backoff before retrying a failed row", async () => {
    const { publisher, relay, broker, clock } = setup();
    await publisher.publish(accessEvent());
    broker.setAvailable(false);
    await relay.runOnce();
    broker.setAvailable(true);

    clock.advance(retryDelayMs(DEFAULT_RETRY_POLICY, 1) - 1);
    expect(await relay.runOnce()).toEqual({ published: 0, failed: 0 });
    clock.advance(1);
    expect(await relay.runOnce()).toEqual({ published: 1, failed: 0 });
  });

  it("sends an event again if the relay crashes after the broker accepted it (at-least-once)", async () => {
    const { outbox, publisher, broker, consumer, clock } = setup();
    await publisher.publish(accessEvent());

    let crash = true;
    const crashingStore = Object.create(outbox) as InMemoryOutboxStore;
    crashingStore.save = async (record) => {
      if (crash) {
        crash = false;
        throw new Error("relay process killed");
      }
      return outbox.save(record);
    };
    const relay = new OutboxRelay(crashingStore, broker, clock);

    await expect(relay.runOnce()).rejects.toThrow("relay process killed");
    await relay.runOnce(); // the row is still PENDING, so it is sent again
    await broker.dispatchOnce();

    expect(consumer.deliveries.map((e) => e.eventId)).toEqual(["BD-G1:n-1", "BD-G1:n-1"]);
  });
});
