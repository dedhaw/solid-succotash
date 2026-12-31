import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { excalidrawAssets } from "./vite-excalidraw-assets";

// Test tiers. Fast tests run everywhere; slow ones (`*.slow.test.ts[x]`) only
// with `make test-slow` / `make test-all` and in the production checks.
const tier = process.env.TEST_TIER ?? "fast";
const slowTests = "src/**/*.slow.test.{ts,tsx}";
const allTests = "src/**/*.test.{ts,tsx}";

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
    include: [tier === "slow" ? slowTests : allTests],
    exclude: ["**/node_modules/**", "**/dist/**", ...(tier === "fast" ? [slowTests] : [])],
    // Generous, so a loaded CI runner does not turn a slow render into a failure.
    testTimeout: 15000,
    setupFiles: ["./src/test/setup.ts"],
    // Styles are not applied; a test can still read a sheet with `?raw`.
    css: { include: [/\.css\?raw$/] },
    restoreMocks: true,
    // Only with `--coverage` (`make coverage`). Lists untested files too, at 0%.
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.test.{ts,tsx}",
        "src/test/**",
        "src/**/*.testing.ts",
        "src/**/testing.ts",
      ],
      reporter: ["text", "html", "json-summary"],
      reportsDirectory: "coverage",
    },
  },
});
