import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';

/** Inject the hashed build outputs into dist/web/sw.js so the SW precaches the real app shell. */
function swPrecachePlugin(): Plugin {
  return {
    name: 'sw-precache-assets',
    apply: 'build',
    closeBundle() {
      const outDir = path.resolve(__dirname, 'dist/web');
      const assetsDir = path.join(outDir, 'assets');
      const swPath = path.join(outDir, 'sw.js');
      if (!fs.existsSync(swPath) || !fs.existsSync(assetsDir)) return;
      const urls = fs
        .readdirSync(assetsDir)
        .filter((f) => /\.(js|css|woff2?|png|svg|webp)$/i.test(f))
        .map((f) => `/assets/${f}`);
      if (urls.length === 0) throw new Error('sw-precache: no hashed JS/CSS assets found in dist/web/assets');
      const src = fs.readFileSync(swPath, 'utf8');
      const marker = 'const PRECACHE_ASSETS = [];';
      if (!src.includes(marker)) throw new Error('sw-precache: PRECACHE_ASSETS placeholder missing from sw.js');
      const output = src.replace(marker, `const PRECACHE_ASSETS = ${JSON.stringify(urls)};`);
      if (output === src) throw new Error('sw-precache: failed to inject precache asset list');
      fs.writeFileSync(swPath, output, 'utf8');
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname, 'web'),
  publicDir: path.resolve(__dirname, 'web/public'),
  plugins: [react(), swPrecachePlugin()],
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'shared'),
    },
  },
  server: {
    port: 5187,
    host: '127.0.0.1',
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8797',
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist/web'),
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
});
