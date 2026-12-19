/** Node's `fs/promises` implemented on top of the Rust backend. */
import { Buffer } from 'buffer';

import { async as core, cache, FsError, Stats, toBytes, toPath } from '../bridge/fs-core';

type Enc = BufferEncoding | null | undefined;
const encOf = (o: any): Enc => (typeof o === 'string' ? (o as BufferEncoding) : o?.encoding);

export async function readFile(p: any, options?: any): Promise<any> {
  const bytes = await core.read(toPath(p));
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const enc = encOf(options);
  return enc ? buf.toString(enc) : buf;
}

export async function writeFile(p: any, data: any, options?: any) {
  const flag = typeof options === 'object' ? options?.flag : undefined;
  const path = toPath(p);
  const bytes = toBytes(data, encOf(options) || undefined);
  await core.write(path, bytes, flag === 'a');
  if (flag === 'a') cache.append(path, bytes);
  else if (cache.has(path) || bytes.length < 4 * 1024 * 1024) cache.set(path, bytes);
}

export async function appendFile(p: any, data: any, options?: any) {
  const path = toPath(p);
  const bytes = toBytes(data, encOf(options) || undefined);
  await core.write(path, bytes, true);
  cache.append(path, bytes);
}

export async function mkdir(p: any, options?: any) {
  const recursive = typeof options === 'object' ? !!options?.recursive : false;
  await core.mkdir(toPath(p), recursive);
  cache.addDir(toPath(p));
  return recursive ? toPath(p) : undefined;
}

class Dirent {
  constructor(
    public name: string,
    private d: boolean,
    private f: boolean,
    private l: boolean,
  ) {}
  isDirectory() {
    return this.d;
  }
  isFile() {
    return this.f;
  }
  isSymbolicLink() {
    return this.l;
  }
}

export async function readdir(p: any, options?: any): Promise<any[]> {
  const entries = await core.readdir(toPath(p));
  if (options?.withFileTypes) return entries.map(e => new Dirent(e.name, e.isDir, e.isFile, e.isSymlink));
  return entries.map(e => e.name);
}

export async function stat(p: any) {
  return new Stats(await core.stat(toPath(p)));
}
export const lstat = stat;

export async function access(p: any) {
  if (!(await core.exists(toPath(p)))) {
    throw new FsError('ENOENT', 'no such file or directory', 'access', toPath(p));
  }
}

export async function unlink(p: any) {
  cache.delete(toPath(p));
  await core.remove(toPath(p), false, false);
}

export async function rm(p: any, options?: any) {
  cache.delete(toPath(p));
  await core.remove(toPath(p), !!options?.recursive, !!options?.force);
}

export async function rmdir(p: any, options?: any) {
  await core.remove(toPath(p), !!options?.recursive, false);
}

export async function rename(a: any, b: any) {
  await core.rename(toPath(a), toPath(b));
  const data = cache.get(toPath(a));
  cache.delete(toPath(a));
  if (data) cache.set(toPath(b), data);
}

export async function copyFile(a: any, b: any) {
  await core.copy(toPath(a), toPath(b));
}

export async function cp(a: any, b: any) {
  await core.copy(toPath(a), toPath(b));
}

export async function realpath(p: any) {
  return core.realpath(toPath(p));
}

export async function mkdtemp(prefix: string) {
  const dir = prefix + Math.random().toString(36).slice(2, 8);
  await core.mkdir(dir, true);
  return dir;
}

export async function utimes() {}
export async function chmod() {}

/** Minimal FileHandle (only what upstream code and libraries use). */
export async function open(p: any, flags: string = 'r') {
  const path = toPath(p);
  if (flags.startsWith('w')) await core.write(path, new Uint8Array(), false);
  return {
    fd: 0,
    async readFile(options?: any) {
      return readFile(path, options);
    },
    async writeFile(data: any, options?: any) {
      return writeFile(path, data, options);
    },
    async appendFile(data: any, options?: any) {
      return appendFile(path, data, options);
    },
    async write(data: any) {
      await core.write(path, toBytes(data), true);
      return { bytesWritten: toBytes(data).length };
    },
    async stat() {
      return stat(path);
    },
    async sync() {},
    async datasync() {},
    async close() {},
  };
}

export const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, COPYFILE_EXCL: 1 };

const promises = {
  readFile,
  writeFile,
  appendFile,
  mkdir,
  readdir,
  stat,
  lstat,
  access,
  unlink,
  rm,
  rmdir,
  rename,
  copyFile,
  cp,
  realpath,
  mkdtemp,
  utimes,
  chmod,
  open,
  constants,
};
export default promises;
