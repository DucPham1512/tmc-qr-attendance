import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { buildContainer } from "../src/composition-root.ts";

describe("site-api", () => {
  it("GET /health returns ok", async () => {
    const res = await request(createApp(buildContainer())).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });
});
