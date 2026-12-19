/**
 * What the Electron main process used to do before opening the window:
 * open the database, create singleton models and the responses folder.
 */
import path from 'path';

import { getProductName } from '../common/constants';
import { database } from '../common/database';
import * as models from '../models';
import { getPath } from './env';
import fs from './shims/fs-promises';

export async function mainBootstrap() {
  const dataPath = getPath('userData');
  await fs.mkdir(path.join(dataPath, 'responses'), { recursive: true });
  // Like upstream before an update: keep a copy of the databases for this version.
  await (await import('./bridge/backup')).backup();
  await database.init(models.types());
  await models.stats.get();
  await models.settings.getOrCreate();
  try {
    if (!(await models.project.getById(models.project.SCRATCHPAD_PROJECT_ID))) {
      await models.project.create({ _id: models.project.SCRATCHPAD_PROJECT_ID, name: getProductName(), remoteId: null, parentId: models.organization.SCRATCHPAD_ORGANIZATION_ID });
    }
    if (!(await models.workspace.getById(models.workspace.SCRATCHPAD_WORKSPACE_ID))) {
      await models.workspace.create({ _id: models.workspace.SCRATCHPAD_WORKSPACE_ID, name: 'Scratch Pad', parentId: models.project.SCRATCHPAD_PROJECT_ID, scope: 'collection' });
    }
  } catch (err) {
    console.warn('[main] Failed to create default project', err);
  }
  const old = await models.stats.get();
  await models.stats.update({
    currentLaunch: Date.now(),
    lastLaunch: old.currentLaunch,
    launches: old.launches + 1,
  });
}
