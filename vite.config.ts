import { defineConfig } from "vite";

// Vite picks port 5173 by default; we set host/port explicitly so the
// `/monitor open` slash command can predict the URL without reading any
// runtime state.
export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
  build: {
    target: "es2022",
  },
});
