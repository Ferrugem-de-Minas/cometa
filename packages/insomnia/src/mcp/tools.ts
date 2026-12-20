/** As ações que mudam ou leem uma coleção. A descrição para o Claude fica em tools.json. */
import { tr } from '../common/i18n';
import { v4 as uuid } from 'uuid';

import { JSON_ORDER_PREFIX } from '../common/constants';
import { database as db } from '../common/database';
import * as models from '../models';
import { type Environment, EnvironmentKvPairDataType, EnvironmentType } from '../models/environment';
import type { Request, RequestBody, RequestHeader, RequestParameter } from '../models/request';
import type { GrpcRequest } from '../models/grpc-request';
import type { RequestGroup } from '../models/request-group';
import type { WebSocketRequest } from '../models/websocket-request';
import type { McpApp } from './app';
import { type Aliases, type Collection, describe, describeFolder, describeOther, isFolder, isHttp, type Item } from './collection';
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
  app: McpApp;
}

const MAX_CURLS = 50;

export const fail = (message: string): never => {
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

export function item(c: Collection, ctx: ToolContext, alias: unknown): Item {
  const id = ctx.aliases.id(String(alias));
  return (id && c.items.get(id)) || fail(`there is no "${alias}" in this collection`);
}

export function folderId(c: Collection, ctx: ToolContext, alias: unknown): string {
  if (alias === undefined || alias === null || alias === '' || alias === 'root') {
    return c.id;
  }
  const doc = item(c, ctx, alias);
  return isFolder(doc) ? doc._id : fail(`"${alias}" is not a folder`);
}

/** Um valor novo no fim da pasta. */
export function lastKey(c: Collection, parentId: string) {
  const siblings = c.children.get(parentId) || [];
  return siblings.length ? siblings[siblings.length - 1].metaSortKey + 100 : -1 * Date.now();
}

/** Junta {nome: valor} com o que já existe; null tira. */
export function merge<T extends { name: string; value: string }>(current: T[], patch: unknown, sameCase: boolean): T[] {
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

const SETTINGS = {
  send_cookies: 'settingSendCookies', store_cookies: 'settingStoreCookies', encode_url: 'settingEncodeUrl', rebuild_path: 'settingRebuildPath', follow_redirects: 'settingFollowRedirects', raw_body: 'settingDisableRenderRequestBody',
};

/** Liga ou desliga um parâmetro ou cabeçalho, sem apagar. */
function toggle(patch: Partial<Request>, base: { headers: RequestHeader[]; parameters: RequestParameter[] }, name: string, disabled: boolean) {
  const same = (p: { name: string }) => p.name.toLowerCase() === name.toLowerCase();
  const parameters = patch.parameters || base.parameters;
  const headers = patch.headers || base.headers;
  if (!parameters.some(same) && !headers.some(same)) {
    fail(`there is no parameter or header "${name}"`);
  }
  patch.parameters = parameters.map(p => (same(p) ? { ...p, disabled } : p));
  patch.headers = headers.map(p => (same(p) ? { ...p, disabled } : p));
}

const FORMS = ['application/x-www-form-urlencoded', 'multipart/form-data'];

function body(value: Record<string, any>, current?: string | null): RequestBody {
  if (value.file) {
    return { mimeType: value.type || 'application/octet-stream', fileName: absolute(value.file) };
  }
  if (value.graphql) {
    return { mimeType: 'application/graphql', text: JSON.stringify({ query: value.graphql, ...(value.variables ? { variables: value.variables } : {}) }) };
  }
  const mimeType = value.type || (value.fields ? (value.fields.some((f: any) => f.file) ? FORMS[1] : FORMS.find(f => f === current) || FORMS[0]) : current) || 'application/json';
  if (value.fields) {
    return { mimeType, params: value.fields.map((f: any) => ({ name: f.name, value: f.value ?? '', ...(f.file ? { type: 'file', fileName: absolute(f.file) } : {}), ...(f.disabled ? { disabled: true } : {}) })) };
  }
  if (FORMS.includes(mimeType)) {
    return { mimeType, params: [...new URLSearchParams(String(value.text ?? ''))].map(([name, v]) => ({ name, value: v })) };
  }
  return { mimeType, text: String(value.text ?? '') };
}

export const absolute = (file: string) => (/^(\/|[a-z]:[\\/]|\\\\)/i.test(file) ? file : fail(`"${file}" must be an absolute path`));

/** Os nomes daqui são os que o app guarda, escritos como nas outras ferramentas. */
export function authentication(auth: Record<string, any>): any {
  const { type, ...fields } = auth;
  const camel: Record<string, string> = { add_to: 'addTo', grant_type: 'grantType', client_id: 'clientId', client_secret: 'clientSecret', access_token_url: 'accessTokenUrl', authorization_url: 'authorizationUrl', redirect_url: 'redirectUrl', use_pkce: 'usePkce', access_key_id: 'accessKeyId', secret_access_key: 'secretAccessKey', session_token: 'sessionToken' };
  const rest = Object.fromEntries(Object.entries(fields.more || {}));
  delete fields.more;
  return { type, ...rest, ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [camel[k] || k, v])) };
}

