// Kiosk simulator (task C8, owner: M3). UC-01 check-in from the gate's point of view:
//   QR reader (keyboard wedge or webcam) -> POST /api/scans -> green / red within 2 s (NFR-1)
//   -> turnstile passage sensor (POST /api/scans/:eventId/passage), or the server's 10 s timer.
// The right-hand panel stands in for the hardware around the screen: reader, sensor, turnstile faults.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, api, newScanNonce, type GateView, type ScanResult } from "./api.ts";
import { Device, type PassageView, type Screen } from "./Device.tsx";
import { DENY_TEXT, MODE_TEXT, clockText } from "./labels.ts";
import { Monitor } from "./Monitor.tsx";
import { CameraControls, useQrCamera } from "./Webcam.tsx";

/** Seeded by the site-api in demo mode (apps/site-api/src/seed.ts). */
const DEMO_EMPLOYEES = [
  { id: "E001", dept: "Lắp ráp" },
  { id: "E002", dept: "Lắp ráp" },
  { id: "E003", dept: "Kho" },
  { id: "E004", dept: "QC" },
];

const PASSAGE_WINDOW_MS = 10_000; // Policy.PASSAGE_TIMEOUT_MS: the server times out on its own as well
const AUTO_PASS_DELAY_MS = 1_500;
const RESULT_HOLD_MS = 4_000;

