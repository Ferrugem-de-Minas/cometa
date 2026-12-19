/** As ações que mudam ou leem uma coleção. A descrição para o Claude fica em tools.json. */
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
    fail(`"${HIDDEN}" marca um valor que você não vê. Não escreva essa marca; deixe de fora o campo que não vai mudar`);
  }
  return tools[name](args, ctx, c);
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

type Tool = (args: Record<string, any>, ctx: ToolContext, c: Collection) => Promise<Result>;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const folderName = (c: Collection, id: string) => (id === c.id ? 'raiz da coleção' : c.items.get(id)!.name);

function created(doc: Request, ctx: ToolContext, c: Collection, extra = ''): Result {
  const alias = ctx.aliases.of(doc._id);
  return {
    text: `criada ${alias} ${doc.method} "${doc.name}"${extra}`,
    label: `Criou ${doc.method} ${doc.name} em ${folderName(c, doc.parentId)}`,
    icon: 'plus',
  };
}

const tools: Record<string, Tool> = {
  async ver_rota(args, ctx, c) {
    const docs = list(args.ids, 'ids').slice(0, 30).map(id => ({ id, doc: item(c, ctx, id) }));
    return {
      text: docs.map(({ id, doc }) => `${id} "${doc.name}"\n${isHttp(doc) ? describe(doc) : isFolder(doc) ? describeFolder(doc) : '(sem detalhes para este tipo)'}`).join('\n\n'),
      label: docs.length === 1 ? `Leu ${docs[0].doc.name}` : `Leu ${docs.length} rotas`,
      icon: 'eye',
    };
  },

  async criar_pasta(args, ctx, c) {
    const parentId = folderId(c, ctx, args.pasta);
    const doc = await ctx.journal.create<RequestGroup>(models.requestGroup.type, { name: str(args.nome, 'nome'), parentId, metaSortKey: lastKey(c, parentId) });
    const alias = ctx.aliases.of(doc._id);
    return { text: `criada a pasta ${alias} "${doc.name}"`, label: `Criou a pasta ${doc.name}`, icon: 'folder-plus' };
  },

  async criar_rota(args, ctx, c) {
    const parentId = folderId(c, ctx, args.pasta);
    str(args.nome, 'nome');
    str(args.url, 'url');
    const patch = requestPatch(args, { headers: [], parameters: [], body: {} });
    return created(await ctx.journal.create<Request>(models.request.type, { method: 'GET', ...patch, parentId, metaSortKey: lastKey(c, parentId) }), ctx, c);
  },

  async criar_rotas_de_curl(args, ctx, c) {
    const items = list(args.itens, 'itens');
    if (items.length > MAX_CURLS) {
      fail(`mande até ${MAX_CURLS} comandos por vez`);
    }
    // Lê todos antes de criar: um cURL com defeito não deixa o pedido pela metade.
    const drafts = items.map((i, at) => {
      try {
        const { method, url, parameters, headers, authentication, body, warnings } = parseCurl(str(i?.curl, 'curl'));
        str(i.nome, 'nome');
        const patch = { method, url, parameters, headers, authentication: authentication as any, body, ...requestPatch(i, { headers, parameters, body }) };
        return { patch, parentId: folderId(c, ctx, i.pasta), warnings };
      } catch (err) {
        return fail(`${items.length > 1 ? `item ${at + 1}: ` : ''}${err instanceof Error ? err.message : err}${items.length > 1 ? '. Nenhuma rota foi criada' : ''}`);
      }
    });
    const keys = new Map<string, number>();
    const out: Result[] = [];
    for (const { patch, parentId, warnings } of drafts) {
      const metaSortKey = keys.get(parentId) ?? lastKey(c, parentId);
      keys.set(parentId, metaSortKey + 100);
      const doc = await ctx.journal.create<Request>(models.request.type, { ...patch, parentId, metaSortKey });
      out.push(created(doc, ctx, c, warnings.length ? `. Avise: ${warnings.join('; ')}` : ''));
    }
    return out.length === 1 ? out[0] : { text: out.map(r => r.text).join('\n'), label: `Criou ${out.length} rotas de cURL`, icon: 'plus' };
  },

  async definir_scripts(args, ctx, c) {
    const items = list(args.itens, 'itens').map(i => {
      const doc = item(c, ctx, i?.id);
      if (!isHttp(doc) && !isFolder(doc)) {
        return fail(`"${i.id}" não aceita scripts; só rotas HTTP e pastas`);
      }
      const patch: Pick<Request, 'preRequestScript' | 'afterResponseScript'> = {};
      for (const [field, key] of [['antes_do_envio', 'preRequestScript'], ['depois_da_resposta', 'afterResponseScript']] as const) {
        if (i[field] !== undefined) {
          patch[key] = i[field] === null ? '' : typeof i[field] === 'string' ? i[field] : fail(`"${field}" precisa ser texto`);
        }
      }
      return Object.keys(patch).length ? { doc, patch } : fail(`nada para mudar em "${i.id}"`);
    });
    const show = (when: string, code?: string) => (code === undefined ? [] : [code.trim() ? `${when}:\n${code}` : `${when}: tirar o script`]);
    const ok = await ctx.confirm(
      `Salvar scripts em ${plural(items.length, 'item', 'itens')}? Eles rodam sozinhos a cada envio.`,
      items.map(({ doc, patch }) => [
        `${isFolder(doc) ? `Pasta ${doc.name} (vale para todas as rotas dentro)` : `${doc.method} ${doc.name}`}`,
        ...show('Antes do envio', patch.preRequestScript),
        ...show('Depois da resposta', patch.afterResponseScript),
      ].join('\n')),
      'Salvar',
    );
    if (!ok) {
      return { text: 'o usuário não deixou salvar os scripts; nada mudou', label: 'Scripts recusados', icon: 'ban' };
    }
    for (const { doc, patch } of items) {
      await ctx.journal.update<Request | RequestGroup>(doc, patch);
    }
    return { text: `${plural(items.length, 'item alterado', 'itens alterados')}`, label: `Definiu scripts em ${items.length === 1 ? items[0].doc.name : `${items.length} itens`}`, icon: 'scroll' };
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
    return { text: `${args.id} alterada`, label: `Editou ${after.name}`, icon: 'pencil' };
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
    return {
      text: `criada a cópia ${ctx.aliases.of(copy._id)} "${copy.name}"`,
      label: `Duplicou ${doc.name}`,
      icon: 'copy',
    };
  },

  async excluir(args, ctx, c) {
    const docs = [...new Set(list(args.ids, 'ids').map(id => item(c, ctx, id)))];
    const inside = (id: string): number => (c.children.get(id) || []).reduce((n, d) => n + (isFolder(d) ? inside(d._id) : 1), 0);
    const names = docs.map(d => (isFolder(d) ? `Pasta ${d.name} (${plural(inside(d._id), 'rota', 'rotas')} dentro)` : `${isHttp(d) ? d.method : ''} ${d.name}`.trim()));
    if (!(await ctx.confirm(`Excluir ${plural(docs.length, 'item', 'itens')}?`, names, 'Excluir'))) {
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
    return { text: `criado o ambiente ${ctx.aliases.of(env._id)}`, label: `Criou o ambiente ${env.name}`, icon: 'code' };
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

export const TOOL_NAMES = Object.keys(tools);
