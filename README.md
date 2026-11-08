# TMC QR Attendance & Access Control — Check-in Flow

Group 9 · CO3017 Software Architecture · Assignment M2, Task 2 (Code Implementation)

This repository develops the **employee check-in flow** of the TMC system designed in the M1 report. The intended architecture is:

```
Kiosk simulator → Gate Access → Identity & QR (dynamic QR) → Turnstile Adapter → Event pipeline (outbox) → Attendance
```

The domain, Gate Access, event pipeline and Attendance modules have implementations and tests. The runnable `npm run demo` exercises Attendance with synthetic domain events. The HTTP composition root is still empty, the API exposes only `/health`, and the React pages are scaffolds; the complete kiosk-to-attendance flow is not wired yet.

Out of scope in code (design-only, see the report): gate edge node / offline mode M3, mTLS, real RabbitMQ broker, HR/Payroll export.

**Tech stack:** TypeScript (one language for everything) · Node.js 22 + Express 5 (site API) · React 19 + Vite 8 (kiosk and QR page) · Vitest 5 + Supertest (tests) · npm workspaces (monorepo) · PostgreSQL 17 via Docker (optional) · GitHub Actions (CI).

---

## 1. File structure

```
tmc-qr-attendance/
├── packages/                     # Domain modules — pure TypeScript, no HTTP, no UI
│   ├── domain/                   # Entities + core interfaces shared by every module
│   ├── gate-access/              # AccessPolicyEngine, IAccessRule chain, anti-passback, GateAccessHandler
│   ├── identity-qr/              # Dynamic QR: token generator (phone mock), validator, issue/revoke
│   ├── turnstile-adapter/        # ITurnstileAdapter: simulator + vendor-API stub
│   ├── event-pipeline/           # Outbox IEventPublisher, in-memory broker, relay, retry, dead-letter queue
│   └── attendance/               # Idempotent consumer of access events, IN/OUT detection, monthly query
│       ├── src/index.ts          #   public API of the module (the only file others may import)
│       └── test/                 #   unit tests of the module
│
├── apps/                         # Runnable programs — they only wire and present the modules
│   ├── site-api/                 # Express API of the site cell (port 3000)
│   │   ├── src/composition-root.ts   # the ONLY place that creates concrete classes (DIP)
│   │   ├── src/app.ts            #   HTTP routes
│   │   ├── src/main.ts           #   starts the server
│   │   ├── src/demo.ts           #   runnable synthetic-event attendance demo
│   │   └── test/                 #   API / integration tests
│   ├── kiosk/                    # React kiosk simulator (port 5173)
│   └── employee-qr/              # React page showing the employee's dynamic QR (port 5174)
│
├── docs/
│   ├── adr/                      # ADR-09 (dynamic QR), ADR-10 (code structure), ...
│   └── diagrams/                 # draw.io sources (.drawio) + exported PNGs
│
├── .github/workflows/ci.yml      # typecheck + test + build on every push / PR
├── docker-compose.yml            # optional PostgreSQL
├── package.json                  # workspaces + root scripts
├── tsconfig.base.json            # shared TypeScript settings
├── tsconfig.json                 # typecheck for the whole repo
└── vitest.config.ts              # one test run for the whole repo
```

### Module ownership

| Module | Package | Task | Owner | Support |
|---|---|---|---|---|
| Domain layer | `@tmc/domain` | C2 | M2 | M6 |
| Gate Access | `@tmc/gate-access` | C3 | M2 | M4 |
| Identity & QR | `@tmc/identity-qr` | C4 | M4 | M5 |
| Event pipeline | `@tmc/event-pipeline` | C5 | M4 | M6 |
| Turnstile Adapter | `@tmc/turnstile-adapter` | C6 | M6 | M5 |
| Attendance | `@tmc/attendance` | C7 | M1 | M3 |
| Kiosk + QR page | `@tmc/kiosk`, `@tmc/employee-qr` | C8 | M3 | M4 |
| Wiring, tests, CI | `@tmc/site-api`, CI | C9, C10 | M6 | M5 |

### Dependency rules (ADR-01 compliance)

```
domain  ←  gate-access, identity-qr, turnstile-adapter, event-pipeline, attendance  ←  site-api
```

1. `domain` depends on nothing.
2. A module depends only on `@tmc/domain` and talks to other modules **through interfaces defined in `domain`**. Example: `gate-access` uses `ITurnstileAdapter`, never `SimulatedTurnstile`.
3. Import a module by its package name (`import { X } from "@tmc/attendance"`), never by a path into its `src/`.
4. Concrete classes are created only in `apps/site-api/src/composition-root.ts`.

---

## 2. Setup

### Prerequisites

| Tool | Version | Check |
|---|---|---|
| Node.js | 22.12 or newer (see `.nvmrc`) | `node -v` |
| npm | 10 or newer (comes with Node) | `npm -v` |
| Git | any recent | `git --version` |
| Docker Desktop | optional, only for PostgreSQL | `docker -v` |

### Install

```bash
git clone https://github.com/DucPham1512/tmc-qr-attendance.git
cd tmc-qr-attendance
npm ci                 # installs all workspaces from the lockfile
cp .env.example .env   # optional: change ports / settings
```

Check that everything works:

```bash
npm run typecheck && npm test
```

