import { defineConfig } from '@playwright/test'
const port = Number(process.env.IRIS_WORLDS_TEST_PORT || 41857)
const baseURL = 'http://127.0.0.1:' + port
export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  timeout: 40000,
  expect: { timeout: 8000 },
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
