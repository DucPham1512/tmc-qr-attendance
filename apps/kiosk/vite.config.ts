import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Calls to /api and /health go to the site-api, so the browser needs no CORS setup.
const proxy = { "/api": "http://localhost:3000", "/health": "http://localhost:3000" };

export default defineConfig({
  plugins: [react()],
  // npm run dev: dev server with the developer panels.
  server: { port: 5173, strictPort: true, proxy },
  // npm start: the production build (developer panels left out) served on the same port.
  preview: { port: 5173, strictPort: true, proxy },
});
