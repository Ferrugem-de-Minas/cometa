/** Electron-compatible file dialogs backed by @tauri-apps/plugin-dialog. */
import { open, save } from '@tauri-apps/plugin-dialog';

interface FileFilter {
  name: string;
  extensions: string[];
}

export async function showOpenDialog(options: {
  title?: string;
  defaultPath?: string;
  buttonLabel?: string;
  filters?: FileFilter[];
  properties?: string[];
} = {}) {
  const props = options.properties ?? ['openFile'];
  const result = await open({
    title: options.title,
    defaultPath: options.defaultPath,
    directory: props.includes('openDirectory'),
    multiple: props.includes('multiSelections'),
    filters: options.filters?.filter(f => !f.extensions.includes('*')),
  });
  const filePaths = result == null ? [] : Array.isArray(result) ? result : [result];
  return { canceled: filePaths.length === 0, filePaths: filePaths.map(String) };
}

export async function showSaveDialog(options: {
  title?: string;
  defaultPath?: string;
  buttonLabel?: string;
  filters?: FileFilter[];
} = {}) {
  const filePath = await save({
    title: options.title,
    defaultPath: options.defaultPath,
    filters: options.filters?.filter(f => !f.extensions.includes('*')),
  });
  return { canceled: !filePath, filePath: filePath ?? undefined };
}
