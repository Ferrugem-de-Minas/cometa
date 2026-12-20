/** Uma coleção como o Claude a enxerga: apelidos curtos e segredos escondidos. */
import { database as db } from '../common/database';
import * as models from '../models';
import type { Environment } from '../models/environment';
import type { GrpcRequest } from '../models/grpc-request';
import type { Request } from '../models/request';
import type { RequestGroup } from '../models/request-group';
import type { WebSocketRequest } from '../models/websocket-request';
import { maskBody, maskScript, maskText, maskUrl, maskValue } from './secrets';

export type Route = Request | WebSocketRequest | GrpcRequest;
export type Item = Route | RequestGroup;

const ROUTE_TYPES = [models.request.type, models.webSocketRequest.type, models.grpcRequest.type];
export const isFolder = (doc: { type: string }): doc is RequestGroup => doc.type === models.requestGroup.type;
export const isHttp = (doc: { type: string }): doc is Request => doc.type === models.request.type;

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
const line = (s: string, max: number) => cut(maskText(s.replace(/\s+/g, ' ').trim()), max);

/**
 * Apelidos no lugar dos ids compridos: o começo do próprio id. Continuam valendo depois de
 * reabrir o app, então um apelido antigo nunca aponta para outra rota.
 */
export class Aliases {
  private ids = new Map<string, string>();
  private names = new Map<string, string>();

  of(id: string): string {
    let name = this.names.get(id);
    if (!name) {
      const short = id.replace(/^([a-z-]+_[0-9a-f]{8})[0-9a-f]+$/, '$1');
      name = this.ids.has(short) ? id : short;
      this.names.set(id, name);
      this.ids.set(name, id);
    }
    return name;
  }

  id(name: string) {
    return this.ids.get(name);
  }