export function requestPatch(args: Record<string, any>, base: { headers: RequestHeader[]; parameters: RequestParameter[]; pathParameters?: { name: string; value: string }[]; body: RequestBody }): Partial<Request> {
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
  if (args.path_params) {
    patch.pathParameters = merge(base.pathParameters || [], args.path_params, true);
  }
  for (const name of args.disable || []) {
    toggle(patch, base, name, true);
  }
  for (const name of args.enable || []) {
    toggle(patch, base, name, false);
  }
  if (args.body !== undefined) {
    patch.body = args.body === null ? {} : body(args.body, base.body.mimeType);
    if (patch.body.mimeType) {
      patch.headers = merge(patch.headers || base.headers, { 'Content-Type': patch.body.mimeType === 'application/graphql' ? 'application/json' : patch.body.mimeType }, false);
    }
  }
  if (args.bearer !== undefined) {
    patch.authentication = args.bearer ? { type: 'bearer', token: String(args.bearer), prefix: '' } as any : {};
  }
  if (args.auth !== undefined) {
    patch.authentication = args.auth ? authentication(args.auth) : {};
  }
  for (const [field, key] of Object.entries(SETTINGS)) {
    if (args.settings?.[field] !== undefined) {
      (patch as any)[key] = args.settings[field];
    }
  }
  return patch;
}

// ---------- ferramentas ----------

type Tool = (args: Record<string, any>, ctx: ToolContext, c: Collection) => Promise<Result>;

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const folderName = (c: Collection, id: string) => (id === c.id ? tr('raiz da coleção', 'collection root') : c.items.get(id)!.name);

function created(doc: Request, ctx: ToolContext, c: Collection, extra = ''): Result {
  const alias = ctx.aliases.of(doc._id);
  return {
    text: `created ${alias} ${doc.method} "${doc.name}"${extra}`,
    label: tr(`Criou ${doc.method} ${doc.name} em ${folderName(c, doc.parentId)}`, `Created ${doc.method} ${doc.name} in ${folderName(c, doc.parentId)}`),
    icon: 'plus',
  };
}

