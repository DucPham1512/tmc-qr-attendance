# Gate Access (`@tmc/gate-access`, task C3)

Gate Access decides each scan at the site cell, records the decision and unlocks the turnstile. It depends only on `@tmc/domain`.

| Class | Role |
|---|---|
| `AccessPolicyEngine` | Decides one scan. SRP: decides only. OCP: every check is an `IAccessRule`. |
| `GateAccessHandler` | Runs decide → publish event → unlock for one scan, and answers retries. |
| `AntiPassbackRule` | `IAccessRule` and `IPassageObserver`: no second entry without an exit; flags rapid successive scans. |
| `InMemoryPresenceStore` | Anti-passback state (last passage per employee) for the demo and tests. |
| `InMemoryGateRepository` | Gate stations for the demo and tests. |

Business refusals come back as a DENIED decision. Infrastructure failures (store down, a rule that throws) are thrown, so the gate stays locked (fail-secure, P2).

## Wiring (composition root)

```ts
const antiPassback = new AntiPassbackRule(new InMemoryPresenceStore());
const policy = new AccessPolicyEngine({
  validator,                 // ICredentialValidator (@tmc/identity-qr)
  credentials,               // ICredentialStore: site read model or edge signed cache
  gates,                     // IGateRepository
  rules: [new RevocationRule(), new EmployeeStatusRule(employees), new ReplayRule(cache), antiPassback],
});
const gateAccess = new GateAccessHandler(policy, publisher, turnstile, clock, { observers: [antiPassback] });
```

Rules run in the order given. Put `ReplayRule` before `AntiPassbackRule`: the replay rule uses up the token, so the same QR can't be tried again even if a later rule denies it.

## AccessPolicyEngine.decide(scan, at)

The checks run in this order, so the cheap ones that need no token come first:

1. **Gate.** Unknown gate → `UNKNOWN_GATE`. Gate not `ACTIVE` → `GATE_UNAVAILABLE`.
2. **Credential data freshness (ADR-03).** If `credentials.dataAsOf()` is older than 72 h, or too far in the future, → `GATE_UNAVAILABLE`. Stale revocation data must not open a gate.
3. **Token.** `validator.validate(qrPayload, at)`. A failure is denied with the validator's reason. The validator sets `claims` only after the signature checks out, so the decision names the employee only when that is safe.
4. **Credential.** No credential under `claims.credentialId` → `CREDENTIAL_NOT_FOUND`.
5. **Rules.** ALLOW goes on to the next rule. FLAG keeps the anomaly and goes on. The first DENY stops the chain; anomalies collected before it stay on the decision.

The direction comes from the lane: ENTRY → IN, EXIT → OUT, BIDIRECTIONAL → `null` (Attendance works out IN or OUT).

## GateAccessHandler.handleScan(scan)

1. **Retry check.** Look up the event stored under `makeEventId(gateId, scanNonce)`. If one exists, answer from it and don't decide again. Deciding again would produce a different event (a new time, or anti-passback denying the retry of a granted entry) and be rejected as `EVENT_ID_CONFLICT`.
2. **Decide** with `AccessPolicyEngine`.
3. **Publish the AccessEvent before the unlock** (event first, P4). If publishing throws, the gate stays locked and the error goes back to the kiosk ("try again"). A crash after this step leaves a stored event with no passage, which can be reconciled with the passage sensor (FR-7.3). It never leaves a passage with no event.
4. **Unlock (GRANTED only)** with `commandId = eventId`. The adapter is idempotent per command ID, so a retried unlock never opens the gate twice.
   - `UNLOCKED`: the observers are told (anti-passback records the passage).
   - `FAILED` / `TIMEOUT`: a PassageEvent `UNLOCK_FAILED` is published; the kiosk shows red.

It returns a `ScanOutcome`:

| Field | Meaning |
|---|---|
| `decision` | The `AccessDecision` (the original one for a retry). |
| `unlock` | Turnstile status for a GRANTED decision, `null` when DENIED. |
| `opened` | `true` only when GRANTED **and** the turnstile confirmed the unlock. The kiosk shows green on this. |
| `retried` | `true` when the request was a retry of a scan already decided. |

