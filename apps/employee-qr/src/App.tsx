// Employee QR page (task C8, owner: M3; token generator from @tmc/identity-qr, task C4).
// To build: show the dynamic QR and refresh it every 30–60 s.
import { QRCodeSVG } from "qrcode.react";

export default function App() {
  const placeholderPayload = "TMC-DEMO-PLACEHOLDER";
  return (
    <main style={{ fontFamily: "system-ui", padding: 24 }}>
      <h1>My TMC QR</h1>
      <QRCodeSVG value={placeholderPayload} size={220} />
      <p>Placeholder — dynamic token not implemented yet.</p>
    </main>
  );
}
