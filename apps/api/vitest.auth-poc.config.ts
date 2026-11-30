import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [swc.vite({
    swcrc: false,
    jsc: {
      parser: { syntax: 'typescript', decorators: true },
      transform: { legacyDecorator: true, decoratorMetadata: true },
    },
    module: { type: 'es6' },
  })],
  test: {
    include: ['test/auth-poc.integration.ts'],
    hookTimeout: 180_000,
    testTimeout: 30_000,
  },
});
