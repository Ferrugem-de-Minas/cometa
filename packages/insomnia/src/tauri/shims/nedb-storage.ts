/**
 * Storage backend for @seald-io/nedb that keeps the database files on disk
 * (in the app data folder) through the Rust filesystem bridge, using the
 * same file format as upstream.
 */
import { async as core } from '../bridge/fs-core';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export const existsAsync = (file: string) => core.exists(file);
export const renameAsync = (a: string, b: string) => core.rename(a, b);
export const writeFileAsync = (file: string, data: string) => core.write(file, encoder.encode(data), false);
export const appendFileAsync = (file: string, data: string) => core.write(file, encoder.encode(data), true);
export const readFileAsync = async (file: string) => decoder.decode(await core.read(file));
export const unlinkAsync = (file: string) => core.remove(file, false, true);
export const mkdirAsync = (path: string) => core.mkdir(path, true);
export const ensureParentDirectoryExistsAsync = async (file: string) => {
  const idx = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  if (idx > 0) await core.mkdir(file.slice(0, idx), true);
};
export const ensureDatafileIntegrityAsync = async (filename: string) => {
  const tempFilename = filename + '~';
  if (await core.exists(filename)) return;
  if (await core.exists(tempFilename)) {
    await core.rename(tempFilename, filename);
    return;
  }
  await core.write(filename, new Uint8Array(), false);
};
export const crashSafeWriteFileLinesAsync = async (filename: string, lines: string[]) => {
  lines.push('');
  const tempFilename = filename + '~';
  await ensureParentDirectoryExistsAsync(filename);
  await core.write(tempFilename, encoder.encode(lines.join('\n')), false);
  await core.rename(tempFilename, filename);
};
