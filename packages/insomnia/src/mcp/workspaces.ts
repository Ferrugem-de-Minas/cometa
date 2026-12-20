/** Projetos e coleções inteiras: criar, mudar, excluir, importar e exportar. */
import fs from 'fs';
import path from 'path';

import { database as db } from '../common/database';
import { tr } from '../common/i18n';
import * as models from '../models';
import type { Project } from '../models/project';
import type { Workspace } from '../models/workspace';
import { LOCAL_ORG_ID } from '../tauri/local-account';
import type { McpApp } from './app';
import type { Aliases } from './collection';
import type { Journal } from './journal';
import { absolute, fail, plural, type Result } from './tools';

/** Para o que não é de uma coleção só. */
export interface AppContext {
  aliases: Aliases;
  journal: Journal;
  app: McpApp;
}
export type AppTool = (args: Record<string, any>, ctx: AppContext) => Promise<Result>;

export const read = (text: string): Result => ({ text, label: '', icon: '' });

/** Pede a confirmação; sem ela, nada segue. */
export async function ensure(app: McpApp, title: string, items: string[], yes: string) {
  if (!(await app.confirm(title, items, yes))) {
    fail('the user declined; nothing was done');
  }
}

export async function ask(app: McpApp, title: string, items: string[], yes: string, fields: Parameters<McpApp['ask']>[3]) {
  return await app.ask(title, items, yes, fields) || fail('the user declined; nothing was done');
}

export const KINDS: Record<string, Workspace['scope']> = { collection: 'collection', document: 'design', environment: 'environment', mock_server: 'mock-server' };
export const kindOf = (w: Pick<Workspace, 'scope'>) => Object.keys(KINDS).find(k => KINDS[k] === w.scope) || w.scope;

export const projects = async () => (await db.all<Project>(models.project.type)).filter(p => !models.project.isScratchpadProject(p));

export async function workspaces() {
  const [all, owners] = await Promise.all([db.all<Workspace>(models.workspace.type), projects()]);
  return all.flatMap(doc => {
    const project = owners.find(p => p._id === doc.parentId);
    return project || doc.scope === 'collection' || doc.scope === 'design' ? [{ doc, project }] : [];
  });
}

export async function findWorkspace(value: unknown, aliases: Aliases, kind?: string): Promise<Workspace> {
  const all = (await workspaces()).filter(w => !kind || kindOf(w.doc) === kind);
  const wanted = String(value ?? '').trim().toLowerCase();
  const byId = all.filter(w => aliases.of(w.doc._id) === wanted || w.doc._id === wanted);
  const found = byId.length ? byId : all.filter(w => w.doc.name.trim().toLowerCase() === wanted);
  if (found.length !== 1) {
    const list = (found.length ? found : all).map(w => `${aliases.of(w.doc._id)} "${w.doc.name}" (${w.project?.name || ''})`).join('; ');
    fail(`${found.length ? 'there is more than one collection with that name' : `there is no collection "${value ?? ''}"`}. Use the id: ${list || 'none'}`);
  }
  return found[0].doc;
}

export async function findProject(value: unknown, aliases: Aliases): Promise<Project> {
  const all = await projects();
  const wanted = String(value ?? '').trim().toLowerCase();
  const found = wanted ? all.filter(p => aliases.of(p._id) === wanted || p._id === wanted || p.name.trim().toLowerCase() === wanted) : all;
  return found.length === 1 ? found[0] : fail(`say which project: ${all.map(p => `${aliases.of(p._id)} "${p.name}"`).join('; ') || 'there are none'}`);
}

/** Substituir um arquivo e gravar segredos às claras pedem a mesma janela. */
export async function writeFile(app: McpApp, file: string, title: string, warnings: string[], content: () => Promise<string | Buffer>) {
  const to = absolute(file);
  const exists = fs.existsSync(to) || await fs.promises.stat(to).then(() => true, () => false);
  await ensure(app, title, [to, ...(exists ? [tr('O arquivo já existe e será substituído.', 'The file already exists and will be replaced.')] : []), ...warnings], tr('Salvar', 'Save'));
  const data = await content();
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  await fs.promises.writeFile(to, data);
  return to;
}

