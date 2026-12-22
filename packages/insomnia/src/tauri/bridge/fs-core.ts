/**
 * Low level filesystem bridge to the Rust backend.
 *
 * - Async operations use Tauri commands (invoke).
 * - Sync operations (needed by upstream code that used Node's fs.*Sync) use a
 *   synchronous XMLHttpRequest to the custom `cfs` URI scheme served by Rust.
 */
import { invoke } from '@tauri-apps/api/core';
import { Buffer } from 'buffer';

import { cometaEnv } from '../env';

export interface RawStat {
  size: number;
  isFile: boolean;
  isDir: boolean;
  isSymlink: boolean;
  mtimeMs: number;
  ctimeMs: number;
  atimeMs: number;
  birthtimeMs: number;
  mode: number;
}

export class Stats {
  size: number;
  mode: number;
  mtimeMs: number;
  ctimeMs: number;
  atimeMs: number;
  birthtimeMs: number;
  mtime: Date;
  ctime: Date;
  atime: Date;
  birthtime: Date;
  dev = 0;
  ino = 0;
  nlink = 1;
  uid = 0;
  gid = 0;
  rdev = 0;
  blksize = 4096;
  blocks: number;
  private raw: RawStat;
  constructor(raw: RawStat) {
    this.raw = raw;
    this.size = raw.size;
    this.mode = raw.mode;
    this.mtimeMs = raw.mtimeMs;
    this.ctimeMs = raw.ctimeMs;
    this.atimeMs = raw.atimeMs;
    this.birthtimeMs = raw.birthtimeMs;
    this.mtime = new Date(raw.mtimeMs);
    this.ctime = new Date(raw.ctimeMs);
    this.atime = new Date(raw.atimeMs);
    this.birthtime = new Date(raw.birthtimeMs);
    this.blocks = Math.ceil(raw.size / 512);
  }
  isFile() {
    return this.raw.isFile;
  }
  isDirectory() {
    return this.raw.isDir;
  }
  isSymbolicLink() {
    return this.raw.isSymlink;
  }
  isFIFO() {
    return false;
  }
  isSocket() {
    return false;
  }
  isBlockDevice() {
    return false;
  }
  isCharacterDevice() {
    return false;
  }
}

export class FsError extends Error {
  code: string;
  errno: number;
  syscall: string;
  path?: string;
  constructor(code: string, message: string, syscall = '', path?: string) {
    super(`${code}: ${message}${path ? `, ${syscall} '${path}'` : ''}`);
    this.code = code;
    this.errno = code === 'ENOENT' ? -2 : -1;
    this.syscall = syscall;
    this.path = path;
  }
}

function toFsError(err: unknown, syscall: string, path?: string): FsError {
  if (err instanceof FsError) return err;
  let code = 'EIO';
  let message = String(err);
  try {
    const parsed = typeof err === 'string' ? JSON.parse(err) : err;
    if (parsed && typeof parsed === 'object' && 'code' in parsed) {
      code = (parsed as any).code;
      message = (parsed as any).message;
    }
  } catch {
    // not JSON
  }
  return new FsError(code, message, syscall, path);
}

export function toPath(p: unknown): string {
  if (typeof p === 'string') return p;
  if (p instanceof URL) return decodeURIComponent(p.pathname);
  if (p && typeof (p as any).toString === 'function') return (p as any).toString();
  throw new TypeError('path must be a string');
}

export function toBytes(data: unknown, encoding?: string): Uint8Array {
  if (typeof data === 'string') return Buffer.from(data, (encoding as BufferEncoding) || 'utf8');
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data == null) return new Uint8Array();
  return Buffer.from(String(data));
}

// ---------------------------------------------------------------------------
// In-memory cache used to answer synchronous reads when the synchronous
// channel is not available (some WebKit builds refuse sync XHR to custom
// schemes). Files are loaded ahead of time with preloadFiles().
// ---------------------------------------------------------------------------

const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
/** Kept at any size: the body and timeline of the open response, which are read right after loading. */
const MIN_CACHE_ENTRIES = 4;
const fileCache = new Map<string, Uint8Array>();
const knownDirs = new Set<string>();

export const cache = {
  get(path: string) {
    const v = fileCache.get(path);
    if (v) {
      fileCache.delete(path);
      fileCache.set(path, v);
    }
    return v;
  },
  set(path: string, data: Uint8Array) {
    fileCache.delete(path);
    fileCache.set(path, data);
    let bytes = 0;
    fileCache.forEach(file => bytes += file.length);
    while (fileCache.size > MAX_CACHE_ENTRIES || (bytes > MAX_CACHE_BYTES && fileCache.size > MIN_CACHE_ENTRIES)) {
      const [oldest, file] = fileCache.entries().next().value as [string, Uint8Array];
      fileCache.delete(oldest);
      bytes -= file.length;
    }
  },
  append(path: string, data: Uint8Array) {
    const prev = fileCache.get(path);
    if (!prev) return;
    const merged = new Uint8Array(prev.length + data.length);
    merged.set(prev);
    merged.set(data, prev.length);
    fileCache.set(path, merged);
  },
  delete(path: string) {
    fileCache.delete(path);
  },
  has(path: string) {
    return fileCache.has(path);
  },
  addDir(path: string) {
    knownDirs.add(path);
  },
  hasDir(path: string) {
    return knownDirs.has(path);
  },
};

