/** Atende os pedidos que chegam pelo MCP (ver src-tauri/src/mcp.rs). */
import { database as db } from '../common/database';
import * as models from '../models';
import type { Project } from '../models/project';
import type { Request } from '../models/request';
import type { Response as SavedResponse } from '../models/response';
import type { Workspace } from '../models/workspace';
import { type Collection, isFolder, isHttp, loadCollection, outline, StableAliases } from './collection';
import { maskBody, maskText, maskUrl, maskValue } from './secrets';
import { type AppActions, getSession } from './session';
import { type Result, runActions, TOOL_NAMES } from './tools';

/** Abaixo do limite de resposta do Claude Code (25 mil tokens). */
const PAGE = 40_000;
const READ_ONLY = ['ver_rota', 'abrir_rota'];
const MAX_SEND = 10;
const MAX_BODY = 12_000;

export type Confirm = (title: string, items: string[], yes: string) => Promise<boolean>;

export interface McpApp extends AppActions {
  /** Abre uma rota de qualquer coleção. */
  openIn: (workspaceId: string, requestId: string) => Promise<void>;
  confirm: Confirm;
  /** Envia como o botão Send; lança se a requisição nem chegou a sair. */
  send: (workspaceId: string, requestId: string) => Promise<SavedResponse | null>;
  readBody: (response: SavedResponse) => Promise<string>;
}

const aliases = new StableAliases();

// Um pedido de cada vez: o próximo enxerga o resultado do anterior.
let queue: Promise<unknown> = Promise.resolve();

export function handle(tool: string, args: Record<string, any>, app: McpApp): Promise<string> {
  const result = queue.then(() => dispatch(tool, args ?? {}, app));
  queue = result.catch(() => { });
  return result;
}

async function dispatch(tool: string, args: Record<string, any>, app: McpApp): Promise<string> {
  if (tool === 'listar_colecoes') {
    return listCollections();
  }
  const c = await loadCollection(await findCollection(args.colecao));
  aliases.add(c);
  switch (tool) {
    case 'ver_colecao':
      return view(c, args);
    case 'enviar_requisicao':
      return send(c, args, app);
    case 'desfazer': {
      const kept = await getSession(c.id).undoExternal(app);
      if (kept === null) {
        throw new Error('não há mudança do terminal para desfazer agora nesta coleção');
      }
      return `desfeito${kept ? `; ${kept} item(ns) ficaram como estão, porque mudaram depois` : ''}`;
    }
    default:
      if (!TOOL_NAMES.includes(tool)) {
        throw new Error(`ferramenta desconhecida: ${tool}`);
      }
  }
  const journal = getSession(c.id).externalJournal();
  const before = journal.size;
  const results = await runActions([{ ferramenta: tool, args }], {
    workspaceId: c.id,
    aliases,
    journal,
    confirm: (title, items) => app.confirm(title, items, 'Excluir'),
    open: id => app.openIn(c.id, id),
  });
  // Um erro só aparece no histórico se algo chegou a mudar.
  if (!READ_ONLY.includes(tool) && (results[0].ok || journal.size > before)) {
    getSession(c.id).external(results, journal);
    app.refresh();
  }
  const [result] = results;
  if (!result.ok) {
    throw new Error(result.text);
  }
  return result.text;
}

async function collections() {
  const [workspaces, projects] = await Promise.all([db.all<Workspace>(models.workspace.type), db.all<Project>(models.project.type)]);
  return workspaces
    .filter(w => w.scope === 'collection' || w.scope === 'design')
    .map(w => ({ id: w._id, alias: aliases.of(w._id, ''), name: w.name, project: projects.find(p => p._id === w.parentId)?.name || '' }));
}

async function listCollections() {
  const lines = await Promise.all((await collections()).map(async w => {
    const routes = [...(await loadCollection(w.id)).items.values()].filter(d => !isFolder(d)).length;
    return `${w.alias} "${w.name}" — projeto ${w.project}, ${routes} rota(s)`;
  }));
  return lines.join('\n') || 'Não há coleções.';
}

async function findCollection(value: unknown): Promise<string> {
  const all = await collections();
  const wanted = String(value ?? '').trim().toLowerCase();
  const found = all.filter(w => w.alias === wanted || w.id === wanted);
  const matches = found.length ? found : all.filter(w => w.name.trim().toLowerCase() === wanted);
  if (matches.length !== 1) {
    const list = (matches.length ? matches : all).map(w => `${w.alias} "${w.name}" (${w.project})`).join('; ');
    throw new Error(`${matches.length ? 'há mais de uma coleção com esse nome' : `não existe a coleção "${value ?? ''}"`}. Use o id: ${list}`);
  }
  return matches[0].id;
}

