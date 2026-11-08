import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { DomainError, PassageStatus, formatYearMonth, parseYearMonth, type Credential } from "@tmc/domain";
import { summarizeDays } from "@tmc/attendance";
import { SimulatedFault } from "@tmc/turnstile-adapter";
import type { AppContainer } from "./composition-root.ts";
import { QUEUES } from "./composition-root.ts";

// HTTP layer only: parse the request, call a service from the container, map the result to a response.
// Business refusals come back as values (a DENIED decision is 200, the kiosk shows red).
// Errors: 400 bad input, 404 unknown, 409 state conflict, 503 infrastructure failure (the gate stays locked).
// No authentication: RBAC is designed in the report but out of scope in code.

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const DOMAIN_ERROR_STATUS: Record<string, number> = {
  INVALID_ARGUMENT: 400,
  INVALID_PERIOD: 400,
  UNKNOWN_EVENT: 404,
  NOT_GRANTED: 409,
};

export function createApp(container: AppContainer) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "16kb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "site-api", turnstile: container.config.turnstile.mode, demoMode: container.config.demoMode });
  });

  /** Server time, so the employee QR page can correct the phone clock (OffsetClock, ADR-09). */
  app.get("/api/time", (_req, res) => {
    res.json({ now: container.clock.now().toISOString() });
  });

  // ---------- Gates (FR-2, UC-14) ----------

  app.get("/api/gates", async (_req, res) => {
    const gates = await container.gates.findAll();
    const withHealth = await Promise.all(gates.map(async (gate) => ({ ...gate, turnstile: await container.turnstile.getHeartbeat(gate.id) })));
    res.json({ gates: withHealth });
  });

  // ---------- Check-in (UC-01) ----------

  app.post("/api/scans", async (req, res) => {
    const body = objectBody(req);
    const scan = {
      qrPayload: requiredString(body, "qrPayload", 2_048),
      gateId: requiredString(body, "gateId", 64),
      scanNonce: requiredString(body, "scanNonce", 128),
    };
    try {
      res.json(await container.checkIn.scan(scan));
    } catch (error) {
      if (error instanceof DomainError || error instanceof HttpError) throw error;
      throw new HttpError(503, "UNAVAILABLE", "the scan could not be processed, the gate stays locked: try again");
    }
  });

  /** Passage sensor of the turnstile after an opened gate (FR-7.3). */
  app.post("/api/scans/:eventId/passage", async (req, res) => {
    const status = requiredString(objectBody(req), "status", 16);
    if (status !== PassageStatus.PASSED && status !== PassageStatus.NOT_PASSED) {
      throw new HttpError(400, "INVALID_ARGUMENT", `status must be ${PassageStatus.PASSED} or ${PassageStatus.NOT_PASSED}`);
    }
    res.json(await container.checkIn.reportPassage(param(req, "eventId"), status));
  });

  // ---------- Credentials (UC-05, UC-06) ----------

  /** Enrols a new phone. The secret key is returned once, for provisioning the phone, and never stored here. */
  app.post("/api/employees/:employeeId/credentials", async (req, res) => {
    const employeeId = param(req, "employeeId");
    const issued = await container.issuer.issue(employeeId);
    if (!issued.ok) {
      throw issued.error.code === "EMPLOYEE_NOT_FOUND"
        ? new HttpError(404, issued.error.code, `employee ${employeeId} not found`)
        : new HttpError(409, issued.error.code, `employee ${employeeId} is not active`);
    }
    const { credential, secretKey } = issued.value;
    container.phones?.remember({ credentialId: credential.id, employeeId, secretKey });
    res.status(201).json({ credential: publicCredential(credential), secretKey });
  });

  app.get("/api/employees/:employeeId/credentials", async (req, res) => {
    const list = await container.credentials.findByEmployee(param(req, "employeeId"));
    res.json({ credentials: list.map(publicCredential) });
  });

  app.post("/api/credentials/:credentialId/revoke", async (req, res) => {
    const body = req.body === undefined ? {} : objectBody(req);
    const reason = body["reason"] === undefined ? "revoked by administrator" : requiredString(body, "reason", 200);
    const revoked = await container.issuer.revoke(param(req, "credentialId"), reason);
    if (!revoked.ok) {
      throw revoked.error.code === "CREDENTIAL_NOT_FOUND"
        ? new HttpError(404, revoked.error.code, `credential ${revoked.error.credentialId} not found`)
        : new HttpError(409, revoked.error.code, `credential ${revoked.error.credentialId} cannot be revoked`);
    }
    res.json({ credential: publicCredential(revoked.value) });
  });

  // ---------- Attendance (FR-3, FR-4) ----------

  app.get("/api/attendance", async (req, res) => {
    const period = parseYearMonth(typeof req.query["period"] === "string" ? req.query["period"] : "");
    const employeeId = typeof req.query["employeeId"] === "string" && req.query["employeeId"] !== "" ? req.query["employeeId"] : undefined;
    const records = await container.attendance.getMonthly(period, employeeId);
    res.json({ period: formatYearMonth(period), records, days: summarizeDays(records) });
  });

  // ---------- Monitoring ----------

  app.get("/api/alerts", (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query["limit"] ?? 50) || 50));
    res.json({ alerts: container.alerts.recent(limit) });
  });

  /** "No loss of attendance records" made visible: outbox rows, queued and dead-lettered messages. */
  app.get("/api/pipeline", async (_req, res) => {
    const { pipeline } = container;
    res.json({
      outbox: await pipeline.outbox.countByStatus(),
      queues: Object.fromEntries(
        Object.values(QUEUES).map((q) => [q, { pending: pipeline.broker.pending(q), deadLetters: pipeline.broker.deadLetters(q).length }]),
      ),
      pendingPassages: container.checkIn.pendingPassages,
    });
  });

  // ---------- Demo only ----------

  if (container.config.demoMode) {
    /** The employee's phone (simulated in the server) shows a fresh dynamic QR. */
    app.post("/api/demo/employees/:employeeId/qr", async (req, res) => {
      const qr = await container.phones?.generate(param(req, "employeeId"));
      if (!qr) throw new HttpError(404, "NO_PHONE", `employee ${param(req, "employeeId")} has no enrolled demo phone`);
      res.json({ payload: qr.payload, tokenId: qr.claims.tokenId, expiresAt: qr.claims.expiresAt });
    });

    /** Plays a turnstile fault on the simulator: NONE, JAMMED or UNREACHABLE. */
    app.post("/api/demo/gates/:gateId/fault", async (req, res) => {
      const fault = requiredString(objectBody(req), "fault", 16);
      if (!container.simulator) throw new HttpError(409, "NOT_SIMULATOR", "the turnstile is not the simulator");
      if (!Object.values<string>(SimulatedFault).includes(fault)) {
        throw new HttpError(400, "INVALID_ARGUMENT", `fault must be one of ${Object.values(SimulatedFault).join(", ")}`);
      }
      container.simulator.setFault(param(req, "gateId"), fault as SimulatedFault);
      res.json({ gateId: param(req, "gateId"), fault });
    });
  }

  app.use((_req, _res, next) => next(new HttpError(404, "NOT_FOUND", "no such route")));
  app.use(errorHandler);
  return app;
}

