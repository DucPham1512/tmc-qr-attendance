// Kiosk simulator (task C8, owner: M3). UC-01 check-in from the gate's point of view:
//   QR reader (keyboard wedge or webcam) -> POST /api/scans -> green / red within 2 s (NFR-1)
//   -> turnstile passage sensor (POST /api/scans/:eventId/passage), or the server's 10 s timer.
// The right-hand panel stands in for the hardware around the screen: reader, sensor, turnstile faults.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, api, newScanNonce, type GateView, type ScanResult } from "./api.ts";
import { Device, type PassageView, type Screen } from "./Device.tsx";
import { DENY_TEXT, MODE_TEXT, clockText } from "./labels.ts";
import { Monitor } from "./Monitor.tsx";
import { CameraDiagnostics, useQrCamera } from "./Webcam.tsx";

/**
 * Test stand-ins for hardware and for the phone, shown only by the Vite dev server (`npm run dev`):
 * the keyboard-wedge reader, server-side demo phones, retry buttons and the passage-sensor controls.
 * A production build (`npm run build` + `npm run preview`) shows the gate screen with its camera only.
 */
const DEV_TOOLS = import.meta.env.DEV;

/** Seeded by the site-api in demo mode (apps/site-api/src/seed.ts). */
const DEMO_EMPLOYEES = [
  { id: "E001", dept: "Assembly" },
  { id: "E002", dept: "Assembly" },
  { id: "E003", dept: "Warehouse" },
  { id: "E004", dept: "QC" },
];

const PASSAGE_WINDOW_MS = 10_000; // Policy.PASSAGE_TIMEOUT_MS: the server times out on its own as well
const AUTO_PASS_DELAY_MS = 1_500;
const RESULT_HOLD_MS = 4_000;

const FAULTS = [
  { value: "NONE", label: "Normal", health: "ONLINE" },
  { value: "JAMMED", label: "Jammed", health: "DEGRADED" },
  { value: "UNREACHABLE", label: "Unreachable", health: "OFFLINE" },
] as const;

interface LastScan {
  readonly payload: string;
  readonly gateId: string;
  readonly nonce: string;
}

interface LogLine {
  readonly key: string;
  readonly at: number;
  readonly gateId: string;
  readonly who: string;
  readonly verdict: "ok" | "bad" | "err";
  readonly text: string;
  readonly ms: number;
  readonly retried: boolean;
}

function loadGateId(): string {
  try {
    return localStorage.getItem("kiosk.gate") ?? "";
  } catch {
    return "";
  }
}

