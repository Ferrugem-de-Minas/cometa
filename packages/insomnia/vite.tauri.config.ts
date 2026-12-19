/**
 * Vite config for the Tauri build of Cometa.
 * The upstream renderer relied on Electron's nodeIntegration; here every Node
 * built-in and Electron API is replaced by a browser polyfill or by a shim that
 * talks to the Rust backend (see src/tauri/).
 */
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';
import { nodePolyfills } from 'vite-plugin-node-polyfills';

const shim = (name: string) => path.join(__dirname, 'src/tauri/shims', name);

export default defineConfig(({ mode }) => {
  const __DEV__ = mode !== 'production';
  return {
    mode,
    root: path.join(__dirname, 'src'),
    base: './',
    clearScreen: false,
    define: {
      __DEV__: JSON.stringify(__DEV__),
      'process.env.NODE_ENV': JSON.stringify(mode),
      'process.type': JSON.stringify('renderer'),
      'process.env.INSOMNIA_ENV': JSON.stringify(mode),
    },
    server: { port: 1420, strictPort: true, watch: { ignored: ['**/src-tauri/**'] } },
    resolve: {
      alias: [
        { find: /^electron$/, replacement: shim('electron.ts') },
        { find: /^(node:)?process(\/browser(\.js)?)?$/, replacement: shim('process.ts') },
        { find: /^(node:)?fs\/promises$/, replacement: shim('fs-promises.ts') },
        { find: /^(node:)?fs$/, replacement: shim('fs.ts') },
        { find: /^(node:)?os$/, replacement: shim('os.ts') },
        { find: /^(node:)?path$/, replacement: shim('path.ts') },
        { find: /^(node:)?child_process$/, replacement: shim('empty.ts') },
        { find: /^(node:)?(net|tls|dns|worker_threads|module|readline|cluster|dgram|inspector|v8|perf_hooks)$/, replacement: shim('empty.ts') },
        { find: /^@getinsomnia\/node-libcurl$/, replacement: shim('node-libcurl.ts') },
        { find: /^electron-log(\/.*)?$/, replacement: shim('electron-log.ts') },
        { find: /^@sentry\/electron(\/.*)?$/, replacement: shim('sentry.ts') },
        { find: /^@segment\/analytics-node$/, replacement: shim('empty.ts') },
        { find: /^mocha$/, replacement: shim('mocha.ts') },
        { find: /^@grpc\/grpc-js$/, replacement: shim('grpc-js.ts') },
      ],
    },
    build: {
      outDir: path.join(__dirname, 'dist'),
      emptyOutDir: true,
      sourcemap: false,
      chunkSizeWarningLimit: 20000,
      target: 'es2022',
      rollupOptions: {
        input: {
          mainWindow: path.join(__dirname, 'src/index.html'),
          scriptHost: path.join(__dirname, 'src/script-host.html'),
        },
      },
    },
    plugins: [
      {
        // Keep nedb's database files on disk through the Rust bridge.
        name: 'cometa-nedb-storage',
        enforce: 'pre',
        resolveId(source, importer) {
          if (importer && importer.includes('@seald-io/nedb') && /\/storage(\.browser)?\.js$/.test(source)) {
            return shim('nedb-storage.ts');
          }
          return null;
        },
      },
      nodePolyfills({
        include: ['crypto', 'stream', 'zlib', 'buffer', 'util', 'events', 'url', 'querystring', 'assert', 'string_decoder', 'timers', 'http', 'https', 'punycode', 'constants', 'vm'],
        globals: { Buffer: true, global: true, process: false },
        protocolImports: true,
      }),
      react(),
    ],
    worker: { format: 'es' },
  };
});
