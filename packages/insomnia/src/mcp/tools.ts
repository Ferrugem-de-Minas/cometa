/** As ações que mudam ou leem uma coleção. A descrição para o Claude fica em tools.json. */
import { tr } from '../common/i18n';
import { v4 as uuid } from 'uuid';

import { JSON_ORDER_PREFIX } from '../common/constants';
import { database as db } from '../common/database';
import * as models from '../models';
import { type Environment, EnvironmentKvPairDataType, EnvironmentType } from '../models/environment';
import type { Request, RequestBody, RequestHeader, RequestParameter } from '../models/request';
import type { RequestGroup } from '../models/request-group';
import { type Aliases, type Collection, describe, describeFolder, isFolder, isHttp, type Item } from './collection';
import { parseCurl } from './curl';
import type { Journal } from './journal';
import { HIDDEN } from './secrets';

export interface Result {
  /** Resposta que volta para o Claude. */
  text: string;
  /** O que aparece no histórico. */
  label: string;
  icon: string;
}

export interface ToolContext {
  aliases: Aliases;
  journal: Journal;
  confirm: (title: string, items: string[], yes: string) => Promise<boolean>;
  open: (requestId: string) => void;
}

const MAX_CURLS = 50;

const fail = (message: string): never => {
  throw new Error(message);
};

export async function runTool(name: string, args: Record<string, any>, ctx: ToolContext, c: Collection): Promise<Result> {
  if (JSON.stringify(args).includes(HIDDEN)) {
    fail(`"${HIDDEN}" marks a value you cannot see. Do not write this marker; leave out the field that will not change`);
  }
  return tools[name](args, ctx, c);
}

// ---------- leitura dos argumentos ----------

const str = (value: unknown, field: string): string =>
  typeof value === 'string' && value.trim() ? value.trim() : fail(`missing "${field}"`);

const list = (value: unknown, field: string): any[] =>
  Array.isArray(value) && value.length ? value : fail(`"${field}" must be a non-empty list`);

function item(c: Collection, ctx: ToolContext, alias: unknown): Item {
  const id = ctx.aliases.id(String(alias));
  return (id && c.items.get(id)) || fail(`there is no "${alias}" in this collection`);
}

function folderId(c: Collection, ctx: ToolContext, alias: unknown): string {
  if (alias === undefined || alias === null || alias === '' || alias === 'root') {
    return c.id;
  }
  const doc = item(c, ctx, alias);
  return isFolder(doc) ? doc._id : fail(`"${alias}" is not a folder`);
}

/** Um valor novo no fim da pasta. */
function lastKey(c: Collection, parentId: string) {
  const siblings = c.children.get(parentId) || [];
  return siblings.length ? siblings[siblings.length - 1].metaSortKey + 100 : -1 * Date.now();
}

/** Junta {nome: valor} com o que já existe; null tira. */
function merge<T extends { name: string; value: string }>(current: T[], patch: unknown, sameCase: boolean): T[] {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return fail('params and headers are objects {name: value}');
  }
  const key = (s: string) => (sameCase ? s : s.toLowerCase());
  let out = [...current];
  for (const [name, value] of Object.entries(patch)) {
    const found = out.findIndex(p => key(p.name) === key(name));
    if (value === null) {
      out = out.filter(p => key(p.name) !== key(name));
    } else if (found >= 0) {
      out[found] = { ...out[found], value: String(value) };
    } else {
      out.push({ name, value: String(value) } as T);
    }
  }
  return out;
}

