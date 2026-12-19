import type { Child } from '../routes/workspace';

/** Toda mudança salva numa rota ou pasta troca o `modified` dela. */
const sameItem = (a: Child, b: Child) =>
  a.doc._id === b.doc._id && a.doc.modified === b.doc.modified && a.doc.name === b.doc.name && a.doc.parentId === b.doc.parentId && a.doc.metaSortKey === b.doc.metaSortKey
  && a.pinned === b.pinned && a.collapsed === b.collapsed && a.hidden === b.hidden && a.level === b.level
  && a.ancestors?.join() === b.ancestors?.join();

/** Cada recarga traz objetos novos; aproveita os antigos que não mudaram. */
export function reuseItems(previous: Child[], next: Child[]): Child[] {
  const byId = new Map(previous.map(item => [item.doc._id, item]));
  const merged = next.map(item => {
    const old = byId.get(item.doc._id);
    return old && sameItem(old, item) ? old : item;
  });
  return merged.length === previous.length && merged.every((item, i) => item === previous[i]) ? previous : merged;
}
