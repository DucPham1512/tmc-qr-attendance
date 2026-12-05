// The gate terminal itself: a 5:3 screen (like a 7" 800x480 reader) inside a bezel with a status LED.
// Only what someone standing at the turnstile needs: big state word, one line of reason, a countdown.
import type { RefObject } from "react";
import type { ScanResult } from "./api.ts";
import { DENY_TEXT, DIRECTION_TEXT, MODE_TEXT, clockText } from "./labels.ts";

export type Screen =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | { readonly kind: "granted"; readonly result: ScanResult; readonly rttMs: number }
  | { readonly kind: "unlock-failed"; readonly result: ScanResult; readonly rttMs: number }
  | { readonly kind: "denied"; readonly result: ScanResult; readonly rttMs: number }
  | { readonly kind: "error"; readonly code: string; readonly rttMs: number };

export interface PassageView {
  readonly eventId: string;
  readonly deadline: number;
  readonly state: "waiting" | "passed" | "not-passed" | "timeout";
}

/** The kiosk's camera, when the webcam reader is on (Webcam.tsx). */
export interface DeviceCamera {
  readonly enabled: boolean;
  readonly mirrored: boolean;
  readonly videoRef: RefObject<HTMLVideoElement | null>;
}

interface DeviceProps {
  readonly screen: Screen;
  readonly passage: PassageView | null;
  readonly gateId: string;
  readonly gateMode: string | undefined;
  readonly now: number;
  readonly camera?: DeviceCamera;
}

const LED: Record<Screen["kind"], string> = {
  idle: "led-off",
  checking: "led-amber",
  granted: "led-green",
  "unlock-failed": "led-red",
  denied: "led-red",
  error: "led-amber",
};

export function Device({ screen, passage, gateId, gateMode, now, camera }: DeviceProps) {
  const live = camera?.enabled ?? false;
  return (
    <div className="bezel">
      <div className="bezel-top">
        <span className="bezel-model">TMC-K7 · {gateId || "----"}</span>
        <span className={`led ${LED[screen.kind]}`} aria-hidden />
      </div>
      <div className={`screen screen-${screen.kind}`} role="status" aria-live="assertive">
        <div className="screen-bar">
          <span>
            <b>{gateId || "Chưa chọn cổng"}</b>
            {gateMode ? ` · ${MODE_TEXT[gateMode] ?? gateMode}` : ""}
          </span>
          <span className="tabular">{clockText(new Date(now))}</span>
        </div>
        <div className="screen-body">
          <ScreenBody screen={screen} passage={passage} now={now} live={live} />
          {/* Stays mounted while the camera is on so decoding continues behind the result screens. */}
          {camera && live && (
            <div className={screen.kind === "idle" ? "viewfinder" : "viewfinder viewfinder-hidden"}>
              <video ref={camera.videoRef} muted playsInline className={camera.mirrored ? "mirrored" : undefined} />
              <QrFrame />
            </div>
          )}
        </div>
        <ScreenFoot screen={screen} />
      </div>
      <div className="reader-window">
        <span>QR</span>
      </div>
    </div>
  );
}

function ScreenBody({ screen, passage, now, live }: { screen: Screen; passage: PassageView | null; now: number; live: boolean }) {
  switch (screen.kind) {
    case "idle":
      return (
        <div className="idle">
          {live ? <div className="viewfinder-slot" /> : <QrFrame />}
          <div>
            <p className="big-line">Đưa mã QR vào đầu đọc</p>
            <p className="sub-line">
              {live ? "Giữ mã QR trên điện thoại trong khung camera, cách 15–25 cm" : "Mở ứng dụng TMC trên điện thoại, đưa màn hình cách đầu đọc 10–15 cm"}
            </p>
          </div>
        </div>
      );
    case "checking":
      return <p className="big-line">Đang kiểm tra…</p>;
    case "granted": {
      const d = screen.result.decision;
      return (
        <div className="verdict">
          <Mark ok />
          <div>
            <p className="verdict-word">MỜI QUA</p>
            <p className="verdict-detail">
              {d.employeeId}
              {d.direction ? ` · ${DIRECTION_TEXT[d.direction]}` : ""}
              {screen.result.retried ? " · gửi lại" : ""}
            </p>
            <PassageLine passage={passage} now={now} />
          </div>
        </div>
      );
    }
    case "unlock-failed":
      return (
        <div className="verdict">
          <Mark ok={false} />
          <div>
            <p className="verdict-word">LỖI BARIE</p>
            <p className="verdict-detail">Đã xác nhận {screen.result.decision.employeeId}, nhưng barie bị lỗi. Vui lòng báo bảo vệ.</p>
            <p className="verdict-code">TURNSTILE {screen.result.unlock}</p>
          </div>
        </div>
      );
    case "denied": {
      const reason = screen.result.decision.reason;
      return (
        <div className="verdict">
          <Mark ok={false} />
          <div>
            <p className="verdict-word">KHÔNG HỢP LỆ</p>
            <p className="verdict-detail">{reason ? DENY_TEXT[reason] : "Không được phép qua cổng"}</p>
            {reason && <p className="verdict-code">{reason}</p>}
          </div>
        </div>
      );
    }
    case "error":
      return (
        <div className="verdict">
          <div>
            <p className="verdict-word">HỆ THỐNG BẬN</p>
            <p className="verdict-detail">Cổng vẫn khóa. Vui lòng quét lại sau vài giây.</p>
            <p className="verdict-code">{screen.code}</p>
          </div>
        </div>
      );
  }
}

function PassageLine({ passage, now }: { passage: PassageView | null; now: number }) {
  if (!passage) return null;
  switch (passage.state) {
    case "waiting":
      return <p className="passage">Cổng đang mở · còn {Math.max(0, Math.ceil((passage.deadline - now) / 1000))} s</p>;
    case "passed":
      return <p className="passage">Đã qua cổng</p>;
    case "not-passed":
    case "timeout":
      return <p className="passage">Không ai qua, cổng đã khóa lại</p>;
  }
}

function ScreenFoot({ screen }: { screen: Screen }) {
  if (screen.kind === "idle" || screen.kind === "checking") {
    return <div className="screen-foot">TMC Manufacturing · Nhà máy Bình Dương</div>;
  }
  const slow = screen.rttMs > 2000;
  return (
    <div className="screen-foot tabular">
      <span className={slow ? "slow" : undefined}>phản hồi {Math.round(screen.rttMs)} ms</span>
    </div>
  );
}

function Mark({ ok }: { ok: boolean }) {
  return (
    <svg className="mark" viewBox="0 0 64 64" aria-hidden>
      <circle cx="32" cy="32" r="29" fill="none" stroke="currentColor" strokeWidth="5" />
      {ok ? (
        <path d="M18 33 L28 43 L47 22" fill="none" stroke="currentColor" strokeWidth="6" strokeLinecap="square" />
      ) : (
        <path d="M21 21 L43 43 M43 21 L21 43" fill="none" stroke="currentColor" strokeWidth="6" strokeLinecap="square" />
      )}
    </svg>
  );
}

/** Viewfinder corners, the usual hint printed next to a QR reader. */
function QrFrame() {
  return (
    <svg className="qr-frame" viewBox="0 0 80 80" aria-hidden>
      <path d="M4 22 V4 H22 M58 4 H76 V22 M76 58 V76 H58 M22 76 H4 V58" fill="none" stroke="currentColor" strokeWidth="4" />
      <rect x="20" y="38" width="40" height="3" fill="currentColor" className="scanline" />
    </svg>
  );
}
