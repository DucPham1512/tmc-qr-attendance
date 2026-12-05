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

  return (
    <div className="phone">
      <header className="appbar">
        <span className="brand">TMC</span>
        <span>{phone ? "Thẻ ra vào" : "Kích hoạt thẻ"}</span>
      </header>
      {phone ? (
        <Badge
          key={phone.credentialId}
          phone={phone}
          onForget={() => {
            forgetPhone();
            setPhone(null);
          }}
        />
      ) : (
        <Enrol
          onDone={(p) => {
            savePhone(p);
            setPhone(p);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- enrolment

function Enrol({ onDone }: { onDone: (phone: StoredPhone) => void }) {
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
      if (err instanceof PhoneApiError && err.status === 404) setError(`Không có nhân viên mã ${id}.`);
      else if (err instanceof PhoneApiError && err.status === 409) setError(`Nhân viên ${id} không còn hoạt động, không thể cấp thẻ.`);
      else setError(err instanceof PhoneApiError ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <main className="content">
      <h1 className="title">Dùng điện thoại này làm thẻ ra vào</h1>
      <p className="lead">
        Máy sẽ nhận một khóa bí mật riêng, chỉ lưu trên máy này. Mã QR được tạo từ khóa đó ngay trên điện thoại, kể cả khi bạn đang đứng ở cổng.
      </p>
      <form onSubmit={submit} className="enrol">
        <label htmlFor="eid">Mã nhân viên</label>
        <input
          id="eid"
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
          {sending ? "Đang kích hoạt…" : "Kích hoạt"}
        </button>
      </form>
      <ul className="facts">
        <li>Mỗi nhân viên chỉ có một điện thoại hợp lệ. Kích hoạt máy này sẽ vô hiệu hóa máy cũ.</li>
        <li>Mất máy: báo phòng Nhân sự để thu hồi thẻ ngay.</li>
        <li className="muted">Bản demo không yêu cầu đăng nhập. Mã có sẵn: E001, E002, E003, E004.</li>
      </ul>
    </main>
  );
}

// ---------------------------------------------------------------- badge with the dynamic QR

type Health = { kind: "ok" } | { kind: "blocked"; state: CredentialState; reason?: string } | { kind: "offline" };

function Badge({ phone, onForget }: { phone: StoredPhone; onForget: () => void }) {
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
      window.prompt("Sao chép mã:", qr.payload);
    }
  }

  return (
    <main className="content badge">
      <div className="who">
        <div>
          <div className="eid">{phone.employeeId}</div>
          <div className="muted small">Nhà máy Bình Dương</div>
        </div>
        <div className="live tabular" title="Giờ hệ thống, chạy liên tục: ảnh chụp màn hình sẽ đứng yên">
          {hms(serverNow)}
        </div>
      </div>

      {health.kind === "blocked" ? (
        <Blocked health={health} onReenrol={onForget} />
      ) : (
        <>
          <div className="qr-box">
            {qr ? <QRCodeSVG value={qr.payload} size={256} level="M" marginSize={4} title="Mã QR ra vào" /> : <div className="qr-wait">Đang tạo mã…</div>}
            <div className="cycle" aria-hidden>
              <div className="cycle-fill" style={{ transform: `scaleX(${fraction})` }} />
            </div>
          </div>

          <p className="refresh-line tabular">{qr ? `Mã tự đổi sau ${left} giây` : " "}</p>

          {!clockSynced && <p className="warn">Chưa đồng bộ được giờ với máy chủ. Nếu cổng báo “mã hết hạn”, hãy kiểm tra giờ trên điện thoại.</p>}
          {health.kind === "offline" && <p className="warn">Không kiểm tra được trạng thái thẻ (mất mạng). Mã vẫn dùng được nếu thẻ còn hiệu lực.</p>}

          <div className="actions">
            <button type="button" onClick={() => void refresh()} disabled={!qr}>
              Đổi mã ngay
            </button>
            <button type="button" onClick={() => void copy()} disabled={!qr}>
              {copied ? "Đã sao chép" : "Sao chép mã"}
            </button>
          </div>

          <p className="note">Đưa màn hình vào đầu đọc ở cổng. Mỗi mã chỉ dùng được một lần và hết hạn sau 60 giây, không chụp lại hay gửi cho người khác.</p>
        </>
      )}

      <footer className="foot">
        <dl>
          <dt>Thẻ</dt>
          <dd className="mono">{phone.credentialId}</dd>
          <dt>Mã hiện tại</dt>
          <dd className="mono">{qr ? `…${qr.claims.tokenId.slice(-8)}` : "—"}</dd>
          <dt>Kích hoạt</dt>
          <dd>{new Date(phone.enrolledAt).toLocaleString("vi-VN")}</dd>
        </dl>
        <button type="button" className="link" onClick={onForget}>
          Gỡ thẻ khỏi máy này
        </button>
      </footer>
    </main>
  );
}

function Blocked({ health, onReenrol }: { health: Extract<Health, { kind: "blocked" }>; onReenrol: () => void }) {
  const title =
    health.state === "REVOKED" ? "Thẻ đã bị thu hồi" : health.state === "SUSPENDED" ? "Thẻ đang bị tạm khóa" : "Máy chủ không nhận ra thẻ này";
  const body =
    health.state === "UNKNOWN"
      ? "Có thể máy chủ demo vừa khởi động lại và mất dữ liệu. Kích hoạt lại để nhận thẻ mới."
      : "Cổng sẽ từ chối mã của máy này. Liên hệ phòng Nhân sự, hoặc kích hoạt lại nếu bạn vừa đổi điện thoại.";
  return (
    <div className="blocked" role="alert">
      <p className="blocked-title">{title}</p>
      <p>{body}</p>
      {health.reason && <p className="muted small">Lý do: {health.reason}</p>}
      <button type="button" className="primary" onClick={onReenrol}>
        Kích hoạt lại
      </button>
    </div>
  );
}
