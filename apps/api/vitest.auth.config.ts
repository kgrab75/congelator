import { defineConfig } from 'vitest/config';
import config from './vitest.auth-poc.config.js';

export default defineConfig({
  ...config,
  test: { ...config.test, include: ['test/auth.integration.ts'] },
});
