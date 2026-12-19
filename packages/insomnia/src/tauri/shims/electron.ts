/**
 * Electron API emulation for the Tauri build.
 *
 * Upstream code was split between the Electron main process and the renderer,
 * talking over IPC. In Cometa everything runs in the webview, so ipcMain and
 * ipcRenderer are connected by an in-process event bus, and OS features are
 * delegated to Tauri plugins / Rust commands.
 */
import { invoke } from '@tauri-apps/api/core';

import { cometaEnv, getPath } from '../env';

type Listener = (event: any, ...args: any[]) => any;

class Channel {
  private map = new Map<string, Set<Listener>>();
  on(ch: string, fn: Listener) {
    if (!this.map.has(ch)) this.map.set(ch, new Set());
    this.map.get(ch)!.add(fn);
  }
  once(ch: string, fn: Listener) {
    const wrapped: Listener = (...args) => {
      this.off(ch, wrapped);
      return fn(...args);
    };
    this.on(ch, wrapped);
  }
  off(ch: string, fn: Listener) {
    this.map.get(ch)?.delete(fn);
  }
  emit(ch: string, event: any, args: any[]) {
    const set = this.map.get(ch);
    if (!set) return false;
    for (const fn of [...set]) {
      try {
        fn(event, ...args);
      } catch (err) {
        console.error(`[ipc] listener for ${ch} failed`, err);
      }
    }
    return true;
  }
  clear(ch?: string) {
    if (ch) this.map.delete(ch);
    else this.map.clear();
  }
}

const mainListeners = new Channel();
const rendererListeners = new Channel();
const handlers = new Map<string, Listener>();

/** Send an event to the "renderer" side (window.main.on / ipcRenderer.on). */
export function emitToRenderer(channel: string, ...args: any[]) {
  // Deliver asynchronously, like real IPC.
  queueMicrotask(() => rendererListeners.emit(channel, { sender: webContents }, args));
}

export const webContents = {
  id: 1,
  send: (channel: string, ...args: any[]) => emitToRenderer(channel, ...args),
  isDestroyed: () => false,
  on: () => {},
  once: () => {},
  focus: () => {},
};

const mainEvent = () => ({
  sender: webContents,
  reply: (channel: string, ...args: any[]) => emitToRenderer(channel, ...args),
  returnValue: undefined as any,
  ports: [] as any[],
});

export const ipcMain = {
  on: (ch: string, fn: Listener) => {
    mainListeners.on(ch, fn);
    return ipcMain;
  },
  once: (ch: string, fn: Listener) => {
    mainListeners.once(ch, fn);
    return ipcMain;
  },
  removeListener: (ch: string, fn: Listener) => {
    mainListeners.off(ch, fn);
    return ipcMain;
  },
  removeAllListeners: (ch?: string) => {
    mainListeners.clear(ch);
    return ipcMain;
  },
  handle: (ch: string, fn: Listener) => {
    handlers.set(ch, fn);
  },
  handleOnce: (ch: string, fn: Listener) => {
    handlers.set(ch, (...args) => {
      handlers.delete(ch);
      return fn(...args);
    });
  },
  removeHandler: (ch: string) => {
    handlers.delete(ch);
  },
};

export const ipcRenderer = {
  send: (ch: string, ...args: any[]) => {
    queueMicrotask(() => mainListeners.emit(ch, mainEvent(), args));
  },
  sendSync: (ch: string, ...args: any[]) => {
    const ev = mainEvent();
    mainListeners.emit(ch, ev, args);
    return ev.returnValue;
  },
  invoke: async (ch: string, ...args: any[]) => {
    const fn = handlers.get(ch);
    if (!fn) throw new Error(`No handler registered for '${ch}'`);
    return fn(mainEvent(), ...args);
  },
  on: (ch: string, fn: Listener) => {
    rendererListeners.on(ch, fn);
    return ipcRenderer;
  },
  once: (ch: string, fn: Listener) => {
    rendererListeners.once(ch, fn);
    return ipcRenderer;
  },
  removeListener: (ch: string, fn: Listener) => {
    rendererListeners.off(ch, fn);
    return ipcRenderer;
  },
  removeAllListeners: (ch?: string) => {
    rendererListeners.clear(ch);
    return ipcRenderer;
  },
};

