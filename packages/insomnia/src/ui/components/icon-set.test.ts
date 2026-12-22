import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { fab } from '@fortawesome/free-brands-svg-icons';
import { fas } from '@fortawesome/free-solid-svg-icons';
import { expect, it } from 'vitest';

import { iconSet } from './icon-set';

/** Every name of an icon, including the old ones. */
const names = (icon: { iconName: string; icon: any }) => [icon.iconName, ...icon.icon[2].filter((alias: unknown) => typeof alias === 'string')] as string[];

it('has every icon that the source uses', () => {
  const src = path.resolve(__dirname, '../..');
  const files = execSync('git ls-files -co --exclude-standard ui mcp plugins', { cwd: src }).toString().split('\n')
    .filter(file => /\.tsx?$/.test(file) && !file.includes('.test.'));
  const solid = new Set(Object.values(fas).flatMap(names));
  const brands = new Set(Object.values(fab).flatMap(names));
  const included = new Set(iconSet.flatMap(icon => names(icon).map(name => `${icon.prefix} ${name}`)));

  const missing = new Set<string>();
  for (const file of files) {
    let code: string;
    try {
      code = readFileSync(path.join(src, file), 'utf8');
    } catch {
      continue; // deleted, but still in the index
    }
    for (const [, name] of code.matchAll(/\['fab', '([a-z0-9-]+)'\]/g)) {
      brands.has(name) && !included.has(`fab ${name}`) && missing.add(`fab ${name}`);
    }
    // `icon="name"`, `icon: 'name'` and the options of `icon={a ? 'name' : 'other'}`.
    for (const [, value] of code.matchAll(/\bicon(?:=|:\s)([^\n]+)/g)) {
      for (const [, name] of value.matchAll(/['"]([a-z0-9-]+)['"]/g)) {
        solid.has(name) && !included.has(`fas ${name}`) && missing.add(`fas ${name}`);
      }
    }
  }
  expect([...missing]).toEqual([]);
});
