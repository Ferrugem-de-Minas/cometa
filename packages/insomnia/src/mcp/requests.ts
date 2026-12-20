/** Enviar rotas, rodar pastas e ler as respostas guardadas. */
import { tr } from '../common/i18n';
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

export const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}… (cut; ${s.length} characters in total)` : s);
const status = (r: SavedResponse, error = 'error') => maskText(r.error ? `${error}: ${r.error}` : `${r.statusCode} ${r.statusMessage}`.trim());
const environmentName = (c: Collection, id: string | null) => c.environments.find(e => e._id === id)?.name || 'base';

function httpRoute(c: Collection, aliases: Aliases, alias: unknown): Request {
  const doc = c.items.get(aliases.id(String(alias)) || '');
  if (!doc || !isHttp(doc)) {
    throw new Error(`"${alias}" is not an HTTP request in this collection`);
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
export async function address(doc: Request, c: Collection): Promise<string> {
  let url = doc.url;
  try {
    // Sem "purpose: send", as tags que perguntam algo ou reenviam outra rota não disparam.
    const context = await getRenderContext({ request: doc, environment: c.activeEnvironmentId || undefined } as any);
    url = await render(doc.url, hideSecrets(context), null, 'keep');
  } catch {
    // Mostra a URL com as variáveis por resolver.
  }
  // Um arquivo do computador sai junto: a pessoa precisa ver qual.
  const files = [doc.body?.fileName, ...(doc.body?.params || []).filter(p => !p.disabled).map(p => p.fileName)].filter(Boolean);
  return `${doc.method} ${doc.name} — ${maskUrl(url)}${files.length ? tr(`, com ${files.join(', ')}`, `, with ${files.join(', ')}`) : ''}`;
}

export async function send(c: Collection, args: Record<string, any>, aliases: Aliases, app: McpApp): Promise<string> {
  const ids = Array.isArray(args.ids) ? args.ids : [];
  if (!ids.length || ids.length > MAX_SEND) {
    throw new Error(`"ids" must have 1 to ${MAX_SEND} requests; for more, use run_folder`);
  }
  const docs = ids.map(alias => ({ alias, doc: httpRoute(c, aliases, alias) }));
  const title = tr(`Enviar ${docs.length === 1 ? 'esta requisição' : `${docs.length} requisições`}? Ambiente: ${environmentName(c, c.activeEnvironmentId)}. As respostas vão para o Claude.`, `Send ${docs.length === 1 ? 'this request' : `${docs.length} requests`}? Environment: ${environmentName(c, c.activeEnvironmentId)}. The responses go to Claude.`);
  if (!(await app.confirm(title, await Promise.all(docs.map(({ doc }) => address(doc, c))), tr('Enviar', 'Send')))) {
    return 'the user declined; nothing was sent';
  }
  const out: string[] = [];
  const results: Result[] = [];
  for (const { alias, doc } of docs) {
    if (app.cancelled()) {
      break;
    }
    // `outcome` vai para o Claude, em inglês; `shown` aparece no histórico do app.
    let outcome = 'no response';
    let shown = tr('sem resposta', 'no response');
    let details = '';
    try {
      const response = await app.send(c.id, doc._id);
      if (response) {
        outcome = status(response);
        shown = status(response, tr('erro', 'error'));
        details = await describeResponse(response, app);
      }
    } catch (err) {
      const message = maskText(`${err instanceof Error ? err.message : err}`);
      outcome = `error: ${message}`;
      shown = tr(`erro: ${message}`, `error: ${message}`);
    }
    out.push(`${alias} ${doc.method} ${doc.name}: ${outcome}${details}`);
    results.push({ text: '', label: tr(`Enviou ${doc.name}: ${shown}`, `Sent ${doc.name}: ${shown}`), icon: 'paper-plane' });
  }
  addResults(c, results, journalFor(c.id));
  app.refresh();
  return out.join('\n\n');
}

export async function runFolder(c: Collection, args: Record<string, any>, aliases: Aliases, app: McpApp): Promise<string> {
  const wholeCollection = args.folder === 'root';
  const folder = wholeCollection ? undefined : c.items.get(aliases.id(String(args.folder)) || '');
  if (!wholeCollection && !(folder && isFolder(folder))) {
    throw new Error(`there is no folder "${args.folder}" in this collection`);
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
    throw new Error('there are no HTTP requests there');
  }
  const iterations = Math.max(1, Math.floor(Number(args.iterations) || args.data?.length || 1));
  const total = routes.length * iterations;
  if (total > MAX_RUN) {
    throw new Error(`that would be ${total} sends; the limit is ${MAX_RUN}`);
  }
  const name = folder ? tr(`a pasta ${folder.name}`, `the folder ${folder.name}`) : tr(`a coleção ${c.name}`, `the collection ${c.name}`);
  const title = tr(`Rodar ${name}? ${total === 1 ? 'É 1 envio' : `São ${total} envios`}${iterations > 1 ? ` (${iterations} vezes)` : ''}. Ambiente: ${environmentName(c, c.activeEnvironmentId)}. O resultado vai para o Claude.`, `Run ${name}? ${total === 1 ? 'That is 1 request' : `That is ${total} requests`}${iterations > 1 ? ` (${iterations} times)` : ''}. Environment: ${environmentName(c, c.activeEnvironmentId)}. The result goes to Claude.`);
  if (!(await app.confirm(title, await Promise.all(routes.map(doc => address(doc, c))), tr('Rodar', 'Run')))) {
    return 'the user declined; nothing was sent';
  }

  const before = await models.runnerTestResult.getLatestByParentId(c.id);
  const stopped = await app.run(c.id, routes, {
    folderId: folder?._id || '',
    iterations,
    bail: args.stop_on_error === true,
    data: args.data || [],
    delay: Math.min(Math.max(0, Number(args.delay_ms) || 0), 10_000),
  });
  const run = await models.runnerTestResult.getLatestByParentId(c.id);
  if (!run || run._id === before?._id) {
    throw new Error(stopped || 'the Runner did not save the result');
  }

  const lines: string[] = [];
  let sent = 0;
  let bad = 0;
  for (const [i, results] of run.iterationResults.entries()) {
    if (iterations > 1) {
      lines.push(`Iteration ${i + 1}:`);
    }
    for (const result of results) {
      const info = run.responsesInfo[sent++];
      const response = info?.responseId ? await models.response.getById(info.responseId) : null;
      const failed = result.results.filter(t => t.status === 'failed');
      const tests = result.results.filter(t => t.status !== 'skipped').length;
      // Com testes, quem decide é o teste: ele pode esperar um 404.
      const problem = !!result.error || failed.length > 0 || (!tests && (!response || !!response.error || response.statusCode >= 400));
      bad += problem ? 1 : 0;
      const outcome = result.error ? `error: ${maskText(result.error)}` : response ? `${status(response)} in ${Math.round(response.elapsedTime || 0)} ms` : 'no response';
      lines.push(`${problem ? '✗' : '✓'} ${info ? aliases.of(info.originalRequestId) : ''} ${result.requestName}: ${outcome}${tests ? `; tests ${tests - failed.length}/${tests}` : ''}`);
      lines.push(...failed.map(t => `    failed "${t.testCase}": ${maskText(t.errorMessage || '')}`));
    }
  }
  const summary = `${sent} sent, ${bad} with problems${stopped ? `. Stopped early: ${maskText(stopped)}` : ''}`;
  const shown = tr(`${sent} envio(s), ${bad} com problema${stopped ? `. Parou antes do fim: ${maskText(stopped)}` : ''}`, summary);
  addResults(c, [{ text: '', label: tr(`Rodou ${name}: ${shown}`, `Ran ${name}: ${shown}`), icon: 'play' }], journalFor(c.id));
  app.refresh();
  return cut(`${summary}\n${lines.join('\n')}`, MAX_REPORT);
}

/** O que a rota já respondeu, sem enviar de novo. */
export async function pastResponses(c: Collection, args: Record<string, any>, aliases: Aliases, app: McpApp): Promise<string> {
  const doc = httpRoute(c, aliases, args.id);
  const all = (await models.response.findByParentId(doc._id)).sort((a, b) => b.created - a.created);
  if (!all.length) {
    return 'this request has no saved responses yet';
  }
  const names = new Map(all.map(r => [aliases.of(r._id), r]));
  const wanted = Array.isArray(args.responses) && args.responses.length ? args.responses.map(String) : null;
  if (wanted && wanted.length > MAX_DETAILS) {
    throw new Error(`ask for up to ${MAX_DETAILS} responses at a time`);
  }
  const chosen = wanted ? wanted.map(id => names.get(id)) : [all[0]];
  if (chosen.includes(undefined)) {
    throw new Error(`the request has no response "${wanted![chosen.indexOf(undefined)]}"`);
  }
  // sv-SE dá a hora local como 2026-01-31 14:05:00, sem dúvida entre dia e mês.
  const head = (r: SavedResponse) => `${aliases.of(r._id)} ${new Date(r.created).toLocaleString('sv-SE')} [${environmentName(c, r.environmentId)}] ${status(r)}`;
  const details = await Promise.all((chosen as SavedResponse[]).map(async r => {
    const version = r.requestVersionId ? await models.requestVersion.getById(r.requestVersionId) : null;
    const request = version && decompressObject<Request>(version.compressedRequest);
    const tests = (r.requestTestResults || []).map(t => `  ${t.status} "${t.testCase}"${t.errorMessage ? `: ${maskText(t.errorMessage)}` : ''}`);
    return [
      `${head(r)}${await describeResponse(r, app)}`,
      r.url && `address used: ${maskUrl(r.url)}`,
      tests.length && `tests:\n${tests.join('\n')}`,
      request && `the request was:\n${describe(request)}`,
    ].filter(Boolean).join('\n');
  }));
  const index = wanted ? '' : `${all.slice(0, 30).map(head).join('\n')}\n\nThe latest:\n`;
  return index + details.join('\n\n---\n\n');
}

export async function describeResponse(response: SavedResponse, app: McpApp): Promise<string> {
  const headers = (response.headers || []).map(h => `  ${h.name}: ${maskValue(h.name, h.value)}`).join('\n');
  const textual = /json|text|xml|javascript|urlencoded|^$/i.test(response.contentType || '');
  const body = textual ? maskBody(await app.readBody(response)) : `(content ${response.contentType}, ${response.bytesContent} bytes)`;
  return ` in ${Math.round(response.elapsedTime || 0)} ms\nheaders:\n${headers}\nbody:\n${cut(body, MAX_BODY)}`;
}
