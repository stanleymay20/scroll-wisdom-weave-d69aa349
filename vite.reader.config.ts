import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react-swc';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { nativeAssetDigest } from './scripts/native-beta-config.mjs';
import config from './capacitor.config';

const outDir = path.resolve('dist-native.local');
export default defineConfig({
  root: path.resolve('native-reader'),
  publicDir: false,
  envDir: false,
  resolve: { alias: { '@': path.resolve('src') } },
  build: { outDir, emptyOutDir: true },
  plugins: [
    react(),
    {
      name: 'offline-reader-local-styles', enforce: 'pre',
      load(id) {
        // Keep the authoritative design tokens; omit its remote font import only in this package.
        if (id.split('?')[0] === path.resolve('src/index.css')) return readFileSync('src/index.css', 'utf8').replace(/@import\s+url\([^\n]+\);/g, '');
      },
    },
    {
      name: 'offline-reader-identity',
      generateBundle(_options, bundle) {
        for (const value of Object.values(bundle)) {
          if (value.type === 'chunk' && Object.keys(value.modules).some(id => /integrations\/supabase\/client|supabase-js|AuthContext/.test(id))) {
            throw new Error('Offline reader cannot include auth or a connected backend client.');
          }
        }
      },
      closeBundle() {
        if (!existsSync(path.join(outDir, 'index.html'))) return;
        const walk = (dir: string): Array<[string, Buffer]> => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
          const target = path.join(dir, entry.name);
          return entry.isDirectory() ? walk(target) : [[path.relative(outDir, target), readFileSync(target)] as [string, Buffer]];
        });
        writeFileSync(path.join(outDir, 'native-beta.json'), JSON.stringify({
          schemaVersion: 1, environment: 'offline-reader-beta', distributable: true,
          distribution: 'debug-beta-only', appId: config.appId, network: false,
          sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
          assetsSha256: nativeAssetDigest(walk(outDir)),
        }, null, 2));
      },
    } satisfies Plugin,
  ],
});