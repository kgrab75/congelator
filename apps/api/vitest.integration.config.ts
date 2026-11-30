import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/database.integration.ts'],
    experimental: { viteModuleRunner: false, nodeLoader: false },
    hookTimeout: 180_000,
    testTimeout: 30_000,
  },
});
