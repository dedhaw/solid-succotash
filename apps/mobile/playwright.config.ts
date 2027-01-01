import { defineConfig, devices } from "@playwright/test";

/**
 * The iPhone app's UI, as the built app shows it, in WebKit with a phone's
 * screen and touch, against a real daemon. See e2e/README.md.
 */
const port = Number(process.env.E2E_UI_PORT ?? 1630);

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/setup.ts",
  workers: process.env.CI ? 2 : 4,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // One that passes the second time is listed as flaky, not hidden.
  retries: process.env.CI ? 1 : 0,
  timeout: 30_000,
  expect: { timeout: 7_500 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "iphone", use: { ...devices["iPhone 15"] } },
    {
      name: "iphone-landscape",
      use: { ...devices["iPhone 15 landscape"] },
      testMatch: /layout\.spec\.ts/,
    },
  ],
  webServer: {
    command: `npx vite preview --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
  },
});
