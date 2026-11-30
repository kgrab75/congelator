import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Node 24 can strip the test types and load the emitted API directly.
    experimental: { viteModuleRunner: false, nodeLoader: false },
  },
});
