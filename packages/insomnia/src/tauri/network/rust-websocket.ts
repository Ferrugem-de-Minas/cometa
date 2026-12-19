/**
 * Minimal implementation of the `ws` package's WebSocket client API used by
 * upstream (main/network/websocket.ts), backed by the Rust client (ws.rs).
 */
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { v4 as uuidV4 } from 'uuid';

export interface CloseEvent {
  code: number;
  reason: string;
  wasClean: boolean;
  type: string;
}
export interface ErrorEvent {
  error: any;
  message: string;
  type: string;
}
export interface MessageEvent {
  data: string;
  type: string;
}
export interface Event {
  type: string;
}

interface RustWsEvent {
  id: string;
  kind: 'upgrade' | 'unexpected' | 'open' | 'message' | 'close' | 'error';
  statusCode?: number;
  statusMessage?: string;
  httpVersion?: string;
  headers?: [string, string][];
  requestHeader?: string;
  body?: string;
  data?: string;
  code?: number;
  reason?: string;
  wasClean?: boolean;
  message?: string;
}

const listeners = new Map<string, (e: RustWsEvent) => void>();
let globalUnlisten: Promise<UnlistenFn> | null = null;
function ensureListener() {
  globalUnlisten ??= listen<RustWsEvent>('ws-event', ({ payload }) => listeners.get(payload.id)?.(payload));
}

export interface RustWebSocketOptions {
  headers?: Record<string, string>;
  caPath?: string | null;
  certPath?: string | null;
  keyPath?: string | null;
  rejectUnauthorized?: boolean;
}

export class RustWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readonly id = uuidV4();
  readyState = RustWebSocket.CONNECTING;
  url: string;
  _req = { _header: '' };
  private handlers = new Map<string, Set<(...args: any[]) => void>>();

  constructor(url: string, protocols: string[] | undefined, options: RustWebSocketOptions = {}) {
    this.url = url;
    ensureListener();
    listeners.set(this.id, e => this.onRust(e));
    invoke('ws_connect', {
      options: {
        id: this.id,
        url,
        headers: Object.entries(options.headers || {}),
        protocols: protocols || [],
        validateSsl: options.rejectUnauthorized !== false,
        caCertPath: options.caPath || null,
        clientCertPath: options.certPath || null,
        clientKeyPath: options.keyPath || null,
      },
    }).catch(err => this.onRust({ id: this.id, kind: 'error', message: String(err) }));
  }

  on(event: string, fn: (...args: any[]) => void) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(fn);
    return this;
  }
  addEventListener(event: string, fn: (...args: any[]) => void) {
    return this.on(event, fn);
  }
  removeEventListener(event: string, fn: (...args: any[]) => void) {
    this.handlers.get(event)?.delete(fn);
  }
  private fire(event: string, ...args: any[]) {
    this.handlers.get(event)?.forEach(fn => {
      try {
        fn(...args);
      } catch (err) {
        console.error('[ws]', err);
      }
    });
  }

  send(data: string, cb?: (err?: Error) => void) {
    invoke('ws_send', { id: this.id, data }).then(
      () => cb?.(),
      err => cb?.(new Error(String(err))),
    );
  }

  close(code?: number, reason?: string) {
    if (this.readyState === RustWebSocket.CLOSED) return;
    this.readyState = RustWebSocket.CLOSING;
    invoke('ws_close', { id: this.id, code: code ?? 1000, reason: reason ?? '' }).catch(() => {});
  }

  private onRust(e: RustWsEvent) {
    const headersObj = Object.fromEntries(e.headers || []);
    switch (e.kind) {
      case 'upgrade':
        this._req._header = e.requestHeader || '';
        this.fire('upgrade', {
          statusCode: e.statusCode,
          statusMessage: e.statusMessage,
          httpVersion: e.httpVersion,
          headers: headersObj,
        });
        break;
      case 'unexpected': {
        this._req._header = e.requestHeader || '';
        const body = e.body || '';
        const incoming = {
          statusCode: e.statusCode,
          statusMessage: e.statusMessage,
          httpVersion: e.httpVersion,
          headers: headersObj,
          on: (ev: string, fn: (chunk: any) => void) => {
            if (ev === 'data' && body) setTimeout(() => fn(body), 0);
          },
        };
        this.readyState = RustWebSocket.CLOSED;
        this.fire('unexpected-response', this._req, incoming);
        listeners.delete(this.id);
        break;
      }
      case 'open':
        this.readyState = RustWebSocket.OPEN;
        this.fire('open', { type: 'open' });
        break;
      case 'message':
        this.fire('message', { data: e.data ?? '', type: 'message' });
        break;
      case 'error': {
        const error: any = new Error(e.message || 'WebSocket error');
        error.code = 'ECONN';
        this.fire('error', { error, message: e.message || 'WebSocket error', type: 'error' });
        if (this.readyState !== RustWebSocket.OPEN) {
          this.readyState = RustWebSocket.CLOSED;
          listeners.delete(this.id);
        }
        break;
      }
      case 'close':
        this.readyState = RustWebSocket.CLOSED;
        this.fire('close', { code: e.code ?? 1000, reason: e.reason ?? '', wasClean: !!e.wasClean, type: 'close' });
        listeners.delete(this.id);
        break;
    }
  }
}
