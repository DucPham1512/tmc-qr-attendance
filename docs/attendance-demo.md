# Attendance demo guide

This terminal demo exercises the public `AttendanceService` through the existing domain contracts. All access and passage events are synthetic. It does not validate QR tokens, unlock a device, use the event broker, start an HTTP server or drive the React apps. The HTTP application's `buildContainer()` remains empty; only `buildAttendanceDemo()` constructs this demo's attendance service and clock.

## Run from the repository root

Requirements: Node.js 22.12 or newer and npm 10 or newer. No environment file, Docker, database or other running service is needed. Install from the committed lockfile:

```bash
node --version
npm --version
npm ci
npm run demo
```

Windows PowerShell (uses `npm.cmd` to avoid a blocked `npm.ps1` shim):

```powershell
node --version
npm.cmd --version
npm.cmd ci
npm.cmd run demo
```

The root script runs `npm run demo -w @tmc/site-api`, whose script is `tsx src/demo.ts`. You can also run that workspace command directly from the repository root. Every run uses a fresh `AttendanceService` with a `ManualClock` fixed at `2026-12-01T00:00:00.000Z`. All rows therefore have a December processing time while the query uses their November access occurrence times. Assertions cause a nonzero exit if a demonstrated invariant fails.

## Expected output

After npm's script banners, the application prints exactly:

```text
TMC attendance demo (synthetic events; in-memory only)
Concurrent same gate + nonce: RECORDED, DUPLICATE
Same nonce at another gate + new nonce at same gate: 3 distinct records
Bidirectional employee: IN, OUT
Denied access: IGNORED
Passage before access: UNKNOWN_EVENT (retry required)
Passage after access: UNFULFILLED
Repeated passage: DUPLICATE
PASSED: CONFIRMED; NOT_PASSED / UNLOCK_FAILED: UNFULFILLED
November UTC+7: [2026-10-31T17:00:00.000Z, 2026-11-30T17:00:00.000Z)
Monthly records: 6; emp-001: 4
BD-ENTRY:entry-1 | emp-001 | IN | CONFIRMED | 2026-10-31T17:00:00.000Z
BD-EXIT:entry-1 | emp-001 | OUT | CONFIRMED | 2026-11-05T09:00:00.000Z
BD-ENTRY:entry-2 | emp-001 | IN | UNFULFILLED | 2026-11-06T01:00:00.000Z
BD-BI:bi-1 | emp-002 | IN | CONFIRMED | 2026-11-07T01:00:00.000Z
BD-BI:bi-2 | emp-002 | OUT | CONFIRMED | 2026-11-07T09:00:00.000Z
BD-ENTRY:late-1 | emp-001 | IN | UNFULFILLED | 2026-11-30T16:59:59.999Z
Demo assertions passed. Restarting loses all records and deduplication state.
```

## What to inspect

1. Two concurrent copies of the same `makeEventId("BD-ENTRY", "entry-1")` create one record. The same nonce at `BD-EXIT`, and a new nonce at `BD-ENTRY`, create separate records.
2. Fixed lane directions are supplied by the access decision. An exit can be OUT even without previous attendance. BIDIRECTIONAL events supply `null`; Attendance infers IN then OUT independently for each employee using CONFIRMED history across gates and months. It reprojects that history when older access events or failed passage outcomes arrive late. Equal occurrence times are ordered by event ID; there is no sensor evidence to distinguish their physical order.
3. A denied event returns IGNORED and creates no attendance row. Both known and unidentified denied employees are covered by tests.
4. `handle(passage)` throws `DomainError("UNKNOWN_EVENT")` before its access record exists. The demo catches this, records the access and retries the same passage; only the successful application consumes the passage ID. A real broker uses this rejection to schedule a retry, eventually dead-lettering unresolved events according to its policy. The demo performs that retry directly.
5. PASSED keeps CONFIRMED. NOT_PASSED and UNLOCK_FAILED mark the existing row UNFULFILLED without adding a second row or changing the access timestamps. Replayed access and passage events do not reset that status. UNFULFILLED rows remain visible in monthly reporting, but do not advance the direction used for later inferred scans.
6. `getMonthly({ year: 2026, month: 11 })` returns six rows in occurrence order. Filtering by `"emp-001"` returns four. The exact start instant is included and the last millisecond is included. Synthetic scans one millisecond before the start and exactly at the end are excluded. Bounds come from `monthBoundsUtc` with the factory's default UTC+7 offset, independent of the machine timezone.

## Verification commands

From the repository root:

```bash
npm run typecheck
npm test -- packages/attendance/test/attendance-service.test.ts
npm test
npm run build
npm run demo
```

Windows PowerShell:

```powershell
npm.cmd run typecheck
npm.cmd test -- packages/attendance/test/attendance-service.test.ts
npm.cmd test
npm.cmd run build
npm.cmd run demo
```

The attendance tests cover the split ports, sequential and concurrent duplicates, distinct gates/nonces, lane-derived and inferred directions, denial, late access order, passage-before-access retry, passage statuses and duplicates, Date snapshot isolation, UTC+7 boundary and employee filtering, year rollover, leap February and invalid months. The root build checks the two React applications; packages expose TypeScript sources and are checked by `typecheck` and tests, with no separate attendance compilation script. Passing these commands does not establish end-to-end HTTP/UI integration.

## Lifetime and durability limits

All records, inferred history and processed passage IDs are held in memory in one service instance. A new instance or process restart starts empty, so it can accept an old event again. Rerunning the demo prints the same six rows because it recreates its own inputs and state; it does not recover a stored projection. Within one instance the uniqueness check, insert and direction update have no asynchronous suspension, so concurrent JavaScript calls cannot double-insert. Different instances or processes have no shared uniqueness or concurrency protection.

The first successfully applied delivery of an event ID wins. Attendance assumes upstream domain events are valid and uses the ID for deduplication; the event publisher owns conflicting-content detection. Access IDs are supplied by `makeEventId(gateId, scanNonce)` and passage IDs by `makePassageEventId(accessEventId)`. Grants are CONFIRMED immediately per `IAttendanceRecorder`; no timeout or sensor is simulated, and a missing passage outcome remains CONFIRMED. Initial inferred direction assumes no known presence (first scan IN), with no daily reset. History is recomputed in memory and has no retention, persistence or large-dataset optimization.

A production adapter would need durable records, processed passage IDs and atomic transactional uniqueness shared across consumers, plus passage sensors/timeouts and recovery/retry wiring. The optional PostgreSQL container and existing broker module are not connected to this demo or the HTTP application.

See [the README](../README.md#attendance-api-and-demo) for the public API and project setup.