On Windows PowerShell, use `npm.cmd` in place of `npm` if the `npm.ps1` shim is blocked by execution policy. The copy command above becomes `Copy-Item .env.example .env`.

---

## 3. Run

| Command | What it does |
|---|---|
| `npm run dev` | Starts site-api (3000), kiosk (5173) and employee-qr (5174) together |
| `npm run dev:api` / `dev:kiosk` / `dev:qr` | Starts only one of them |
| `npm run demo` | Runs deterministic attendance scenarios with synthetic events in the terminal |
| `npm test` | Runs all unit and integration tests once |
| `npm run test:watch` | Re-runs tests on every save |
| `npm run typecheck` | Type-checks the whole repo |
| `npm run build` | Builds the two React apps |
| `npm run db:up` / `db:down` | Starts / stops PostgreSQL (optional) |

After `npm run dev`, open:

- Kiosk simulator: http://localhost:5173
- Employee QR page: http://localhost:5174
- API health check: http://localhost:3000/health

The React apps forward `/api/*` and `/health` to the API, so no CORS setup is needed during development.

### Attendance API and demo

Import `AttendanceService` from `@tmc/attendance`. Construct it with an injected `IClock` in the composition root. It implements the existing domain ports without changing them:

| Domain port | Public method | Behavior |
|---|---|---|
| `IAttendanceRecorder` | `record(accessEvent)` | GRANTED creates one CONFIRMED record per `eventId`; repeats return DUPLICATE; DENIED returns IGNORED. |
| `IAttendanceRecorder` | `resolvePassage(passageEvent)` | PASSED keeps CONFIRMED; NOT_PASSED / UNLOCK_FAILED set UNFULFILLED. Missing access throws `DomainError("UNKNOWN_EVENT")` for retry. |
| `IAccessEventHandler` | `handle(domainEvent)` | Routes ACCESS/PASSAGE; resolves to acknowledge, throws to request broker retry. |
| `IAttendanceQuery` | `getMonthly({ year, month }, employeeId?)` | Returns both statuses by access occurrence time, sorted by time then event ID, with an optional exact employee filter. |

Access IDs come from `makeEventId(gateId, scanNonce)` upstream: the same gate and nonce deduplicate, while different gates or nonces remain distinct. Lane direction is carried in `AccessEvent.direction` (ENTRY → IN, EXIT → OUT); Attendance preserves it. For BIDIRECTIONAL (`null`), the first known scan is IN and subsequent scans alternate based on the employee's preceding CONFIRMED direction, across gates and months. Late events and failed passage outcomes reproject inferred directions in occurrence order; equal timestamps use event ID order. Explicit lane directions are preserved.

Monthly bounds use `monthBoundsUtc` and factory local time (UTC+7), with an inclusive start and exclusive end. November 2026 is `[2026-10-31T17:00:00.000Z, 2026-11-30T17:00:00.000Z)`. `recordedAt` is the injected clock's processing time and does not determine payroll month.

Run `npm run demo`; follow [the attendance demo guide](docs/attendance-demo.md) for exact commands, expected output and verification. It covers concurrent duplicates, distinct gates/nonces, IN/OUT, denied access, passage retry, all passage statuses and month boundaries. QR validation, real broker delivery, HTTP routes, physical turnstiles and UI outcomes are outside this demo.

**In-memory limits:** records, employee history and passage deduplication belong to one service instance and disappear on restart. Concurrent calls are safe within that instance; separate processes do not share state. The caller must retry out-of-order passage events. The first successful delivery of an ID wins; conflicting content is rejected by the upstream event publisher, not compared by Attendance. No passage timeout is scheduled here: a grant remains CONFIRMED until a passage outcome arrives. A durable deployment needs shared transactional storage and unique event constraints; enabling the optional PostgreSQL container does not provide that wiring.

---

## 4. Working on the code

### Add code to a module

1. Write the code in `packages/<module>/src/`.
2. Export what other modules need from `packages/<module>/src/index.ts`.
3. Add tests as `packages/<module>/test/<name>.test.ts`.
4. If another module needs your module, add it to that module's `package.json` under `dependencies` (`"@tmc/<module>": "*"`) and run `npm install`.

### Add a dependency

```bash
npm install <package> -w @tmc/<module>     # e.g. npm install zod -w @tmc/site-api
npm install -D <package>                    # dev tool for the whole repo
```

### Branches and pull requests

- Never push to `main`. Create a branch per task: `feat/C3-gate-access`, `fix/C7-duplicate-event`, `docs/A3-dynamic-qr`.
- Open a pull request into `main`. CI (typecheck + test + build) must pass and one teammate must approve before merging.
- Merge order: **C2 (domain) first**, because every other module builds on its interfaces.
- After merging, ping the team (dependencies may change).
- If AI helped write a part, note it in the PR description.

### Diagrams

Save the `.drawio` source in `docs/diagrams/` next to its exported PNG, so anyone can edit it later.

---

## 5. Troubleshooting

| Problem | Fix |
|---|---|
| `Cannot find module '@tmc/...'` | Run `npm install` at the repo root (not inside a package). |
| `Port 3000/5173/5174 is already in use` | Stop the other process, or change the port in `.env` / `vite.config.ts`. |
| Kiosk shows "site-api: unreachable" | Start the API (`npm run dev:api`) or use `npm run dev`. |
| Node version error | Install Node 22 (`nvm install 22 && nvm use`). |
