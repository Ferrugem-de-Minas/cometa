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
import { runTool, TOOL_NAMES } from './tools';

/** Abaixo do limite de resposta do Claude Code (25 mil tokens). */
const PAGE = 40_000;
const READ_ONLY = ['view_requests', 'open_request'];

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
  if (tool === 'list_collections') {
    return listCollections();
  }
  if (tool === 'create_collection') {
    return createCollection(args, app);
  }
  const c = await loadCollection(await findCollection(args.collection));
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
    case 'undo': {
      const last = undoable(c.id);
      if (!last) {
        throw new Error('there is no change from the terminal to undo in this collection');
      }
      const kept = await undo(last);
      app.refresh();
      return `undone${kept ? `; ${kept} item(s) were left as they are, because they changed afterwards` : ''}`;
    }
    default:
      if (!TOOL_NAMES.includes(tool)) {
        throw new Error(`unknown tool: ${tool}`);
      }
  }
  const journal = journalFor(c.id);
  const before = journal.size;
  try {
    const result = await runTool(tool, args, {
      aliases,
      journal,
      confirm: app.confirm,
      open: id => app.openIn(c.id, id),
    }, c);
    if (!READ_ONLY.includes(tool)) {
      addResults(c, [result], journal);
    }
    return result.text;
  } catch (err) {
    // O que chegou a mudar antes do erro também precisa poder ser desfeito.
    if (journal.size > before) {
      addResults(c, [{ text: '', label: `${tool}: ${err instanceof Error ? err.message : err}`, icon: 'triangle-exclamation' }], journal);
    }
    throw err;
  } finally {
    if (!READ_ONLY.includes(tool)) {
      app.refresh();
    }
  }
}

async function collections() {
  const [workspaces, all] = await Promise.all([db.all<Workspace>(models.workspace.type), db.all<Project>(models.project.type)]);
  return workspaces
    .filter(w => w.scope === 'collection' || w.scope === 'design')
    .map(w => ({ id: w._id, alias: aliases.of(w._id), name: w.name, projectId: w.parentId, project: all.find(p => p._id === w.parentId)?.name || '' }));
}

async function listCollections() {
  const lines = await Promise.all((await collections()).map(async w => {
    const routes = [...(await loadCollection(w.id)).items.values()].filter(d => !isFolder(d)).length;
    return `${w.alias} "${w.name}" — project ${w.project}, ${routes} request(s)`;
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
  if (!newProject && (await collections()).some(w => w.projectId === matches[0]._id && same(w.name, name))) {
    throw new Error(`the project already has the collection "${name}"`);
  }

  const journal = new Journal();
  const project = newProject
    ? await journal.create<Project>(models.project.type, { name: newProject, parentId: all[0]?.parentId || LOCAL_ORG_ID, remoteId: null } as Partial<Project>)
    : matches[0];
  const workspace = await journal.create<Workspace>(models.workspace.type, { name, scope: 'collection', parentId: project._id });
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
  const wanted = String(args.environment ?? '').trim();
  const byId = c.environments.filter(e => e._id === aliases.id(wanted));
  const found = byId.length ? byId : c.environments.filter(e => e.name.trim().toLowerCase() === wanted.toLowerCase());
  if (found.length !== 1) {
    throw new Error(`${found.length ? 'there is more than one environment with that name' : `there is no environment "${wanted}"`}. Use the id: ${c.environments.map(e => `${aliases.of(e._id)} "${e.name}"`).join('; ')}`);
  }
  const meta = await models.workspaceMeta.getOrCreateByParentId(c.id);
  await models.workspaceMeta.update(meta, { activeEnvironmentId: found[0]._id });
  addResults(c, [{ text: '', label: tr(`Ativou o ambiente ${found[0].name}`, `Switched to the environment ${found[0].name}`), icon: 'code' }], journalFor(c.id));
  app.refresh();
  return `active environment: "${found[0].name}"`;
}

async function findCollection(value: unknown): Promise<string> {
  const all = await collections();
  const wanted = String(value ?? '').trim().toLowerCase();
  const found = all.filter(w => w.alias === wanted || w.id === wanted);
  const matches = found.length ? found : all.filter(w => w.name.trim().toLowerCase() === wanted);
  if (matches.length !== 1) {
    const list = (matches.length ? matches : all).map(w => `${w.alias} "${w.name}" (${w.project})`).join('; ');
    throw new Error(`${matches.length ? 'there is more than one collection with that name' : `there is no collection "${value ?? ''}"`}. Use the id: ${list}`);
  }
  return matches[0].id;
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
