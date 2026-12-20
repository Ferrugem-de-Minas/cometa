/** Atende os pedidos que chegam pelo MCP (ver src-tauri/src/mcp.rs). */
import { tr } from '../common/i18n';
import { database as db } from '../common/database';
import * as models from '../models';
import type { Project } from '../models/project';
import type { Workspace } from '../models/workspace';
import { LOCAL_ORG_ID } from '../tauri/local-account';
import type { McpApp } from './app';
import { Aliases, type Collection, isFolder, isHttp, loadCollection, outline } from './collection';
import { addResults, type Entry, journalFor, undo, undoable } from './history';
import { Journal } from './journal';
import { pastResponses, runFolder, send } from './requests';
import { extraAppTools, extraTools } from './extras';
import { gitAppTools, gitTools } from './git';
import { liveTools } from './live';
import { invalid, type Schema } from './schema';
import TOOLS from './tools.json';
import { HIDDEN } from './secrets';
import { environment, type Result, runTool, TOOL_NAMES } from './tools';
import { type AppTool, findWorkspace, kindOf, KINDS, workspaces, workspaceTools } from './workspaces';

/** Abaixo do limite de resposta do Claude Code (25 mil tokens). */
const PAGE = 40_000;
const READ_ONLY = ['view_requests', 'open_request'];

/** O que não é de uma coleção só: no histórico, fica com o nome do app. */
const APP = { id: 'app', name: 'Cometa' };
const appTools: Record<string, AppTool> = { ...workspaceTools, ...extraAppTools, ...gitAppTools };
const collectionTools = { ...liveTools, ...gitTools, ...extraTools };

/** Tudo o que o app atende; o teste confere com o tools.json. */
export const KNOWN = [...TOOL_NAMES, ...Object.keys(appTools), ...Object.keys(collectionTools), 'list_collections', 'create_collection', 'view_collection', 'send_requests', 'run_folder', 'view_responses', 'activate_environment', 'undo'];

const aliases = new Aliases();

// Um pedido de cada vez: o próximo enxerga o resultado do anterior.
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work);
  queue = result.catch(() => { });
  return result;
}

export const handle = (tool: string, args: Record<string, any> | undefined, app: McpApp) => enqueue(() => dispatch(tool, args ?? {}, app));

/** O "Desfazer" da tela, na mesma fila dos pedidos. */
export const undoFromScreen = (entry: Entry) => enqueue(async () => {
  if (undoable(entry.collectionId) === entry) {
    await undo(entry);
  }
});

async function dispatch(tool: string, args: Record<string, any>, app: McpApp): Promise<string> {
  const described = TOOLS.find(t => t.name === tool);
  if (!described) {
    throw new Error(`unknown tool: ${tool}`);
  }
  const problem = invalid(args, described.inputSchema as unknown as Schema);
  if (problem) {
    throw new Error(problem);
  }
  if (JSON.stringify(args).includes(HIDDEN)) {
    throw new Error(`"${HIDDEN}" marks a value you cannot see. Do not write this marker; leave out the field that will not change`);
  }
  if (tool === 'list_collections') {
    return listCollections();
  }
  if (tool === 'create_collection') {
    return createCollection(args, app);
  }
  if (tool === 'undo' && args.collection === undefined) {
    return undoLast(undoable(), app);
  }
  if (appTools[tool]) {
    const journal = journalFor(APP.id);
    return record(APP, journal, tool, app, () => appTools[tool](args, { aliases, journal, app }));
  }
  const c = await loadCollection((await findWorkspace(args.collection, aliases))._id);
  aliases.add(c);
  switch (tool) {
    case 'view_collection':
      return view(c, args);
    case 'send_requests':
      return send(c, args, aliases, app);
    case 'run_folder':
      return runFolder(c, args, aliases, app);
    case 'view_responses':
      return pastResponses(c, args, aliases, app);
    case 'activate_environment':
      return activateEnvironment(c, args, app);
    case 'undo':
      return undoLast(undoable(c.id), app);
    default:
      if (!TOOL_NAMES.includes(tool) && !collectionTools[tool]) {
        throw new Error(`unknown tool: ${tool}`);
      }
  }
  const journal = journalFor(c.id);
  const ctx = { aliases, journal, confirm: app.confirm, open: (id: string) => app.openIn(c.id, id), app };
  return record(c, journal, tool, app, () => (collectionTools[tool] ? collectionTools[tool](args, ctx, c) : runTool(tool, args, ctx, c)));
}

async function undoLast(last: Entry | undefined, app: McpApp) {
  if (!last) {
    throw new Error('there is no change from the terminal to undo');
  }
  const kept = await undo(last);
  app.refresh();
  return `undone: ${last.results.map(r => r.label).join('; ')}${kept ? `; ${kept} item(s) were left as they are, because they changed afterwards` : ''}`;
}