It throws `DomainError("INVALID_ARGUMENT")` for a malformed `gateId` or `scanNonce` (for example, a `:` in the gate ID), and passes infrastructure errors through.

### Retries

| Stored state | Answer |
|---|---|
| DENIED event | The same denial; the turnstile is not touched. |
| GRANTED, no passage event yet | The unlock is sent again with the same command ID. This finishes a first attempt that stored the event but crashed before the unlock; it never opens twice. |
| GRANTED, passage event stored | The stored outcome (`UNLOCK_FAILED` → `FAILED`, otherwise `UNLOCKED`). The turnstile and observers are not touched again. |

**Two copies of the same retry at once.** Both can miss the lookup in step 1:
- If both made the same decision at the same instant, the second publish returns `DUPLICATE` and that copy is marked `retried`.
- If they differ, the second publish throws `EVENT_ID_CONFLICT`. The handler then reads the stored event and answers from it.

Any other publish error is passed through and the gate stays locked.

## GateAccessHandler.reportPassage(accessEventId, status)

This takes what the turnstile's passage sensor saw after a GRANTED scan (UC-01 Exc-2, FR-7.3). `status` is `PASSED` or `NOT_PASSED`.

- It publishes a PassageEvent (`<accessEventId>:passage`). Attendance marks a `NOT_PASSED` record `UNFULFILLED`.
- On `NOT_PASSED` the observers are told, so anti-passback forgets that entry.
- It is idempotent: a second report for the same scan returns `DUPLICATE` and changes nothing.
- It throws `DomainError("UNKNOWN_EVENT")` for a missing event, and `("NOT_GRANTED")` for a denied one.

The 10-second "nobody passed" timer is not implemented here. It needs the real passage sensor, so the kiosk or the wiring (C8/C9) calls `reportPassage`.

## Anti-passback (FR-7.1, UC-01 step 5)

The state belongs to Gate Access (report 8.3) and sits in the site database next to the outbox, behind `IPresenceStore`.

| Situation | Result |
|---|---|
| ENTRY lane, last passage was IN, less than `RESET_AFTER_MS` ago | **DENY `ANTI_PASSBACK`** (the QR was passed back to someone outside) |
| Another gate within `MIN_TRANSIT_MS` of the last passage | **FLAG `RAPID_SUCCESSIVE_SCAN`**, added to the deny when both apply |
| Exit lane | Never denied, so nobody is trapped inside (life safety, P2) |
| Last IN older than `RESET_AFTER_MS` | Allowed (the employee forgot to scan out the day before) |

| Constant (`AntiPassbackPolicy`) | Default | Option |
|---|---|---|
| `MIN_TRANSIT_MS` | 30 s | `minTransitMs` |
| `RESET_AFTER_MS` | 16 h | `resetAfterMs` |

**When the state changes.** The rule only reads the state. `GateAccessHandler` writes it through `IPassageObserver`:
- `unlocked(event)` after the turnstile confirms the unlock, so a denied scan or a failed unlock never counts as a passage;
- `notPassed(event)` after a `NOT_PASSED` report, which reverts that passage.

**Store contract (`IPresenceStore`).** The store must be shared by every gate of the site cell.
- `set` is idempotent per event ID, because a retried unlock calls it again.
- `revert(employeeId, eventId)` undoes only the current passage, and only when it belongs to that event.

**Known limit.** Two entry scans by the same employee at two lanes within a few hundred milliseconds can both pass, because the state is written after the unlock. Each scan needs its own single-use token, so this requires two valid QR codes at the same moment.

## Tests

`packages/gate-access/test/` uses doubles for every port (`fakes.ts`). The handler tests use the real engine and anti-passback rule. They cover:
- the event-first order, and a publish failure keeping the gate locked;
- retries of granted, denied and failed scans, recovery from a crash before the unlock, and two copies of the same retry at once;
- turnstile failures;
- passage reports.
