/** O que veio do terminal nesta sessão do app, para mostrar na tela e desfazer. */
import { useSyncExternalStore } from 'react';

import { Journal } from './journal';
import type { Result } from './tools';

/** Intervalo máximo entre chamadas que contam como o mesmo pedido. */
const BURST = 60_000;

export interface Entry {
  collectionId: string;
  collectionName: string;
  results: Result[];
  journal: Journal;
  at: number;
  /** Depois de desfeito: quantos itens ficaram, porque mudaram nesse meio-tempo. */
  kept?: number;
}

let entries: readonly Entry[] = [];
const listeners = new Set<() => void>();

const changed = () => {
  entries = [...entries];
  listeners.forEach(l => l());
};

/**
 * Onde guardar a próxima mudança. Um pedido no terminal vira várias chamadas seguidas:
 * elas ficam num bloco só, e o "Desfazer" volta o pedido inteiro.
 */
export function journalFor(collectionId: string): Journal {
  const last = entries.filter(e => e.collectionId === collectionId).pop();
  return last && last.kept === undefined && Date.now() - last.at < BURST ? last.journal : new Journal();
}

export function addResults(collection: { id: string; name: string }, results: Result[], journal: Journal) {
  let entry = entries.find(e => e.journal === journal);
  if (!entry) {
    entry = { collectionId: collection.id, collectionName: collection.name, results: [], journal, at: 0 };
    entries = [...entries, entry];
  }
  entry.results.push(...results);
  entry.at = Date.now();
  changed();
}

/** O pedido que pode ser desfeito agora: o último da coleção, pois os de antes podem depender dele. */
export const undoable = (collectionId?: string) => entries.filter(e => (!collectionId || e.collectionId === collectionId) && e.journal.size).sort((a, b) => a.at - b.at).pop();

export async function undo(entry: Entry): Promise<number> {
  entry.kept = await entry.journal.undo();
  changed();
  return entry.kept;
}

export function useHistory(): readonly Entry[] {
  return useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, () => entries);
}
