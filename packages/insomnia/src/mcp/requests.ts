/** Enviar rotas, rodar pastas e ler as respostas guardadas. */
import { decompressObject } from '../common/misc';
import { getRenderContext, render } from '../common/render';
import * as models from '../models';
import type { Request } from '../models/request';
import type { Response as SavedResponse } from '../models/response';
import type { McpApp } from './app';
import { type Aliases, type Collection, describe, isFolder, isHttp } from './collection';
import { addResults, journalFor } from './history';
import { maskBody, maskText, maskUrl, maskValue } from './secrets';
import type { Result } from './tools';

const MAX_SEND = 10;
const MAX_BODY = 12_000;
const MAX_DETAILS = 3;
const MAX_RUN = 500;
const MAX_REPORT = 40_000;

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}… (cortado; ${s.length} caracteres no total)` : s);
const status = (r: SavedResponse) => maskText(r.error ? `erro: ${r.error}` : `${r.statusCode} ${r.statusMessage}`.trim());
const environmentName = (c: Collection, id: string | null) => c.environments.find(e => e._id === id)?.name || 'base';

function httpRoute(c: Collection, aliases: Aliases, alias: unknown): Request {
  const doc = c.items.get(aliases.id(String(alias)) || '');
  if (!doc || !isHttp(doc)) {
    throw new Error(`"${alias}" não é uma rota HTTP desta coleção`);
  }
  return doc;
}

/** Senhas em variáveis não precisam aparecer na janela; um endereço, sim, seja qual for o nome dele. */
function hideSecrets(context: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.entries(context).map(([name, value]) => {
    if (typeof value === 'string') {
      return [name, /^https?:\/\//i.test(value) ? value : maskValue(name, value)];
    }
    return [name, value && Object.getPrototypeOf(value) === Object.prototype ? hideSecrets(value) : value];
  }));
}

/** Para onde a rota vai de verdade: as variáveis valem como no envio, com as da pasta e as globais. */
async function address(doc: Request, c: Collection): Promise<string> {
  let url = doc.url;
  try {
    // Sem "purpose: send", as tags que perguntam algo ou reenviam outra rota não disparam.
    const context = await getRenderContext({ request: doc, environment: c.activeEnvironmentId || undefined } as any);
    url = await render(doc.url, hideSecrets(context), null, 'keep');
  } catch {
    // Mostra a URL com as variáveis por resolver.
  }
  return `${doc.method} ${doc.name} — ${maskUrl(url)}`;
}

export async function send(c: Collection, args: Record<string, any>, aliases: Aliases, app: McpApp): Promise<string> {
  const ids = Array.isArray(args.ids) ? args.ids : [];
  if (!ids.length || ids.length > MAX_SEND) {
    throw new Error(`"ids" precisa ter de 1 a ${MAX_SEND} rotas; para mais, use rodar_pasta`);
  }
  const docs = ids.map(alias => ({ alias, doc: httpRoute(c, aliases, alias) }));
  const title = `Enviar ${docs.length === 1 ? 'esta requisição' : `${docs.length} requisições`}? Ambiente: ${environmentName(c, c.activeEnvironmentId)}. As respostas vão para o Claude.`;
  if (!(await app.confirm(title, await Promise.all(docs.map(({ doc }) => address(doc, c))), 'Enviar'))) {
    return 'o usuário não deixou enviar; nada foi enviado';
  }
  const out: string[] = [];
  const results: Result[] = [];
  for (const { alias, doc } of docs) {
    if (app.cancelled()) {
      break;
    }
    let outcome = 'sem resposta';
    let details = '';
    try {
      const response = await app.send(c.id, doc._id);
      if (response) {
        outcome = status(response);
        details = await describeResponse(response, app);
      }
    } catch (err) {
      outcome = maskText(`erro: ${err instanceof Error ? err.message : err}`);
    }
    out.push(`${alias} ${doc.method} ${doc.name}: ${outcome}${details}`);
    results.push({ text: '', label: `Enviou ${doc.name}: ${outcome}`, icon: 'paper-plane' });
  }
  addResults(c, results, journalFor(c.id));
  app.refresh();
  return out.join('\n\n');
}

export async function runFolder(c: Collection, args: Record<string, any>, aliases: Aliases, app: McpApp): Promise<string> {
  const wholeCollection = args.pasta === 'raiz';
  const folder = wholeCollection ? undefined : c.items.get(aliases.id(String(args.pasta)) || '');
  if (!wholeCollection && !(folder && isFolder(folder))) {
    throw new Error(`não existe a pasta "${args.pasta}" nesta coleção`);
  }
  // Na ordem da tela.
  const routes: Request[] = [];
  const walk = (parent: string) => (c.children.get(parent) || []).forEach(doc => {
    if (isFolder(doc)) {
      walk(doc._id);
    } else if (isHttp(doc)) {
      routes.push(doc);
    }
  });
  walk(folder?._id || c.id);
  if (!routes.length) {
    throw new Error('não há rotas HTTP aí');
  }
  const iterations = Math.max(1, Math.floor(Number(args.repeticoes) || 1));
  const total = routes.length * iterations;
  if (total > MAX_RUN) {
    throw new Error(`seriam ${total} envios; o limite é ${MAX_RUN}`);
  }
  const name = folder ? `a pasta ${folder.name}` : `a coleção ${c.name}`;
  const title = `Rodar ${name}? ${total === 1 ? 'É 1 envio' : `São ${total} envios`}${iterations > 1 ? ` (${iterations} vezes)` : ''}. Ambiente: ${environmentName(c, c.activeEnvironmentId)}. O resultado vai para o Claude.`;
  if (!(await app.confirm(title, await Promise.all(routes.map(doc => address(doc, c))), 'Rodar'))) {
    return 'o usuário não deixou rodar; nada foi enviado';
  }

  const before = await models.runnerTestResult.getLatestByParentId(c.id);
  const stopped = await app.run(c.id, routes, {
    folderId: folder?._id || '',
    iterations,
    bail: args.parar_no_erro === true,
    delay: Math.min(Math.max(0, Number(args.espera_ms) || 0), 10_000),
  });
  const run = await models.runnerTestResult.getLatestByParentId(c.id);
  if (!run || run._id === before?._id) {
    throw new Error(stopped || 'o Runner não guardou o resultado');
  }

  const lines: string[] = [];
  let sent = 0;
  let bad = 0;
  for (const [i, results] of run.iterationResults.entries()) {
    if (iterations > 1) {
      lines.push(`Vez ${i + 1}:`);
    }
    for (const result of results) {
      const info = run.responsesInfo[sent++];
      const response = info?.responseId ? await models.response.getById(info.responseId) : null;
      const failed = result.results.filter(t => t.status === 'failed');
      const tests = result.results.filter(t => t.status !== 'skipped').length;
      // Com testes, quem decide é o teste: ele pode esperar um 404.
      const problem = !!result.error || failed.length > 0 || (!tests && (!response || !!response.error || response.statusCode >= 400));
      bad += problem ? 1 : 0;
      const outcome = result.error ? `erro: ${maskText(result.error)}` : response ? `${status(response)} em ${Math.round(response.elapsedTime || 0)} ms` : 'sem resposta';
      lines.push(`${problem ? '✗' : '✓'} ${info ? aliases.of(info.originalRequestId) : ''} ${result.requestName}: ${outcome}${tests ? `; testes ${tests - failed.length}/${tests}` : ''}`);
      lines.push(...failed.map(t => `    falhou "${t.testCase}": ${maskText(t.errorMessage || '')}`));
    }
  }
  const summary = `${sent} envio(s), ${bad} com problema${stopped ? `. Parou antes do fim: ${maskText(stopped)}` : ''}`;
  addResults(c, [{ text: '', label: `Rodou ${name}: ${summary}`, icon: 'play' }], journalFor(c.id));
  app.refresh();
  return cut(`${summary}\n${lines.join('\n')}`, MAX_REPORT);
}

/** O que a rota já respondeu, sem enviar de novo. */
export async function pastResponses(c: Collection, args: Record<string, any>, aliases: Aliases, app: McpApp): Promise<string> {
  const doc = httpRoute(c, aliases, args.id);
  const all = (await models.response.findByParentId(doc._id)).sort((a, b) => b.created - a.created);
  if (!all.length) {
    return 'esta rota ainda não tem respostas guardadas';
  }
  const names = new Map(all.map(r => [aliases.of(r._id), r]));
  const wanted = Array.isArray(args.respostas) && args.respostas.length ? args.respostas.map(String) : null;
  if (wanted && wanted.length > MAX_DETAILS) {
    throw new Error(`peça até ${MAX_DETAILS} respostas por vez`);
  }
  const chosen = wanted ? wanted.map(id => names.get(id)) : [all[0]];
  if (chosen.includes(undefined)) {
    throw new Error(`a rota não tem a resposta "${wanted![chosen.indexOf(undefined)]}"`);
  }
  const head = (r: SavedResponse) => `${aliases.of(r._id)} ${new Date(r.created).toLocaleString('pt-BR')} [${environmentName(c, r.environmentId)}] ${status(r)}`;
  const details = await Promise.all((chosen as SavedResponse[]).map(async r => {
    const version = r.requestVersionId ? await models.requestVersion.getById(r.requestVersionId) : null;
    const request = version && decompressObject<Request>(version.compressedRequest);
    const tests = (r.requestTestResults || []).map(t => `  ${t.status} "${t.testCase}"${t.errorMessage ? `: ${maskText(t.errorMessage)}` : ''}`);
    return [
      `${head(r)}${await describeResponse(r, app)}`,
      r.url && `endereço usado: ${maskUrl(r.url)}`,
      tests.length && `testes:\n${tests.join('\n')}`,
      request && `a rota estava assim:\n${describe(request)}`,
    ].filter(Boolean).join('\n');
  }));
  const index = wanted ? '' : `${all.slice(0, 30).map(head).join('\n')}\n\nA mais recente:\n`;
  return index + details.join('\n\n---\n\n');
}

async function describeResponse(response: SavedResponse, app: McpApp): Promise<string> {
  const headers = (response.headers || []).map(h => `  ${h.name}: ${maskValue(h.name, h.value)}`).join('\n');
  const textual = /json|text|xml|javascript|urlencoded|^$/i.test(response.contentType || '');
  const body = textual ? maskBody(await app.readBody(response)) : `(conteúdo ${response.contentType}, ${response.bytesContent} bytes)`;
  return ` em ${Math.round(response.elapsedTime || 0)} ms\ncabeçalhos:\n${headers}\ncorpo:\n${cut(body, MAX_BODY)}`;
}
