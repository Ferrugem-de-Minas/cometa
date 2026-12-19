/*
 * Cometa: loads Insomnia plugins (CommonJS npm packages) inside the webview.
 *
 * Upstream relies on Node's `require` in Electron's renderer. Here every .js/.json file of the
 * plugin folder is read first (asynchronously, through the Rust file commands), then the modules
 * are evaluated with a small CommonJS implementation. Node built-ins resolve to the same browser
 * polyfills the rest of the app uses (see tauri/require.ts).
 */
import path from 'path';

import { cometaRequire } from './require';
import fs from './shims/fs-promises';

const MAX_FILES = 5000;
const MAX_BYTES = 64 * 1024 * 1024;

interface LoadedPlugin {
  pkg: any;
  exports: any;
}

async function collectFiles(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  let bytes = 0;
  const walk = async (dir: string) => {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (files.size >= MAX_FILES || bytes >= MAX_BYTES) {
        return;
      }
      const full = path.join(dir, name);
      let stat;
      try {
        stat = await fs.stat(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (name === '.git' || name === 'test' || name === '__tests__') {
          continue;
        }
        await walk(full);
      } else if (/\.(c?js|json)$/.test(name)) {
        const text: string = await fs.readFile(full, 'utf8');
        bytes += text.length;
        files.set(full, text);
      }
    }
  };
  await walk(root);
  return files;
}

class PluginModuleSystem {
  private cache = new Map<string, { exports: any }>();

  constructor(private files: Map<string, string>) {}

  private resolveFile(p: string): string | null {
    const candidates = [p, p + '.js', p + '.cjs', p + '.json', path.join(p, 'index.js'), path.join(p, 'index.json')];
    for (const c of candidates) {
      if (this.files.has(c)) {
        return c;
      }
    }
    const pkgPath = path.join(p, 'package.json');
    if (this.files.has(pkgPath)) {
      try {
        const pkg = JSON.parse(this.files.get(pkgPath)!);
        const main = pkg.main || 'index.js';
        const resolved = this.resolveFile(path.join(p, main));
        if (resolved) {
          return resolved;
        }
      } catch {
        // invalid package.json
      }
    }
    return null;
  }

  private resolve(fromDir: string, id: string): string | null {
    if (id.startsWith('./') || id.startsWith('../') || id.startsWith('/') || id === '.' || id === '..') {
      return this.resolveFile(path.resolve(fromDir, id));
    }
    // Bare module: look in node_modules folders up the tree.
    let dir = fromDir;
    for (;;) {
      const found = this.resolveFile(path.join(dir, 'node_modules', id));
      if (found) {
        return found;
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        return null;
      }
      dir = parent;
    }
  }

  require(fromDir: string, id: string): any {
    const resolved = this.resolve(fromDir, id);
    if (!resolved) {
      // Node built-ins and the packages the app itself provides.
      return cometaRequire(id);
    }
    const cached = this.cache.get(resolved);
    if (cached) {
      return cached.exports;
    }
    const source = this.files.get(resolved)!;
    const module = { exports: {} as any, id: resolved, filename: resolved, loaded: false };
    this.cache.set(resolved, module);
    if (resolved.endsWith('.json')) {
      module.exports = JSON.parse(source);
      return module.exports;
    }
    const dirname = path.dirname(resolved);
    const localRequire: any = (child: string) => this.require(dirname, child);
    localRequire.resolve = (child: string) => this.resolve(dirname, child) || child;
    localRequire.cache = {};
    // eslint-disable-next-line no-new-func
    const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', 'process', 'global', 'Buffer',
      source + `\n//# sourceURL=${encodeURI('cometa-plugin://' + resolved)}`);
    fn.call(module.exports, module.exports, localRequire, module, resolved, dirname, globalThis.process, globalThis, (globalThis as any).Buffer);
    module.loaded = true;
    return module.exports;
  }
}

/** Reads package.json of a plugin folder and, when it is an Insomnia plugin, evaluates it. */
export async function loadPlugin(modulePath: string): Promise<LoadedPlugin | null> {
  const pkgText: string = await fs.readFile(path.join(modulePath, 'package.json'), 'utf8');
  const pkg = JSON.parse(pkgText);
  if (!Object.prototype.hasOwnProperty.call(pkg, 'insomnia')) {
    return { pkg, exports: null };
  }
  const files = await collectFiles(modulePath);
  const system = new PluginModuleSystem(files);
  const exports = system.require(path.dirname(modulePath), './' + path.basename(modulePath));
  return { pkg, exports };
}