/** Loads files into the cache so later synchronous reads can be answered. */
export async function preloadFiles(paths: (string | null | undefined)[]) {
  await Promise.all(
    paths.filter((p): p is string => !!p).map(async p => {
      try {
        cache.set(p, await async.read(p));
      } catch {
        cache.delete(p);
      }
    }),
  );
}

let syncAvailable: boolean | null = null;

// ---------------------------------------------------------------------------
// Sync channel
// ---------------------------------------------------------------------------

const SYNC_BASE = cometaEnv.platform === 'win32' ? 'http://cfs.localhost/' : 'cfs://localhost/';

export class SyncUnavailable extends Error {}

function syncRequest(op: string, args: Record<string, unknown>, body?: Uint8Array): Uint8Array {
  if (syncAvailable === false) throw new SyncUnavailable('sync fs unavailable');
  const xhr = new XMLHttpRequest();
  xhr.open('POST', SYNC_BASE + op, false);
  xhr.overrideMimeType('text/plain; charset=x-user-defined');
  xhr.setRequestHeader('x-token', cometaEnv.fsToken ?? '');
  xhr.setRequestHeader('x-args', encodeURIComponent(JSON.stringify(args)));
  try {
    xhr.send(body ? new Blob([body]) : null);
  } catch {
    syncAvailable = false;
    console.warn('[fs] synchronous channel unavailable, using cache + background writes');
    throw new SyncUnavailable('sync fs unavailable');
  }
  syncAvailable = true;
  const text = xhr.responseText || '';
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  if (xhr.status !== 200) {
    const msg = new TextDecoder().decode(bytes);
    throw toFsError(msg || `sync fs failed (${xhr.status})`, op, args.path as string);
  }
  return bytes;
}

function syncJson<T>(op: string, args: Record<string, unknown>): T {
  const out = syncRequest(op, args);
  const text = new TextDecoder().decode(out);
  return (text ? JSON.parse(text) : null) as T;
}

export const sync = {
  read(path: string): Uint8Array {
    return syncRequest('read', { path });
  },
  write(path: string, data: Uint8Array, append = false) {
    syncRequest('write', { path, append }, data);
  },
  stat(path: string): RawStat {
    return syncJson<RawStat>('stat', { path });
  },
  exists(path: string): boolean {
    return syncJson<boolean>('exists', { path });
  },
  mkdir(path: string, recursive: boolean) {
    syncJson('mkdir', { path, recursive });
  },
  readdir(path: string): { name: string; isDir: boolean; isFile: boolean; isSymlink: boolean }[] {
    return syncJson('readdir', { path });
  },
  remove(path: string, recursive: boolean, force: boolean) {
    syncJson('remove', { path, recursive, force });
  },
  rename(from: string, to: string) {
    syncJson('rename', { from, to });
  },
  copy(from: string, to: string) {
    syncJson('copy', { from, to });
  },
  realpath(path: string): string {
    return syncJson<string>('realpath', { path });
  },
};

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]);
  }
  return btoa(bin);
}

// ---------------------------------------------------------------------------
// Async channel
// ---------------------------------------------------------------------------

async function meta<T>(op: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>('fs_meta', { op, args });
  } catch (err) {
    throw toFsError(err, op, (args.path ?? args.from) as string);
  }
}

export const async = {
  async read(path: string): Promise<Uint8Array> {
    try {
      const out = await invoke<ArrayBuffer | number[]>('fs_read', { path });
      return out instanceof ArrayBuffer ? new Uint8Array(out) : Uint8Array.from(out);
    } catch (err) {
      throw toFsError(err, 'open', path);
    }
  },
  async write(path: string, data: Uint8Array, append = false): Promise<void> {
    try {
      // base64 keeps binary data intact with every IPC transport (custom protocol or postMessage).
      await invoke('fs_write', { path, append, data: bytesToBase64(data) });
    } catch (err) {
      throw toFsError(err, 'open', path);
    }
  },
  stat: (path: string) => meta<RawStat>('stat', { path }),
  exists: (path: string) => meta<boolean>('exists', { path }),
  mkdir: (path: string, recursive: boolean) => meta<void>('mkdir', { path, recursive }),
  readdir: (path: string) =>
    meta<{ name: string; isDir: boolean; isFile: boolean; isSymlink: boolean }[]>('readdir', { path }),
  remove: (path: string, recursive: boolean, force: boolean) => meta<void>('remove', { path, recursive, force }),
  rename: (from: string, to: string) => meta<void>('rename', { from, to }),
  copy: (from: string, to: string) => meta<void>('copy', { from, to }),
  realpath: (path: string) => meta<string>('realpath', { path }),
};
