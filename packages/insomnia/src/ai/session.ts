/** As conversas abertas, uma por coleção. Ficam só na memória: somem ao fechar o app. */
import { invoke } from '@tauri-apps/api/core';
import { useSyncExternalStore } from 'react';

import { type Ask, Conversation, run } from './agent';
import { Journal } from './journal';
import type { Result } from './tools';

const MODEL = 'claude-opus-5-5';
/** Intervalo máximo entre chamadas do terminal que contam como o mesmo pedido. */
const BURST = 60_000;

export type Entry =
  | { kind: 'user' | 'assistant' | 'error'; text: string }
  | { kind: 'results'; results: Result[]; external?: boolean }
  | { kind: 'undo'; journal: Journal; external?: boolean; state: 'ready' | 'running' | 'done'; kept?: number }
  | { kind: 'confirm'; title: string; items: string[]; answer?: boolean; resolve: (yes: boolean) => void };

export interface AppActions {
  open: (requestId: string) => void;
  refresh: () => void;
}

export class Session {
  entries: Entry[] = [];
  busy = false;
  private conversation = new Conversation();
  private runId = '';
  private version = 0;
  private burst?: { journal: Journal; results: Extract<Entry, { kind: 'results' }>; undo?: Extract<Entry, { kind: 'undo' }>; at: number };
  private listeners = new Set<() => void>();

  constructor(private workspaceId: string) { }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = () => this.version;

  private changed() {
    this.version++;
    this.listeners.forEach(l => l());
  }

  private add(entry: Entry) {
    this.entries.push(entry);
    this.changed();
    return entry;
  }

  async send(text: string, openRequestId: string | undefined, app: AppActions) {
    if (this.busy || !text.trim()) {
      return;
    }
    const runId = this.runId = crypto.randomUUID();
    const cancelled = () => this.runId !== runId;
    const journal = new Journal();
    const ask: Ask = (system, prompt, schema) => invoke('ai_ask', { id: runId, model: MODEL, system, prompt, schema });
    this.busy = true;
    this.conversation.addUser(text);
    this.add({ kind: 'user', text });
    try {
      await run({
        conversation: this.conversation,
        ask,
        openRequestId,
        cancelled,
        context: {
          workspaceId: this.workspaceId,
          journal,
          open: app.open,
          confirm: (title, items) => cancelled() ? Promise.resolve(false) : new Promise(resolve => this.add({ kind: 'confirm', title, items, resolve })),
        },
        onMessage: message => this.add({ kind: 'assistant', text: message }),
        onResults: results => {
          this.add({ kind: 'results', results });
          app.refresh();
        },
      });
    } catch (err) {
      if (!cancelled()) {
        this.add({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (journal.size) {
        this.add({ kind: 'undo', journal, state: 'ready' });
        app.refresh();
      }
      this.busy = false;
      this.changed();
    }
  }

  answer(entry: Extract<Entry, { kind: 'confirm' }>, yes: boolean) {
    if (entry.answer === undefined) {
      entry.answer = yes;
      entry.resolve(yes);
      this.changed();
    }
  }

  /** Só o último lote pode ser desfeito: os de antes podem depender dele. */
  canUndo(entry: Entry) {
    const pending = this.entries.filter(e => e.kind === 'undo' && e.state !== 'done');
    return !this.busy && pending[pending.length - 1] === entry;
  }

  async undo(entry: Extract<Entry, { kind: 'undo' }>, app: AppActions) {
    if (entry.state !== 'ready' || !this.canUndo(entry)) {
      return;
    }
    entry.state = 'running';
    this.busy = true;
    this.changed();
    try {
      entry.kept = await entry.journal.undo();
      entry.state = 'done';
      this.conversation.turns.push({ role: 'resultado', text: 'O usuário desfez as ações do último pedido.' });
    } catch (err) {
      entry.state = 'ready';
      this.add({ kind: 'error', text: `Não consegui desfazer tudo: ${err instanceof Error ? err.message : err}` });
    } finally {
      this.busy = false;
      app.refresh();
      this.changed();
    }
  }

  stop() {
    const id = this.runId;
    this.runId = '';
    invoke('ai_cancel', { id }).catch(() => { });
    this.entries.forEach(e => e.kind === 'confirm' && this.answer(e, false));
    this.add({ kind: 'assistant', text: 'Parado.' });
  }

  /**
   * Onde guardar a próxima mudança vinda do terminal (MCP). Lá um pedido vira várias chamadas
   * seguidas: elas ficam num bloco só, e o "Desfazer" volta o pedido inteiro.
   */
  externalJournal(): Journal {
    const { burst } = this;
    const last = this.entries[this.entries.length - 1];
    const alive = burst && Date.now() - burst.at < BURST && (last === burst.results || last === burst.undo) && burst.undo?.state !== 'done';
    return alive ? burst.journal : new Journal();
  }

  external(results: Result[], journal: Journal) {
    if (this.burst?.journal !== journal) {
      const entry: Extract<Entry, { kind: 'results' }> = { kind: 'results', results: [], external: true };
      this.add(entry);
      this.burst = { journal, results: entry, at: 0 };
    }
    const { burst } = this;
    burst.at = Date.now();
    burst.results.results.push(...results);
    if (journal.size && !burst.undo) {
      burst.undo = { kind: 'undo', journal, state: 'ready', external: true };
      this.entries.push(burst.undo);
    }
    this.changed();
  }

  /** Desfaz o último pedido do terminal. Devolve null se não houver uma que possa ser desfeita. */
  async undoExternal(app: AppActions): Promise<number | null> {
    const last = this.entries.filter(e => e.kind === 'undo' && e.state !== 'done').pop();
    if (last?.kind !== 'undo' || !last.external || !this.canUndo(last)) {
      return null;
    }
    await this.undo(last, app);
    return last.state as string === 'done' ? last.kept || 0 : null;
  }

  clear() {
    if (!this.busy) {
      this.entries = [];
      this.conversation = new Conversation();
      this.changed();
    }
  }
}

const sessions = new Map<string, Session>();

export function getSession(workspaceId: string): Session {
  let session = sessions.get(workspaceId);
  if (!session) {
    session = new Session(workspaceId);
    sessions.set(workspaceId, session);
  }
  return session;
}

export function useSession(workspaceId: string): Session {
  const session = getSession(workspaceId);
  useSyncExternalStore(session.subscribe, session.snapshot);
  return session;
}
