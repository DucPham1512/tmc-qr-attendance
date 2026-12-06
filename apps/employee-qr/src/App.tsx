// Employee QR page (task C8, owner: M3), a stand-in for the TMC mobile app.
// Shows a dynamic QR (ADR-09, issue 2): signed on this device with a key that never leaves it, valid 60 s,
// replaced every 30 s, usable once. A static screenshot is worthless a minute later.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { QRCodeSVG } from "qrcode.react";
import { SystemClock } from "@tmc/domain";
import { DynamicQrGenerator, OffsetClock, QrPolicy, type GeneratedQr } from "@tmc/identity-qr";
import {
  PhoneApiError,
  credentialState,
  enrol,
  forgetPhone,
  loadPhone,
  newTokenId,
  savePhone,
  syncedClock,
  type CredentialState,
  type StoredPhone,
} from "./phone.ts";

const pad2 = (n: number) => String(n).padStart(2, "0");
const hms = (d: Date) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

export default function App() {
  const [phone, setPhone] = useState<StoredPhone | null>(loadPhone);
  const [showInfo, setShowInfo] = useState(false);

  return (
    <div className="phone">
      <header className="appbar">
        <span className="brand">TMC</span>
        <span>{phone ? "Access card" : "Activate card"}</span>
        <button
          type="button"
          className={showInfo ? "info-btn info-btn-on" : "info-btn"}
          onClick={() => setShowInfo((v) => !v)}
          aria-expanded={showInfo}
          aria-controls="page-info"
          aria-label="Information"
          title="Information"
        >
          i
        </button>
      </header>
      {phone ? (
        <Badge
          key={phone.credentialId}
          phone={phone}
          showInfo={showInfo}
          onForget={() => {
            forgetPhone();
            setPhone(null);
            setShowInfo(false);
          }}
        />
      ) : (
        <Enrol
          showInfo={showInfo}
          onDone={(p) => {
            savePhone(p);
            setPhone(p);
            setShowInfo(false);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- enrolment

function Enrol({ showInfo, onDone }: { showInfo: boolean; onDone: (phone: StoredPhone) => void }) {
  const [employeeId, setEmployeeId] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const id = employeeId.trim().toUpperCase();
    if (!id) return;
    setSending(true);
    setError("");
    try {
      onDone(await enrol(id));
    } catch (err) {
      if (err instanceof PhoneApiError && err.status === 404) setError(`No employee with ID ${id}.`);
      else if (err instanceof PhoneApiError && err.status === 409) setError(`Employee ${id} is no longer active, so no card can be issued.`);
      else setError(err instanceof PhoneApiError ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <main className="content">
      <h1 className="title">Use this phone as your access card</h1>
      {showInfo && (
        <div id="page-info" className="info-panel">
          <p>This phone receives its own secret key, stored only on this device. Your QR code is created from that key right on the phone, even while you stand at the gate.</p>
          <ul>
            <li>Each employee has one valid phone. Activating this phone disables the previous one.</li>
            <li>Lost your phone? Tell HR so they can revoke the card straight away.</li>
            <li className="muted">The demo needs no login. Available IDs: E001, E002, E003, E004.</li>
          </ul>
        </div>
      )}
      <form onSubmit={submit} className="enrol">
        <input
          id="eid"
          aria-label="Employee ID"
          value={employeeId}
          onChange={(e) => setEmployeeId(e.target.value)}
          placeholder="VD: E001"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={32}
        />
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="primary" disabled={sending || !employeeId.trim()}>
          {sending ? "Activating…" : "Activate"}
        </button>
      </form>
    </main>
  );
}

// ---------------------------------------------------------------- badge with the dynamic QR

type Health = { kind: "ok" } | { kind: "blocked"; state: CredentialState; reason?: string } | { kind: "offline" };

function Badge({ phone, showInfo, onForget }: { phone: StoredPhone; showInfo: boolean; onForget: () => void }) {
  const [clock, setClock] = useState<OffsetClock | null>(null);
  const [clockSynced, setClockSynced] = useState(true);
  const [qr, setQr] = useState<GeneratedQr | null>(null);
  const [nextAt, setNextAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [health, setHealth] = useState<Health>({ kind: "ok" });
  const [copied, setCopied] = useState(false);
  const generator = useRef<DynamicQrGenerator | null>(null);
  const generating = useRef(false);

  // 1. sync the clock once (falls back to the phone clock, with a warning)
  useEffect(() => {
    let cancelled = false;
    syncedClock()
      .then((c) => !cancelled && setClock(c))
      .catch(() => {
        if (cancelled) return;
        setClockSynced(false);
        setClock(new OffsetClock(new SystemClock(), 0));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const checkCredential = useCallback(async () => {
    try {
      const { state, reason } = await credentialState(phone);
      setHealth(state === "ACTIVE" ? { kind: "ok" } : { kind: "blocked", state, reason });
    } catch {
      setHealth((h) => (h.kind === "blocked" ? h : { kind: "offline" }));
    }
  }, [phone]);

  const refresh = useCallback(async () => {
    if (!generator.current || !clock || generating.current) return;
    generating.current = true;
    try {
      setQr(await generator.current.generate());
      setNextAt(clock.now().getTime() + QrPolicy.REFRESH_INTERVAL_MS);
    } finally {
      generating.current = false;
    }
    void checkCredential();
  }, [clock, checkCredential]);

  // 2. a generator bound to this phone's key and the synced clock
  useEffect(() => {
    if (!clock) return;
    generator.current = new DynamicQrGenerator(phone, clock, QrPolicy.TOKEN_TTL_MS, newTokenId);
    void refresh();
  }, [clock, phone, refresh]);

  // 3. tick, refresh when due, and right away when the app comes back to the foreground
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    const onVisible = () => document.visibilityState === "visible" && void refresh();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const serverNow = clock ? clock.now() : new Date(now);
  useEffect(() => {
    if (qr && nextAt && serverNow.getTime() >= nextAt) void refresh();
  });

  const left = Math.max(0, Math.ceil((nextAt - serverNow.getTime()) / 1000));
  const fraction = nextAt ? Math.min(1, Math.max(0, (nextAt - serverNow.getTime()) / QrPolicy.REFRESH_INTERVAL_MS)) : 0;

  async function copy() {
    if (!qr) return;
    try {
      await navigator.clipboard.writeText(qr.payload);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    } catch {
      window.prompt("Copy the code:", qr.payload);
    }
  }

  return (
    <main className="content badge">
      {showInfo && (
        <div id="page-info" className="info-panel">
          <p>Hold the screen up to the reader at the gate. Each code works once and expires after 60 seconds, so do not screenshot it or send it to anyone.</p>
          <dl>
            <dt>Card</dt>
            <dd className="mono">{phone.credentialId}</dd>
            <dt>Current code</dt>
            <dd className="mono">{qr ? `…${qr.claims.tokenId.slice(-8)}` : "—"}</dd>
            <dt>Activated</dt>
            <dd>{new Date(phone.enrolledAt).toLocaleString("en-GB")}</dd>
          </dl>
        </div>
      )}
      <div className="who">
        <div>
          <div className="eid">{phone.employeeId}</div>
          <div className="muted small">TMC Manufacturing</div>
        </div>
        <div className="live tabular" title="Live system time: a screenshot would show it frozen">
          {hms(serverNow)}
        </div>
      </div>

      {health.kind === "blocked" ? (
        <Blocked health={health} onReenrol={onForget} />
      ) : (
        <>
          <div className="qr-box">
            {qr ? <QRCodeSVG value={qr.payload} size={256} level="L" marginSize={4} title="Access QR code" /> : <div className="qr-wait">Generating code…</div>}
            <div className="cycle" aria-hidden>
              <div className="cycle-fill" style={{ transform: `scaleX(${fraction})` }} />
            </div>
          </div>

          <p className="refresh-line tabular">{qr ? `New code in ${left} s` : " "}</p>

          {!clockSynced && <p className="warn">Could not sync the clock with the server. If the gate says “QR code expired”, check the time on your phone.</p>}
          {health.kind === "offline" && <p className="warn">Could not check the card status (no network). The code still works if the card is valid.</p>}

          <div className="actions">
            <button type="button" onClick={() => void refresh()} disabled={!qr}>
              New code now
            </button>
            <button type="button" onClick={() => void copy()} disabled={!qr}>
              {copied ? "Copied" : "Copy code"}
            </button>
          </div>
        </>
      )}

      <footer className="foot">
        <button type="button" className="link" onClick={onForget}>
          Remove card from this phone
        </button>
      </footer>
    </main>
  );
}

function Blocked({ health, onReenrol }: { health: Extract<Health, { kind: "blocked" }>; onReenrol: () => void }) {
  const title =
    health.state === "REVOKED" ? "This card has been revoked" : health.state === "SUSPENDED" ? "This card is suspended" : "The server does not recognise this card";
  const body =
    health.state === "UNKNOWN"
      ? "The demo server may have restarted and lost its data. Activate again to get a new card."
      : "Gates will reject this phone's codes. Contact HR, or activate again if you just changed phones.";
  return (
    <div className="blocked" role="alert">
      <p className="blocked-title">{title}</p>
      <p>{body}</p>
      {health.reason && <p className="muted small">Reason: {health.reason}</p>}
      <button type="button" className="primary" onClick={onReenrol}>
        Activate again
      </button>
    </div>
  );
}
