# TMC QR Attendance & Access Control — Check-in Flow

Group 9 · CO3017 Software Architecture · Assignment M2, Task 2 (Code Implementation)

This repository implements one end-to-end **employee check-in flow** of the TMC system designed in the M1 report:

```
Kiosk simulator → Gate Access → Identity & QR (dynamic QR) → Turnstile Adapter → Event pipeline (outbox) → Attendance
```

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
│   │   ├── src/demo.ts           #   one-command check-in demo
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
| `npm run demo` | Runs the check-in demo scenarios in the terminal |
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

### Trying the flow in the browser (task C8)

**Employee QR page (5174)** plays the employee's phone. Enter `E001`–`E004` to enrol: the site-api creates a key pair, keeps only the public key and hands the secret key to the page, which stores it in `localStorage` (the phone's key store). From then on the page signs a new QR token **in the browser** every 30 s (valid 60 s) with `DynamicQrGenerator`, using a clock synced to `GET /api/time` (`OffsetClock`). It also checks the credential status, so a revoked phone shows "Thẻ đã bị thu hồi" instead of a QR. Enrolling again revokes the previous credential (one valid phone per employee).

**Kiosk simulator (5173)** has the gate screen on the left and the hardware around it on the right:

| Panel | What it simulates |
|---|---|
| Cổng | Pick the lane; switch its turnstile to normal / jammed / unreachable (`/api/demo/gates/:id/fault`) |
| Đầu đọc QR | A USB reader acting as a keyboard: paste a `TMC1.…` payload (button "Sao chép mã" on the QR page) and press Enter. "Bật camera" reads the QR from the webcam instead (jsQR): the camera image replaces the viewfinder icon on the gate screen; hold the phone showing the QR page up to it. The same code is sent once per 5 s, and the panel shows the camera resolution and when a code was last read. The E001–E004 buttons take a fresh QR from the server-side demo phones. "Gửi lại cùng lần quét" resends the same `scanNonce` (idempotent retry), "Quét lại mã cũ" reuses the token with a new nonce (`QR_REPLAYED`), "Mã lạ" sends garbage (`MALFORMED_QR`) |
| Cảm biến lối đi | The passage sensor. By default it reports PASSED 1.5 s after the gate opens; untick it and wait 10 s to see the server's NOT_PASSED timer make the record UNFULFILLED |
| Bottom tabs | Security alerts, this month's attendance records, outbox / queue counters (polled every 2 s) |

The kiosk screen shows the client-measured round trip; it turns red above 2 s (NFR-1). Both pages need `localhost` or https: browsers only expose Web Crypto there, and the token signature needs it.

### Demo scenarios (`npm run demo`)

1. Normal check-in → green, response time ≤ 2 s, one CONFIRMED IN record
2. Replayed QR (same token used twice) → red `QR_REPLAYED`, critical alert
3. Revoked QR → red `CREDENTIAL_REVOKED`, critical alert
4. Duplicate access event delivered twice → only one attendance record
5. Kiosk retry with the same scan nonce → same green answer, the turnstile opens once
6. Jammed turnstile → granted but red, record UNFULFILLED, alert
7. Broker connection lost → the gate still opens; the event waits in the outbox and arrives after reconnection (no loss)
8. Nobody walks through within 10 s → record UNFULFILLED (UC-01 Exc-2)

The demo exits with code 1 if a check fails; CI runs it as a smoke test. HTTP routes and wiring: [docs/site-api.md](docs/site-api.md).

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
- Open a pull request into `main`. CI (typecheck + test + demo + build) must pass and one teammate must approve before merging.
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
