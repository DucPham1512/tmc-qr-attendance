// Kiosk simulator (task C8, owner: M3).
// To build: scan input (paste the QR payload), green/red result, measured response time (NFR-1: <= 2 s).
import { useEffect, useState } from "react";

export default function App() {
  const [api, setApi] = useState("checking...");

  useEffect(() => {
    fetch("/health")
      .then((r) => r.json())
      .then((b: { status: string }) => setApi(b.status))
      .catch(() => setApi("unreachable — is site-api running?"));
  }, []);

  return (
    <main style={{ fontFamily: "system-ui", padding: 24 }}>
      <h1>TMC Kiosk Simulator</h1>
      <p>site-api: {api}</p>
    </main>
  );
}
