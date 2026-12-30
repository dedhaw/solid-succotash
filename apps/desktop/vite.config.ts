import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { excalidrawAssets } from "./vite-excalidraw-assets";

// Tauri expects a fixed port and fails if it is taken.
const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react(), excalidrawAssets()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    css: false,
    restoreMocks: true,
  },
});
