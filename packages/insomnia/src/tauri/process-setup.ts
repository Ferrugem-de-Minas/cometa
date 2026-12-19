/**
 * Must be the very first module evaluated. Builds the `process` object every
 * module sees (the bundler aliases `process` to shims/process.ts), with the
 * same values upstream saw in Electron's renderer.
 */
import { cometaEnv } from './env';

type Listener = (...args: any[]) => void;
const listeners = new Map<string, Set<Listener>>();

const p: any = (globalThis as any).process && (globalThis as any).process.__cometa ? (globalThis as any).process : {};
if (!p.__cometa) {
  Object.assign(p, {
    __cometa: true,
    title: 'cometa',
    browser: true,
    type: 'renderer',
    platform: cometaEnv.platform,
    arch: cometaEnv.arch,
    env: { NODE_ENV: import.meta.env.MODE, INSOMNIA_ENV: import.meta.env.MODE, HOME: cometaEnv.home, USERPROFILE: cometaEnv.home },
    argv: ['cometa'],
    execArgv: [],
    pid: 1,
    ppid: 0,
    version: 'v20.0.0',
    versions: { node: '20.0.0', chrome: '120.0.0', electron: '0.0.0', cometa: cometaEnv.version, v8: '12.0' },
    release: { name: 'node' },
    contextIsolated: false,
    resourcesPath: cometaEnv.appPath,
    cwd: () => cometaEnv.home,
    chdir: () => {},
    exit: () => {},
    umask: () => 0o22,
    uptime: () => performance.now() / 1000,
    memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
    cpuUsage: () => ({ user: 0, system: 0 }),
    nextTick: (fn: Listener, ...args: any[]) => queueMicrotask(() => fn(...args)),
    emitWarning: (w: unknown) => console.warn(w),
    on: (ev: string, fn: Listener) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
      return p;
    },
    once: (ev: string, fn: Listener) => p.on(ev, fn),
    off: (ev: string, fn: Listener) => {
      listeners.get(ev)?.delete(fn);
      return p;
    },
    removeListener: (ev: string, fn: Listener) => p.off(ev, fn),
    removeAllListeners: () => p,
    listeners: (ev: string) => [...(listeners.get(ev) ?? [])],
    emit: (ev: string, ...args: any[]) => {
      listeners.get(ev)?.forEach(fn => fn(...args));
      return true;
    },
    binding: () => ({}),
    stdout: { write: (s: string) => console.log(s), isTTY: false },
    stderr: { write: (s: string) => console.error(s), isTTY: false },
    stdin: { isTTY: false },
    hrtime: Object.assign(
      (prev?: [number, number]) => {
        const now = performance.now();
        const s = Math.floor(now / 1000);
        const ns = Math.floor((now % 1000) * 1e6);
        if (!prev) return [s, ns];
        let ds = s - prev[0];
        let dns = ns - prev[1];
        if (dns < 0) {
          ds -= 1;
          dns += 1e9;
        }
        return [ds, dns];
      },
      { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) },
    ),
  });
}
(globalThis as any).process = p;
(globalThis as any).global = globalThis;

export default p;
