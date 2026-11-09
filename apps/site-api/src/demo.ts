// One-command demo of the check-in flow (tasks C9/C11): `npm run demo`.
// Runs the real modules wired by the composition root (simulated turnstile, in-memory pipeline) with a
// manual clock and manual timers, so every run prints the same story. Exits with code 1 if a check fails,
// so CI runs it as a smoke test.
import {
  ManualClock,
  Policy,
  PassageStatus,
  formatYearMonth,
  toEventMessage,
  yearMonthOf,
  type AttendanceRecord,
  type DomainEvent,
  type RecordResult,
} from "@tmc/domain";
import { SimulatedFault } from "@tmc/turnstile-adapter";
import { ManualScheduler, type ScanResponse } from "./check-in-service.ts";
import { buildContainer } from "./composition-root.ts";

const startedAt = new Date();
const clock = new ManualClock(startedAt);
const scheduler = new ManualScheduler();
const attendanceLog: string[] = [];
const container = await buildContainer({
  clock,
  scheduler,
  onAttendance: (event: DomainEvent, result: RecordResult) => attendanceLog.push(`${event.kind} ${event.eventId} -> ${result.status}`),
});
const { checkIn, phones, pipeline, simulator, alerts, issuer, attendance } = container;

let failures = 0;
let nonce = 0;

