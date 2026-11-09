# Turnstile Adapter (`@tmc/turnstile-adapter`, task C6)

The Turnstile Adapter sends unlock commands to the turnstile controller and reads its health (FR-2.4, UC-14). It depends only on `@tmc/domain`. Gate Access uses it only through `ITurnstileAdapter`.

| Class | Role |
|---|---|
| `SimulatedTurnstile` | No hardware. Used by tests, the demo and the kiosk simulator. It can play a jammed barrier, an unreachable controller, or a slow one. |
| `VendorTurnstileAdapter` | Site cell → turnstile control system HTTP API (path C2). It is a stub: the protocol is assumed (see below). |

The M1 report also names a third implementation, `LocalRelayAdapter` (edge node, mode M3, path C3). It is out of scope in code.

## The contract (LSP, `ports.ts`)

Both classes pass the same test suite (`test/contract.test.ts`):

| Rule | How it is met |
|---|---|
| Idempotent per `commandId` | `CommandLedger` remembers confirmed unlocks and answers a repeat from memory. Two copies of the same command at the same time share one call. The vendor adapter also sends `Idempotency-Key: <commandId>`. |
| Answer within 300 ms, otherwise `TIMEOUT` | `withDeadline` uses a real timer, aborts the request, and still answers if the HTTP client ignores the abort. |
| Never `UNLOCKED` without confirmation | The vendor answer must be 2xx **and** `{ commandId: <this command>, result: "EXECUTED" }`. Anything else is `FAILED`. |
| Device problems are results, not exceptions | HTTP errors, refused connections, unknown gates and gate lookup failures all come back as `FAILED` or `TIMEOUT`. Only programming errors throw (`DomainError("INVALID_ARGUMENT")` for an empty ID). |

`FAILED` and `TIMEOUT` are **not** remembered, so a retry of the same command reaches the controller again. A command ID already used for another gate is refused with `FAILED`. This cannot happen in normal use, because command IDs are access event IDs (`<gateId>:<scanNonce>`).

**TIMEOUT means "unknown", not "did not open".** The controller may have opened the gate after the adapter stopped waiting. Gate Access then publishes `UNLOCK_FAILED`, and the passage sensor reconciles the two (FR-7.3). If the same command is sent again, the vendor's idempotency key makes sure the gate does not open twice. The test `retry after a timeout` covers this.

## Wiring (composition root)

```ts
// Demo / tests
const turnstile = new SimulatedTurnstile(clock, { gates: ["BD-G1", "BD-G2"] });

// Site cell with the real controller
const turnstile = new VendorTurnstileAdapter({
  baseUrl: process.env.TURNSTILE_API_URL!,  // controller on the OT VLAN
  apiKey: process.env.TURNSTILE_API_KEY!,
  gates,                                     // IGateRepository: Gate.turnstileId is the device ID (FR-2.2)
  clock,
});

const gateAccess = new GateAccessHandler(policy, publisher, turnstile, clock, { observers: [antiPassback] });
```

## SimulatedTurnstile

| Option / method | Meaning |
|---|---|
| `gates` | Gates that have a controller. If omitted, every gate ID is accepted. Unknown gate → `FAILED`, heartbeat `OFFLINE`. |
| `latencyMs`, `setLatency(ms)` | Controller response time (real timer, default 0). If it is at least the budget, the result is `TIMEOUT` and the gate does not open. |
| `timeoutMs` | Time budget, default `Policy.TURNSTILE_COMMAND_TIMEOUT_MS` (300 ms). |
| `setFault(gateId, fault)` | `JAMMED` → unlock `FAILED`, heartbeat `DEGRADED`. `UNREACHABLE` → unlock `TIMEOUT` after the budget, heartbeat `OFFLINE`. `NONE` clears the fault. |
| `opens(gateId?)` | Physical openings for one gate, or for all gates. A repeated command is not counted. |
| `commands` | Every unlock request received, repeats included. |

## VendorTurnstileAdapter: assumed vendor protocol

The real API of the existing turnstile system is not available. When it is, only `vendor-turnstile-adapter.ts` changes.

```
POST {baseUrl}/v1/devices/{deviceId}/commands
  Authorization: Bearer <apiKey>
  Idempotency-Key: <commandId>
  { "command": "UNLOCK", "commandId": "<commandId>" }
→ 200 { "commandId": "...", "result": "EXECUTED" }                 (also for a repeated command)
→ 200 { "commandId": "...", "result": "REJECTED", "reason": "..." }

GET {baseUrl}/v1/devices/{deviceId}/status
→ 200 { "deviceId": "...", "online": true, "faults": ["..."] }
```

| Vendor answer | `unlock` | `getHeartbeat` |
|---|---|---|
| `EXECUTED` for this command | `UNLOCKED` | — |
| `REJECTED`, 2xx without confirmation, non-JSON body | `FAILED` | — |
| `online: true`, no faults | — | `ONLINE` |
| `online: true` with faults | — | `DEGRADED` (faults in `detail`) |
| `online: false` | — | `OFFLINE` |
| HTTP error / connection refused | `FAILED` | `OFFLINE` |
| No answer within the budget | `TIMEOUT` | `OFFLINE` |

## Tests

`packages/turnstile-adapter/test/`:
- `contract.test.ts` runs the same `ITurnstileAdapter` checks on both implementations;
- `simulated-turnstile.test.ts` covers faults, latency, the default 300 ms budget and counting;
- `vendor-turnstile-adapter.test.ts` runs against `FakeVendorApi` (`helpers.ts`), an in-memory controller that de-duplicates on the idempotency key. It covers the request format, confirmation checks, HTTP and network errors, a client that ignores abort, and a retry after a timeout.