/** WebSocket e gRPC guardam menos coisas, com outros nomes. Sem `doc`, cria. */
async function otherKind(args: Record<string, any>, ctx: ToolContext, c: Collection, doc: WebSocketRequest | GrpcRequest | null, place = {}): Promise<Result> {
  const grpc = doc ? doc.type === models.grpcRequest.type : args.kind === 'grpc';
  const allowed = ['collection', 'id', 'kind', 'folder', 'name', 'url', 'description', 'headers', ...(grpc ? ['message', 'grpc_method', 'proto_file', 'reflection'] : ['message', 'params', 'path_params', 'auth', 'bearer', 'settings', 'enable', 'disable'])];
  const extra = Object.keys(args).find(k => !allowed.includes(k));
  if (extra) {
    fail(`"${extra}" does not apply to a ${grpc ? 'gRPC' : 'WebSocket'} request`);
  }
  let patch: Record<string, any>;
  if (grpc) {
    const before = doc as GrpcRequest | null;
    patch = {};
    for (const key of ['name', 'url', 'description']) {
      if (args[key] !== undefined) {
        patch[key] = args[key];
      }
    }
    if (args.headers) {
      patch.metadata = merge(before?.metadata || [], args.headers, false);
    }
    if (args.message !== undefined) {
      patch.body = { text: args.message };
    }
    if (args.grpc_method !== undefined) {
      patch.protoMethodName = args.grpc_method;
    }
    if (args.proto_file !== undefined) {
      patch.protoFileId = args.proto_file ? (await protoFile(c, ctx, args.proto_file))._id : '';
    }
    if (args.reflection !== undefined) {
      patch.reflectionApi = { ...(before?.reflectionApi || models.grpcRequest.init().reflectionApi), enabled: !!args.reflection.module, ...(args.reflection.url ? { url: args.reflection.url } : {}), ...(args.reflection.module ? { module: args.reflection.module } : {}) };
    }
  } else {
    const before = doc as WebSocketRequest | null;
    patch = requestPatch(args, { headers: before?.headers || [], parameters: before?.parameters || [], pathParameters: before?.pathParameters, body: {} });
  }
  let saved = doc;
  if (!doc) {
    saved = await ctx.journal.create<any>(grpc ? models.grpcRequest.type : models.webSocketRequest.type, { ...patch, ...place });
  } else if (Object.keys(patch).length) {
    saved = await ctx.journal.update<any>(doc, patch);
  } else if (args.message === undefined) {
    fail('nothing to change');
  }
  if (!grpc && args.message !== undefined) {
    const payload = await models.webSocketPayload.getByParentId(saved!._id);
    if (payload) {
      await ctx.journal.update(payload, { value: args.message } as any);
    } else {
      await ctx.journal.create<any>(models.webSocketPayload.type, { parentId: saved!._id, value: args.message });
    }
  }
  const kind = grpc ? 'gRPC' : 'WebSocket';
  return doc
    ? { text: `${args.id} changed`, label: tr(`Editou ${saved!.name}`, `Edited ${saved!.name}`), icon: 'pencil' }
    : { text: `created ${ctx.aliases.of(saved!._id)} ${kind} "${saved!.name}"`, label: tr(`Criou ${kind} ${saved!.name}`, `Created ${kind} ${saved!.name}`), icon: 'plus' };
}

export async function protoFile(c: Collection, ctx: ToolContext, wanted: string) {
  const all = (await db.withDescendants(await models.workspace.getById(c.id))).filter(models.protoFile.isProtoFile);
  const found = all.filter(f => f._id === (ctx.aliases.id(wanted) || wanted) || f.name.toLowerCase() === wanted.toLowerCase());
  return found.length === 1 ? found[0] : fail(`${found.length ? 'there is more than one' : 'there is no'} proto file "${wanted}". There is: ${all.map(f => `${ctx.aliases.of(f._id)} "${f.name}"`).join('; ') || 'none, use import_proto'}`);
}

