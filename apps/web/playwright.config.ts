import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  use: { ...devices['Desktop Chrome'], baseURL: 'http://127.0.0.1:4180' },
  webServer: {
    command: 'node ../api/test/browser-server.mjs',
    url: 'http://127.0.0.1:4180',
    timeout: 120_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
  },
});