/** Roda a ferramenta e guarda no histórico o que ela mudou. */
async function record(where: { id: string; name: string }, journal: Journal, tool: string, app: McpApp, work: () => Promise<Result>): Promise<string> {
  const before = journal.size;
  let changed = false;
  try {
    const result = await work();
    changed = !READ_ONLY.includes(tool) && !!result.label;
    if (changed) {
      addResults(where, [result], journal);
    }
    return result.text;
  } catch (err) {
    // O que chegou a mudar antes do erro também precisa poder ser desfeito.
    if (journal.size > before) {
      changed = true;
      addResults(where, [{ text: '', label: `${tool}: ${err instanceof Error ? err.message : err}`, icon: 'triangle-exclamation' }], journal);
    }
    throw err;
  } finally {
    if (changed) {
      app.refresh();
    }
  }
}

async function listCollections() {
  const lines = await Promise.all((await workspaces()).map(async ({ doc, project }) => {
    const kind = kindOf(doc);
    const routes = [...(await loadCollection(doc._id)).items.values()].filter(d => !isFolder(d)).length;
    return `${aliases.of(doc._id)} "${doc.name}" — project ${project?.name || ''}, ${kind === 'collection' || kind === 'document' ? `${kind === 'document' ? 'document, ' : ''}${routes} request(s)` : kind.replace('_', ' ')}`;
  }));
  const names = (await projects()).map(p => `${aliases.of(p._id)} "${p.name}"`).join('; ');
  return `${lines.join('\n') || 'There are no collections.'}\n\nProjects: ${names || 'none'}`;
}

const projects = async () => (await db.all<Project>(models.project.type)).filter(p => !models.project.isScratchpadProject(p));

async function createCollection(args: Record<string, any>, app: McpApp): Promise<string> {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const name = text(args.name);
  const newProject = text(args.new_project);
  if (!name) {
    throw new Error('missing "name"');
  }
  if (newProject && args.project) {
    throw new Error('use "project" or "new_project", not both');
  }
  const all = await projects();
  const list = all.map(p => `${aliases.of(p._id)} "${p.name}"`).join('; ');
  const wanted = text(args.project).toLowerCase();
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const matches = wanted ? all.filter(p => aliases.of(p._id) === wanted || p._id === wanted || same(p.name, wanted)) : all;
  if (newProject && all.some(p => same(p.name, newProject))) {
    throw new Error(`the project "${newProject}" already exists; pass it in "project"`);
  }
  if (!newProject && matches.length !== 1) {
    throw new Error(`say which project to create it in: ${list || 'there are no projects, use "new_project"'}`);
  }
  if (!newProject && (await workspaces()).some(w => w.doc.parentId === matches[0]._id && same(w.doc.name, name))) {
    throw new Error(`the project already has the collection "${name}"`);
  }

  const journal = new Journal();
  const project = newProject
    ? await journal.create<Project>(models.project.type, { name: newProject, parentId: all[0]?.parentId || LOCAL_ORG_ID, remoteId: null } as Partial<Project>)
    : matches[0];
  const workspace = await journal.create<Workspace>(models.workspace.type, { name, scope: KINDS[args.kind || 'collection'], parentId: project._id });
  if (args.kind === 'document') {
    journal.adopt(await models.apiSpec.getOrCreateForParentId(workspace._id, { fileName: name }));
  }
  if (args.kind === 'mock_server') {
    journal.adopt(await models.mockServer.getOrCreateForParentId(workspace._id, { name }));
  }
  journal.adopt(await models.environment.getOrCreateForParentId(workspace._id));
  await models.cookieJar.getOrCreateForParentId(workspace._id);
  await models.workspaceMeta.getOrCreateByParentId(workspace._id);
  addResults({ id: workspace._id, name }, [{
    text: '', label: tr(`Criou a coleção ${name} no projeto ${project.name}${newProject ? ', também novo' : ''}`, `Created the collection ${name} in the project ${project.name}${newProject ? ', also new' : ''}`), icon: 'plus',
  }], journal);
  app.refresh();
  return `created the collection ${aliases.of(workspace._id)} "${name}" in the project ${aliases.of(project._id)} "${project.name}"`;
}

/** Fica fora do "Desfazer": é uma escolha da tela, e o usuário pode ter trocado de novo. */
async function activateEnvironment(c: Collection, args: Record<string, any>, app: McpApp): Promise<string> {
  const found = environment(c, { aliases }, args.environment);
  const meta = await models.workspaceMeta.getOrCreateByParentId(c.id);
  await models.workspaceMeta.update(meta, { activeEnvironmentId: found._id });
  addResults(c, [{ text: '', label: tr(`Ativou o ambiente ${found.name}`, `Switched to the environment ${found.name}`), icon: 'code' }], journalFor(c.id));
  app.refresh();
  return `active environment: "${found.name}"`;
}

function view(c: Collection, args: Record<string, any>): string {
  const folderId = args.folder && args.folder !== 'root' ? aliases.id(String(args.folder)) : undefined;
  if (args.folder && args.folder !== 'root' && !(folderId && c.items.has(folderId) && isFolder(c.items.get(folderId)!))) {
    throw new Error(`there is no folder "${args.folder}" in this collection`);
  }
  const search = String(args.search ?? '').trim().toLowerCase();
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
  const page = Math.min(Math.max(1, Number(args.page) || 1), pages.length);
  return pages[page - 1] + (pages.length > 1 ? `\n(page ${page} of ${pages.length})` : '');
}