const FAULTS = [
  { value: "NONE", label: "Bình thường", health: "ONLINE" },
  { value: "JAMMED", label: "Kẹt barie", health: "DEGRADED" },
  { value: "UNREACHABLE", label: "Mất kết nối", health: "OFFLINE" },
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
      setNotice("Chọn cổng trước khi quét.");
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
      addLog({ at: Date.now(), gateId: scan.gateId, who: "?", verdict: "err", text: `lỗi ${code}`, ms: rttMs, retried: false });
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
      addLog({ ...base, verdict: "bad", text: `cho phép, nhưng barie ${result.unlock}` });
      backToIdle(RESULT_HOLD_MS);
      return;
    }
    setScreen({ kind: "granted", result, rttMs });
    addLog({ ...base, verdict: "ok", text: `mở cổng${d.direction ? ` (${d.direction})` : ""}` });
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
      setNotice(`Không gửi được tín hiệu cảm biến: ${error instanceof ApiError ? error.code : String(error)}`);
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
      setNotice(`Không lấy được mã của ${employeeId}: ${error instanceof ApiError ? error.message : String(error)}`);
    }
  }

  async function setFault(fault: string) {
    if (!gateId) return;
    try {
      await api.setFault(gateId, fault);
      await loadGates();
    } catch (error) {
      setNotice(`Không đổi được trạng thái barie: ${error instanceof ApiError ? error.message : String(error)}`);
    }
  }

  const waiting = passage?.state === "waiting";

  return (
    <div className="page">
      <header className="topbar">
        <span className="brand">TMC</span>
        <span className="topbar-title">Mô phỏng kiosk cổng · luồng check-in UC-01</span>
        <span className={apiDown ? "conn conn-down" : "conn"}>{apiDown ? "site-api: không kết nối được" : "site-api: đang chạy"}</span>
      </header>

      <main className="layout">
        <div className="device-col">
          <Device screen={screen} passage={passage} gateId={gateId} gateMode={gate?.mode} now={now} camera={camera} />
          <p className="caption">
            Màn hình đầu đọc tại cổng. Xanh: mở barie. Đỏ: giữ khóa. Mục tiêu phản hồi ≤ 2 giây (NFR-1).
          </p>
        </div>

        <div className="panel">
          {notice && (
            <p className="notice" role="alert">
              {notice}
            </p>
          )}

          <fieldset className="block">
            <legend>Cổng</legend>
            {apiDown && gates.length === 0 && <p className="muted">Chạy <code>npm run dev:api</code> rồi tải lại trang.</p>}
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
                <span className="row-label">Barie {gate.turnstileId}</span>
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

          <fieldset className="block">
            <legend>Đầu đọc QR</legend>
            <form onSubmit={onWedgeSubmit} className="wedge">
              <input
                ref={wedgeRef}
                value={wedge}
                onChange={(e) => setWedge(e.target.value)}
                placeholder="Dán chuỗi TMC1.… rồi nhấn Enter"
                spellCheck={false}
                autoComplete="off"
                autoFocus
              />
              <button type="submit" className="primary" disabled={!wedge.trim()}>
                Quét
              </button>
            </form>
            <p className="hint">
              Đầu đọc USB hoạt động như bàn phím: gõ chuỗi QR rồi Enter. Có thể dán mã copy từ trang QR nhân viên (cổng 5174).
            </p>

            <CameraControls camera={camera} />

            <div className="row">
              <span className="row-label">Điện thoại demo</span>
              <div className="btns">
                {DEMO_EMPLOYEES.map((e) => (
                  <button key={e.id} type="button" onClick={() => void presentPhone(e.id)} title={`${e.id} · ${e.dept}: lấy mã mới và đưa vào đầu đọc`}>
                    {e.id} <span className="muted">{e.dept}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="row">
              <span className="row-label">Thử lại</span>
              <div className="btns">
                <button
                  type="button"
                  disabled={!last}
                  onClick={() => last && void sendScan(last)}
                  title="Kiosk mất phản hồi và gửi lại đúng lần quét đó (cùng scanNonce): server trả lại kết quả cũ, barie không mở lần hai"
                >
                  Gửi lại cùng lần quét
                </button>
                <button
                  type="button"
                  disabled={!last}
                  onClick={() => last && void sendScan({ ...last, gateId, nonce: newScanNonce() })}
                  title="Ai đó dùng lại đúng mã QR đó (ảnh chụp màn hình): phải bị từ chối QR_REPLAYED"
                >
                  Quét lại mã cũ
                </button>
                <button type="button" onClick={() => void sendScan({ payload: "HELLO-WORLD", gateId, nonce: newScanNonce() })} title="Mã không phải của TMC">
                  Mã lạ
                </button>
              </div>
            </div>
          </fieldset>

          <fieldset className="block">
            <legend>Cảm biến lối đi</legend>
            <label className="check">
              <input type="checkbox" checked={autoPass} onChange={(e) => setAutoPass(e.target.checked)} />
              Tự báo “có người qua” sau 1,5 s khi cổng mở
            </label>
            <div className="row">
              <span className="row-label">
                {waiting && passage ? <span className="tabular">Đang mở · {Math.max(0, Math.ceil((passage.deadline - now) / 1000))} s</span> : "Cổng đóng"}
              </span>
              <div className="btns">
                <button type="button" disabled={!waiting} onClick={() => passage && void reportPassage(passage.eventId, "PASSED")}>
                  Có người qua
                </button>
                <button type="button" disabled={!waiting} onClick={() => passage && void reportPassage(passage.eventId, "NOT_PASSED")}>
                  Không ai qua
                </button>
              </div>
            </div>
            <p className="hint">Bỏ chọn ô trên và để hết 10 s: server tự ghi NOT_PASSED, bản ghi chấm công thành UNFULFILLED.</p>
          </fieldset>

          <fieldset className="block">
            <legend>Nhật ký quét</legend>
            {log.length === 0 ? (
              <p className="muted">Chưa có lượt quét.</p>
            ) : (
              <ol className="log">
                {log.map((l) => (
                  <li key={l.key} className={`log-${l.verdict}`}>
                    <span className="tabular muted">{clockText(new Date(l.at))}</span>
                    <span className="mono">{l.gateId}</span>
                    <span className="mono">{l.who}</span>
                    <span className="log-text">
                      {l.text}
                      {l.retried && <span className="muted"> · gửi lại</span>}
                    </span>
                    <span className={l.ms > 2000 ? "tabular slow" : "tabular muted"}>{Math.round(l.ms)} ms</span>
                  </li>
                ))}
              </ol>
            )}
            {raw && (
              <details className="raw">
                <summary>Phản hồi JSON gần nhất</summary>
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
