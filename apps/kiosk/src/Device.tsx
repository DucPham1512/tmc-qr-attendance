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

/** The kiosk's camera reader (Webcam.tsx): live view and on/off toggle on the gate screen. */
export interface DeviceCamera {
  readonly enabled: boolean;
  readonly mirrored: boolean;
  readonly error: string;
  readonly videoRef: RefObject<HTMLVideoElement | null>;
  toggle(): void;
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
  const idle = screen.kind === "idle";
  return (
    <div className="bezel">
      <div className="bezel-top">
        <span className="bezel-model">TMC-K7 · {gateId || "----"}</span>
        <span className={`led ${LED[screen.kind]}`} aria-hidden />
      </div>
      <div className={`screen screen-${screen.kind}`} role="status" aria-live="assertive">
        <div className="screen-bar">
          <span>
            <b>{gateId || "No gate selected"}</b>
            {gateMode ? ` · ${MODE_TEXT[gateMode] ?? gateMode}` : ""}
          </span>
          <span className="tabular">{clockText(new Date(now))}</span>
        </div>
        <div className="screen-body">
          <ScreenBody screen={screen} passage={passage} now={now} camera={camera} />
          {/* Stays mounted so decoding continues behind the result screens; only shown on the idle screen. */}
          {camera && (
            <div className={`viewfinder${live ? "" : " viewfinder-off"}${idle ? "" : " viewfinder-hidden"}`}>
              {live && <video ref={camera.videoRef} muted playsInline className={camera.mirrored ? "mirrored" : undefined} />}
              <QrFrame />
              <button
                type="button"
                className={live ? "cam-toggle" : "cam-toggle cam-toggle-off"}
                onClick={camera.toggle}
                aria-pressed={live}
                aria-label={live ? "Turn camera off" : "Turn camera on"}
                title={live ? "Turn camera off" : "Turn camera on"}
                tabIndex={idle ? 0 : -1}
              >
                <CameraIcon off={!live} />
              </button>
            </div>
          )}
        </div>
        <ScreenFoot screen={screen} />
      </div>
    </div>
  );
}

function ScreenBody({ screen, passage, now, camera }: { screen: Screen; passage: PassageView | null; now: number; camera?: DeviceCamera }) {
  switch (screen.kind) {
    case "idle":
      return (
        <div className="idle">
          {camera ? <div className="viewfinder-slot" /> : <QrFrame />}
          <div>
            <p className="big-line">Present your QR code</p>
            <p className="sub-line">
              {camera?.error
                ? `Camera: ${camera.error}`
                : camera?.enabled
                  ? "Hold the QR code on your phone inside the camera frame, 15–25 cm away"
                  : camera
                    ? "The camera is off. Press the camera button to turn the reader on."
                    : "Open the TMC app on your phone and hold the screen 10–15 cm from the reader"}
            </p>
          </div>
        </div>
      );
    case "checking":
      return <p className="big-line">Checking…</p>;
    case "granted": {
      const d = screen.result.decision;
      return (
        <div className="verdict">
          <Mark ok />
          <div>
            <p className="verdict-word">PLEASE PASS</p>
            <p className="verdict-detail">
              {d.employeeId}
              {d.direction ? ` · ${DIRECTION_TEXT[d.direction]}` : ""}
              {screen.result.retried ? " · resent" : ""}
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
            <p className="verdict-word">GATE FAULT</p>
            <p className="verdict-detail">{screen.result.decision.employeeId} was verified, but the turnstile failed. Please call security.</p>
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
            <p className="verdict-word">ACCESS DENIED</p>
            <p className="verdict-detail">{reason ? DENY_TEXT[reason] : "Not allowed through this gate"}</p>
            {reason && <p className="verdict-code">{reason}</p>}
          </div>
        </div>
      );
    }
    case "error":
      return (
        <div className="verdict">
          <div>
            <p className="verdict-word">SYSTEM BUSY</p>
            <p className="verdict-detail">The gate stays locked. Please scan again in a few seconds.</p>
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
      return <p className="passage">Gate open · {Math.max(0, Math.ceil((passage.deadline - now) / 1000))} s left</p>;
    case "passed":
      return <p className="passage">Passed through</p>;
    case "not-passed":
    case "timeout":
      return <p className="passage">Nobody passed, the gate locked again</p>;
  }
}

function ScreenFoot({ screen }: { screen: Screen }) {
  if (screen.kind === "idle" || screen.kind === "checking") {
    return <div className="screen-foot">TMC Manufacturing</div>;
  }
  const slow = screen.rttMs > 2000;
  return (
    <div className="screen-foot tabular">
      <span className={slow ? "slow" : undefined}>response {Math.round(screen.rttMs)} ms</span>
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

/** Camera, or camera with a slash when the reader is off. */
function CameraIcon({ off }: { off: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 10l5-3v10l-5-3" />
      <rect x="3" y="6" width="12" height="12" rx="2" />
      {off && <path d="M2 2l20 20" />}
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
