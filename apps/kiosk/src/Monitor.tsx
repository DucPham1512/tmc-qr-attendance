// What happens behind the gate, polled from the site-api: security alerts (guard console stand-in),
// this month's attendance records and the outbox/broker counters ("no loss of attendance records").
import { useEffect, useState, type ReactNode } from "react";
import { api, type AlertView, type AttendanceView, type PipelineView } from "./api.ts";
import { ANOMALY_TEXT, DIRECTION_TEXT, clockText, pad2 } from "./labels.ts";

type Tab = "alerts" | "attendance" | "pipeline";

function currentPeriod(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

function dayTime(iso: string): string {
  const d = new Date(iso);
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${clockText(d)}`;
}

export function Monitor({ refreshKey }: { refreshKey: number }) {
  const [tab, setTab] = useState<Tab>("alerts");
  const [alerts, setAlerts] = useState<AlertView[]>([]);
  const [records, setRecords] = useState<AttendanceView[]>([]);
  const [pipeline, setPipeline] = useState<PipelineView | null>(null);
  const [failed, setFailed] = useState(false);
  const period = currentPeriod();

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      try {
        const [a, r, p] = await Promise.all([api.alerts(), api.attendance(period), api.pipeline()]);
        if (stopped) return;
        setAlerts(a);
        setRecords([...r].sort((x, y) => y.occurredAt.localeCompare(x.occurredAt)));
        setPipeline(p);
        setFailed(false);
      } catch {
        if (!stopped) setFailed(true);
      }
    };
    void load();
    const timer = setInterval(() => document.visibilityState === "visible" && void load(), 2_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [period, refreshKey]);

  const pendingOutbox = pipeline?.outbox["PENDING"] ?? 0;

  return (
    <section className="monitor">
      <div className="tabs" role="tablist">
        <TabButton id="alerts" tab={tab} setTab={setTab}>
          Security alerts <span className="count">{alerts.length}</span>
        </TabButton>
        <TabButton id="attendance" tab={tab} setTab={setTab}>
          Attendance {period.slice(5)}/{period.slice(0, 4)} <span className="count">{records.length}</span>
        </TabButton>
        <TabButton id="pipeline" tab={tab} setTab={setTab}>
          Event queue {pendingOutbox > 0 && <span className="count count-warn">{pendingOutbox} pending</span>}
        </TabButton>
        {failed && <span className="tabs-note">lost connection to site-api, retrying…</span>}
      </div>

      {tab === "alerts" && (
        <table className="grid">
          <thead>
            <tr>
              <th style={{ width: 110 }}>Time</th>
              <th style={{ width: 90 }}>Severity</th>
              <th>Event</th>
              <th style={{ width: 70 }}>Gate</th>
              <th style={{ width: 80 }}>Employee</th>
            </tr>
          </thead>
          <tbody>
            {alerts.length === 0 && <EmptyRow cols={5}>No alerts in this session yet.</EmptyRow>}
            {alerts.map((a) => (
              <tr key={`${a.eventId}|${a.anomaly.type}`}>
                <td className="tabular">{dayTime(a.raisedAt)}</td>
                <td>
                  <span className={`sev sev-${a.severity.toLowerCase()}`}>{a.severity}</span>
                </td>
                <td>
                  {ANOMALY_TEXT[a.anomaly.type] ?? a.anomaly.type}
                  {a.anomaly.detail && <span className="muted"> · {a.anomaly.detail}</span>}
                </td>
                <td className="mono">{a.gateId}</td>
                <td className="mono">{a.employeeId ?? "?"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {tab === "attendance" && (
        <table className="grid">
          <thead>
            <tr>
              <th style={{ width: 110 }}>Time</th>
              <th style={{ width: 80 }}>Employee</th>
              <th style={{ width: 70 }}>Gate</th>
              <th style={{ width: 60 }}>Direction</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {records.length === 0 && <EmptyRow cols={5}>No attendance records this month yet.</EmptyRow>}
            {records.map((r) => (
              <tr key={r.id}>
                <td className="tabular">{dayTime(r.occurredAt)}</td>
                <td className="mono">{r.employeeId}</td>
                <td className="mono">{r.gateId}</td>
                <td>{DIRECTION_TEXT[r.direction] ?? r.direction}</td>
                <td>{r.status === "CONFIRMED" ? "Confirmed" : <span className="warn-text">Did not pass (UNFULFILLED)</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {tab === "pipeline" && pipeline && (
        <div className="pipeline">
          <dl>
            <dt>Outbox</dt>
            <dd className="tabular">
              {Object.entries(pipeline.outbox).map(([status, n]) => (
                <span key={status} className={status === "PENDING" && n > 0 ? "warn-text" : undefined}>
                  {status} {n}
                </span>
              ))}
            </dd>
            {Object.entries(pipeline.queues).map(([name, q]) => (
              <DlRow key={name} label={`Queue "${name}"`} value={`pending ${q.pending} · dead-letter ${q.deadLetters}`} warn={q.deadLetters > 0} />
            ))}
            <dt>Awaiting sensor</dt>
            <dd className="tabular">{pipeline.pendingPassages} gate openings waiting for a passage signal</dd>
          </dl>
          <p className="muted small">
            Events are written to the outbox before the gate opens. If the broker is unreachable, the gate still opens and the event stays PENDING
            until the relay delivers it, so no attendance record is lost.
          </p>
        </div>
      )}
    </section>
  );
}

function DlRow({ label, value, warn }: { label: string; value: string; warn: boolean }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className={`tabular${warn ? " warn-text" : ""}`}>{value}</dd>
    </>
  );
}

function TabButton({ id, tab, setTab, children }: { id: Tab; tab: Tab; setTab: (t: Tab) => void; children: ReactNode }) {
  return (
    <button type="button" role="tab" aria-selected={tab === id} className={tab === id ? "tab tab-on" : "tab"} onClick={() => setTab(id)}>
      {children}
    </button>
  );
}

function EmptyRow({ cols, children }: { cols: number; children: ReactNode }) {
  return (
    <tr>
      <td colSpan={cols} className="muted empty">
        {children}
      </td>
    </tr>
  );
}
