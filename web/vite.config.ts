import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));
const api = "http://localhost:8080";

export default defineConfig({
  root,
  plugins: [react(), tailwindcss()],
  build: { outDir: "../dist/public", emptyOutDir: true },
  server: { port: 5173, proxy: { "/api": api, "/ws": { target: api, ws: true } } },
});
