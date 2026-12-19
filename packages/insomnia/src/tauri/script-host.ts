/**
 * Runs inside a hidden same-origin iframe and plays the role of upstream's
 * hidden browser window: executes pre-request / after-response scripts with
 * the insomnia-sdk in an isolated JavaScript realm.
 */
import './script-host-pre';
import './process-setup';
import './require';

import { asyncTasksAllSettled, OriginalPromise, ProxiedPromise, resetAsyncTasks, stopMonitorAsyncTasks } from 'insomnia-sdk';

import { requireInterceptor } from '../requireInterceptor';
import fs from './shims/fs-promises';

type Listener = (data: any, callback: (result: any) => void) => void;
let listener: Listener | null = null;

const bridge = {
  onmessage: (fn: Listener) => {
    listener = fn;
    return () => {
      listener = null;
    };
  },
  requireInterceptor,
  curlRequest: (options: any) => (window.parent as any).main.curlRequest(options),
  readCurlResponse: async (options: { bodyPath?: string; bodyCompression?: string | null }) => {
    if (!options.bodyPath) return { body: '', error: '' };
    try {
      let buf: any = await fs.readFile(options.bodyPath);
      if (options.bodyCompression === 'zip') {
        const zlib = await import('zlib');
        buf = zlib.gunzipSync(buf);
      }
      return { body: buf.toString('utf8'), error: '' };
    } catch {
      return { body: '', error: '[main/curlBridgeAPI] failed to read response body message' };
    }
  },
  setBusy: () => {},
  appendFile: (logPath: string, logContent: string) => fs.appendFile(logPath, logContent),
  Promise: OriginalPromise,
  asyncTasksAllSettled,
  stopMonitorAsyncTasks,
  resetAsyncTasks,
};

(window as any).bridge = bridge;
(window as any).Promise = ProxiedPromise;

window.addEventListener('message', event => {
  if (event.source !== window.parent || event.data?.type !== 'cometa-run-script') return;
  const port: MessagePort = event.ports[0];
  if (!port || !listener) return;
  listener(event.data.options, result => port.postMessage(result));
});

import('../hidden-window').then(() => {
  window.parent.postMessage({ type: 'cometa-script-host-ready' }, '*');
});