function requestPatch(args: Record<string, any>, base: { headers: RequestHeader[]; parameters: RequestParameter[]; body: RequestBody }): Partial<Request> {
  const patch: Partial<Request> = {};
  if (args.name !== undefined) {
    patch.name = str(args.name, 'name');
  }
  if (args.method !== undefined) {
    patch.method = str(args.method, 'method').toUpperCase();
  }
  if (args.url !== undefined) {
    patch.url = str(args.url, 'url');
  }
  if (args.description !== undefined) {
    patch.description = String(args.description ?? '');
  }
  if (args.params) {
    patch.parameters = merge(base.parameters, args.params, true);
  }
  if (args.headers) {
    patch.headers = merge(base.headers, args.headers, false);
  }
  if (args.body !== undefined) {
    const text = typeof args.body?.texto === 'object' ? JSON.stringify(args.body.texto, null, 2) : args.body?.texto;
    const mimeType = args.body?.tipo || base.body.mimeType || 'application/json';
    if (args.body === null) {
      patch.body = {};
    } else if (mimeType === 'application/x-www-form-urlencoded' || mimeType === 'multipart/form-data') {
      patch.body = { mimeType, params: [...new URLSearchParams(String(text ?? ''))].map(([name, value]) => ({ name, value })) };
    } else {
      patch.body = { mimeType, text: String(text ?? '') };
    }
    if (args.body !== null) {
      patch.headers = merge(patch.headers || base.headers, { 'Content-Type': mimeType }, false);
    }
  }
  if (args.bearer !== undefined) {
    patch.authentication = args.bearer ? { type: 'bearer', token: String(args.bearer), prefix: '' } as any : {};
  }
  return patch;
}

// ---------- ferramentas ----------

type Tool = (args: Record<string, any>, ctx: ToolContext, c: Collection) => Promise<Result>;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const folderName = (c: Collection, id: string) => (id === c.id ? tr('raiz da coleção', 'collection root') : c.items.get(id)!.name);

function created(doc: Request, ctx: ToolContext, c: Collection, extra = ''): Result {
  const alias = ctx.aliases.of(doc._id);
  return {
    text: `created ${alias} ${doc.method} "${doc.name}"${extra}`,
    label: tr(`Criou ${doc.method} ${doc.name} em ${folderName(c, doc.parentId)}`, `Created ${doc.method} ${doc.name} in ${folderName(c, doc.parentId)}`),
    icon: 'plus',
  };
}