  add(c: Collection) {
    [...c.items.keys(), ...c.environments.map(e => e._id)].forEach(id => this.of(id));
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
    throw new Error('the collection no longer exists');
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
  /** Só o que está dentro desta pasta. */
  folderId?: string;
  /** Só estas rotas, com as pastas delas. */
  only?: (doc: Route) => boolean;
}

export function outline(c: Collection, aliases: Aliases, { folderId, only }: OutlineOptions = {}): string {
  const out = [`Collection: ${line(c.name, 100)}`];
  const shown = (doc: Item): boolean => !only || (isFolder(doc) ? (c.children.get(doc._id) || []).some(shown) : only(doc));
  const walk = (parent: string, depth: number) => {
    for (const doc of (c.children.get(parent) || []).filter(shown)) {
      const pad = '  '.repeat(depth);
      if (isFolder(doc)) {
        out.push(`${pad}${aliases.of(doc._id)} [folder] ${line(doc.name, 100)}`);
        walk(doc._id, depth + 1);
      } else {
        const name = line(doc.name, 120);
        const url = line(maskUrl(doc.url || ''), 160);
        out.push(`${pad}${aliases.of(doc._id)} ${method(doc)} ${name}${url && url !== name ? ` | ${url}` : ''}`);
      }
    }
  };
  walk(folderId || c.id, 0);
  if (out.length === 1) {
    out.push(c.items.size ? '(nothing found)' : '(empty)');
  }
  out.push('', 'Environments:');
  for (const env of c.environments) {
    const vars = Object.entries(env.data || {}).map(([k, v]) => `${k}=${cut(maskValue(k, v), 120)}`);
    const tags = [env.parentId === c.id && 'base', env._id === c.activeEnvironmentId && 'active'].filter(Boolean).join(', ');
    out.push(`${aliases.of(env._id)} ${line(env.name, 60)}${tags ? ` (${tags})` : ''}: ${vars.join('; ') || 'no variables'}`);
  }
  return out.join('\n');
}

function describeScripts(doc: Pick<Request, 'preRequestScript' | 'afterResponseScript'>): string[] {
  return ([['script before sending', doc.preRequestScript], ['script after the response', doc.afterResponseScript]] as const)
    .filter(([, code]) => code?.trim())
    .map(([title, code]) => `${title}:\n${cut(maskScript(code!), 8000)}`);
}

/** O usuário e os endereços ajudam; o resto da autenticação pode ser segredo. */
export function describeAuth(authentication?: object): string[] {
  const { type, ...rest } = (authentication || {}) as Record<string, any>;
  if (!type || type === 'none') {
    return [];
  }
  const open = /^(username|addTo|grantType|clientId|accessTokenUrl|authorizationUrl|redirectUrl|scope|region|service|algorithm|id|disabled|usePkce)$/;
  const fields = Object.entries(rest).filter(([, v]) => v !== '' && v !== undefined && v !== null).map(([k, v]) => `${k}=${open.test(k) ? maskValue(k === 'id' ? 'name' : 'field', v) : maskValue('secret', v)}`);
  return [`authentication: ${type}${fields.length ? ` (${fields.join(', ')})` : ''}`];
}

/** WebSocket e gRPC. */
export function describeOther(doc: WebSocketRequest | GrpcRequest): string {
  const pair = (p: { name: string; value: string; disabled?: boolean }) => `  ${p.name}: ${cut(maskValue(p.name, p.value), 300)}${p.disabled ? ' (disabled)' : ''}`;
  if ('metadata' in doc) {
    return [
      `gRPC ${maskUrl(doc.url)}`,
      `method: ${doc.protoMethodName || 'none'}`,
      `methods come from: ${doc.protoFileId ? `proto file ${doc.protoFileId}` : doc.reflectionApi?.enabled ? `${doc.reflectionApi.url}, ${doc.reflectionApi.module}` : 'server reflection'}`,
      ...(doc.metadata.length ? ['headers:', ...doc.metadata.map(pair)] : []),
      `message:\n${cut(maskBody(doc.body?.text || ''), 4000)}`,
      ...(doc.description ? [`description: ${line(doc.description, 500)}`] : []),
    ].join('\n');
  }
  return [
    `WebSocket ${maskUrl(doc.url)}`,
    ...(doc.parameters.length ? ['parameters:', ...doc.parameters.map(pair)] : []),
    ...(doc.headers.length ? ['headers:', ...doc.headers.map(pair)] : []),
    ...describeAuth(doc.authentication),
    ...(doc.description ? [`description: ${line(doc.description, 500)}`] : []),
  ].join('\n');
}

/** O que uma pasta passa para as rotas de dentro. */
export function describeFolder(doc: RequestGroup): string {
  const vars = Object.entries(doc.environment || {}).map(([k, v]) => `  ${k}=${cut(maskValue(k, v), 300)}`);
  return [
    ...(doc.description ? [`description: ${line(doc.description, 500)}`] : []),
    ...(vars.length ? ['folder variables (they override the environment ones):', ...vars] : []),
    ...(doc.headers?.length ? ['headers for every request inside:', ...doc.headers.map(h => `  ${h.name}: ${cut(maskValue(h.name, h.value), 300)}`)] : []),
    ...describeAuth(doc.authentication),
    ...describeScripts(doc),
  ].join('\n') || '(folder without variables or scripts)';
}

/** Tudo de uma requisição, menos os segredos. */
export function describe(doc: Pick<Request, 'method' | 'url' | 'headers' | 'parameters' | 'body' | 'authentication' | 'preRequestScript' | 'afterResponseScript'> & Partial<Request>): string {
  const pair = (p: { name: string; value: string; disabled?: boolean }) => `  ${p.name}: ${cut(maskValue(p.name, p.value), 300)}${p.disabled ? ' (disabled)' : ''}`;
  const out = [`${doc.method} ${maskUrl(doc.url)}`];
  if (doc.parameters?.length) {
    out.push('parameters:', ...doc.parameters.map(pair));
  }
  if (doc.headers?.length) {
    out.push('headers:', ...doc.headers.map(pair));
  }
  out.push(...describeAuth(doc.authentication));
  if (doc.pathParameters?.length) {
    out.push('path parameters:', ...doc.pathParameters.map(pair));
  }
  const settings = [doc.settingSendCookies === false && 'does not send cookies', doc.settingStoreCookies === false && 'does not store cookies', doc.settingEncodeUrl === false && 'does not encode the URL', doc.settingRebuildPath === false && 'does not rebuild the path', doc.settingDisableRenderRequestBody && 'raw body, without templates', doc.settingFollowRedirects && doc.settingFollowRedirects !== 'global' && `follow redirects: ${doc.settingFollowRedirects}`].filter(Boolean);
  if (settings.length) {
    out.push(`settings: ${settings.join('; ')}`);
  }
  if (doc.body?.mimeType) {
    out.push(`body (${doc.body.mimeType}):`);
    if (doc.body.fileName) {
      out.push(`  file ${doc.body.fileName}`);
    } else if (doc.body.params) {
      out.push(...doc.body.params.map(p => (p.type === 'file' ? `  ${p.name}: file ${p.fileName}` : pair(p))));
    } else {
      out.push(cut(maskBody(doc.body.text || ''), 4000));
    }
  }
  if (doc.description) {
    out.push(`description: ${line(doc.description, 500)}`);
  }
  out.push(...describeScripts(doc));
  return out.join('\n');
}
