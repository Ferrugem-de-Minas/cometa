/** A coleção aberta, do jeito que o assistente a enxerga: apelidos curtos e segredos escondidos. */
import { database as db } from '../common/database';
import * as models from '../models';
import type { Environment } from '../models/environment';
import type { GrpcRequest } from '../models/grpc-request';
import type { Request } from '../models/request';
import type { RequestGroup } from '../models/request-group';
import type { WebSocketRequest } from '../models/websocket-request';
import type { CurlRequest } from './curl';
import { maskBody, maskText, maskUrl, maskValue } from './secrets';

export type Route = Request | WebSocketRequest | GrpcRequest;
export type Item = Route | RequestGroup;

const ROUTE_TYPES = [models.request.type, models.webSocketRequest.type, models.grpcRequest.type];
export const isFolder = (doc: { type: string }): doc is RequestGroup => doc.type === models.requestGroup.type;
export const isHttp = (doc: { type: string }): doc is Request => doc.type === models.request.type;

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
const line = (s: string, max: number) => cut(maskText(s.replace(/\s+/g, ' ').trim()), max);

/** Apelidos (f1, r1, e1, c1) que valem pela conversa toda, no lugar dos ids compridos. */
export class Aliases {
  private ids = new Map<string, string>();
  private names = new Map<string, string>();
  private count: Record<string, number> = {};
  readonly curls = new Map<string, CurlRequest>();

  of(id: string, letter: string): string {
    let name = this.names.get(id);
    if (!name) {
      name = this.create(id, letter);
      this.names.set(id, name);
      this.ids.set(name, id);
    }
    return name;
  }

  /** Nome escolhido pelo Claude para algo que ele acabou de criar. */
  also(name: string, id: string) {
    if (!this.ids.has(name)) {
      this.ids.set(name, id);
    }
  }

  id(name: string) {
    return this.ids.get(name);
  }

  addCurl(curl: CurlRequest) {
    const name = this.next('c');
    this.curls.set(name, curl);
    return name;
  }

  protected create(_id: string, letter: string) {
    return this.next(letter);
  }

  private next(letter: string) {
    this.count[letter] = (this.count[letter] || 0) + 1;
    return `${letter}${this.count[letter]}`;
  }
}

/**
 * Para quem chama de fora (MCP): o começo do próprio id. Continua valendo depois de
 * reabrir o app, então um apelido antigo nunca aponta para outra rota.
 */
export class StableAliases extends Aliases {
  protected create(id: string) {
    const short = id.replace(/^([a-z-]+_[0-9a-f]{8})[0-9a-f]+$/, '$1');
    return this.id(short) ? id : short;
  }

  add(c: Collection) {
    [...c.items.keys(), ...c.environments.map(e => e._id)].forEach(id => this.of(id, ''));
    return this;
  }
}

export interface Collection {
  id: string;
  name: string;
  /** Pastas e rotas alcançáveis a partir da coleção, por id. */
  items: Map<string, Item>;
  children: Map<string, Item[]>;
  environments: Environment[];
  activeEnvironmentId: string | null;
}

export async function loadCollection(workspaceId: string): Promise<Collection> {
  const workspace = await models.workspace.getById(workspaceId);
  if (!workspace) {
    throw new Error('A coleção não existe mais.');
  }
  const items = new Map<string, Item>();
  const children = new Map<string, Item[]>();
  let parents = [workspaceId];
  while (parents.length) {
    const found = (await Promise.all([models.requestGroup.type, ...ROUTE_TYPES].map(
      type => db.find<Item>(type, { parentId: { $in: parents } } as any),
    ))).flat();
    parents = [];
    for (const doc of found) {
      if (items.has(doc._id)) {
        continue;
      }
      items.set(doc._id, doc);
      children.set(doc.parentId, [...(children.get(doc.parentId) || []), doc]);
      if (isFolder(doc)) {
        parents.push(doc._id);
      }
    }
  }
  children.forEach(list => list.sort((a, b) => a.metaSortKey - b.metaSortKey));
  const base = await models.environment.findByParentId(workspaceId);
  const sub = (await Promise.all(base.map(e => models.environment.findByParentId(e._id)))).flat();
  const meta = await models.workspaceMeta.getByParentId(workspaceId);
  return { id: workspaceId, name: workspace.name, items, children, environments: [...base, ...sub], activeEnvironmentId: meta?.activeEnvironmentId || null };
}