export const workspaceTools: Record<string, AppTool> = {
  async create_project({ name }, { journal, aliases }) {
    const all = await projects();
    if (all.some(p => p.name.trim().toLowerCase() === name.trim().toLowerCase())) {
      fail(`the project "${name}" already exists`);
    }
    const doc = await journal.create<Project>(models.project.type, { name, parentId: all[0]?.parentId || LOCAL_ORG_ID, remoteId: null } as Partial<Project>);
    return { text: `created the project ${aliases.of(doc._id)}`, label: tr(`Criou o projeto ${name}`, `Created the project ${name}`), icon: 'plus' };
  },

  async rename_project({ project, name }, { journal, aliases }) {
    const doc = await findProject(project, aliases);
    await journal.update(doc, { name });
    return { text: 'renamed', label: tr(`Renomeou o projeto ${doc.name} para ${name}`, `Renamed the project ${doc.name} to ${name}`), icon: 'pencil' };
  },

  async delete_project({ project }, { app, journal, aliases }) {
    const doc = await findProject(project, aliases);
    if ((await projects()).length === 1) {
      fail('this is the only project; it cannot be deleted');
    }
    const inside = (await workspaces()).filter(w => w.doc.parentId === doc._id);
    await ensure(app, tr(`Excluir o projeto ${doc.name}?`, `Delete the project ${doc.name}?`), inside.length ? inside.map(w => w.doc.name) : [tr('Está vazio.', 'It is empty.')], tr('Excluir', 'Delete'));
    await journal.remove(doc);
    return { text: 'deleted', label: tr(`Excluiu o projeto ${doc.name}`, `Deleted the project ${doc.name}`), icon: 'trash' };
  },

  async edit_collection({ collection, name, description, project }, { journal, aliases }) {
    const doc = await findWorkspace(collection, aliases);
    const patch: Partial<Workspace> = { ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }), ...(project === undefined ? {} : { parentId: (await findProject(project, aliases))._id }) };
    if (!Object.keys(patch).length) {
      fail('nothing to change');
    }
    await journal.update(doc, patch);
    if (name !== undefined) {
      const spec = doc.scope === 'design' && await models.apiSpec.getByParentId(doc._id);
      const server = doc.scope === 'mock-server' && await models.mockServer.getByParentId(doc._id);
      if (spec) {
        await journal.update(spec, { fileName: name });
      }
      if (server) {
        await journal.update(server, { name });
      }
    }
    return { text: 'saved', label: tr(`Alterou a coleção ${doc.name}`, `Changed the collection ${doc.name}`), icon: 'pencil' };
  },

  async duplicate_collection({ collection, name, project }, { journal, aliases }) {
    const doc = await findWorkspace(collection, aliases);
    const parentId = project === undefined ? doc.parentId : (await findProject(project, aliases))._id;
    const copy = await journal.duplicate<Workspace>(doc, { name: name || tr(`${doc.name} (cópia)`, `${doc.name} (copy)`), parentId });
    const spec = await models.apiSpec.getByParentId(copy._id);
    if (spec) {
      await journal.update(spec, { fileName: copy.name });
    }
    await models.environment.getOrCreateForParentId(copy._id);
    await models.cookieJar.getOrCreateForParentId(copy._id);
    await models.workspaceMeta.getOrCreateByParentId(copy._id);
    return { text: `created the copy ${aliases.of(copy._id)} "${copy.name}"`, label: tr(`Duplicou a coleção ${doc.name}`, `Duplicated the collection ${doc.name}`), icon: 'copy' };
  },

  async delete_collections({ collections }, { app, journal, aliases }) {
    const docs: Workspace[] = [];
    for (const value of collections) {
      docs.push(await findWorkspace(value, aliases));
    }
    const items = await Promise.all(docs.map(async doc => {
      const requests = (await db.withDescendants(doc)).filter(d => [models.request.type, models.webSocketRequest.type, models.grpcRequest.type].includes(d.type as any)).length;
      return tr(`${doc.name}: ${plural(requests, 'rota', 'rotas')}`, `${doc.name}: ${plural(requests, 'request', 'requests')}`);
    }));
    await ensure(app, tr(`Excluir ${plural(docs.length, 'coleção', 'coleções')}?`, `Delete ${plural(docs.length, 'collection', 'collections')}?`), items, tr('Excluir', 'Delete'));
    for (const doc of docs) {
      await journal.remove(doc);
    }
    return { text: 'deleted', label: tr(`Excluiu ${docs.map(d => d.name).join(', ')}`, `Deleted ${docs.map(d => d.name).join(', ')}`), icon: 'trash' };
  },

  async import_data({ files, url, text, project, collection }, { app, journal, aliases }) {
    if ([files, url, text].filter(Boolean).length !== 1) {
      fail('use one of "files", "url" and "text"');
    }
    const { fetchImportContentFromURI, importResourcesToProject, importResourcesToWorkspace, scanResources } = await import('../common/import');
    if (url && !/^https?:\/\//i.test(url)) {
      fail('"url" must start with http:// or https://; for a local file, use "files"');
    }
    const contents: { contentStr: string; oriFileName: string }[] = files
      ? await Promise.all(files.map(async (f: string) => ({ contentStr: await fs.promises.readFile(absolute(f), 'utf8'), oriFileName: path.basename(f) })))
      : [{ contentStr: url ? await fetchImportContentFromURI({ uri: url }) : text, oriFileName: url || '' }];
    const found = await scanResources(contents);
    const bad = found.filter(f => f.errors.length);
    if (bad.length) {
      fail(`couldn't read ${bad.map(f => `${f.oriFileName || 'the text'}: ${f.errors.join(', ')}`).join('; ')}. Nothing was imported`);
    }
    // Um script roda sozinho a cada envio, venha de onde vier.
    const scripts = found.flatMap(f => (f.requests || []) as any[]).filter(r => r.preRequestScript?.trim() || r.afterResponseScript?.trim());
    if (scripts.length) {
      await ensure(app, tr(`Importar ${plural(scripts.length, 'rota', 'rotas')} com script? Eles rodam sozinhos a cada envio.`, `Import ${plural(scripts.length, 'request', 'requests')} with scripts? They run automatically on every send.`), scripts.map(r => [r.name, r.preRequestScript, r.afterResponseScript].filter(Boolean).join('\n')), tr('Importar', 'Import'));
    }
    const root = collection === undefined ? await findProject(project, aliases) : await findWorkspace(collection, aliases);
    const before = new Set((await workspaces()).map(w => w.doc._id));
    await journal.track(root, () => (collection === undefined ? importResourcesToProject({ projectId: root._id }) : importResourcesToWorkspace({ workspaceId: root._id })));
    const created = (await workspaces()).filter(w => !before.has(w.doc._id)).map(w => `${aliases.of(w.doc._id)} "${w.doc.name}" (${kindOf(w.doc)})`);
    const requests = found.reduce((n, f) => n + (f.requests?.length || 0), 0);
    return {
      text: `imported ${requests} request(s) from ${[...new Set(found.map(f => f.type?.name))].join(', ')}${created.length ? `. Created: ${created.join('; ')}` : ` into "${root.name}"`}`,
      label: tr(`Importou ${plural(requests, 'rota', 'rotas')} em ${root.name}`, `Imported ${plural(requests, 'request', 'requests')} into ${root.name}`), icon: 'file-import',
    };
  },

  async export_data({ collections, ids, format, path: file, include_private }, { app, aliases }) {
    const docs: Workspace[] = [];
    for (const value of collections) {
      docs.push(await findWorkspace(value, aliases));
    }
    const special = docs.find(d => d.scope === 'mock-server' || d.scope === 'environment');
    if (special && (docs.length > 1 || ids || format === 'har')) {
      fail(`"${special.name}" is a ${kindOf(special)}; export it alone, as json or yaml`);
    }
    const all = (await Promise.all(docs.map(d => db.withDescendants(d)))).flat().filter(d => [models.request.type, models.webSocketRequest.type, models.grpcRequest.type].includes(d.type as any));
    const wanted = ids?.map((id: string) => all.find(d => d._id === aliases.id(id)) || fail(`there is no request "${id}" in these collections`));
    if (!special && !(wanted || all).length) {
      fail('there are no requests to export');
    }
    const to = await writeFile(app, file, tr(`Exportar ${docs.map(d => d.name).join(', ')}?`, `Export ${docs.map(d => d.name).join(', ')}?`), [tr('Tokens, senhas e cookies salvos vão no arquivo, sem esconder.', 'Saved tokens, passwords and cookies go in the file, not hidden.'), ...(include_private ? [tr('Inclui os ambientes privados.', 'Includes the private environments.')] : [])], async () => {
      const { exportGlobalEnvironment, exportMockServer, exportRequestsData, exportRequestsHAR } = await import('../common/export');
      if (special) {
        return special.scope === 'environment' ? exportGlobalEnvironment(special, format) : exportMockServer(special, format);
      }
      return format === 'har' ? exportRequestsHAR((wanted || all).filter(models.request.isRequest), !!include_private) : exportRequestsData(wanted || all, !!include_private, format);
    });
    return { text: `saved to ${to}`, label: tr(`Exportou para ${to}`, `Exported to ${to}`), icon: 'file-export' };
  },
};
