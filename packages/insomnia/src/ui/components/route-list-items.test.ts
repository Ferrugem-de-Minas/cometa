import { expect, it } from 'vitest';

import type { Child } from '../routes/workspace';
import { reuseItems } from './route-list-items';

const child = (id: string, patch: object = {}, rest: Partial<Child> = {}) => ({
  doc: { _id: id, type: 'Request', name: id, parentId: 'wrk', modified: 1, metaSortKey: 0, ...patch },
  pinned: false, collapsed: false, hidden: false, level: 0, ancestors: ['wrk'], children: [], ...rest,
}) as unknown as Child;

it('devolve a mesma lista quando nada mudou', () => {
  const before = [child('a'), child('b')];
  expect(reuseItems(before, [child('a'), child('b')])).toBe(before);
});

it('troca só o que mudou', () => {
  const before = [child('a'), child('b'), child('c')];
  for (const changed of [child('b', { modified: 2 }), child('b', {}, { pinned: true }), child('b', {}, { collapsed: true }), child('b', {}, { hidden: true }), child('b', {}, { ancestors: ['wrk', 'fld'] })]) {
    const after = reuseItems(before, [child('a'), changed, child('c')]);
    expect(after).not.toBe(before);
    expect([after[0] === before[0], after[1] === changed, after[2] === before[2]]).toEqual([true, true, true]);
  }
});

it('percebe item novo, removido e fora de ordem', () => {
  const before = [child('a'), child('b')];
  expect(reuseItems(before, [child('b'), child('a')]).map(i => i.doc._id)).toEqual(['b', 'a']);
  expect(reuseItems(before, [child('a')])).toHaveLength(1);
  expect(reuseItems(before, [child('a'), child('b'), child('c')])).toHaveLength(3);
});
