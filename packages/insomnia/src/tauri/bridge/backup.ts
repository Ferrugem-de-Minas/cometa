/*
 * Cometa: port of Insomnia's main/backup.ts (Apache License 2.0, Copyright Kong Inc.).
 * Copies the database files to <data>/backups/<version> once per version, and restores them.
 */
import path from 'path';

import { version } from '../../../package.json';
import { getPath } from '../env';
import fs from '../shims/fs-promises';

export async function backup() {
  try {
    const dataPath = getPath('userData');
    const versionPath = path.join(dataPath, 'backups', version);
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
  } catch (err) {
    console.log('[main] Error exporting backup:', err);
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
