# Site API, wiring and tests (`@tmc/site-api`, tasks C9 and C10)

The site API is the HTTP entry point of the site cell. It holds no business rules: it parses requests, calls the services built by the composition root, and maps the results to HTTP.

| File | Role |
|---|---|
| `composition-root.ts` | The **only** place that creates concrete classes (DIP). It picks the simulator or the vendor turnstile adapter, and in-memory stores. |
| `config.ts` | Reads the environment (`.env.example`) once and refuses bad values at startup. |
| `check-in-service.ts` | Check-in use case: `GateAccessHandler` plus the 10-second passage timer (UC-01 Exc-2). |
| `alerting.ts` | Consumer of the `alerts` queue: anomalies become `SecurityAlert`s sent to every `IAlertChannel` (FR-7.2). |
| `demo-phones.ts` | **Demo only.** Employees' phones simulated in the server, so the kiosk can be tried without a phone. |
| `app.ts` | HTTP routes. |
| `demo.ts` | `npm run demo`: the check-in scenarios in the terminal. |

## Wiring

```
kiosk --POST /api/scans--> CheckInService --> GateAccessHandler
   GateAccessHandler --> AccessPolicyEngine --> DynamicQrValidator + [Revocation, EmployeeStatus, Replay, AntiPassback]
   GateAccessHandler --> OutboxEventPublisher (event first, P4) --> ITurnstileAdapter.unlock
OutboxRelay --> InMemoryBroker --"attendance"--> AttendanceEventHandler --> AttendanceRecorder
                               --"alerts"-----> SecurityAlertHandler --> InMemoryAlertChannel (+ console)
```

To change an implementation (PostgreSQL stores, the vendor turnstile, a real broker), edit only `composition-root.ts`. The modules depend only on interfaces from `@tmc/domain`.

## Passage timer (UC-01 Exc-2, FR-7.3)

After a scan opens the gate, `CheckInService` starts a 10-second timer (`Policy.PASSAGE_TIMEOUT_MS`):

- The turnstile's passage sensor calls `POST /api/scans/:eventId/passage`. `PASSED` cancels the timer.
- If nothing is reported in time, the timer reports `NOT_PASSED`. Attendance marks the record `UNFULFILLED`, and security gets an `UNFULFILLED_PASSAGE` warning.
- A retried scan does not start a second timer. A late report is harmless, because `reportPassage` is idempotent.

## HTTP API

| Method and path | Purpose | Answers |
|---|---|---|
| `GET /health` | Liveness, turnstile mode, demo mode | 200 |
| `GET /api/time` | Server time, so the QR page can correct the phone clock (ADR-09) | 200 |
| `GET /api/gates` | Gates with their turnstile heartbeat (UC-14) | 200 |
| `POST /api/scans` `{qrPayload, gateId, scanNonce}` | One scan. Returns `{opened, decision, unlock, retried, elapsedMs}`. The kiosk shows green when `opened` is `true`. | 200 (also for DENIED), 400, 503 |
| `POST /api/scans/:eventId/passage` `{status: PASSED \| NOT_PASSED}` | Passage sensor report | 200, 400, 404, 409 |
| `POST /api/employees/:id/credentials` | Enrols a new phone. The secret key is returned once. | 201, 404, 409 |
| `GET /api/employees/:id/credentials` | Credentials, without keys | 200 |
| `POST /api/credentials/:id/revoke` `{reason?}` | Revokes a credential (UC-06) | 200, 404, 409 |
| `GET /api/attendance?period=YYYY-MM&employeeId=` | Records of the month in factory time, plus a per-day summary | 200, 400 |
| `GET /api/alerts` | Latest security alerts (stand-in for the guard console) | 200 |
| `GET /api/pipeline` | Outbox rows by status, queued and dead-lettered messages, pending passage timers | 200 |
| `POST /api/demo/employees/:id/qr` | *Demo:* a fresh dynamic QR from that employee's simulated phone | 200, 404 |
| `POST /api/demo/gates/:id/fault` `{fault: NONE \| JAMMED \| UNREACHABLE}` | *Demo:* plays a turnstile fault | 200, 400 |

A refused scan is a business result, so it comes back as **200** with a DENIED decision. **503** means an infrastructure failure, such as the outbox being unable to store the event. In that case the gate stays locked and the kiosk should retry with the same `scanNonce`.

There is no authentication. RBAC is designed in the report but is out of scope in code. The credential and demo routes must not be exposed outside the demo.

## Try it by hand

```bash
npm run dev:api
QR=$(curl -s -X POST localhost:3000/api/demo/employees/E001/qr | node -pe 'JSON.parse(require("fs").readFileSync(0)).payload')
curl -s -X POST localhost:3000/api/scans -H 'content-type: application/json' \
  -d "{\"qrPayload\":\"$QR\",\"gateId\":\"BD-G1\",\"scanNonce\":\"$(node -pe 'crypto.randomUUID()')\"}"
curl -s "localhost:3000/api/attendance?period=$(date +%Y-%m)"
```

## Tests (C10)

| Where | What |
|---|---|
| `packages/*/test` | Unit tests of each module, with doubles for the ports |
| `apps/site-api/test/check-in-flow.test.ts` | End to end over HTTP with every real module: normal check-in, replayed QR, revoked QR, duplicate event, kiosk retry, anti-passback, bidirectional lane, passage timeout, jammed turnstile, broker outage, enrolment |
| `apps/site-api/test/api-errors.test.ts` | Input validation and error mapping (400, 404, 409, 503), and demo mode off |
| `apps/site-api/test/wiring.test.ts` | Configuration, adapter selection, and the passage timer |
| `test/architecture.test.ts` | ADR-01 rules: domain imports nothing; a module imports only `@tmc/domain`; no deep imports into another package; module classes are created only in the composition root |

CI (`.github/workflows/ci.yml`) runs typecheck, all tests, `npm run demo` (it exits with code 1 if a scenario check fails), and the React build.
