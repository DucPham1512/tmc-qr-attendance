// Shared setup for the site-api tests: the real container (all modules wired), a manual clock and manual timers.
import request from "supertest";
import { ManualClock } from "@tmc/domain";
import { createApp } from "../src/app.ts";
import { ManualScheduler } from "../src/check-in-service.ts";
import { buildContainer, type ContainerOptions } from "../src/composition-root.ts";

export const T0 = "2026-11-06T01:00:00.000Z"; // 08:00 in Vietnam
export const PERIOD = "2026-11";

export async function setup(options: ContainerOptions = {}) {
  const clock = new ManualClock(T0);
  const scheduler = new ManualScheduler();
  const container = await buildContainer({ clock, scheduler, ...options });
  const app = createApp(container);
  let nonce = 0;

  /** A fresh dynamic QR from the employee's demo phone. */
  async function qr(employeeId: string): Promise<string> {
    const res = await request(app).post(`/api/demo/employees/${employeeId}/qr`).expect(200);
    return res.body.payload as string;
  }

  async function scan(qrPayload: string, gateId: string, scanNonce = `n${++nonce}`) {
    return request(app).post("/api/scans").send({ qrPayload, gateId, scanNonce });
  }

  async function passage(eventId: string, status: "PASSED" | "NOT_PASSED") {
    return request(app).post(`/api/scans/${encodeURIComponent(eventId)}/passage`).send({ status });
  }

  async function attendance(employeeId?: string) {
    const res = await request(app)
      .get("/api/attendance")
      .query({ period: PERIOD, ...(employeeId ? { employeeId } : {}) })
      .expect(200);
    return res.body as { records: Array<Record<string, unknown>>; days: Array<Record<string, unknown>> };
  }

  /** Moves events through outbox -> broker -> consumers (the running server does this with pollers). */
  const flush = () => container.pipeline.flush();

  return { clock, scheduler, container, app, qr, scan, passage, attendance, flush };
}

/** Lets promise callbacks started by a timer finish. */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