const tools: Record<string, Tool> = {
  async view_requests(args, ctx, c) {
    const docs = list(args.ids, 'ids').slice(0, 30).map(id => ({ id, doc: item(c, ctx, id) }));
    return {
      text: docs.map(({ id, doc }) => `${id} "${doc.name}"\n${isHttp(doc) ? describe(doc) : isFolder(doc) ? describeFolder(doc) : describeOther(doc)}`).join('\n\n'),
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
    const place = { parentId, metaSortKey: lastKey(c, parentId) };
    if (args.kind === 'websocket' || args.kind === 'grpc') {
      return otherKind(args, ctx, c, null, place);
    }
    const patch = requestPatch(args, { headers: args.kind === 'event-stream' ? [{ name: 'Accept', value: 'text/event-stream' }] : [], parameters: [], body: {} });
    if (args.kind === 'event-stream' && !patch.headers) {
      patch.headers = [{ name: 'Accept', value: 'text/event-stream' }];
    }
    return created(await ctx.journal.create<Request>(models.request.type, { method: args.body?.graphql ? 'POST' : 'GET', ...patch, ...place }), ctx, c);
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
    if (isFolder(doc)) {
      return fail('this is a folder; use edit_folder');
    }
    if (!isHttp(doc)) {
      return otherKind(args, ctx, c, doc);
    }
    const patch = requestPatch(args, doc);
    if (!Object.keys(patch).length) {
      fail('nothing to change');
    }
    const after = await ctx.journal.update<Request>(doc, patch);
    return { text: `${args.id} changed`, label: tr(`Editou ${after.name}`, `Edited ${after.name}`), icon: 'pencil' };
  },

  async edit_folder(args, ctx, c) {
    const doc = item(c, ctx, args.id);
    if (!isFolder(doc)) {
      return fail('this is not a folder; use edit_request');
    }
    const patch: Partial<RequestGroup> = {};
    if (args.name !== undefined) {
      patch.name = str(args.name, 'name');
    }
    if (args.description !== undefined) {
      patch.description = args.description;
    }
    if (args.headers) {
      patch.headers = merge(doc.headers || [], args.headers, false);
    }
    if (args.auth !== undefined) {
      patch.authentication = args.auth ? authentication(args.auth) : undefined;
    }
    if (args.variables) {
      const { data, kvPairData } = withVariables({ data: doc.environment || {}, dataPropertyOrder: null, kvPairData: doc.kvPairData, environmentType: doc.environmentType }, args.variables);
      patch.environment = data;
      if (kvPairData) {
        patch.kvPairData = kvPairData;
      }
    }
    if (!Object.keys(patch).length) {
      fail('nothing to change');
    }
    const after = await ctx.journal.update<RequestGroup>(doc, patch);
    return { text: `${args.id} changed`, label: tr(`Editou a pasta ${after.name}`, `Edited the folder ${after.name}`), icon: 'pencil' };
  },

  async pin_requests(args, ctx, c) {
    const docs = list(args.ids, 'ids').map(id => item(c, ctx, id));
    for (const doc of docs) {
      if (isFolder(doc)) {
        fail('only requests can be pinned');
      }
      const meta = doc.type === models.grpcRequest.type ? await models.grpcRequestMeta.getOrCreateByParentId(doc._id) : await models.requestMeta.getOrCreateByParentId(doc._id);
      await db.docUpdate<any>(meta, { pinned: args.on });
    }
    return { text: args.on ? 'pinned' : 'unpinned', label: args.on ? tr(`Fixou ${plural(docs.length, 'rota', 'rotas')}`, `Pinned ${plural(docs.length, 'request', 'requests')}`) : tr(`Soltou ${plural(docs.length, 'rota', 'rotas')}`, `Unpinned ${plural(docs.length, 'request', 'requests')}`), icon: 'thumbtack' };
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
    const env = environment(c, ctx, args.environment);
    const name = variableName(args.name);
    await ctx.journal.update<Environment>(env, withVariables(env, { [name]: args.value ?? '' }));
    return { text: `${name} set in ${args.environment}`, label: tr(`Definiu ${name} em ${env.name}`, `Set ${name} in ${env.name}`), icon: 'code' };
  },

  async edit_environment(args, ctx, c) {
    const env = environment(c, ctx, args.environment);
    const patch: Partial<Environment> = args.variables ? withVariables(env, Object.fromEntries(Object.entries(args.variables).map(([k, v]) => [v === null ? k : variableName(k), v]))) : {};
    for (const [field, key] of [['name', 'name'], ['color', 'color'], ['private', 'isPrivate']] as const) {
      if (args[field] !== undefined) {
        (patch as any)[key] = args[field];
      }
    }
    if (!Object.keys(patch).length) {
      fail('nothing to change');
    }
    const after = await ctx.journal.update<Environment>(env, patch);
    return { text: 'saved', label: tr(`Editou o ambiente ${after.name}`, `Edited the environment ${after.name}`), icon: 'code' };
  },

  async duplicate_environment(args, ctx, c) {
    const env = environment(c, ctx, args.environment);
    if (env.parentId === c.id) {
      fail('the base environment cannot be copied; use create_environment');
    }
    const copy = await ctx.journal.duplicate<Environment>(env, { name: args.name || tr(`${env.name} (cópia)`, `${env.name} (copy)`) });
    return { text: `created the environment ${ctx.aliases.of(copy._id)} "${copy.name}"`, label: tr(`Duplicou o ambiente ${env.name}`, `Duplicated the environment ${env.name}`), icon: 'copy' };
  },

  async delete_environments(args, ctx, c) {
    const docs = list(args.environments, 'environments').map(e => environment(c, ctx, e));
    if (docs.some(e => e.parentId === c.id)) {
      fail('the base environment cannot be deleted');
    }
    if (!(await ctx.confirm(tr(`Excluir ${plural(docs.length, 'ambiente', 'ambientes')} de ${c.name}?`, `Delete ${plural(docs.length, 'environment', 'environments')} of ${c.name}?`), docs.map(e => e.name), tr('Excluir', 'Delete')))) {
      return fail('the user declined; nothing was deleted');
    }
    for (const env of docs) {
      await ctx.journal.remove(env);
    }
    return { text: 'deleted', label: tr(`Excluiu ${docs.map(e => e.name).join(', ')}`, `Deleted ${docs.map(e => e.name).join(', ')}`), icon: 'trash' };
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

/** Pelo id ou pelo nome. */
export function environment(c: Collection, ctx: Pick<ToolContext, 'aliases'>, value: unknown): Environment {
  const wanted = String(value ?? '').trim();
  const byId = c.environments.filter(e => e._id === ctx.aliases.id(wanted));
  const found = byId.length ? byId : c.environments.filter(e => e.name.trim().toLowerCase() === wanted.toLowerCase());
  return found.length === 1 ? found[0] : fail(`${found.length ? 'there is more than one environment with that name' : `there is no environment "${wanted}"`}. Use the id: ${c.environments.map(e => `${ctx.aliases.of(e._id)} "${e.name}"`).join('; ')}`);
}

function variableName(value: unknown): string {
  const name = str(value, 'name');
  return /^[\p{L}_][\p{L}\p{N}_-]*$/u.test(name) ? name : fail(`"${name}" is not a valid variable name`);
}

/** As variáveis ficam em `data` e, nos ambientes em tabela, também em `kvPairData`. */
function withVariables(env: Pick<Environment, 'data' | 'dataPropertyOrder' | 'kvPairData' | 'environmentType'>, variables: Record<string, any>): Partial<Environment> {
  const gone = Object.keys(variables).filter(name => variables[name] === null);
  const patch: Partial<Environment> = { data: Object.fromEntries(Object.entries({ ...env.data, ...variables }).filter(([name]) => !gone.includes(name))) };
  const root = env.dataPropertyOrder?.[JSON_ORDER_PREFIX];
  if (Array.isArray(root)) {
    patch.dataPropertyOrder = { ...env.dataPropertyOrder, [JSON_ORDER_PREFIX]: [...new Set([...root, ...Object.keys(variables)])].filter(name => !gone.includes(name)) };
  }
  if (env.environmentType === EnvironmentType.KVPAIR) {
    const pairs = (env.kvPairData || []).filter(p => !gone.includes(p.name));
    for (const [name, value] of Object.entries(variables).filter(([name]) => !gone.includes(name))) {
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