export const BrowserWindow = Object.assign(
  function BrowserWindow() {
    return mainWindow;
  },
  {
    getAllWindows: () => [mainWindow],
    getFocusedWindow: () => mainWindow,
    fromWebContents: () => mainWindow,
  },
);

const mainWindow = {
  id: 1,
  webContents,
  isDestroyed: () => false,
  isMinimized: () => false,
  restore: () => {},
  focus: () => window.focus(),
  close: () => {},
  setMenuBarVisibility: () => {},
  on: () => {},
};

export const app = {
  getPath,
  setPath: () => {},
  getAppPath: () => cometaEnv.appPath,
  getVersion: () => cometaEnv.version,
  getName: () => 'Cometa',
  getLocale: () => navigator.language,
  isPackaged: import.meta.env.PROD,
  relaunch: () => {
    invoke('restart_app').catch(console.error);
  },
  exit: () => {},
  quit: () => {
    invoke('quit_app').catch(console.error);
  },
  on: () => app,
  once: () => app,
  whenReady: () => Promise.resolve(),
  isReady: () => true,
};

export const shell = {
  openExternal: async (url: string) => {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(url);
  },
  openPath: async (path: string) => {
    const { openPath } = await import('@tauri-apps/plugin-opener');
    await openPath(path);
    return '';
  },
  showItemInFolder: async (path: string) => {
    const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
    await revealItemInDir(path);
  },
};

let clipboardCache = '';
export const clipboard = {
  readText: () => {
    // Electron's readText is synchronous; return the last known value and refresh it.
    import('@tauri-apps/plugin-clipboard-manager')
      .then(m => m.readText())
      .then(t => (clipboardCache = t ?? ''))
      .catch(() => {});
    return clipboardCache;
  },
  readTextAsync: async () => {
    const m = await import('@tauri-apps/plugin-clipboard-manager');
    clipboardCache = (await m.readText()) ?? '';
    return clipboardCache;
  },
  writeText: (text: string) => {
    clipboardCache = text;
    import('@tauri-apps/plugin-clipboard-manager').then(m => m.writeText(text)).catch(() => navigator.clipboard?.writeText(text));
  },
  clear: () => {
    clipboard.writeText('');
  },
};

export const net = {
  fetch: (input: RequestInfo, init?: RequestInit) => fetch(input, init),
};

export const session = {
  defaultSession: {
    webRequest: { onBeforeSendHeaders: () => {} },
    setSpellCheckerDictionaryDownloadURL: () => {},
    clearStorageData: async () => {},
    cookies: { get: async () => [], remove: async () => {} },
  },
  fromPartition: () => session.defaultSession,
};

export const contextBridge = {
  exposeInMainWorld: (key: string, api: unknown) => {
    (window as any)[key] = api;
  },
};

export const dialog = {
  showOpenDialog: async (_win: any, options?: any) => {
    const { showOpenDialog } = await import('../bridge/dialog');
    return showOpenDialog(options ?? _win);
  },
  showSaveDialog: async (_win: any, options?: any) => {
    const { showSaveDialog } = await import('../bridge/dialog');
    return showSaveDialog(options ?? _win);
  },
  showMessageBox: async (_win: any, options?: any) => {
    const o = options ?? _win;
    window.alert([o?.title, o?.message, o?.detail].filter(Boolean).join('\n\n'));
    return { response: 0, checkboxChecked: false };
  },
  showErrorBox: (title: string, content: string) => window.alert(`${title}\n\n${content}`),
};

export const Menu = {
  buildFromTemplate: () => ({ popup: () => {} }),
  setApplicationMenu: () => {},
};
export const protocol = { handle: () => {}, registerSchemesAsPrivileged: () => {} };
export const autoUpdater = { on: () => {}, checkForUpdates: () => {}, setFeedURL: () => {} };
export const webFrame = { setZoomFactor: () => {}, getZoomFactor: () => 1 };

export type IpcRendererEvent = any;
export type OpenDialogOptions = any;
export type SaveDialogOptions = any;

const electron = {
  ipcMain,
  ipcRenderer,
  BrowserWindow,
  app,
  shell,
  clipboard,
  net,
  session,
  contextBridge,
  dialog,
  Menu,
  protocol,
  autoUpdater,
  webFrame,
};
export default electron;
