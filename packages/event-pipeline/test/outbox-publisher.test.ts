import { describe, expect, it } from "vitest";
import { DomainError, ManualClock, toEventMessage } from "@tmc/domain";
import { InMemoryOutboxStore, OutboxEventPublisher, OutboxStatus, type IOutboxStore } from "@tmc/event-pipeline";
import { accessEvent, passageEvent, T0 } from "./helpers.ts";

function setup() {
  const clock = new ManualClock(T0);
  const outbox = new InMemoryOutboxStore();
  return { clock, outbox, publisher: new OutboxEventPublisher(outbox, clock) };
}

describe("OutboxEventPublisher", () => {
  it("stores a new event as a PENDING outbox row holding the wire message", async () => {
    const { publisher, outbox, clock } = setup();
    const event = accessEvent();

    expect(await publisher.publish(event)).toEqual({ eventId: "BD-G1:n-1", status: "STORED" });

    const row = await outbox.findById("BD-G1:n-1");
    expect(row).toMatchObject({ kind: "ACCESS", status: OutboxStatus.PENDING, attempts: 0, createdAt: clock.now() });
    expect(JSON.parse(row!.payload)).toEqual(toEventMessage(event));
  });

  it("stores access and passage events of the same scan as two rows", async () => {
    const { publisher, outbox } = setup();
    const access = accessEvent();
    await publisher.publish(access);
    await publisher.publish(passageEvent(access));
    expect(await outbox.countByStatus()).toEqual({ PENDING: 2, PUBLISHED: 0 });
  });

  it("returns DUPLICATE when the same event is published again (retried scan), without a second row", async () => {
    const { publisher, outbox } = setup();
    await publisher.publish(accessEvent());

    expect(await publisher.publish(accessEvent())).toEqual({ eventId: "BD-G1:n-1", status: "DUPLICATE" });
    expect(await outbox.countByStatus()).toEqual({ PENDING: 1, PUBLISHED: 0 });
  });

  it("throws EVENT_ID_CONFLICT for the same eventId with different content (reused nonce), keeping the first row", async () => {
    const { publisher, outbox } = setup();
    await publisher.publish(accessEvent("n-1", new Date(T0), "emp-001"));

    const reused = accessEvent("n-1", new Date(T0), "emp-002");
    await expect(publisher.publish(reused)).rejects.toThrow(DomainError);
    await expect(publisher.publish(reused)).rejects.toMatchObject({ code: "EVENT_ID_CONFLICT" });
    expect(JSON.parse((await outbox.findById("BD-G1:n-1"))!.payload).employeeId).toBe("emp-001");
  });

  it("lets an outbox failure propagate, so Gate Access keeps the gate locked", async () => {
    class UnreachableOutbox extends InMemoryOutboxStore {
      override async add(): ReturnType<IOutboxStore["add"]> {
        throw new Error("database unreachable");
      }
    }
    const publisher = new OutboxEventPublisher(new UnreachableOutbox(), new ManualClock(T0));

    await expect(publisher.publish(accessEvent())).rejects.toThrow("database unreachable");
  });
});
