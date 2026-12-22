/*
 * Cometa: port of Insomnia's main/backup.ts (Apache License 2.0, Copyright Kong Inc.).
 * Copies the database files to <data>/backups/<version> once per version, and restores them.
 */
import path from 'path';

import { cometaEnv, getPath } from '../env';
import fs from '../shims/fs-promises';

/** Every push publishes a version, so the oldest copies are removed. */
const MAX_BACKUPS = 10;

const isVersion = (name: string) => /^\d+\.\d+\.\d+$/.test(name);
const newestFirst = (a: string, b: string) => b.localeCompare(a, 'en', { numeric: true });

export async function backup() {
  try {
    const dataPath = getPath('userData');
    const backupsPath = path.join(dataPath, 'backups');
    // The installed version, not the one in package.json, which is always the same.
    const versionPath = path.join(backupsPath, cometaEnv.version);
    await fs.mkdir(versionPath, { recursive: true });
    // skip if backup already exists at version path
    const backupFiles = await fs.readdir(versionPath);
    if (backupFiles.length) {
      console.log('[main] Backup found at:', versionPath);
      return;
    }
    const files: string[] = await fs.readdir(dataPath);
    await Promise.all(files.filter(file => file.endsWith('.db')).map(file =>
      fs.copyFile(path.join(dataPath, file), path.join(versionPath, file))));
    console.log('[main] Exported backup to:', versionPath);

    // Only folders named after a version: anything else was put there by the user.
    const old = (await fs.readdir(backupsPath) as string[])
      .filter(name => isVersion(name) && name !== cometaEnv.version)
      .sort(newestFirst)
      .slice(MAX_BACKUPS - 1);
    await Promise.all(old.map(name => fs.rm(path.join(backupsPath, name), { recursive: true, force: true })));
  } catch (err) {
    console.error('[main] Error exporting backup:', err);
  }
}

export async function restoreBackup(backupVersion: string) {
  try {
    const dataPath = getPath('userData');
    const versionPath = path.join(dataPath, 'backups', backupVersion);
    const files: string[] = await fs.readdir(versionPath);
    if (!files.length) {
      console.log('[main] No backup found at:', versionPath);
      return;
    }
    await Promise.all(files.filter(file => file.endsWith('.db')).map(file =>
      fs.copyFile(path.join(versionPath, file), path.join(dataPath, file))));
    console.log('[main] Restored backup from:', versionPath);
  } catch (err) {
    console.log('[main] Error restoring backup:', err);
  }
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('restart_app');
}
