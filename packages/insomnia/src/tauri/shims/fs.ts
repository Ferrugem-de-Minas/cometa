/** Node's `fs` implemented on top of the Rust backend (sync + callback + promises). */
import { Buffer } from 'buffer';
import { Readable, Writable } from 'stream';

import { async as core, cache, FsError, Stats, sync, SyncUnavailable, toBytes, toPath } from '../bridge/fs-core';
import promises, { constants } from './fs-promises';

type Enc = BufferEncoding | null | undefined;
const encOf = (o: any): Enc => (typeof o === 'string' ? (o as BufferEncoding) : o?.encoding);

// ---------------------------------------------------------------------------
// Sync API
// ---------------------------------------------------------------------------

// Background writes used when the synchronous channel is unavailable.
let writeQueue: Promise<unknown> = Promise.resolve();
const background = (fn: () => Promise<unknown>) => {
  writeQueue = writeQueue.then(fn).catch(err => console.error('[fs] background write failed', err));
};
const enoent = (syscall: string, path: string) => new FsError('ENOENT', 'no such file or directory', syscall, path);

function trySync<T>(fn: () => T, fallback: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof SyncUnavailable) return fallback();
    throw err;
  }
}

export function readFileSync(p: any, options?: any): any {
  const path = toPath(p);
  const bytes =
    cache.get(path) ??
    trySync(
      () => {
        const b = sync.read(path);
        return b;
      },
      () => {
        throw enoent('open', path);
      },
    );
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const enc = encOf(options);
  return enc ? buf.toString(enc) : buf;
}

export function writeFileSync(p: any, data: any, options?: any) {
  const path = toPath(p);
  const append = typeof options === 'object' && options?.flag === 'a';
  const bytes = toBytes(data, encOf(options) || undefined);
  if (append) cache.append(path, bytes);
  else cache.set(path, bytes);
  trySync(
    () => sync.write(path, bytes, append),
    () => background(() => core.write(path, bytes, append)),
  );
}

export function appendFileSync(p: any, data: any, options?: any) {
  writeFileSync(p, data, { encoding: encOf(options), flag: 'a' });
}

export function existsSync(p: any): boolean {
  const path = toPath(p);
  if (cache.has(path) || cache.hasDir(path)) return true;
  try {
    return trySync(
      () => sync.exists(path),
      () => false,
    );
  } catch {
    return false;
  }
}

export function statSync(p: any, options?: any) {
  const path = toPath(p);
  try {
    return trySync(
      () => new Stats(sync.stat(path)),
      () => {
        const cached = cache.get(path);
        const now = Date.now();
        if (cached || cache.hasDir(path)) {
          return new Stats({
            size: cached?.length ?? 0,
            isFile: !!cached,
            isDir: !cached,
            isSymlink: false,
            mtimeMs: now,
            ctimeMs: now,
            atimeMs: now,
            birthtimeMs: now,
            mode: cached ? 0o100644 : 0o40755,
          });
        }
        throw enoent('stat', path);
      },
    );
  } catch (err) {
    if (options?.throwIfNoEntry === false) return undefined;
    throw err;
  }
}
export const lstatSync = statSync;

export function accessSync(p: any) {
  if (!existsSync(p)) throw enoent('access', toPath(p));
}

export function mkdirSync(p: any, options?: any) {
  const path = toPath(p);
  const recursive = typeof options === 'object' ? !!options?.recursive : false;
  cache.addDir(path);
  trySync(
    () => sync.mkdir(path, recursive),
    () => background(() => core.mkdir(path, recursive)),
  );
}

export function readdirSync(p: any, options?: any): any[] {
  const path = toPath(p);
  const entries = trySync(
    () => sync.readdir(path),
    () => [] as { name: string; isDir: boolean; isFile: boolean; isSymlink: boolean }[],
  );
  if (options?.withFileTypes) {
    return entries.map(e => ({
      name: e.name,
      isDirectory: () => e.isDir,
      isFile: () => e.isFile,
      isSymbolicLink: () => e.isSymlink,
    }));
  }
  return entries.map(e => e.name);
}

export function unlinkSync(p: any) {
  const path = toPath(p);
  cache.delete(path);
  trySync(
    () => sync.remove(path, false, false),
    () => background(() => core.remove(path, false, true)),
  );
}

export function rmSync(p: any, options?: any) {
  const path = toPath(p);
  cache.delete(path);
  trySync(
    () => sync.remove(path, !!options?.recursive, !!options?.force),
    () => background(() => core.remove(path, !!options?.recursive, true)),
  );
}

export function rmdirSync(p: any, options?: any) {
  rmSync(p, { recursive: options?.recursive, force: false });
}

export function renameSync(a: any, b: any) {
  const from = toPath(a);
  const to = toPath(b);
  const data = cache.get(from);
  if (data) {
    cache.delete(from);
    cache.set(to, data);
  }
  trySync(
    () => sync.rename(from, to),
    () => background(() => core.rename(from, to)),
  );
}