const tools: Record<string, Tool> = {
  async view_requests(args, ctx, c) {
    const docs = list(args.ids, 'ids').slice(0, 30).map(id => ({ id, doc: item(c, ctx, id) }));
    return {
      text: docs.map(({ id, doc }) => `${id} "${doc.name}"\n${isHttp(doc) ? describe(doc) : isFolder(doc) ? describeFolder(doc) : '(no details for this type)'}`).join('\n\n'),
      label: docs.length === 1 ? tr(`Leu ${docs[0].doc.name}`, `Read ${docs[0].doc.name}`) : tr(`Leu ${docs.length} rotas`, `Read ${docs.length} requests`),
      icon: 'eye',
    };
  },

  async create_folder(args, ctx, c) {
    const parentId = folderId(c, ctx, args.folder);
    const doc = await ctx.journal.create<RequestGroup>(models.requestGroup.type, { name: str(args.name, 'name'), parentId, metaSortKey: lastKey(c, parentId) });
    const alias = ctx.aliases.of(doc._id);
    return { text: `created the folder ${alias} "${doc.name}"`, label: tr(`Criou a pasta ${doc.name}`, `Created the folder ${doc.name}`), icon: 'folder-plus' };
  },

  async create_request(args, ctx, c) {
    const parentId = folderId(c, ctx, args.folder);
    str(args.name, 'name');
    str(args.url, 'url');
    const patch = requestPatch(args, { headers: [], parameters: [], body: {} });
    return created(await ctx.journal.create<Request>(models.request.type, { method: 'GET', ...patch, parentId, metaSortKey: lastKey(c, parentId) }), ctx, c);
  },

  async create_requests_from_curl(args, ctx, c) {
    const items = list(args.items, 'items');
    if (items.length > MAX_CURLS) {
      fail(`send up to ${MAX_CURLS} commands at a time`);
    }
    // Lê todos antes de criar: um cURL com defeito não deixa o pedido pela metade.
    const drafts = items.map((i, at) => {
      try {
        const { method, url, parameters, headers, authentication, body, warnings } = parseCurl(str(i?.curl, 'curl'));
        str(i.name, 'name');
        const patch = { method, url, parameters, headers, authentication: authentication as any, body, ...requestPatch(i, { headers, parameters, body }) };
        return { patch, parentId: folderId(c, ctx, i.folder), warnings };
      } catch (err) {
        return fail(`${items.length > 1 ? `item ${at + 1}: ` : ''}${err instanceof Error ? err.message : err}${items.length > 1 ? '. No request was created' : ''}`);
      }
    });
    const keys = new Map<string, number>();
    const out: Result[] = [];
    for (const { patch, parentId, warnings } of drafts) {
      const metaSortKey = keys.get(parentId) ?? lastKey(c, parentId);
      keys.set(parentId, metaSortKey + 100);
      const doc = await ctx.journal.create<Request>(models.request.type, { ...patch, parentId, metaSortKey });
      out.push(created(doc, ctx, c, warnings.length ? `. Tell the user: ${warnings.join('; ')}` : ''));
    }
    return out.length === 1 ? out[0] : { text: out.map(r => r.text).join('\n'), label: tr(`Criou ${out.length} rotas de cURL`, `Created ${out.length} requests from cURL`), icon: 'plus' };
  },

  async set_scripts(args, ctx, c) {
    const items = list(args.items, 'items').map(i => {
      const doc = item(c, ctx, i?.id);
      if (!isHttp(doc) && !isFolder(doc)) {
        return fail(`"${i.id}" does not accept scripts; only HTTP requests and folders do`);
      }
      const patch: Pick<Request, 'preRequestScript' | 'afterResponseScript'> = {};
      for (const [field, key] of [['before_request', 'preRequestScript'], ['after_response', 'afterResponseScript']] as const) {
        if (i[field] !== undefined) {
          patch[key] = i[field] === null ? '' : typeof i[field] === 'string' ? i[field] : fail(`"${field}" must be text`);
        }
      }
      return Object.keys(patch).length ? { doc, patch } : fail(`nothing to change in "${i.id}"`);
    });
    const show = (when: string, code?: string) => (code === undefined ? [] : [code.trim() ? `${when}:\n${code}` : tr(`${when}: tirar o script`, `${when}: remove the script`)]);
    const ok = await ctx.confirm(
      tr(`Salvar scripts em ${plural(items.length, 'item', 'itens')}? Eles rodam sozinhos a cada envio.`, `Save scripts in ${plural(items.length, 'item', 'items')}? They run automatically on every send.`),
      items.map(({ doc, patch }) => [
        `${isFolder(doc) ? tr(`Pasta ${doc.name} (vale para todas as rotas dentro)`, `Folder ${doc.name} (applies to every request inside)`) : `${doc.method} ${doc.name}`}`,
        ...show(tr('Antes do envio', 'Before sending'), patch.preRequestScript),
        ...show(tr('Depois da resposta', 'After the response'), patch.afterResponseScript),
      ].join('\n')),
      tr('Salvar', 'Save'),
    );
    if (!ok) {
      return { text: 'the user declined to save the scripts; nothing changed', label: tr('Scripts recusados', 'Scripts declined'), icon: 'ban' };
    }
    for (const { doc, patch } of items) {
      await ctx.journal.update<Request | RequestGroup>(doc, patch);
    }
    return { text: `${plural(items.length, 'item changed', 'items changed')}`, label: tr(`Definiu scripts em ${items.length === 1 ? items[0].doc.name : `${items.length} itens`}`, `Set scripts in ${items.length === 1 ? items[0].doc.name : `${items.length} items`}`), icon: 'scroll' };
  },

  async edit_request(args, ctx, c) {
    const doc = item(c, ctx, args.id);
    if (!isHttp(doc)) {
      return fail('only HTTP requests can be edited; for the rest, use rename and move');
    }
    const patch = requestPatch(args, doc);
    if (!Object.keys(patch).length) {
      fail('nothing to change');
    }
    const after = await ctx.journal.update<Request>(doc, patch);
    return { text: `${args.id} changed`, label: tr(`Editou ${after.name}`, `Edited ${after.name}`), icon: 'pencil' };
  },

  async rename(args, ctx, c) {
    const items = list(args.items, 'items').map(i => ({ doc: item(c, ctx, i?.id), name: str(i?.name, 'name') }));
    for (const { doc, name } of items) {
      await ctx.journal.update(doc, { name });
    }
    const [first] = items;
    return {
      text: `${plural(items.length, 'item renamed', 'items renamed')}`,
      label: items.length === 1 ? tr(`Renomeou ${first.doc.name} para ${first.name}`, `Renamed ${first.doc.name} to ${first.name}`) : tr(`Renomeou ${items.length} itens`, `Renamed ${items.length} items`),
      icon: 'pencil',
    };
  },

  async move(args, ctx, c) {
    const parentId = folderId(c, ctx, args.folder);
    const docs = list(args.ids, 'ids').map(id => item(c, ctx, id));
    for (let id = parentId; id !== c.id; id = c.items.get(id)!.parentId) {
      if (docs.some(d => d._id === id)) {
        fail('a folder cannot be moved into itself');
      }
    }
    let key = lastKey(c, parentId);
    for (const doc of docs) {
      await ctx.journal.update(doc, { parentId, metaSortKey: key });
      key += 100;
    }
    return {
      text: `${plural(docs.length, 'item moved', 'items moved')}`,
      label: tr(`Moveu ${docs.length === 1 ? docs[0].name : `${docs.length} itens`} para ${folderName(c, parentId)}`, `Moved ${docs.length === 1 ? docs[0].name : `${docs.length} items`} to ${folderName(c, parentId)}`),
      icon: 'folder-open',
    };
  },

  async reorder(args, ctx, c) {
    const docs = [...new Set(list(args.ids, 'ids').map(id => item(c, ctx, id)))];
    const parentId = docs[0].parentId;
    if (docs.some(d => d.parentId !== parentId)) {
      fail('the items must be in the same folder');
    }
    const rest = c.children.get(parentId)!.filter(d => !docs.includes(d));
    const start = Math.min(...docs.map(d => d.metaSortKey), ...rest.map(d => d.metaSortKey));
    let position = 0;
    for (const doc of [...docs, ...rest]) {
      await ctx.journal.update(doc, { metaSortKey: start + 100 * position++ });
    }
    return { text: 'order applied', label: tr(`Ordenou ${folderName(c, parentId)}`, `Sorted ${folderName(c, parentId)}`), icon: 'arrow-down-short-wide' };
  },

  async duplicate(args, ctx, c) {
    const doc = item(c, ctx, args.id);
    const parentId = args.folder === undefined ? doc.parentId : folderId(c, ctx, args.folder);
    for (let id = parentId; isFolder(doc) && id !== c.id; id = c.items.get(id)!.parentId) {
      if (id === doc._id) {
        fail('a folder cannot be copied into itself');
      }
    }
    const copy = await ctx.journal.duplicate<Item>(doc, { name: args.name ? str(args.name, 'name') : tr(`${doc.name} (cópia)`, `${doc.name} (copy)`), parentId, metaSortKey: lastKey(c, parentId) });
    return {
      text: `created the copy ${ctx.aliases.of(copy._id)} "${copy.name}"`,
      label: tr(`Duplicou ${doc.name}`, `Duplicated ${doc.name}`),
      icon: 'copy',
    };
  },

  async delete(args, ctx, c) {
    const docs = [...new Set(list(args.ids, 'ids').map(id => item(c, ctx, id)))];
    const inside = (id: string): number => (c.children.get(id) || []).reduce((n, d) => n + (isFolder(d) ? inside(d._id) : 1), 0);
    const names = docs.map(d => (isFolder(d) ? tr(`Pasta ${d.name} (${plural(inside(d._id), 'rota', 'rotas')} dentro)`, `Folder ${d.name} (${plural(inside(d._id), 'request', 'requests')} inside)`) : `${isHttp(d) ? d.method : ''} ${d.name}`.trim()));
    if (!(await ctx.confirm(tr(`Excluir ${plural(docs.length, 'item', 'itens')}?`, `Delete ${plural(docs.length, 'item', 'items')}?`), names, tr('Excluir', 'Delete')))) {
      return { text: 'the user declined; nothing was deleted', label: tr('Exclusão cancelada', 'Deletion canceled'), icon: 'ban' };
    }
    for (const { _id, type } of docs) {
      // Pode já ter saído junto com a pasta; relê para não apagar uma versão antiga.
      const doc = await db.get<Item>(type, _id);
      if (doc) {
        await ctx.journal.remove(doc);
      }
    }
    return { text: `${plural(docs.length, 'item deleted', 'items deleted')}`, label: tr(`Excluiu ${docs.length === 1 ? docs[0].name : `${docs.length} itens`}`, `Deleted ${docs.length === 1 ? docs[0].name : `${docs.length} items`}`), icon: 'trash' };
  },

  async set_variable(args, ctx, c) {
    const id = ctx.aliases.id(String(args.environment));
    const env = c.environments.find(e => e._id === id) ?? fail(`there is no environment "${args.environment}"`);
    const name = variableName(args.name);
    await ctx.journal.update<Environment>(env, withVariables(env, { [name]: args.value ?? '' }));
    return { text: `${name} set in ${args.environment}`, label: tr(`Definiu ${name} em ${env.name}`, `Set ${name} in ${env.name}`), icon: 'code' };
  },

  async create_environment(args, ctx, c) {
    const base = c.environments.find(e => e.parentId === c.id) ?? await models.environment.getOrCreateForParentId(c.id);
    const variables = Object.fromEntries(Object.entries(args.variables || {}).map(([k, v]) => [variableName(k), v]));
    const draft = { data: {}, dataPropertyOrder: null, environmentType: EnvironmentType.KVPAIR, kvPairData: [] };
    const env = await ctx.journal.create<Environment>(models.environment.type, {
      name: str(args.name, 'name'), parentId: base._id, environmentType: EnvironmentType.KVPAIR, ...withVariables(draft, variables),
    });
    return { text: `created the environment ${ctx.aliases.of(env._id)}`, label: tr(`Criou o ambiente ${env.name}`, `Created the environment ${env.name}`), icon: 'code' };
  },

  async open_request(args, ctx, c) {
    const doc = item(c, ctx, args.id);
    if (isFolder(doc)) {
      return fail('only requests can be opened');
    }
    ctx.open(doc._id);
    return { text: 'opened', label: tr(`Abriu ${doc.name}`, `Opened ${doc.name}`), icon: 'arrow-right' };
  },
};

