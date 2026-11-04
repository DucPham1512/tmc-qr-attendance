import cors from "cors";
import express from "express";
import type { AppContainer } from "./composition-root.ts";

// HTTP layer only: parse request, call a service from the container, map the result to a response.
export function createApp(_container: AppContainer) {
  const app = express();
  app.use(cors());
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "site-api" });
  });

  // TODO (C9): POST /api/scans  { qrPayload, gateId, scanNonce } -> AccessDecision
  // TODO (C4): POST /api/credentials/:employeeId/revoke

  return app;
}