export function copyFileSync(a: any, b: any) {
  const from = toPath(a);
  const to = toPath(b);
  const data = cache.get(from);
  if (data) cache.set(to, data);
  trySync(
    () => sync.copy(from, to),
    () => background(() => core.copy(from, to)),
  );
}

export function realpathSync(p: any) {
  const path = toPath(p);
  return trySync(
    () => sync.realpath(path),
    () => path,
  );
}
realpathSync.native = realpathSync;

export function mkdtempSync(prefix: string) {
  const dir = prefix + Math.random().toString(36).slice(2, 8);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// File descriptors are emulated with an in-memory table (used rarely).
const fds = new Map<number, { path: string; pos: number }>();
let nextFd = 100;
export function openSync(p: any, flags: string = 'r') {
  const path = toPath(p);
  if (flags.startsWith('w')) writeFileSync(path, new Uint8Array());
  const fd = nextFd++;
  fds.set(fd, { path, pos: 0 });
  return fd;
}
export function closeSync(fd: number) {
  fds.delete(fd);
}
export function writeSync(fd: number, data: any) {
  const f = fds.get(fd);
  if (!f) throw new FsError('EBADF', 'bad file descriptor', 'write');
  const bytes = toBytes(data);
  appendFileSync(f.path, bytes);
  return bytes.length;
}
export function fsyncSync() {}
export function chmodSync() {}
export function utimesSync() {}

// ---------------------------------------------------------------------------
// Callback API
// ---------------------------------------------------------------------------

function cbify<A extends any[]>(fn: (...args: A) => Promise<any>) {
  return (...args: any[]) => {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
    fn(...(args as A)).then(
      res => cb(null, res),
      err => cb(err),
    );
  };
}

export const readFile = cbify(promises.readFile);
export const writeFile = cbify(promises.writeFile);
export const appendFile = cbify(promises.appendFile);
export const mkdir = cbify(promises.mkdir);
export const readdir = cbify(promises.readdir);
export const stat = cbify(promises.stat);
export const lstat = stat;
export const unlink = cbify(promises.unlink);
export const rm = cbify(promises.rm);
export const rmdir = cbify(promises.rmdir);
export const rename = cbify(promises.rename);
export const copyFile = cbify(promises.copyFile);
export const realpath = cbify(promises.realpath);
export const access = cbify(promises.access);
export function exists(p: any, cb: (exists: boolean) => void) {
  core.exists(toPath(p)).then(cb, () => cb(false));
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

export function createReadStream(p: any, options?: any) {
  const path = toPath(p);
  let started = false;
  const stream = new Readable({
    read() {
      if (started) return;
      started = true;
      core.read(path).then(
        bytes => {
          let buf: any = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          if (options?.start !== undefined || options?.end !== undefined) {
            buf = buf.subarray(options.start ?? 0, options.end !== undefined ? options.end + 1 : undefined);
          }
          const enc = encOf(options);
          const chunk = 64 * 1024;
          for (let i = 0; i < buf.length; i += chunk) {
            const part = buf.subarray(i, i + chunk);
            this.push(enc ? part.toString(enc) : part);
          }
          this.push(null);
        },
        err => this.destroy(err),
      );
    },
  });
  (stream as any).path = path;
  return stream;
}

export function createWriteStream(p: any, options?: any) {
  const path = toPath(p);
  const append = options?.flags === 'a';
  let first = !append;
  let chain = Promise.resolve();
  const stream = new Writable({
    write(chunk, encoding, callback) {
      const bytes = toBytes(chunk, encoding as string);
      const truncate = first;
      first = false;
      chain = chain.then(() => core.write(path, bytes, !truncate));
      chain.then(() => callback(), callback);
    },
    final(callback) {
      if (first) {
        chain = chain.then(() => core.write(path, new Uint8Array(), false));
      }
      chain.then(() => callback(), callback);
    },
  });
  (stream as any).path = path;
  (stream as any).bytesWritten = 0;
  return stream;
}

export function watch() {
  return { close() {}, on() {} };
}
export function watchFile() {}
export function unwatchFile() {}

export { constants, promises, Stats };

const fs = {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  statSync,
  lstatSync,
  accessSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
  rmSync,
  rmdirSync,
  renameSync,
  copyFileSync,
  realpathSync,
  mkdtempSync,
  openSync,
  closeSync,
  writeSync,
  fsyncSync,
  chmodSync,
  utimesSync,
  readFile,
  writeFile,
  appendFile,
  mkdir,
  readdir,
  stat,
  lstat,
  unlink,
  rm,
  rmdir,
  rename,
  copyFile,
  realpath,
  access,
  exists,
  createReadStream,
  createWriteStream,
  watch,
  watchFile,
  unwatchFile,
  constants,
  promises,
  Stats,
};
export default fs;
