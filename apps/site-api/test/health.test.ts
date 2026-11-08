import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { buildContainer } from "../src/composition-root.ts";

describe("site-api", () => {
  it("GET /health returns ok with the wiring in use", async () => {
    const res = await request(createApp(await buildContainer())).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", service: "site-api", turnstile: "simulator", demoMode: true });
  });

  it("GET /api/time returns the server time for phone clock correction", async () => {
    const res = await request(createApp(await buildContainer())).get("/api/time").expect(200);
    expect(Math.abs(Date.parse(res.body.now) - Date.now())).toBeLessThan(5_000);
  });
});