function view(c: Collection, args: Record<string, any>): string {
  const folderId = args.pasta && args.pasta !== 'raiz' ? aliases.id(String(args.pasta)) : undefined;
  if (args.pasta && args.pasta !== 'raiz' && !(folderId && c.items.has(folderId) && isFolder(c.items.get(folderId)!))) {
    throw new Error(`não existe a pasta "${args.pasta}" nesta coleção`);
  }
  const search = String(args.busca ?? '').trim().toLowerCase();
  const text = outline(c, aliases, {
    folderId,
    only: search ? doc => `${isHttp(doc) ? doc.method : ''} ${doc.name} ${doc.url}`.toLowerCase().includes(search) : undefined,
  });
  // Corta em fim de linha.
  const pages: string[] = [''];
  for (const line of text.split('\n')) {
    if (pages[pages.length - 1].length + line.length > PAGE) {
      pages.push('');
    }
    pages[pages.length - 1] += `${line}\n`;
  }
  const page = Math.min(Math.max(1, Number(args.pagina) || 1), pages.length);
  return pages[page - 1] + (pages.length > 1 ? `\n(página ${page} de ${pages.length})` : '');
}

async function send(c: Collection, args: Record<string, any>, app: McpApp): Promise<string> {
  const ids = Array.isArray(args.ids) ? args.ids : [];
  if (!ids.length || ids.length > MAX_SEND) {
    throw new Error(`"ids" precisa ter de 1 a ${MAX_SEND} rotas`);
  }
  const docs = ids.map(alias => {
    const doc = c.items.get(aliases.id(String(alias)) || '');
    if (!doc || !isHttp(doc)) {
      throw new Error(`"${alias}" não é uma rota HTTP desta coleção`);
    }
    return { alias, doc: doc as Request };
  });
  const env = c.environments.find(e => e._id === c.activeEnvironmentId);
  const title = `Enviar ${docs.length === 1 ? 'esta requisição' : `${docs.length} requisições`}? Ambiente: ${env?.name || 'base'}. As respostas vão para o Claude.`;
  if (!(await app.confirm(title, docs.map(({ doc }) => `${doc.method} ${doc.name} — ${maskUrl(resolve(doc.url, c))}`), 'Enviar'))) {
    return 'o usuário não deixou enviar; nada foi enviado';
  }
  const out: string[] = [];
  const results: Result[] = [];
  for (const { alias, doc } of docs) {
    let status = '';
    try {
      const response = await app.send(c.id, doc._id);
      status = response ? response.error ? `erro: ${response.error}` : `${response.statusCode} ${response.statusMessage}` : 'sem resposta';
      out.push(`${alias} ${doc.method} ${doc.name}: ${maskText(status)}${response ? await describeResponse(response, app) : ''}`);
    } catch (err) {
      status = `erro: ${err instanceof Error ? err.message : err}`;
      out.push(`${alias} ${doc.method} ${doc.name}: ${maskText(status)}`);
    }
    results.push({ ok: !status.startsWith('erro'), text: '', label: `Enviou ${doc.name}: ${status}`, icon: 'paper-plane', openId: doc._id });
  }
  getSession(c.id).external(results, getSession(c.id).externalJournal());
  app.refresh();
  return out.join('\n\n');
}

/** Troca as variáveis simples pelo valor do ambiente ativo, para mostrar para onde a requisição vai. */
function resolve(url: string, c: Collection): string {
  const base = c.environments.find(e => e.parentId === c.id)?.data;
  const active = c.environments.find(e => e._id === c.activeEnvironmentId)?.data;
  const values: Record<string, unknown> = { ...base, ...active };
  return url.replace(/\{\{\s*(?:_\.)?([\w-]+)\s*\}\}/g, (tag, name) => (['string', 'number'].includes(typeof values[name]) ? maskValue(name, values[name]) : tag));
}

async function describeResponse(response: SavedResponse, app: McpApp): Promise<string> {
  const headers = (response.headers || []).map(h => `  ${h.name}: ${maskValue(h.name, h.value)}`).join('\n');
  const textual = /json|text|xml|javascript|urlencoded|^$/i.test(response.contentType || '');
  let body = textual ? maskBody(await app.readBody(response)) : `(conteúdo ${response.contentType}, ${response.bytesContent} bytes)`;
  if (body.length > MAX_BODY) {
    body = `${body.slice(0, MAX_BODY)}… (cortado; ${body.length} caracteres no total)`;
  }
  return ` em ${Math.round(response.elapsedTime || 0)} ms\ncabeçalhos:\n${headers}\ncorpo:\n${body}`;
}
