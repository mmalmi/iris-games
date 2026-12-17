import { cpus } from 'node:os'
import { defineConfig } from '@playwright/test'
const port = Number(process.env.IRIS_WORLDS_TEST_PORT || 41857)
const baseURL = 'http://127.0.0.1:' + port
const defaultWorkers = Math.max(2, Math.min(process.env.CI ? 4 : 5, Math.floor(cpus().length / 2)))
const workers = Number(process.env.IRIS_E2E_WORKERS) || defaultWorkers
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  globalSetup: './e2e/global-setup.ts',
  workers,
  timeout: 40000,
  expect: { timeout: 8000 },
  // Schedule the longest sandbox specs first so workers stay saturated instead of waiting on a late 15s tail.
  projects: [
    { name: 'sandbox', testMatch: /sandbox\.spec\.ts$/ },
    { name: 'app', testIgnore: /sandbox\.spec\.ts$/ },
  ],
  use: {
    // The headless shell rejects pointer lock. Use the full browser.
    channel: 'chromium',
    baseURL,
    viewport: { width: 1170, height: 760 },
    launchOptions: { args: ['--enable-unsafe-swiftshader'] },
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'pnpm preview --port ' + port + ' --strictPort',
    url: baseURL,
    reuseExistingServer: false,
  },
})
