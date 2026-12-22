import { expect, it } from 'vitest';

import * as models from '../index';

it('getOrCreateByParentId() creates a single document when asked at the same time', async () => {
  const [a, b] = await Promise.all([
    models.workspaceMeta.getOrCreateByParentId('wrk_race'),
    models.workspaceMeta.getOrCreateByParentId('wrk_race'),
  ]);
  expect(a._id).toBe(b._id);
  expect((await models.workspaceMeta.all()).filter(m => m.parentId === 'wrk_race')).toHaveLength(1);
  expect((await models.workspaceMeta.getOrCreateByParentId('wrk_race'))._id).toBe(a._id);
});
