import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig(({ command }) => ({
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  build: { outDir: '../../dist/apps/web', emptyOutDir: true },
  ...(command === 'build' && {
    envDir: false,
    envPrefix: [],
    publicDir: false,
    css: { postcss: {} },
  }),
}));
