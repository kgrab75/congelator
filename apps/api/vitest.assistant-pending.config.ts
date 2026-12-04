import { defineConfig } from 'vitest/config';
import config from './vitest.integration.config.js';

export default defineConfig({
  ...config,
  test: { ...config.test, include: ['test/assistant-pending.integration.ts'] },
});
