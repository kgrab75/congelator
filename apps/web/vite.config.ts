import { readFileSync } from 'node:fs';
import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const icons = [192, 512].map((size) => ({
  src: `icon-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: 'any maskable',
}));

function applicationIcons(): Plugin {
  return {
    name: 'congelator-application-icons',
    generateBundle() {
      for (const { src } of icons) {
        this.emitFile({ type: 'asset', fileName: src, source: readFileSync(new URL(`./src/assets/${src}`, import.meta.url)) });
      }
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [react(), tailwind(), applicationIcons(), VitePWA({
    injectRegister: false,
    registerType: 'autoUpdate',
    manifest: {
      id: '/', name: 'Congelator', short_name: 'Congelator', lang: 'fr', start_url: '/', scope: '/',
      display: 'standalone', theme_color: '#111f37', background_color: '#f0f5fa', icons,
    },
    workbox: {
      globPatterns: ['index.html', 'assets/**/*.{js,css,woff2}', 'icon-*.png'],
      navigateFallback: '/index.html',
      navigateFallbackDenylist: [/^\/api(?:\/|\?|$)/],
      runtimeCaching: [],
      cleanupOutdatedCaches: true,
      skipWaiting: true,
      clientsClaim: true,
    },
  })],
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:3000' } },
  },
  build: { outDir: '../../dist/apps/web', emptyOutDir: true },
  ...(command === 'build' && {
    envDir: false,
    envPrefix: [],
    publicDir: false,
    css: { postcss: {} },
  }),
}));
