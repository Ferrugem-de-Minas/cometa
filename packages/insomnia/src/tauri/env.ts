/**
 * Values injected by the Rust side (initialization script) before any page
 * script runs. They replace Electron's synchronous app.getPath() & co.
 */
export interface CometaEnv {
  userData: string;
  home: string;
  temp: string;
  desktop: string;
  documents: string;
  downloads: string;
  appPath: string;
  platform: 'darwin' | 'win32' | 'linux';
  arch: string;
  version: string;
  sep: string;
  /** Base URL of the built-in mock server (src-tauri/src/mock.rs). */
  mockServerUrl?: string;
}

declare global {
  interface Window {
    __COMETA_ENV__?: CometaEnv;
  }
}

const fallback: CometaEnv = {
  userData: '/cometa-data',
  home: '/home/user',
  temp: '/tmp',
  desktop: '/home/user/Desktop',
  documents: '/home/user/Documents',
  downloads: '/home/user/Downloads',
  appPath: '/',
  platform: 'linux',
  arch: 'x64',
  version: '0.0.0',
  sep: '/',
};

export const cometaEnv: CometaEnv = (typeof window !== 'undefined' && window.__COMETA_ENV__) || fallback;

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export function getPath(name: string): string {
  switch (name) {
    case 'userData':
    case 'appData':
      return cometaEnv.userData;
    case 'home':
      return cometaEnv.home;
    case 'temp':
      return cometaEnv.temp;
    case 'desktop':
      return cometaEnv.desktop;
    case 'documents':
      return cometaEnv.documents;
    case 'downloads':
      return cometaEnv.downloads;
    case 'logs':
      return cometaEnv.userData + cometaEnv.sep + 'logs';
    default:
      return cometaEnv.userData;
  }
}
