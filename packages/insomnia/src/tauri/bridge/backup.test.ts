import { beforeEach, describe, expect, it, vi } from 'vitest';

const dirs: Record<string, string[]> = {};
const fs = vi.hoisted(() => ({ mkdir: vi.fn(), readdir: vi.fn(), copyFile: vi.fn(), rm: vi.fn() }));
vi.mock('../shims/fs-promises', () => ({ default: fs }));
vi.mock('../env', () => ({ cometaEnv: { version: '1.0.16' }, getPath: () => '/data' }));

import { backup } from './backup';

describe('backup()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const dir of Object.keys(dirs)) {
      delete dirs[dir];
    }
    dirs['/data'] = ['insomnia.Request.db', 'responses', 'backups'];
    fs.readdir.mockImplementation(async (dir: string) => dirs[dir] ?? []);
  });

  it('copies the databases to a folder with the installed version', async () => {
    await backup();
    expect(fs.copyFile.mock.calls).toEqual([['/data/insomnia.Request.db', '/data/backups/1.0.16/insomnia.Request.db']]);
  });

  it('does not overwrite the copy of this version', async () => {
    dirs['/data/backups/1.0.16'] = ['insomnia.Request.db'];
    await backup();
    expect(fs.copyFile).not.toHaveBeenCalled();
  });

  it('removes only the oldest versions, and never folders of the user', async () => {
    dirs['/data/backups'] = ['my-copy', '1.0.16', ...Array.from({ length: 11 }, (_, i) => `1.0.${i + 5}`)];
    await backup();
    expect(fs.rm.mock.calls.map(([dir]) => dir).sort()).toEqual(['/data/backups/1.0.5', '/data/backups/1.0.6']);
  });
});
