/*
 * Cometa: replaces Insomnia's main/install-plugin.ts. The npm download and dependency install run
 * in Rust (src-tauri/src/plugins.rs); plugins land in <data>/plugins/<name> as upstream.
 */
import { invoke } from '@tauri-apps/api/core';
import path from 'path';

import { getPath } from '../env';

export async function installPlugin(lookupName: string) {
  await invoke('install_plugin', {
    lookupName,
    pluginsDir: path.join(getPath('userData'), 'plugins'),
  });
}