const method = (doc: Route) => (isHttp(doc) ? doc.method : doc.type === models.grpcRequest.type ? 'gRPC' : 'WS');

export interface OutlineOptions {
  openId?: string;
  /** Só o que está dentro desta pasta. */
  folderId?: string;
  /** Só estas rotas, com as pastas delas. */
  only?: (doc: Route) => boolean;
}

export function outline(c: Collection, aliases: Aliases, { openId, folderId, only }: OutlineOptions = {}): string {
  const out = [`Coleção: ${line(c.name, 100)}`];
  const shown = (doc: Item): boolean => !only || (isFolder(doc) ? (c.children.get(doc._id) || []).some(shown) : only(doc));
  const walk = (parent: string, depth: number) => {
    for (const doc of (c.children.get(parent) || []).filter(shown)) {
      const pad = '  '.repeat(depth);
      if (isFolder(doc)) {
        out.push(`${pad}${aliases.of(doc._id, 'f')} [pasta] ${line(doc.name, 100)}`);
        walk(doc._id, depth + 1);
      } else {
        const name = line(doc.name, 120);
        const url = line(maskUrl(doc.url || ''), 160);
        out.push(`${pad}${aliases.of(doc._id, 'r')} ${method(doc)} ${name}${url && url !== name ? ` | ${url}` : ''}${doc._id === openId ? '  ← aberta na tela' : ''}`);
      }
    }
  };
  walk(folderId || c.id, 0);
  if (out.length === 1) {
    out.push(c.items.size ? '(nada encontrado)' : '(vazia)');
  }
  out.push('', 'Ambientes:');
  for (const env of c.environments) {
    const vars = Object.entries(env.data || {}).map(([k, v]) => `${k}=${cut(maskValue(k, v), 120)}`);
    const tags = [env.parentId === c.id && 'base', env._id === c.activeEnvironmentId && 'ativo'].filter(Boolean).join(', ');
    out.push(`${aliases.of(env._id, 'e')} ${line(env.name, 60)}${tags ? ` (${tags})` : ''}: ${vars.join('; ') || 'sem variáveis'}`);
  }
  return out.join('\n');
}

/** Tudo de uma requisição, menos os segredos. */
export function describe(doc: Pick<Request, 'method' | 'url' | 'headers' | 'parameters' | 'body' | 'authentication'> & { description?: string }): string {
  const pair = (p: { name: string; value: string; disabled?: boolean }) => `  ${p.name}: ${cut(maskValue(p.name, p.value), 300)}${p.disabled ? ' (desligado)' : ''}`;
  const out = [`${doc.method} ${maskUrl(doc.url)}`];
  if (doc.parameters?.length) {
    out.push('parâmetros:', ...doc.parameters.map(pair));
  }
  if (doc.headers?.length) {
    out.push('cabeçalhos:', ...doc.headers.map(pair));
  }
  const auth = (doc.authentication as { type?: string })?.type;
  if (auth && auth !== 'none') {
    out.push(`autenticação: ${auth}`);
  }
  if (doc.body?.mimeType) {
    out.push(`corpo (${doc.body.mimeType}):`);
    if (doc.body.params) {
      out.push(...doc.body.params.map(p => (p.type === 'file' ? `  ${p.name}: arquivo ${p.fileName}` : pair(p))));
    } else {
      out.push(cut(maskBody(doc.body.text || ''), 4000));
    }
  }
  if (doc.description) {
    out.push(`descrição: ${line(doc.description, 500)}`);
  }
  return out.join('\n');
}
