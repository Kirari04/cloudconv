import { defineConfig, devices } from '@playwright/test';

// Override CLOUDCONV_E2E_PORT to run against an isolated server. When a fresh server is
// started it gets its own throwaway data directory, so runs never touch dev data.
const port = process.env.CLOUDCONV_E2E_PORT || '3000';
const dataDir = `test-results/e2e-data-${port}`;
const baseURL = `http://localhost:${port}`;

export default defineConfig({
  testDir: './web/e2e',
  timeout: 90_000,
  // One worker: the server enforces per-IP upload limits that parallel projects would share.
  workers: 1,
  webServer: {
    command: [
      `rm -rf ${dataDir} && mkdir -p ${dataDir}/uploads ${dataDir}/converted &&`,
      `CLOUDCONV_ADDR=:${port} CLOUDCONV_DB_PATH=${dataDir}/playwright.db CLOUDCONV_UPLOAD_DIR=${dataDir}/uploads`,
      `CLOUDCONV_CONVERTED_DIR=${dataDir}/converted CLOUDCONV_SETUP_TOKEN=playwright-token go run .`
    ].join(' '),
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000
  },
  use: {
    baseURL,
    trace: 'on-first-retry'
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } }
  ]
});
