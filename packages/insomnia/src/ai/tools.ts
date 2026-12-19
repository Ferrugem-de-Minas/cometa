/** As ações que o Claude pode pedir. Só alcançam a coleção aberta. */
import { v4 as uuid } from 'uuid';

import { JSON_ORDER_PREFIX } from '../common/constants';
import { database as db } from '../common/database';
import * as models from '../models';
import { type Environment, EnvironmentKvPairDataType, EnvironmentType } from '../models/environment';
import type { Request, RequestBody, RequestHeader, RequestParameter } from '../models/request';
import type { RequestGroup } from '../models/request-group';
import { type Aliases, type Collection, describe, isFolder, isHttp, type Item, loadCollection } from './collection';
import { parseCurl } from './curl';
import type { Journal } from './journal';
import { HIDDEN } from './secrets';

export interface Action {
  ferramenta: string;
  args: Record<string, any>;
}

export interface Result {
  ok: boolean;
  /** Resposta que volta para o Claude. */
  text: string;
  /** O que aparece no chat. */
  label: string;
  icon: string;
  /** Rota para o botão "Abrir". */
  openId?: string;
}

export interface ToolContext {
  workspaceId: string;
  aliases: Aliases;
  journal: Journal;
  confirm: (title: string, items: string[]) => Promise<boolean>;
  open: (requestId: string) => void;
}

/** Documentação das ferramentas, que vai no pedido ao Claude. */
export const TOOLS_HELP = `ver_rota {ids:[...]} — mostra parâmetros, cabeçalhos, corpo e autenticação.
criar_pasta {nome, pasta?, ref?}
criar_rota {nome, metodo, url, pasta?, params?:{nome:valor}, cabecalhos?:{nome:valor}, corpo?:{tipo:"application/json", texto}, bearer?, descricao?, ref?}
criar_rota_de_curl {curl:"c1", nome, pasta?, url?, cabecalhos?, params?, corpo?, bearer?, descricao?, ref?} — copia o cURL inteiro, inclusive os segredos que você não vê; os outros campos trocam o que veio nele.
editar_rota {id, nome?, metodo?, url?, params?, cabecalhos?, corpo?, bearer?, descricao?}
renomear {itens:[{id, nome}]} — rotas e pastas.
mover {ids:[...], pasta} — rotas e pastas; pasta "raiz" é o topo da coleção.
ordenar {ids:[...]} — põe nessa ordem itens que já estão na mesma pasta.
duplicar {id, nome?, pasta?, ref?}
excluir {ids:[...]} — o app pede a confirmação do usuário; não pergunte antes.
definir_variavel {ambiente:"e1", nome, valor}
criar_ambiente {nome, variaveis?:{nome:valor}}
abrir_rota {id}`;

