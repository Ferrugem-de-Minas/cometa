// Order matters: process/global polyfills first, then the bridge, then the app.
import './process-setup';

import { invoke } from '@tauri-apps/api/core';

import './require';

import { installBridge } from './bridge/main-api';

// Forward webview errors to the terminal (useful when debugging the app).
const forward = (level: string, args: unknown[]) => {
  try {
    const text = args.map(a => (a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    invoke('js_log', { level, message: text.slice(0, 4000) }).catch(() => {});
  } catch {
    // ignore
  }
};
for (const level of ((window as any).__COMETA_ENV__?.debug ? ['error', 'warn', 'log', 'info'] : ['error', 'warn']) as ('error' | 'warn' | 'log' | 'info')[]) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    original(...args);
    forward(level, args);
  };
}
window.addEventListener('error', e => forward('uncaught', [e.error || e.message]));
window.addEventListener('unhandledrejection', e => forward('unhandledrejection', [e.reason]));

installBridge();

import('./bridge/file-input').then(m => m.installFileInputBridge());

async function start() {
  const { mainBootstrap } = await import('./main-bootstrap');
  await mainBootstrap();
  const { ensureLocalSession } = await import('./local-account');
  await ensureLocalSession();
  await import('../renderer');
}

start().catch(err => {
  console.error('[cometa] failed to start', err);
  const root = document.getElementById('root');
  if (root) {
    root.innerHTML = `<pre style="color:#f88;padding:24px;white-space:pre-wrap">Falha ao iniciar o Cometa:\n${String(err?.message || err)}\n${String(err?.stack || '')}</pre>`;
  }
});
