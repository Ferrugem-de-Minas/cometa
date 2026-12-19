/*
 * Cometa: port of the 'show-context-menu' handler from Insomnia's main/ipc/electron.ts
 * (Apache License 2.0, Copyright Kong Inc.), with Tauri's native menus instead of Electron's.
 */
import { Menu } from '@tauri-apps/api/menu';

import { fnOrString } from '../../common/misc';
import type { extractNunjucksTagFromCoords, NunjucksParsedTagArg, NunjucksTagContextMenuAction } from '../../templating/utils';
import { localTemplateTags } from '../../ui/components/templating/local-template-tags';
import { emitToRenderer } from '../shims/electron';

const getTemplateValue = (arg: NunjucksParsedTagArg) => {
  if (arg.defaultValue === undefined) {
    return "''";
  }
  if (typeof arg.defaultValue === 'string') {
    return `'${arg.defaultValue}'`;
  }
  return arg.defaultValue;
};

export async function showContextMenu(options: { key: string; nunjucksTag?: ReturnType<typeof extractNunjucksTagFromCoords> }) {
  const { key, nunjucksTag } = options;
  const sendNunjuckTagContextMsg = (type: NunjucksTagContextMenuAction) => {
    emitToRenderer('context-menu-command', { key, nunjucksTag: { ...nunjucksTag, type } });
  };
  const writeText = (text: string) => (window as any).clipboard?.writeText(text);
  try {
    const baseTemplate: any[] = nunjucksTag
      ? [
        { text: 'Edit', action: () => sendNunjuckTagContextMsg('edit') },
        { text: 'Copy', action: () => writeText(nunjucksTag.template) },
        {
          text: 'Cut',
          action: () => {
            writeText(nunjucksTag.template);
            sendNunjuckTagContextMsg('delete');
          },
        },
        { text: 'Delete', action: () => sendNunjuckTagContextMsg('delete') },
        { item: 'Separator' },
      ]
      : [
        { item: 'Cut' },
        { item: 'Copy' },
        { item: 'Paste' },
        { item: 'Separator' },
      ];
    const localTemplate = [...localTemplateTags]
      // sort alphabetically
      .sort((a, b) => fnOrString(a.templateTag.displayName).localeCompare(fnOrString(b.templateTag.displayName)))
      .map(l => {
        const actions = l.templateTag.args?.[0];
        const additionalArgs = l.templateTag.args?.slice(1) || [];
        const hasSubmenu = actions?.options?.length;
        if (!hasSubmenu) {
          return {
            text: fnOrString(l.templateTag.displayName),
            action: () => {
              const tag = `{% ${l.templateTag.name} ${l.templateTag.args?.map(getTemplateValue).join(', ')} %}`;
              emitToRenderer('context-menu-command', { key, tag });
            },
          };
        }
        return {
          text: fnOrString(l.templateTag.displayName),
          items: actions!.options!.map(action => ({
            text: fnOrString(action.displayName),
            action: () => {
              const additionalTagFields = additionalArgs.length ? ', ' + additionalArgs.map(getTemplateValue).join(', ') : '';
              const tag = `{% ${l.templateTag.name} '${action.value}'${additionalTagFields} %}`;
              emitToRenderer('context-menu-command', { key, tag });
            },
          })),
        };
      });
    const menu = await Menu.new({ items: [...baseTemplate, ...localTemplate] });
    await menu.popup();
  } catch (e) {
    console.error(e);
  }
}
