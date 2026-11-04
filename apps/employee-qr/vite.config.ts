import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    strictPort: true,
    // Calls to /api and /health go to the site-api, so the browser needs no CORS setup.
    proxy: { "/api": "http://localhost:3000", "/health": "http://localhost:3000" },
  },
});
