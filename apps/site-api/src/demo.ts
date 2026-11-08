// Reproducible attendance-only demo. Events are synthetic; no HTTP, QR validation or hardware.
import assert from "node:assert/strict";
import {
  DenyReason,
  Direction,
  DomainError,
  PassageStatus,
  createAccessEvent,
  createPassageEvent,
  denyAccess,
  grantAccess,
  monthBoundsUtc,
  parseYearMonth,
} from "@tmc/domain";
import { buildAttendanceDemo } from "./composition-root.ts";

const { attendance, clock } = buildAttendanceDemo();
const period = parseYearMonth("2026-11");

function access(gateId: string, scanNonce: string, at: string, direction: Direction | null, employeeId = "emp-001") {
  return createAccessEvent(grantAccess({
    scan: { gateId, scanNonce, qrPayload: "synthetic-demo-token" },
    at: new Date(at), employeeId, credentialId: `cred-${employeeId}`, direction,
  }));
}

console.log("TMC attendance demo (synthetic events; in-memory only)");
const entry = access("BD-ENTRY", "entry-1", "2026-10-31T17:00:00.000Z", Direction.IN);
const duplicates = await Promise.all([attendance.record(entry), attendance.record(entry)]);
assert.deepEqual(duplicates.map((r) => r.status), ["RECORDED", "DUPLICATE"]);
console.log(`Concurrent same gate + nonce: ${duplicates.map((r) => r.status).join(", ")}`);

await attendance.handle(access("BD-EXIT", "entry-1", "2026-11-05T09:00:00Z", Direction.OUT));
const failedUnlock = access("BD-ENTRY", "entry-2", "2026-11-06T01:00:00Z", Direction.IN);
await attendance.handle(failedUnlock);
console.log("Same nonce at another gate + new nonce at same gate: 3 distinct records");

await attendance.handle(access("BD-BI", "bi-1", "2026-11-07T01:00:00Z", null, "emp-002"));
await attendance.handle(access("BD-BI", "bi-2", "2026-11-07T09:00:00Z", null, "emp-002"));
const bidirectional = await attendance.getMonthly(period, "emp-002");
assert.deepEqual(bidirectional.map((r) => r.direction), [Direction.IN, Direction.OUT]);
console.log(`Bidirectional employee: ${bidirectional.map((r) => r.direction).join(", ")}`);

const denied = createAccessEvent(denyAccess({
  scan: { gateId: "BD-ENTRY", scanNonce: "denied-1", qrPayload: "synthetic-revoked-token" },
  at: new Date("2026-11-08T01:00:00Z"), employeeId: "emp-001", credentialId: "cred-emp-001",
}, DenyReason.CREDENTIAL_REVOKED));
console.log(`Denied access: ${(await attendance.record(denied)).status}`);

const late = access("BD-ENTRY", "late-1", "2026-11-30T16:59:59.999Z", Direction.IN);
const passage = createPassageEvent(late, PassageStatus.NOT_PASSED, clock.now());
try {
  await attendance.handle(passage);
  assert.fail("passage before access must reject so a broker can retry");
} catch (error) {
  if (!(error instanceof DomainError) || error.code !== "UNKNOWN_EVENT") throw error;
  console.log(`Passage before access: ${error.code} (retry required)`);
}
await attendance.handle(late);
const retried = await attendance.resolvePassage(passage);
assert.equal(retried.status, "RECORDED");
console.log(`Passage after access: ${retried.status === "RECORDED" ? retried.record.status : "unexpected"}`);
console.log(`Repeated passage: ${(await attendance.resolvePassage(passage)).status}`);

await attendance.handle(createPassageEvent(entry, PassageStatus.PASSED, clock.now()));
await attendance.handle(createPassageEvent(failedUnlock, PassageStatus.UNLOCK_FAILED, clock.now()));
console.log("PASSED: CONFIRMED; NOT_PASSED / UNLOCK_FAILED: UNFULFILLED");

await attendance.handle(access("BD-ENTRY", "before-month", "2026-10-31T16:59:59.999Z", Direction.IN, "emp-003"));
await attendance.handle(access("BD-ENTRY", "next-month", "2026-11-30T17:00:00.000Z", Direction.IN, "emp-003"));
const { from, to } = monthBoundsUtc(period);
const monthly = await attendance.getMonthly(period);
const employeeRows = await attendance.getMonthly(period, "emp-001");
assert.equal(monthly.length, 6);
assert.equal(employeeRows.length, 4);
console.log(`November UTC+7: [${from.toISOString()}, ${to.toISOString()})`);
console.log(`Monthly records: ${monthly.length}; emp-001: ${employeeRows.length}`);
for (const row of monthly) {
  console.log(`${row.eventId} | ${row.employeeId} | ${row.direction} | ${row.status} | ${row.occurredAt.toISOString()}`);
}
console.log("Demo assertions passed. Restarting loses all records and deduplication state.");