export const TOOL_NAMES = [...TOOLS_HELP.matchAll(/^(\w+) \{/gm)].map(m => m[1]);

class ToolError extends Error {}
const fail = (message: string): never => {
  throw new ToolError(message);
};

export async function runActions(actions: Action[], ctx: ToolContext): Promise<Result[]> {
  const results: Result[] = [];
  for (const action of actions) {
    try {
      if (JSON.stringify(action.args ?? {}).includes(HIDDEN)) {
        fail(`"${HIDDEN}" marca um valor que você não vê. Não escreva essa marca; deixe de fora o campo que não vai mudar`);
      }
      const tool = tools[action.ferramenta] ?? fail('ferramenta desconhecida');
      // Recarrega a cada ação: a anterior pode ter criado ou movido algo.
      results.push({ ok: true, ...(await tool(action.args ?? {}, ctx, await loadCollection(ctx.workspaceId))) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({ ok: false, text: `erro em ${action.ferramenta}: ${message}`, label: `${action.ferramenta}: ${message}`, icon: 'triangle-exclamation' });
    }
  }
  return results;
}

// ---------- leitura dos argumentos ----------

const str = (value: unknown, field: string): string =>
  typeof value === 'string' && value.trim() ? value.trim() : fail(`falta "${field}"`);

const list = (value: unknown, field: string): any[] =>
  Array.isArray(value) && value.length ? value : fail(`"${field}" precisa ser uma lista com itens`);

function item(c: Collection, ctx: ToolContext, alias: unknown): Item {
  const id = ctx.aliases.id(String(alias));
  return (id && c.items.get(id)) || fail(`não existe "${alias}" nesta coleção`);
}

function folderId(c: Collection, ctx: ToolContext, alias: unknown): string {
  if (alias === undefined || alias === null || alias === '' || alias === 'raiz') {
    return c.id;
  }
  const doc = item(c, ctx, alias);
  return isFolder(doc) ? doc._id : fail(`"${alias}" não é uma pasta`);
}

/** Um valor novo no fim da pasta. */
function lastKey(c: Collection, parentId: string) {
  const siblings = c.children.get(parentId) || [];
  return siblings.length ? siblings[siblings.length - 1].metaSortKey + 100 : -1 * Date.now();
}

/** Junta {nome: valor} com o que já existe; null tira. */
function merge<T extends { name: string; value: string }>(current: T[], patch: unknown, sameCase: boolean): T[] {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return fail('params e cabecalhos são objetos {nome: valor}');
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
  if (args.nome !== undefined) {
    patch.name = str(args.nome, 'nome');
  }
  if (args.metodo !== undefined) {
    patch.method = str(args.metodo, 'metodo').toUpperCase();
  }
  if (args.url !== undefined) {
    patch.url = str(args.url, 'url');
  }
  if (args.descricao !== undefined) {
    patch.description = String(args.descricao ?? '');
  }
  if (args.params) {
    patch.parameters = merge(base.parameters, args.params, true);
  }
  if (args.cabecalhos) {
    patch.headers = merge(base.headers, args.cabecalhos, false);
  }
  if (args.corpo !== undefined) {
    const text = typeof args.corpo?.texto === 'object' ? JSON.stringify(args.corpo.texto, null, 2) : args.corpo?.texto;
    const mimeType = args.corpo?.tipo || base.body.mimeType || 'application/json';
    if (args.corpo === null) {
      patch.body = {};
    } else if (mimeType === 'application/x-www-form-urlencoded' || mimeType === 'multipart/form-data') {
      patch.body = { mimeType, params: [...new URLSearchParams(String(text ?? ''))].map(([name, value]) => ({ name, value })) };
    } else {
      patch.body = { mimeType, text: String(text ?? '') };
    }
    if (args.corpo !== null) {
      patch.headers = merge(patch.headers || base.headers, { 'Content-Type': mimeType }, false);
    }
  }
  if (args.bearer !== undefined) {
    patch.authentication = args.bearer ? { type: 'bearer', token: String(args.bearer), prefix: '' } as any : {};
  }
  return patch;
}

// ---------- ferramentas ----------

type Tool = (args: Record<string, any>, ctx: ToolContext, c: Collection) => Promise<Omit<Result, 'ok'>>;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const folderName = (c: Collection, id: string) => (id === c.id ? 'raiz da coleção' : c.items.get(id)!.name);

async function created(doc: Request, args: Record<string, any>, ctx: ToolContext, c: Collection, extra = '') {
  const alias = ctx.aliases.of(doc._id, 'r');
  if (args.ref) {
    ctx.aliases.also(String(args.ref), doc._id);
  }
  return {
    text: `criada ${alias} ${doc.method} "${doc.name}"${extra}`,
    label: `Criou ${doc.method} ${doc.name} em ${folderName(c, doc.parentId)}`,
    icon: 'plus',
    openId: doc._id,
  };
}

const tools: Record<string, Tool> = {
  async ver_rota(args, ctx, c) {
    const docs = list(args.ids, 'ids').slice(0, 30).map(id => ({ id, doc: item(c, ctx, id) }));
    return {
      text: docs.map(({ id, doc }) => `${id} "${doc.name}"\n${isHttp(doc) ? describe(doc) : '(sem detalhes para este tipo)'}`).join('\n\n'),
      label: docs.length === 1 ? `Leu ${docs[0].doc.name}` : `Leu ${docs.length} rotas`,
      icon: 'eye',
    };
  },

  async criar_pasta(args, ctx, c) {
    const parentId = folderId(c, ctx, args.pasta);
    const doc = await ctx.journal.create<RequestGroup>(models.requestGroup.type, { name: str(args.nome, 'nome'), parentId, metaSortKey: lastKey(c, parentId) });
    const alias = ctx.aliases.of(doc._id, 'f');
    if (args.ref) {
      ctx.aliases.also(String(args.ref), doc._id);
    }
    return { text: `criada a pasta ${alias} "${doc.name}"`, label: `Criou a pasta ${doc.name}`, icon: 'folder-plus' };
  },

  async criar_rota(args, ctx, c) {
    const parentId = folderId(c, ctx, args.pasta);
    str(args.nome, 'nome');
    str(args.url, 'url');
    const patch = requestPatch(args, { headers: [], parameters: [], body: {} });
    return created(await ctx.journal.create<Request>(models.request.type, { method: 'GET', ...patch, parentId, metaSortKey: lastKey(c, parentId) }), args, ctx, c);
  },

  async criar_rota_de_curl(args, ctx, c) {
    // No chat vem o apelido (c1); pelo MCP, o comando inteiro.
    const curl = ctx.aliases.curls.get(String(args.curl))
      ?? (/^\s*(\$\s*)?curl\s/.test(args.curl) ? parseCurl(args.curl.replace(/^\s*(\$\s*)?/, '')) : fail(`não existe o cURL "${args.curl}"`));
    const parentId = folderId(c, ctx, args.pasta);
    const { method, url, parameters, headers, authentication, body, warnings } = curl;
    const doc = await ctx.journal.create<Request>(models.request.type, {
      name: url, method, url, parameters, headers, authentication: authentication as any, body,
      ...requestPatch(args, { headers, parameters, body }),
      parentId,
      metaSortKey: lastKey(c, parentId),
    });
    return created(doc, args, ctx, c, warnings.length ? `. Avise: ${warnings.join('; ')}` : '');
  },

  async editar_rota(args, ctx, c) {
    const doc = item(c, ctx, args.id);
    if (!isHttp(doc)) {
      return fail('só dá para editar rotas HTTP; para o resto, use renomear e mover');
    }
    const patch = requestPatch(args, doc);
    if (!Object.keys(patch).length) {
      fail('nada para mudar');
    }
    const after = await ctx.journal.update<Request>(doc, patch);
    return { text: `${args.id} alterada`, label: `Editou ${after.name}`, icon: 'pencil', openId: doc._id };
  },

  async renomear(args, ctx, c) {
    const items = list(args.itens, 'itens').map(i => ({ doc: item(c, ctx, i?.id), name: str(i?.nome, 'nome') }));
    for (const { doc, name } of items) {
      await ctx.journal.update(doc, { name });
    }
    const [first] = items;
    return {
      text: `${plural(items.length, 'item renomeado', 'itens renomeados')}`,
      label: items.length === 1 ? `Renomeou ${first.doc.name} para ${first.name}` : `Renomeou ${items.length} itens`,
      icon: 'pencil',
    };
  },

  async mover(args, ctx, c) {
    const parentId = folderId(c, ctx, args.pasta);
    const docs = list(args.ids, 'ids').map(id => item(c, ctx, id));
    for (let id = parentId; id !== c.id; id = c.items.get(id)!.parentId) {
      if (docs.some(d => d._id === id)) {
        fail('uma pasta não pode ir para dentro dela mesma');
      }
    }
    let key = lastKey(c, parentId);
    for (const doc of docs) {
      await ctx.journal.update(doc, { parentId, metaSortKey: key });
      key += 100;
    }
    return {
      text: `${plural(docs.length, 'item movido', 'itens movidos')}`,
      label: `Moveu ${docs.length === 1 ? docs[0].name : `${docs.length} itens`} para ${folderName(c, parentId)}`,
      icon: 'folder-open',
    };
  },

  async ordenar(args, ctx, c) {
    const docs = [...new Set(list(args.ids, 'ids').map(id => item(c, ctx, id)))];
    const parentId = docs[0].parentId;
    if (docs.some(d => d.parentId !== parentId)) {
      fail('os itens precisam estar na mesma pasta');
    }
    const rest = c.children.get(parentId)!.filter(d => !docs.includes(d));
    const start = Math.min(...docs.map(d => d.metaSortKey), ...rest.map(d => d.metaSortKey));
    let position = 0;
    for (const doc of [...docs, ...rest]) {
      await ctx.journal.update(doc, { metaSortKey: start + 100 * position++ });
    }
    return { text: 'ordem aplicada', label: `Ordenou ${folderName(c, parentId)}`, icon: 'arrow-down-short-wide' };
  },

  async duplicar(args, ctx, c) {
    const doc = item(c, ctx, args.id);
    const parentId = args.pasta === undefined ? doc.parentId : folderId(c, ctx, args.pasta);
    for (let id = parentId; isFolder(doc) && id !== c.id; id = c.items.get(id)!.parentId) {
      if (id === doc._id) {
        fail('uma pasta não pode ser copiada para dentro dela mesma');
      }
    }
    const copy = await ctx.journal.duplicate<Item>(doc, { name: args.nome ? str(args.nome, 'nome') : `${doc.name} (cópia)`, parentId, metaSortKey: lastKey(c, parentId) });
    if (args.ref) {
      ctx.aliases.also(String(args.ref), copy._id);
    }
    return {
      text: `criada a cópia ${ctx.aliases.of(copy._id, isFolder(copy) ? 'f' : 'r')} "${copy.name}"`,
      label: `Duplicou ${doc.name}`,
      icon: 'copy',
      openId: isFolder(copy) ? undefined : copy._id,
    };
  },

  async excluir(args, ctx, c) {
    const docs = [...new Set(list(args.ids, 'ids').map(id => item(c, ctx, id)))];
    const inside = (id: string): number => (c.children.get(id) || []).reduce((n, d) => n + (isFolder(d) ? inside(d._id) : 1), 0);
    const names = docs.map(d => (isFolder(d) ? `Pasta ${d.name} (${plural(inside(d._id), 'rota', 'rotas')} dentro)` : `${isHttp(d) ? d.method : ''} ${d.name}`.trim()));
    if (!(await ctx.confirm(`Excluir ${plural(docs.length, 'item', 'itens')}?`, names))) {
      return { text: 'o usuário não deixou excluir; nada foi apagado', label: 'Exclusão cancelada', icon: 'ban' };
    }
    for (const { _id, type } of docs) {
      // Pode já ter saído junto com a pasta; relê para não apagar uma versão antiga.
      const doc = await db.get<Item>(type, _id);
      if (doc) {
        await ctx.journal.remove(doc);
      }
    }
    return { text: `${plural(docs.length, 'item excluído', 'itens excluídos')}`, label: `Excluiu ${docs.length === 1 ? docs[0].name : `${docs.length} itens`}`, icon: 'trash' };
  },

  async definir_variavel(args, ctx, c) {
    const id = ctx.aliases.id(String(args.ambiente));
    const env = c.environments.find(e => e._id === id) ?? fail(`não existe o ambiente "${args.ambiente}"`);
    const name = variableName(args.nome);
    await ctx.journal.update<Environment>(env, withVariables(env, { [name]: args.valor ?? '' }));
    return { text: `${name} definida em ${args.ambiente}`, label: `Definiu ${name} em ${env.name}`, icon: 'code' };
  },

  async criar_ambiente(args, ctx, c) {
    const base = c.environments.find(e => e.parentId === c.id) ?? await models.environment.getOrCreateForParentId(c.id);
    const variables = Object.fromEntries(Object.entries(args.variaveis || {}).map(([k, v]) => [variableName(k), v]));
    const draft = { data: {}, dataPropertyOrder: null, environmentType: EnvironmentType.KVPAIR, kvPairData: [] };
    const env = await ctx.journal.create<Environment>(models.environment.type, {
      name: str(args.nome, 'nome'), parentId: base._id, environmentType: EnvironmentType.KVPAIR, ...withVariables(draft, variables),
    });
    return { text: `criado o ambiente ${ctx.aliases.of(env._id, 'e')}`, label: `Criou o ambiente ${env.name}`, icon: 'code' };
  },

  async abrir_rota(args, ctx, c) {
    const doc = item(c, ctx, args.id);
    if (isFolder(doc)) {
      return fail('só dá para abrir rotas');
    }
    ctx.open(doc._id);
    return { text: 'aberta', label: `Abriu ${doc.name}`, icon: 'arrow-right' };
  },
};

function variableName(value: unknown): string {
  const name = str(value, 'nome');
  return /^[\p{L}_][\p{L}\p{N}_-]*$/u.test(name) ? name : fail(`"${name}" não serve como nome de variável`);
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
