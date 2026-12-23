// The end-to-end test (PLAN P6-5): `npm run e2e`. Playwright starts the API
// with `dev-local --e2e` (a fresh embedded database, the seeded accounts and
// villas, payments taken by an in-memory PayPal stand-in) and the front end
// (built, then served by `vite preview`), on ports of their own, so a running
// `npm run dev:local` and `npm run dev` are left alone. Neither is reused:
// every run starts both.
//
// Locally it drives the Chrome installed on this computer. CI uses
// Playwright's own Chromium (`npx playwright install --with-deps chromium`);
// without Chrome, install that and set PLAYWRIGHT_CHANNEL=chromium.
import { defineConfig, devices } from "@playwright/test";

const API_PORT = 4100;
const WEB_PORT = 5174;
const DB_PORT = 54339;
const WEB_ORIGIN = `http://localhost:${WEB_PORT}`;
const WEB_DIST = ".test-tools/e2e-dist";
const channel = process.env.CI ? undefined : process.env.PLAYWRIGHT_CHANNEL || "chrome";

export default defineConfig({
  testDir: "e2e",
  // One database for the run: tests go one at a time.
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  outputDir: ".test-tools/e2e-results",
  reporter: [["list"], ["html", { open: "never", outputFolder: ".test-tools/e2e-report" }]],
  use: {
    baseURL: WEB_ORIGIN,
    locale: "en-US",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chrome", use: { ...devices["Desktop Chrome"], channel } }],
  webServer: [
    {
      name: "api",
      command: "node scripts/harness/dev-local.mjs --e2e",
      url: `http://localhost:${API_PORT}/api/health`,
      env: {
        PORT: String(API_PORT),
        DEV_PG_PORT: String(DB_PORT),
        CORS_ORIGIN: WEB_ORIGIN,
        FRONTEND_ORIGIN: WEB_ORIGIN,
      },
      reuseExistingServer: false,
      // The first run sets up PostgreSQL and applies every migration.
      timeout: 180_000,
      gracefulShutdown: { signal: "SIGINT", timeout: 10_000 },
      // In CI the server's lines (printed emails, jobs) help explain a failure.
      stdout: process.env.CI ? "pipe" : "ignore",
    },
    {
      // The production build, as deployed, served by `vite preview`. Not the
      // dev server: that shares its dependency cache with a running
      // `npm run dev` and can stall rebuilding it.
      name: "web",
      command: `npx vite build --outDir ${WEB_DIST} --emptyOutDir && npx vite preview --outDir ${WEB_DIST} --port ${WEB_PORT} --strictPort`,
      url: WEB_ORIGIN,
      env: { VITE_API_BASE_URL: `http://localhost:${API_PORT}` },
      reuseExistingServer: false,
      timeout: 180_000,
    },
  ],
});
