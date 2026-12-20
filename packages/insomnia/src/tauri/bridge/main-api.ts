/**
 * Implementation of the `window.main`, `window.app`, `window.dialog`,
 * `window.shell` and `window.clipboard` objects that upstream exposed from the
 * Electron preload script. Here they call Tauri commands directly.
 */
import { tr } from '../../common/i18n';
import { invoke } from '@tauri-apps/api/core';

import { getPath } from '../env';
import electron, { emitToRenderer, ipcRenderer } from '../shims/electron';
import { showOpenDialog, showSaveDialog } from './dialog';
import { runScriptInHiddenFrame } from './script-runner';

let timing: typeof import('../../main/network/request-timing') | null = null;
const getTiming = async () => (timing ??= await import('../../main/network/request-timing'));

export function installBridge() {
  const main: any = {
    // --- request timing (ported unchanged from main/network/request-timing) ---
    startExecution: async (o: { requestId: string }) => (await getTiming()).startExecution(o.requestId),
    addExecutionStep: async (o: { requestId: string; stepName: string }) => (await getTiming()).addExecutionStep(o.requestId, o.stepName),
    completeExecutionStep: async (o: { requestId: string }) => (await getTiming()).completeExecutionStep(o.requestId),
    updateLatestStepName: async (o: { requestId: string; stepName: string }) => (await getTiming()).updateLatestStepName(o.requestId, o.stepName),
    getExecution: async (o: { requestId: string }) => (await getTiming()).getExecution(o.requestId),

    // --- app lifecycle ---
    loginStateChange: () => emitToRenderer('loggedIn'),
    restart: () => electron.app.relaunch(),
    openInBrowser: (href: string) => {
      try {
        const { protocol } = new URL(href);
        if (protocol === 'http:' || protocol === 'https:') electron.shell.openExternal(href);
      } catch {
        // ignore invalid URLs
      }
    },
    openDeepLink: (url: string) => emitToRenderer('shell:open', url),
    halfSecondAfterAppStart: () => {},
    manualUpdateCheck: () => emitToRenderer('updaterStatus', tr('Cometa: atualizações manuais', 'Cometa: manual updates')),
    backup: async () => (await import('./backup')).backup(),
    restoreBackup: async (version: string) => (await import('./backup')).restoreBackup(version),
    authorizeUserInWindow: (o: { url: string; urlSuccessRegex?: RegExp; urlFailureRegex?: RegExp; sessionId?: string }) =>
      invoke<string>('authorize_in_window', {
        url: o.url,
        successRegex: (o.urlSuccessRegex ?? /(code=).*/).source,
        failureRegex: (o.urlFailureRegex ?? /(error=).*/).source,
      }),
    setMenuBarVisibility: () => {},
    installPlugin: async (lookupName: string) => (await import('./plugins')).installPlugin(lookupName),
    writeFile: async (o: { path: string; content: string }) => {
      const fs = await import('../shims/fs-promises');
      await fs.writeFile(o.path, o.content);
      return o.path;
    },

    // --- networking (Rust) ---
    curlRequest: async (options: any) => (await import('../network/http')).curlRequest(options),
    cancelCurlRequest: async (id: string) => (await import('../network/http')).cancelCurlRequest(id),
    webSocket: lazyProxy(() => import('../network/websocket').then(m => m.webSocketBridge)),
    curl: lazyProxy(() => import('../network/event-stream').then(m => m.curlBridge)),
    grpc: lazyProxy(() => import('../network/grpc').then(m => m.grpcBridge)),

    on: (channel: string, listener: (...args: any[]) => void) => {
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    },

    // --- analytics: disabled ---
    trackSegmentEvent: () => {},
    trackPageView: () => {},
    landingPageRendered: () => {},

    showContextMenu: async (options: any) => (await import('./context-menu')).showContextMenu(options),

    database: {
      caCertificate: {
        create: async (options: { parentId: string; path: string }) => {
          const models = await import('../../models');
          return models.caCertificate.create(options);
        },
      },
    },

    hiddenBrowserWindow: {
      runScript: (options: any) => runScriptInHiddenFrame(options),
    },

    extractJsonFileFromPostmanDataDumpArchive: (archivePath: string) =>
      invoke('extract_postman_data_dump', { archivePath }),
  };

  window.main = main;
  window.dialog = { showOpenDialog, showSaveDialog } as any;
  window.app = { getPath, getAppPath: () => electron.app.getAppPath() } as any;
  window.shell = { showItemInFolder: (p: string) => electron.shell.showItemInFolder(p) } as any;
  window.clipboard = electron.clipboard as any;
}

/** Builds an object whose methods resolve the real implementation lazily. */
function lazyProxy<T extends object>(load: () => Promise<T>): T {
  let cached: T | null = null;
  const get = async () => (cached ??= await load());
  const make = (pathParts: string[]): any =>
    new Proxy(function () {}, {
      get(_t, prop: string) {
        return make([...pathParts, prop]);
      },
      apply(_t, _this, args) {
        return get().then(impl => {
          let target: any = impl;
          let parent: any = impl;
          for (const part of pathParts) {
            parent = target;
            target = target[part];
          }
          return target.apply(parent, args);
        });
      },
    });
  return make([]);
}
