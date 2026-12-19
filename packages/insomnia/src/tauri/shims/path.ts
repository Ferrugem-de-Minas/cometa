/**
 * Platform-aware `path` module. The browser polyfill only knows POSIX paths;
 * on Windows the paths given by the OS look like `C:\Users\...`. Paths are
 * normalized to forward slashes (which Windows accepts) and drive letters are
 * treated as absolute roots.
 */
import posixPath from 'path-browserify';

import { cometaEnv } from '../env';

const isWin = cometaEnv.platform === 'win32';
const DRIVE = /^[A-Za-z]:(\/|$)/;
const UNC = /^\/\/[^/]+\/[^/]+/;

const toPosix = (p: string) => (isWin && typeof p === 'string' ? p.replace(/\\/g, '/') : p);

function isAbsolute(p: string) {
  const q = toPosix(p);
  return q.startsWith('/') || (isWin && DRIVE.test(q));
}

function rootOf(p: string): string {
  if (DRIVE.test(p)) return p.slice(0, 2) + '/';
  if (UNC.test(p)) return (p.match(UNC) as RegExpMatchArray)[0] + '/';
  if (p.startsWith('/')) return '/';
  return '';
}

function normalize(p: string) {
  const q = toPosix(p);
  if (!isWin) return posixPath.normalize(q);
  const root = rootOf(q);
  if (!root || root === '/') return posixPath.normalize(q);
  const rest = posixPath.normalize('/' + q.slice(root.length));
  return root + rest.slice(1);
}

function join(...parts: string[]) {
  const filtered = parts.filter(p => typeof p === 'string' && p !== '').map(toPosix);
  if (!filtered.length) return '.';
  return normalize(filtered.join('/'));
}

function resolve(...parts: string[]) {
  const list = parts.map(toPosix).filter(p => typeof p === 'string' && p !== '');
  let start = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (isAbsolute(list[i])) {
      start = i;
      break;
    }
  }
  const base = start >= 0 ? list.slice(start) : [toPosix(cometaEnv.home), ...list];
  const joined = normalize(base.join('/'));
  return joined.length > 1 && joined.endsWith('/') && !/^[A-Za-z]:\/$/.test(joined) ? joined.slice(0, -1) : joined;
}

function dirname(p: string) {
  const q = toPosix(p);
  const root = isWin ? rootOf(q) : q.startsWith('/') ? '/' : '';
  if (root && q.length <= root.length) return root;
  const d = posixPath.dirname(q);
  if (isWin && DRIVE.test(q) && /^[A-Za-z]:$/.test(d)) return d + '/';
  return d;
}

function basename(p: string, ext?: string) {
  return posixPath.basename(toPosix(p), ext);
}

function extname(p: string) {
  return posixPath.extname(toPosix(p));
}

function relative(from: string, to: string) {
  return posixPath.relative(toPosix(from), toPosix(to));
}

function parse(p: string) {
  const q = toPosix(p);
  const parsed = posixPath.parse(q);
  if (isWin) {
    const root = rootOf(q);
    if (root) parsed.root = root;
  }
  return parsed;
}

function format(o: any) {
  return posixPath.format(o);
}

const sep = '/';
const delimiter = isWin ? ';' : ':';

export const posix = { ...posixPath, sep: '/', delimiter: ':' };
export const win32 = {
  sep: '\\',
  delimiter: ';',
  join: (...p: string[]) => join(...p).replace(/\//g, '\\'),
  normalize: (p: string) => normalize(p).replace(/\//g, '\\'),
  basename,
  extname,
  dirname: (p: string) => dirname(p).replace(/\//g, '\\'),
  isAbsolute,
  resolve: (...p: string[]) => resolve(...p).replace(/\//g, '\\'),
  relative,
  parse,
  format,
};

const _makeLong = (p: string) => p;
const toNamespacedPath = (p: string) => p;

const path = {
  sep,
  delimiter,
  posix,
  win32,
  join,
  resolve,
  normalize,
  isAbsolute,
  dirname,
  basename,
  extname,
  relative,
  parse,
  format,
  _makeLong,
  toNamespacedPath,
};

export { _makeLong, basename, delimiter, dirname, extname, format, isAbsolute, join, normalize, parse, relative, resolve, sep, toNamespacedPath };
export default path;