function check(ok: boolean, label: string): void {
  console.log(`   ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failures++;
}

function heading(n: number, title: string): void {
  clock.advance(60_000); // a minute between scenarios: outside anti-passback's rapid-scan window
  console.log(`\n${n}. ${title}`);
}

async function qrOf(employeeId: string): Promise<string> {
  const qr = await phones!.generate(employeeId);
  if (!qr) throw new Error(`no demo phone for ${employeeId}`);
  return qr.payload;
}

async function scan(qrPayload: string, gateId: string, scanNonce = `demo-${++nonce}`): Promise<ScanResponse> {
  const r = await checkIn.scan({ qrPayload, gateId, scanNonce });
  const light = r.opened ? "GREEN" : "RED";
  const why = r.decision.reason ?? (r.unlock && r.unlock !== "UNLOCKED" ? `turnstile ${r.unlock}` : "ok");
  console.log(`   kiosk ${gateId}: ${light} (${r.decision.outcome}, ${why}) in ${r.elapsedMs} ms${r.retried ? " [retry]" : ""}`);
  return r;
}

/** Attendance records of the payroll months the demo has run in so far (a run may cross a month boundary). */
async function demoRecords(employeeId?: string): Promise<readonly AttendanceRecord[]> {
  const months = new Map([startedAt, clock.now()].map((t) => [formatYearMonth(yearMonthOf(t)), yearMonthOf(t)]));
  const lists = await Promise.all([...months.values()].map((m) => attendance.getMonthly(m, employeeId)));
  return lists.flat();
}

async function recordOf(eventId: string): Promise<AttendanceRecord | undefined> {
  return (await demoRecords()).find((r) => r.eventId === eventId);
}

const hasAlert = (type: string, eventId: string) => alerts.recent(200).some((a) => a.anomaly.type === type && a.eventId === eventId);

console.log("TMC check-in demo: kiosk -> Gate Access -> Identity & QR -> Turnstile -> outbox/broker -> Attendance");

// 1 ---------------------------------------------------------------------------------------------
heading(1, "Normal check-in (E001 at the entry lane)");
const first = await scan(await qrOf("E001"), "BD-G1");
check(first.opened, "gate opened");
check(first.elapsedMs <= Policy.KIOSK_RESPONSE_BUDGET_MS, `answered within ${Policy.KIOSK_RESPONSE_BUDGET_MS} ms (NFR-1)`);
await checkIn.reportPassage(first.decision.eventId, PassageStatus.PASSED);
await pipeline.flush();
const firstRecord = await recordOf(first.decision.eventId);
check(firstRecord?.direction === "IN" && firstRecord.status === "CONFIRMED", "attendance recorded: IN, CONFIRMED");

// 2 ---------------------------------------------------------------------------------------------
heading(2, "Replayed QR (a photo of E002's QR used twice)");
const photo = await qrOf("E002");
const original = await scan(photo, "BD-G1");
await checkIn.reportPassage(original.decision.eventId, PassageStatus.PASSED);
const replay = await scan(photo, "BD-G3");
await pipeline.flush();
check(original.opened, "first use opens the gate");
check(replay.decision.reason === "QR_REPLAYED" && !replay.opened, "second use is refused: QR_REPLAYED");
check(hasAlert("REPLAYED_QR", replay.decision.eventId), "security alert REPLAYED_QR raised");

// 3 ---------------------------------------------------------------------------------------------
heading(3, "Revoked QR (E003 reported the phone lost)");
await issuer.revoke(phones!.credentialOf("E003")!, "phone reported lost");
const revoked = await scan(await qrOf("E003"), "BD-G1");
await pipeline.flush();
check(revoked.decision.reason === "CREDENTIAL_REVOKED" && !revoked.opened, "refused: CREDENTIAL_REVOKED");
check(hasAlert("REVOKED_CREDENTIAL_SCAN", revoked.decision.eventId), "security alert REVOKED_CREDENTIAL_SCAN raised");

// 4 ---------------------------------------------------------------------------------------------
heading(4, "Duplicate access event (the broker delivers scenario 1's event twice more)");
const stored = await pipeline.publisher.findStored(first.decision.eventId);
attendanceLog.length = 0;
await pipeline.broker.publish(toEventMessage(stored!));
await pipeline.broker.publish(toEventMessage(stored!));
await pipeline.flush();
attendanceLog.forEach((line) => console.log(`   attendance: ${line}`));
const e001 = (await demoRecords("E001")).filter((r) => r.eventId === first.decision.eventId);
check(attendanceLog.length === 2 && attendanceLog.every((l) => l.endsWith("DUPLICATE")), "both copies recognised as DUPLICATE");
check(e001.length === 1, "still exactly one attendance record for that scan");

// 5 ---------------------------------------------------------------------------------------------
heading(5, "Kiosk retry (E004's kiosk lost the answer and resends the same scan)");
const opensBefore = simulator!.opens("BD-G1");
const e004qr = await qrOf("E004");
const attempt = await scan(e004qr, "BD-G1", "retry-me");
const retry = await scan(e004qr, "BD-G1", "retry-me");
check(attempt.opened && retry.opened && retry.retried, "the retry gets the same green answer");
check(simulator!.opens("BD-G1") === opensBefore + 1, "the turnstile opened once (idempotent per command ID)");
await checkIn.reportPassage(attempt.decision.eventId, PassageStatus.PASSED);

// 6 ---------------------------------------------------------------------------------------------
heading(6, "Turnstile jammed (E001 leaves through the exit lane)");
simulator!.setFault("BD-G2", SimulatedFault.JAMMED);
const jammed = await scan(await qrOf("E001"), "BD-G2");
simulator!.setFault("BD-G2", SimulatedFault.NONE);
await pipeline.flush();
check(jammed.decision.outcome === "GRANTED" && !jammed.opened && jammed.unlock === "FAILED", "access granted, but the kiosk shows red: unlock FAILED");
check((await recordOf(jammed.decision.eventId))?.status === "UNFULFILLED", "attendance record marked UNFULFILLED");
check(hasAlert("UNFULFILLED_PASSAGE", jammed.decision.eventId), "alert UNFULFILLED_PASSAGE raised");

// 7 ---------------------------------------------------------------------------------------------
heading(7, "Broker connection lost (issue 1): E001 tries the exit lane again");
pipeline.broker.setAvailable(false);
const offline = await scan(await qrOf("E001"), "BD-G2");
await checkIn.reportPassage(offline.decision.eventId, PassageStatus.PASSED);
await pipeline.flush();
const pendingWhileDown = (await pipeline.outbox.countByStatus()).PENDING;
console.log(`   outbox while the broker is down: ${pendingWhileDown} event(s) PENDING`);
check(offline.opened, "the gate still opens (the decision does not wait for the broker)");
check((await recordOf(offline.decision.eventId)) === undefined && pendingWhileDown > 0, "the event waits in the outbox");
pipeline.broker.setAvailable(true);
clock.advance(10_000); // past the relay's retry delay
await pipeline.flush();
check((await recordOf(offline.decision.eventId))?.direction === "OUT", "after reconnecting, the OUT record arrives (no loss)");
check((await pipeline.outbox.countByStatus()).PENDING === 0, "outbox empty");

// 8 ---------------------------------------------------------------------------------------------
heading(8, "Nobody walks through (E004 exits, the passage sensor sees no one for 10 s)");
const ghost = await scan(await qrOf("E004"), "BD-G2");
check(ghost.opened && checkIn.pendingPassages === 1, "gate opened, passage timer running");
clock.advance(Policy.PASSAGE_TIMEOUT_MS);
scheduler.runAll();
await new Promise((r) => setTimeout(r, 0)); // let the timer's report finish
await pipeline.flush();
check((await recordOf(ghost.decision.eventId))?.status === "UNFULFILLED", "attendance record marked UNFULFILLED (UC-01 Exc-2)");

// -----------------------------------------------------------------------------------------------
console.log("\nSecurity alerts raised:");
for (const a of [...alerts.recent(200)].reverse()) console.log(`   [${a.severity}] ${a.anomaly.type} at ${a.gateId} (${a.employeeId ?? "unknown"})`);
container.stop();

console.log(failures === 0 ? "\nAll demo checks passed." : `\n${failures} demo check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
