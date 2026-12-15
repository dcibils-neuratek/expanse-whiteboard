import { defineConfig } from "@playwright/test";

// End-to-end tests run real browsers against `wrangler dev`, which runs the Worker and
// its Durable Objects locally. Nothing here touches the deployed board.
const PORT = 8788;

export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1280, height: 800 },
    trace: "off",
  },
  webServer: {
    command: `npx wrangler dev --port ${PORT} --ip 127.0.0.1 --var EMAIL_DRY_RUN:1 --var EMAIL_DOMAINS:example.com --var AI_MOCK:1`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: { WRANGLER_SEND_METRICS: "false" },
  },
});
