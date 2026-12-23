import { defineConfig, devices } from '@playwright/test';
import { PORT, BASE_URL, DB_FILE, ADMIN_TOKEN } from './tests/support/env.js';

// Node's built-in SQLite prints an "experimental" warning; keep test output clean.
process.env.NODE_NO_WARNINGS = '1';

export default defineConfig({
  testDir: 'tests',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'node --disable-warning=ExperimentalWarning tests/support/server.js',
    url: `${BASE_URL}/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { PORT: String(PORT), DB_FILE, ADMIN_TOKEN, WORKERS: '4', PIN_LOCK_MS: '60000' },
  },
  projects: [
    // Server rules: idempotency, concurrency, limits, PIN lockout, refunds, ledger.
    { name: 'api', testMatch: /api[\\/].*\.spec\.js$/ },
    // The real UI in a desktop browser and on a phone-sized touch screen.
    { name: 'desktop', testMatch: /ui[\\/].*\.spec\.js$/, use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } } },
    { name: 'mobile', testMatch: /ui[\\/].*\.spec\.js$/, use: { ...devices['Pixel 7'] } },
  ],
});
