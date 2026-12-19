/**
 * Electron adds a `path` property to File objects; upstream relies on it for
 * imports, certificates, body files, proto files... In Tauri we intercept
 * clicks on <input type="file">, open the native dialog and hand the page
 * File objects that carry the chosen path.
 */
import { open } from '@tauri-apps/plugin-dialog';

function filtersFromAccept(accept: string | null) {
  if (!accept) return undefined;
  const exts = accept
    .split(',')
    .map(s => s.trim())
    .filter(s => s.startsWith('.'))
    .map(s => s.slice(1));
  return exts.length ? [{ name: 'Arquivos', extensions: exts }] : undefined;
}

async function pick(input: HTMLInputElement) {
  const directory = input.hasAttribute('webkitdirectory') || input.hasAttribute('directory');
  const result = await open({
    multiple: input.multiple,
    directory,
    filters: directory ? undefined : filtersFromAccept(input.getAttribute('accept')),
  });
  if (result == null) return;
  const paths = (Array.isArray(result) ? result : [result]).map(String);
  const dt = new DataTransfer();
  for (const p of paths) {
    const name = p.split(/[\\/]/).pop() || p;
    const file = new File([], name);
    Object.defineProperty(file, 'path', { value: p, enumerable: true });
    dt.items.add(file);
  }
  // DataTransfer copies File objects in some engines; keep the paths reachable.
  const files = dt.files;
  Array.from(files).forEach((f, i) => {
    if (!(f as any).path) Object.defineProperty(f, 'path', { value: paths[i], enumerable: true });
  });
  input.files = files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

export function installFileInputBridge() {
  document.addEventListener(
    'click',
    event => {
      const target = event.target as HTMLElement | null;
      if (target instanceof HTMLInputElement && target.type === 'file') {
        event.preventDefault();
        event.stopPropagation();
        pick(target).catch(err => console.error('[file-input]', err));
      }
    },
    true,
  );
}