function errorHandler(error: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.code, message: error.message });
  } else if (error instanceof DomainError) {
    res.status(DOMAIN_ERROR_STATUS[error.code] ?? 409).json({ error: error.code, message: error.message });
  } else if (isBodyParserError(error)) {
    res.status(400).json({ error: "INVALID_JSON", message: "request body is not valid JSON" });
  } else {
    console.error("[site-api] unexpected error:", error);
    res.status(500).json({ error: "INTERNAL", message: "unexpected error" });
  }
}

function isBodyParserError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { type?: unknown }).type === "entity.parse.failed";
}

function objectBody(req: Request): Record<string, unknown> {
  const body: unknown = req.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "INVALID_ARGUMENT", "request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function requiredString(body: Record<string, unknown>, field: string, maxLength: number): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim() === "") throw new HttpError(400, "INVALID_ARGUMENT", `${field} must be a non-empty string`);
  if (value.length > maxLength) throw new HttpError(400, "INVALID_ARGUMENT", `${field} is longer than ${maxLength} characters`);
  return value;
}

function param(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== "string" || value === "") throw new HttpError(400, "INVALID_ARGUMENT", `missing ${name}`);
  return value;
}

/** A credential without its public key (not secret, but the clients have no use for it). */
function publicCredential(c: Credential) {
  const { publicKey: _omitted, ...rest } = c;
  return rest;
}