function variableName(value: unknown): string {
  const name = str(value, 'name');
  return /^[\p{L}_][\p{L}\p{N}_-]*$/u.test(name) ? name : fail(`"${name}" is not a valid variable name`);
}

/** As variáveis ficam em `data` e, nos ambientes em tabela, também em `kvPairData`. */
function withVariables(env: Pick<Environment, 'data' | 'dataPropertyOrder' | 'kvPairData' | 'environmentType'>, variables: Record<string, any>): Partial<Environment> {
  const patch: Partial<Environment> = { data: { ...env.data, ...variables } };
  const root = env.dataPropertyOrder?.[JSON_ORDER_PREFIX];
  if (Array.isArray(root)) {
    patch.dataPropertyOrder = { ...env.dataPropertyOrder, [JSON_ORDER_PREFIX]: [...new Set([...root, ...Object.keys(variables)])] };
  }
  if (env.environmentType === EnvironmentType.KVPAIR) {
    const pairs = [...(env.kvPairData || [])];
    for (const [name, value] of Object.entries(variables)) {
      const isObject = value !== null && typeof value === 'object';
      const pair = {
        id: `envPair_${uuid().replace(/-/g, '')}`,
        name,
        value: isObject ? JSON.stringify(value) : String(value),
        type: isObject ? EnvironmentKvPairDataType.JSON : EnvironmentKvPairDataType.STRING,
        enabled: true,
      };
      const at = pairs.findIndex(p => p.name === name);
      if (at >= 0) {
        pairs[at] = { ...pair, id: pairs[at].id };
      } else {
        pairs.push(pair);
      }
    }
    patch.kvPairData = pairs;
  }
  return patch;
}

export const TOOL_NAMES = Object.keys(tools);
