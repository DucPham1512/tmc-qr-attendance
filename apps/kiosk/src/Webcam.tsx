// Camera QR reader: decodes the phone's QR from the webcam with jsQR and hands the payload to the same
// path as the keyboard-wedge reader. getUserMedia needs a secure context; the kiosk runs on localhost.
// useQrCamera owns the stream and the decode loop; the gate screen shows the video and the on/off toggle
// (Device.tsx); in development the operator panel also shows CameraDiagnostics.
import jsQR from "jsqr";
import { useEffect, useRef, useState, type RefObject } from "react";

// The signed token makes a dense QR (69x69 modules). Decode frames at the camera's full resolution:
// downscaling a blurred webcam frame loses it, and jsQR needs ~60 ms for a 1080p frame.
const SCAN_GAP_MS = 120;
const VIDEO: MediaTrackConstraints = { width: { ideal: 1920 }, height: { ideal: 1080 } };
const SAME_CODE_IGNORE_MS = 5_000; // the phone stays in view: do not resend the token it is still showing
const AFTER_SCAN_PAUSE_MS = 1_500;

export interface CameraStats {
  readonly width: number;
  readonly height: number;
  readonly decodeMs: number;
  readonly seenAt: number | null;
  readonly error: string;
}

type CamState = { kind: "off" } | { kind: "starting" } | { kind: "on"; mirrored: boolean } | { kind: "error"; message: string };

export interface QrCamera {
  readonly enabled: boolean;
  readonly state: CamState;
  readonly videoRef: RefObject<HTMLVideoElement | null>;
  readonly mirrored: boolean;
  readonly devices: readonly MediaDeviceInfo[];
  readonly deviceId: string;
  readonly stats: CameraStats | null;
  /** Why the camera could not start, for the gate screen; empty when it is fine. */
  readonly error: string;
  toggle(): void;
  selectDevice(id: string): void;
}

export function useQrCamera(onScan: (payload: string) => void): QrCamera {
  const [state, setState] = useState<CamState>({ kind: "off" });
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [stats, setStats] = useState<CameraStats | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  const enabled = state.kind !== "off" && state.kind !== "error";

  useEffect(() => {
    if (!enabled) return;
    let stream: MediaStream | null = null;
    let timer: number | undefined;
    let stopped = false;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    let lastCode = "";
    let lastSeenAt = 0;
    let pausedUntil = 0;
    let seenAt: number | null = null;
    let lastStatsAt = 0;

    const tick = () => {
      if (stopped) return;
      const video = videoRef.current;
      const now = performance.now();
      if (ctx && video && video.readyState >= video.HAVE_CURRENT_DATA && video.videoWidth > 0 && now >= pausedUntil && !document.hidden) {
        let error = "";
        try {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          ctx.drawImage(video, 0, 0);
          const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: "dontInvert" });
          const payload = code?.data.trim();
          if (payload) {
            seenAt = Date.now();
            const repeat = payload === lastCode && now - lastSeenAt < SAME_CODE_IGNORE_MS;
            lastCode = payload;
            lastSeenAt = now;
            if (!repeat) {
              pausedUntil = now + AFTER_SCAN_PAUSE_MS;
              onScanRef.current(payload);
            }
          }
        } catch (e) {
          error = String(e); // keep scanning: one bad frame must not stop the reader
        }
        if (error || now - lastStatsAt > 500) {
          lastStatsAt = now;
          setStats({ width: canvas.width, height: canvas.height, decodeMs: performance.now() - now, seenAt, error });
        }
      }
      timer = window.setTimeout(tick, SCAN_GAP_MS);
    };

    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setState({ kind: "error", message: "This browser does not allow camera access here (needs localhost or https)." });
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: deviceId ? { ...VIDEO, deviceId: { exact: deviceId } } : VIDEO,
          audio: false,
        });
      } catch (error) {
        const name = error instanceof DOMException ? error.name : "";
        const message =
          name === "NotAllowedError" ? "Camera permission has not been granted to this page." : name === "NotFoundError" ? "No camera found." : `Could not open the camera: ${String(error)}`;
        if (!stopped) setState({ kind: "error", message });
        return;
      }
      if (stopped) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        await video.play().catch(() => undefined);
      }
      const facing = stream.getVideoTracks()[0]?.getSettings().facingMode;
      setState({ kind: "on", mirrored: facing !== "environment" });
      // Labels are only readable once permission is granted.
      const all = await navigator.mediaDevices.enumerateDevices();
      if (!stopped) setDevices(all.filter((d) => d.kind === "videoinput"));
      tick();
    })();

    return () => {
      stopped = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
      if (videoRef.current) videoRef.current.srcObject = null;
      setStats(null);
    };
  }, [enabled, deviceId]);

  return {
    enabled,
    state,
    videoRef,
    mirrored: state.kind === "on" && state.mirrored,
    devices,
    deviceId,
    stats,
    error: state.kind === "error" ? state.message : "",
    toggle: () => setState(enabled ? { kind: "off" } : { kind: "starting" }),
    selectDevice: setDeviceId,
  };
}

/** Developer diagnostics: camera picker and what the decoder currently sees. The on/off toggle is on the gate screen. */
export function CameraDiagnostics({ camera }: { camera: QrCamera }) {
  const { enabled, state, devices, deviceId, stats } = camera;
  return (
    <div className="cam">
      <div className="row">
        <span className="row-label">Camera</span>
        {!enabled ? (
          <span className="muted">Off (turn it on with the camera button on the gate screen)</span>
        ) : devices.length > 1 ? (
          <select value={deviceId} onChange={(e) => camera.selectDevice(e.target.value)} aria-label="Choose camera">
            <option value="">Default</option>
            {devices.map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `Camera ${i + 1}`}
              </option>
            ))}
          </select>
        ) : (
          <span className="muted">{devices[0]?.label || "Default camera"}</span>
        )}
      </div>
      {state.kind === "starting" && <p className="hint">Opening camera…</p>}
      {enabled && stats && (
        <p className={stats.error ? "hint cam-error tabular" : "hint tabular"}>
          {stats.width}×{stats.height} · decode {Math.round(stats.decodeMs)} ms ·{" "}
          {stats.seenAt ? `code read at ${new Date(stats.seenAt).toLocaleTimeString("en-GB")}` : "no QR code seen yet"}
          {stats.error && ` · error: ${stats.error}`}
        </p>
      )}
    </div>
  );
}