export default function App() {
  const [gates, setGates] = useState<GateView[]>([]);
  const [gateId, setGateId] = useState(loadGateId);
  const [apiDown, setApiDown] = useState(false);
  const [screen, setScreen] = useState<Screen>({ kind: "idle" });
  const [passage, setPassage] = useState<PassageView | null>(null);
  const [wedge, setWedge] = useState("");
  const [autoPass, setAutoPass] = useState(true);
  const [last, setLast] = useState<LastScan | null>(null);
  const [raw, setRaw] = useState<string>("");
  const [log, setLog] = useState<LogLine[]>([]);
  const [now, setNow] = useState(Date.now());
  const [notice, setNotice] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);

  const busy = useRef(false);
  const holdTimer = useRef<number | undefined>(undefined);
  const currentEvent = useRef<string | null>(null);
  const wedgeRef = useRef<HTMLInputElement>(null);
  const camera = useQrCamera(onCameraScan);

  const gate = gates.find((g) => g.id === gateId);

  // ---- clock + gate list with turnstile heartbeat ----
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);

  const loadGates = useCallback(async () => {
    try {
      const list = await api.gates();
      setGates(list);
      setApiDown(false);
      setGateId((current) => (list.some((g) => g.id === current) ? current : (list[0]?.id ?? "")));
    } catch {
      setApiDown(true);
    }
  }, []);

  useEffect(() => {
    void loadGates();
    const t = setInterval(() => void loadGates(), 5_000);
    return () => clearInterval(t);
  }, [loadGates]);

  useEffect(() => {
    try {
      if (gateId) localStorage.setItem("kiosk.gate", gateId);
    } catch {
      /* private mode: the gate is just not remembered */
    }
  }, [gateId]);

  // ---- the passage window closes on its own after 10 s ----
  useEffect(() => {
    if (passage?.state === "waiting" && now >= passage.deadline) {
      setPassage({ ...passage, state: "timeout" });
      backToIdle(1_500);
    }
  });

  function backToIdle(afterMs: number) {
    window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => {
      setScreen({ kind: "idle" });
      setPassage(null);
      currentEvent.current = null;
    }, afterMs);
  }

  function addLog(line: Omit<LogLine, "key">) {
    setLog((prev) => [{ ...line, key: `${line.at}-${Math.random()}` }, ...prev].slice(0, 40));
  }

  async function sendScan(scan: LastScan) {
    if (busy.current) return;
    if (!scan.gateId) {
      setNotice("Choose a gate before scanning.");
      return;
    }
    busy.current = true;
    window.clearTimeout(holdTimer.current);
    setNotice("");
    setLast(scan);
    setScreen({ kind: "checking" });
    setPassage(null);
    const started = performance.now();
    try {
      const result = await api.scan(scan.payload, scan.gateId, scan.nonce);
      const rttMs = performance.now() - started;
      setRaw(JSON.stringify(result, null, 2));
      showResult(result, rttMs);
    } catch (error) {
      const rttMs = performance.now() - started;
      const code = error instanceof ApiError ? error.code : "UNKNOWN";
      setRaw(error instanceof ApiError ? JSON.stringify({ status: error.status, error: error.code, message: error.message }, null, 2) : String(error));
      setScreen({ kind: "error", code, rttMs });
      addLog({ at: Date.now(), gateId: scan.gateId, who: "?", verdict: "err", text: `error ${code}`, ms: rttMs, retried: false });
      backToIdle(RESULT_HOLD_MS);
    } finally {
      busy.current = false;
      setRefreshKey((k) => k + 1);
    }
  }

  function showResult(result: ScanResult, rttMs: number) {
    const d = result.decision;
    const base = { at: Date.now(), gateId: d.gateId, who: d.employeeId ?? "?", ms: rttMs, retried: result.retried };
    if (d.outcome === "DENIED") {
      setScreen({ kind: "denied", result, rttMs });
      addLog({ ...base, verdict: "bad", text: d.reason ? `${d.reason} · ${DENY_TEXT[d.reason]}` : "DENIED" });
      backToIdle(RESULT_HOLD_MS);
      return;
    }
    if (!result.opened) {
      setScreen({ kind: "unlock-failed", result, rttMs });
      addLog({ ...base, verdict: "bad", text: `allowed, but turnstile ${result.unlock}` });
      backToIdle(RESULT_HOLD_MS);
      return;
    }
    setScreen({ kind: "granted", result, rttMs });
    addLog({ ...base, verdict: "ok", text: `gate opened${d.direction ? ` (${d.direction})` : ""}` });
    currentEvent.current = d.eventId;
    setPassage({ eventId: d.eventId, deadline: Date.now() + PASSAGE_WINDOW_MS, state: "waiting" });
    if (autoPass && !result.retried) {
      window.setTimeout(() => void reportPassage(d.eventId, "PASSED"), AUTO_PASS_DELAY_MS);
    }
  }

  async function reportPassage(eventId: string, status: "PASSED" | "NOT_PASSED") {
    if (currentEvent.current !== eventId) return; // a newer scan took the screen
    try {
      await api.passage(eventId, status);
    } catch (error) {
      setNotice(`Could not send the sensor signal: ${error instanceof ApiError ? error.code : String(error)}`);
      return;
    }
    if (currentEvent.current !== eventId) return;
    setPassage((p) => (p && p.eventId === eventId && p.state === "waiting" ? { ...p, state: status === "PASSED" ? "passed" : "not-passed" } : p));
    setRefreshKey((k) => k + 1);
    backToIdle(1_200);
  }

  // ---- reader inputs ----
  function onWedgeSubmit(e: FormEvent) {
    e.preventDefault();
    const payload = wedge.trim();
    if (!payload) return;
    setWedge("");
    void sendScan({ payload, gateId, nonce: newScanNonce() }).then(() => wedgeRef.current?.focus());
  }

  function onCameraScan(payload: string) {
    void sendScan({ payload, gateId, nonce: newScanNonce() });
  }

  async function presentPhone(employeeId: string) {
    try {
      const qr = await api.demoQr(employeeId);
      await sendScan({ payload: qr.payload, gateId, nonce: newScanNonce() });
    } catch (error) {
      setNotice(`Could not get a code for ${employeeId}: ${error instanceof ApiError ? error.message : String(error)}`);
    }
  }

  async function setFault(fault: string) {
    if (!gateId) return;
    try {
      await api.setFault(gateId, fault);
      await loadGates();
    } catch (error) {
      setNotice(`Could not change the turnstile state: ${error instanceof ApiError ? error.message : String(error)}`);
    }
  }

  const waiting = passage?.state === "waiting";

  return (
    <div className="page">
      <header className="topbar">
        <span className="brand">TMC</span>
        <span className="topbar-title">Gate kiosk simulator</span>
        <span className={apiDown ? "conn conn-down" : "conn"}>{apiDown ? "site-api: not reachable" : "site-api: running"}</span>
      </header>

      <main className="layout">
        <div className="device-col">
          <Device screen={screen} passage={passage} gateId={gateId} gateMode={gate?.mode} now={now} camera={camera} />
        </div>

        <div className="panel">
          {notice && (
            <p className="notice" role="alert">
              {notice}
            </p>
          )}

          <fieldset className="block">
            <legend>Gate</legend>
            {apiDown && gates.length === 0 && <p className="muted">Run <code>npm run dev:api</code>, then reload the page.</p>}
            <div className="gate-list">
              {gates.map((g) => (
                <label key={g.id} className={g.id === gateId ? "gate-row gate-on" : "gate-row"}>
                  <input type="radio" name="gate" value={g.id} checked={g.id === gateId} onChange={() => setGateId(g.id)} />
                  <span className="mono">{g.id}</span>
                  <span className="gate-name">{g.name}</span>
                  <span className="muted">{MODE_TEXT[g.mode]}</span>
                  <span className={`health health-${g.turnstile.health.toLowerCase()}`}>{g.turnstile.health}</span>
                </label>
              ))}
            </div>
            {gate && (
              <div className="row">
                <span className="row-label">Turnstile {gate.turnstileId}</span>
                <div className="seg">
                  {FAULTS.map((f) => (
                    <button
                      key={f.value}
                      type="button"
                      className={gate.turnstile.health === f.health ? "seg-on" : undefined}
                      onClick={() => void setFault(f.value)}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </fieldset>

          {DEV_TOOLS && (
            <>
              <fieldset className="block">
                <legend>QR reader · dev only</legend>
                <form onSubmit={onWedgeSubmit} className="wedge">
                  <input
                    ref={wedgeRef}
                    value={wedge}
                    onChange={(e) => setWedge(e.target.value)}
                    placeholder="Paste a TMC1.… string and press Enter"
                    spellCheck={false}
                    autoComplete="off"
                    autoFocus
                  />
                  <button type="submit" className="primary" disabled={!wedge.trim()}>
                    Scan
                  </button>
                </form>
                <p className="hint">
                  A USB reader acts as a keyboard: it types the QR string, then Enter. You can paste a code copied from the employee QR page (port 5174).
                </p>

                <CameraDiagnostics camera={camera} />

                <div className="row">
                  <span className="row-label">Demo phones</span>
                  <div className="btns">
                    {DEMO_EMPLOYEES.map((e) => (
                      <button key={e.id} type="button" onClick={() => void presentPhone(e.id)} title={`${e.id} · ${e.dept}: get a fresh code and present it to the reader`}>
                        {e.id} <span className="muted">{e.dept}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="row">
                  <span className="row-label">Retry</span>
                  <div className="btns">
                    <button
                      type="button"
                      disabled={!last}
                      onClick={() => last && void sendScan(last)}
                      title="The kiosk lost the response and resends that same scan (same scanNonce): the server returns the stored result and the turnstile does not open twice"
                    >
                      Resend same scan
                    </button>
                    <button
                      type="button"
                      disabled={!last}
                      onClick={() => last && void sendScan({ ...last, gateId, nonce: newScanNonce() })}
                      title="Someone reuses that exact QR code (a screenshot): must be denied with QR_REPLAYED"
                    >
                      Rescan old code
                    </button>
                    <button type="button" onClick={() => void sendScan({ payload: "HELLO-WORLD", gateId, nonce: newScanNonce() })} title="A code that is not from TMC">
                      Foreign code
                    </button>
                  </div>
                </div>
              </fieldset>

              <fieldset className="block">
                <legend>Passage sensor · dev only</legend>
                <label className="check">
                  <input type="checkbox" checked={autoPass} onChange={(e) => setAutoPass(e.target.checked)} />
                  Report “someone passed” 1.5 s after the gate opens
                </label>
                <div className="row">
                  <span className="row-label">
                    {waiting && passage ? <span className="tabular">Open · {Math.max(0, Math.ceil((passage.deadline - now) / 1000))} s left</span> : "Gate closed"}
                  </span>
                  <div className="btns">
                    <button type="button" disabled={!waiting} onClick={() => passage && void reportPassage(passage.eventId, "PASSED")}>
                      Someone passed
                    </button>
                    <button type="button" disabled={!waiting} onClick={() => passage && void reportPassage(passage.eventId, "NOT_PASSED")}>
                      Nobody passed
                    </button>
                  </div>
                </div>
                <p className="hint">Untick the box above and wait 10 s: the server records NOT_PASSED and the attendance record becomes UNFULFILLED.</p>
              </fieldset>
            </>
          )}

          <fieldset className="block">
            <legend>Scan log</legend>
            {log.length === 0 ? (
              <p className="muted">No scans yet.</p>
            ) : (
              <ol className="log">
                {log.map((l) => (
                  <li key={l.key} className={`log-${l.verdict}`}>
                    <span className="tabular muted">{clockText(new Date(l.at))}</span>
                    <span className="mono">{l.gateId}</span>
                    <span className="mono">{l.who}</span>
                    <span className="log-text">
                      {l.text}
                      {l.retried && <span className="muted"> · resent</span>}
                    </span>
                    <span className={l.ms > 2000 ? "tabular slow" : "tabular muted"}>{Math.round(l.ms)} ms</span>
                  </li>
                ))}
              </ol>
            )}
            {raw && (
              <details className="raw">
                <summary>Latest JSON response</summary>
                <pre>{raw}</pre>
              </details>
            )}
          </fieldset>
        </div>
      </main>

      <Monitor refreshKey={refreshKey} />
    </div>
  );
}
