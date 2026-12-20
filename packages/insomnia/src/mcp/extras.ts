/** O resto do app: respostas, código, documento, testes, mocks, cookies, certificados, plugins e preferências. */
import { isValid } from 'date-fns';

import { getMockServiceBinURL, getMockServiceURL } from '../common/constants';
import { database as db } from '../common/database';
import { keyboardShortcutDescriptions, newDefaultRegistry } from '../common/hotkeys';
import { tr } from '../common/i18n';
import { keyboardKeys } from '../common/keyboard-keys';
import { generateId } from '../common/misc';
import * as models from '../models';
import type { MockRoute } from '../models/mock-route';
import type { Settings } from '../models/settings';
import type { UnitTest } from '../models/unit-test';
import type { UnitTestSuite } from '../models/unit-test-suite';
import { type Collection, isFolder, isHttp } from './collection';
import { cut } from './requests';
import { HIDDEN, maskBody, maskText, maskUrl, maskValue } from './secrets';
import { absolute, environment, fail, item, merge, plural, type Result, type ToolContext } from './tools';
import { type AppTool, ask, ensure, findProject, findWorkspace, read, writeFile } from './workspaces';

type Tool = (args: Record<string, any>, ctx: ToolContext, c: Collection) => Promise<Result>;
const params = async (c: Collection, more = {}) => {
  const workspace = (await models.workspace.getById(c.id))!;
  const project = await models.project.getById(workspace.parentId);
  return { organizationId: project?.parentId, projectId: project?._id, workspaceId: c.id, ...more };
};
const post = (body: unknown = {}) => new Request('http://cometa.local/', { method: 'POST', body: JSON.stringify(body) });

// ---------- testes ----------

const suites = async (c: Collection) => (await db.find<UnitTestSuite>(models.unitTestSuite.type, { parentId: c.id })).sort((a, b) => a.metaSortKey - b.metaSortKey);
const testsOf = async (suite: UnitTestSuite) => (await db.find<UnitTest>(models.unitTest.type, { parentId: suite._id })).sort((a, b) => a.metaSortKey - b.metaSortKey);

function pick<T extends { _id: string; name: string }>(list: T[], ctx: ToolContext, wanted: string, what: string): T {
  const found = list.filter(x => x._id === (ctx.aliases.id(wanted) || wanted));
  const same = found.length ? found : list.filter(x => x.name.trim().toLowerCase() === wanted.trim().toLowerCase());
  return same.length === 1 ? same[0] : fail(`${same.length ? `there is more than one ${what}` : `there is no ${what}`} "${wanted}". There is: ${list.map(x => `${ctx.aliases.of(x._id)} "${x.name}"`).join('; ') || 'none'}`);
}

// ---------- mocks ----------

async function mock(c: Collection) {
  return await models.mockServer.getByParentId(c.id) || fail(`"${c.name}" is not a mock server; create one with create_collection, kind "mock_server"`);
}
const mockOrigin = (server: { useInsomniaCloud: boolean; url: string }) => (server.useInsomniaCloud || !server.url ? getMockServiceURL() : server.url);

/** O servidor de mocks guarda a própria cópia das rotas. */
async function publish(c: Collection, route: MockRoute) {
  const [{ insomniaFetch }, { mockRouteToHar }, session, server] = await Promise.all([import('../ui/insomniaFetch'), import('../ui/routes/mock-route'), models.userSession.getOrCreate(), mock(c)]);
  const result: any = await insomniaFetch({
    origin: mockOrigin(server), path: `/bin/upsert/${route.parentId}${route.name}`, method: 'PUT', organizationId: (await params(c)).organizationId!, sessionId: session.id,
    headers: { 'insomnia-mock-method': route.method },
    data: mockRouteToHar({ statusCode: route.statusCode, statusText: route.statusText, headersArray: route.headers, mimeType: route.mimeType, body: route.body }),
  } as any);
  if (result && typeof result === 'object' && result.error) {
    fail(`the mock server refused the route: ${result.message}`);
  }
}

// ---------- preferências ----------

const SETTINGS: Record<string, keyof Settings> = {
  theme: 'theme', light_theme: 'lightTheme', dark_theme: 'darkTheme', follow_system_theme: 'autoDetectColorScheme', font_interface: 'fontInterface', font_editor: 'fontMonospace', font_size: 'fontSize', editor_font_size: 'editorFontSize',
  editor_indent_size: 'editorIndentSize', editor_indent_with_tabs: 'editorIndentWithTabs', editor_key_map: 'editorKeyMap', editor_line_wrapping: 'editorLineWrapping', font_ligatures: 'fontVariantLigatures', autocomplete_delay: 'autocompleteDelay', vertical_layout: 'forceVerticalLayout',
  show_passwords: 'showPasswords', show_variable_source: 'showVariableSourceAndValue', raw_template_syntax: 'nunjucksPowerUserMode', bulk_header_editor: 'useBulkHeaderEditor', bulk_parameter_editor: 'useBulkParametersEditor',
  http_version: 'preferredHttpVersion', timeout_ms: 'timeout', max_redirects: 'maxRedirects', follow_redirects: 'followRedirects', max_history_responses: 'maxHistoryResponses', max_timeline_kb: 'maxTimelineDataSizeKB', filter_responses_by_environment: 'filterResponsesByEnv', clear_oauth2_on_restart: 'clearOAuth2SessionOnRestart',
  disable_html_preview_js: 'disableHtmlPreviewJs', disable_response_links: 'disableResponsePreviewLinks', hide_user_agent: 'disableAppVersionUserAgent', validate_ssl: 'validateSSL', validate_auth_ssl: 'validateAuthSSL', proxy_enabled: 'proxyEnabled', http_proxy: 'httpProxy', https_proxy: 'httpsProxy', no_proxy: 'noProxy', plugin_path: 'pluginPath',
};
/** Mudam para onde os envios vão, quem pode lê-los ou que código roda. */
const SENSITIVE = ['proxy_enabled', 'http_proxy', 'https_proxy', 'no_proxy', 'plugin_path'];

const mac = () => navigator.userAgent.includes('Mac');
function shortcut(text: string) {
  const parts = text.toLowerCase().split('+').map(p => p.trim());
  const name = parts.pop()!;
  const key = Object.entries(keyboardKeys).find(([id, k]) => id.toLowerCase() === name || k.label.toLowerCase() === name)?.[1] || fail(`unknown key "${name}"`);
  const bad = parts.find(p => !['ctrl', 'alt', 'shift', 'meta', 'cmd'].includes(p));
  if (bad) {
    fail(`unknown modifier "${bad}"; use ctrl, alt, shift or meta`);
  }
  return { ctrl: parts.includes('ctrl'), alt: parts.includes('alt'), shift: parts.includes('shift'), meta: parts.includes('meta') || parts.includes('cmd'), keyCode: key.keyCode };
}
const shown = (k: any) => [k.ctrl && 'ctrl', k.alt && 'alt', k.shift && 'shift', k.meta && 'meta', Object.values(keyboardKeys).find(x => x.keyCode === k.keyCode)?.label ?? k.keyCode].filter(Boolean).join('+');

export const extraTools: Record<string, Tool> = {
  // ---------- respostas e código ----------

  async save_response(args, ctx, c) {
    const doc = item(c, ctx, args.id);
    const all = (await models.response.findByParentId(doc._id)).sort((a, b) => b.created - a.created);
    const response = args.response ? all.find(r => ctx.aliases.of(r._id) === args.response || r._id === args.response) : all[0];
    if (!response) {
      return fail('the request has no such response; see view_responses');
    }
    const to = await writeFile(ctx.app, args.path, tr(`Salvar a resposta de ${doc.name}?`, `Save the response of ${doc.name}?`), [tr('O conteúdo vai inteiro para o arquivo, sem esconder segredos.', 'The whole content goes to the file, secrets included.')], () => ctx.app.bodyBytes(response));
    return { text: `saved to ${to}`, label: tr(`Salvou a resposta de ${doc.name}`, `Saved the response of ${doc.name}`), icon: 'download' };
  },

  async delete_responses(args, ctx, c) {
    const doc = item(c, ctx, args.id);
    const model: any = doc.type === models.webSocketRequest.type ? models.webSocketResponse : models.response;
    const all: any[] = (await model.all()).filter((r: any) => r.parentId === doc._id);
    const chosen = args.responses ? args.responses.map((id: string) => all.find(r => ctx.aliases.of(r._id) === id || r._id === id) || fail(`the request has no response "${id}"`)) : all;
    if (!chosen.length) {
      fail('this request has no saved responses');
    }
    await ensure(ctx.app, tr(`Excluir ${plural(chosen.length, 'resposta', 'respostas')} de ${doc.name}?`, `Delete ${plural(chosen.length, 'response', 'responses')} of ${doc.name}?`), [tr('Não dá para desfazer.', "This can't be undone.")], tr('Excluir', 'Delete'));
    for (const response of chosen) {
      await model.remove(response);
    }
    const left = all.filter(r => !chosen.includes(r)).sort((a, b) => b.created - a.created)[0];
    await models.requestMeta.updateOrCreateByParentId(doc._id, { activeResponseId: left?._id || null });
    return { text: 'deleted', label: tr(`Excluiu respostas de ${doc.name}`, `Deleted responses of ${doc.name}`), icon: 'trash' };
  },

  async generate_code(args, ctx, c) {
    const doc = item(c, ctx, args.id);
    if (!isHttp(doc)) {
      return fail('only HTTP requests become code');
    }
    const HTTPSnippet = (await import('httpsnippet')).default;
    const targets = HTTPSnippet.availableTargets();
    const target = targets.find(t => t.key === (args.language || 'shell')) || fail(`unknown language; use one of: ${targets.map(t => `${t.key} (${t.clients.map(k => k.key).join(', ')})`).join('; ')}`);
    const client = target.clients.find(k => k.key === (args.client || target.default)) || fail(`unknown client; use one of: ${target.clients.map(k => k.key).join(', ')}`);
    const { exportHarWithRequest } = await import('../common/har');
    const har: any = await exportHarWithRequest(doc, c.activeEnvironmentId || c.environments.find(e => e.parentId === c.id)?._id, false);
    const hide = (list: any[]) => list.map(p => ({ ...p, value: maskValue(p.name, p.value) }));
    const safe = { ...har, url: maskUrl(har.url), headers: hide(har.headers || []), queryString: hide(har.queryString || []), cookies: (har.cookies || []).map((k: any) => ({ ...k, value: HIDDEN })), ...(har.postData ? { postData: { ...har.postData, ...(har.postData.text ? { text: maskBody(har.postData.text) } : {}), ...(har.postData.params ? { params: hide(har.postData.params) } : {}) } } : {}) };
    return read(String(new HTTPSnippet(safe).convert(target.key, client.key)).split(encodeURIComponent(HIDDEN)).join(HIDDEN));
  },

  async view_runs(args, ctx, c) {
    const all = (await models.runnerTestResult.findByParentId(c.id)).sort((a, b) => b.created - a.created);
    if (!args.run) {
      return read(all.slice(0, 30).map(r => `${ctx.aliases.of(r._id)} ${new Date(r.created).toLocaleString('sv-SE')}: ${r.responsesInfo.length} sent, ${r.iterations} iteration(s), ${Math.round(r.duration)} ms`).join('\n') || 'the Runner has not run here yet');
    }
    const run = all.find(r => ctx.aliases.of(r._id) === args.run || r._id === args.run) || fail(`there is no run "${args.run}"`);
    return read(cut(run.iterationResults.map((list, i) => [`iteration ${i + 1}:`, ...list.flatMap(r => [`  ${r.requestName}: ${r.error ? `error: ${maskText(r.error)}` : r.responseCode}`, ...r.results.map(t => `    ${t.status} "${t.testCase}"${t.errorMessage ? `: ${maskText(t.errorMessage)}` : ''}`)])].join('\n')).join('\n'), 40_000));
  },

  // ---------- documento OpenAPI ----------

  async view_spec(args, _ctx, c) {
    const spec = await models.apiSpec.getByParentId(c.id);
    if (!spec?.contents) {
      return read('there is no API document here yet');
    }
    const lines = spec.contents.split('\n');
    const from = Math.max(1, args.from_line || 1);
    const text = cut(lines.slice(from - 1, args.to_line || undefined).join('\n'), 60_000);
    if (!args.check) {
      return read(`${spec.contentType}, ${lines.length} lines\n${maskText(text)}`);
    }
    const { SpectralRunner } = await import('../ui/worker/spectral-run');
    const runner = new SpectralRunner();
    try {
      const { default: path } = await import('path');
      const meta = await models.workspaceMeta.getOrCreateByParentId(c.id);
      const rulesetPath = path.join(process.env['INSOMNIA_DATA_PATH'] || window.app.getPath('userData'), `version-control/git/${meta.gitRepositoryId}/other/.spectral.yaml`);
      const found = await runner.runDiagnostics({ contents: spec.contents, rulesetPath });
      return read(found.slice(0, 200).map(d => `${d.severity === 0 ? 'error' : d.severity === 1 ? 'warning' : 'info'} line ${d.range.start.line + 1}: ${d.message}`).join('\n') || 'no problems found');
    } finally {
      runner.terminate();
    }
  },

  async save_spec(args, ctx, c) {
    const workspace = (await models.workspace.getById(c.id))!;
    if (workspace.scope !== 'design') {
      fail('only documents have an API document; create one with create_collection, kind "document"');
    }
    if (!args.text === !args.file) {
      fail('use "text" or "file"');
    }
    const contents = args.text ?? await (await import('fs')).promises.readFile(absolute(args.file), 'utf8');
    const spec = await models.apiSpec.getOrCreateForParentId(c.id);
    await ctx.journal.update(spec, { contents, contentType: contents.trim().startsWith('{') ? 'json' : 'yaml' });
    return { text: 'saved', label: tr(`Alterou o documento de ${c.name}`, `Changed the document of ${c.name}`), icon: 'file-code' };
  },

  async generate_from_spec(_args, ctx, c) {
    const { generateCollectionFromApiSpecAction } = await import('../ui/routes/actions');
    const workspace = (await models.workspace.getById(c.id))!;
    await ctx.journal.track(workspace, async () => generateCollectionFromApiSpecAction({ request: post(), params: await params(c), context: undefined } as any))
      .catch(err => fail(err.message === 'Error Generating Configuration' ? 'the document has errors; see view_spec with "check"' : err.message));
    return { text: 'created the requests of the document; see view_collection', label: tr(`Gerou as rotas do documento de ${c.name}`, `Generated the requests of the document of ${c.name}`), icon: 'wand-magic-sparkles' };
  },

  // ---------- testes ----------

  async view_tests(args, ctx, c) {
    const out: string[] = [];
    for (const suite of await suites(c)) {
      if (args.suite && pick(await suites(c), ctx, args.suite, 'test suite')._id !== suite._id) {
        continue;
      }
      out.push(`${ctx.aliases.of(suite._id)} "${suite.name}"`);
      for (const test of await testsOf(suite)) {
        out.push(`  ${ctx.aliases.of(test._id)} "${test.name}", request ${test.requestId ? ctx.aliases.of(test.requestId) : 'none'}${args.suite ? `\n${cut(maskText(test.code), 4000)}` : ''}`);
      }
    }
    return read(out.join('\n') || 'there are no tests yet');
  },

  async save_test_suite(args, ctx, c) {
    const doc = args.id ? pick(await suites(c), ctx, args.id, 'test suite') : null;
    const saved = doc ? await ctx.journal.update(doc, { name: args.name }) : await ctx.journal.create<UnitTestSuite>(models.unitTestSuite.type, { parentId: c.id, name: args.name });
    return { text: `saved ${ctx.aliases.of(saved._id)}`, label: tr(`Salvou os testes ${args.name}`, `Saved the tests ${args.name}`), icon: 'flask' };
  },

  async save_test(args, ctx, c) {
    const all = (await Promise.all((await suites(c)).map(testsOf))).flat();
    const doc = args.id ? pick(all, ctx, args.id, 'test') : null;
    const request = args.request && item(c, ctx, args.request);
    if (request && isFolder(request)) {
      fail('"request" is a folder');
    }
    const patch: Partial<UnitTest> = { ...(args.name === undefined ? {} : { name: args.name }), ...(args.code === undefined ? {} : { code: args.code }), ...(request ? { requestId: request._id } : {}) };
    if (!doc && (!args.suite || !args.name || !args.code)) {
      fail('a new test needs "suite", "name" and "code"');
    }
    const suite = args.suite && pick(await suites(c), ctx, args.suite, 'test suite');
    if (args.code !== undefined) {
      await ensure(ctx.app, tr(`Salvar o teste ${args.name || doc!.name}? Ele envia requisições quando roda.`, `Save the test ${args.name || doc!.name}? It sends requests when it runs.`), [args.code], tr('Salvar', 'Save'));
    }
    const saved = doc ? await ctx.journal.update(doc, { ...patch, ...(suite ? { parentId: suite._id } : {}) }) : await ctx.journal.create<UnitTest>(models.unitTest.type, { ...patch, parentId: suite._id, metaSortKey: Date.now() });
    return { text: `saved ${ctx.aliases.of(saved._id)}`, label: tr(`Salvou o teste ${saved.name}`, `Saved the test ${saved.name}`), icon: 'flask' };
  },

  async delete_tests(args, ctx, c) {
    const all = await suites(c);
    const docs: (UnitTest | UnitTestSuite)[] = [...all, ...(await Promise.all(all.map(testsOf))).flat()];
    const chosen = args.ids.map((id: string) => docs.find(d => d._id === ctx.aliases.id(id)) || fail(`there is no test or suite "${id}"`));
    await ensure(ctx.app, tr(`Excluir ${plural(chosen.length, 'item', 'itens')} dos testes?`, `Delete ${plural(chosen.length, 'item', 'items')} of the tests?`), chosen.map((d: any) => d.name), tr('Excluir', 'Delete'));
    for (const { _id, type } of chosen) {
      const doc = await db.get<any>(type, _id);
      if (doc) {
        await ctx.journal.remove(doc);
      }
    }
    return { text: 'deleted', label: tr('Excluiu testes', 'Deleted tests'), icon: 'trash' };
  },

  async run_tests(args, ctx, c) {
    const suite = pick(await suites(c), ctx, args.suite, 'test suite');
    const list = await testsOf(suite);
    const test = args.test && pick(list, ctx, args.test, 'test');
    const chosen = test ? [test] : list;
    if (!chosen.length) {
      fail('the suite has no tests');
    }
    await ensure(ctx.app, tr(`Rodar ${plural(chosen.length, 'teste', 'testes')}? Eles enviam requisições, e o resultado vai para o Claude.`, `Run ${plural(chosen.length, 'test', 'tests')}? They send requests, and the result goes to Claude.`), chosen.map(t => { const r = t.requestId && c.items.get(t.requestId); return `${t.name}${r && !isFolder(r) ? ` — ${maskUrl(r.url)}` : ''}`; }), tr('Rodar', 'Run'));
    const { runAllTestsAction, runTestAction } = await import('../ui/routes/actions');
    const result: any = await (test ? runTestAction : runAllTestsAction)({ request: post(), params: await params(c, { testSuiteId: suite._id, testId: test?._id }), context: undefined } as any);
    const id = result.headers.get('Location').split('/').pop();
    const { results } = (await db.get<any>(models.unitTestResult.type, id))!;
    return {
      text: [`${results.stats.passes} passed, ${results.stats.failures} failed`, ...results.tests.map((t: any) => `${Object.keys(t.err || {}).length ? '✗' : '✓'} ${t.title}${t.err?.message ? `: ${maskText(t.err.message)}` : ''}`)].join('\n'),
      label: tr(`Rodou os testes ${suite.name}: ${results.stats.failures} com falha`, `Ran the tests ${suite.name}: ${results.stats.failures} failed`), icon: 'flask',
    };
  },

  // ---------- mocks ----------

  async view_mock_server(args, ctx, c) {
    const server = await mock(c);
    const routes = await models.mockRoute.findByParentId(server._id);
    if (!args.route) {
      return read([`server: ${mockOrigin(server)}`, ...routes.map(r => `${ctx.aliases.of(r._id)} ${r.method} ${r.name} → ${r.statusCode}, ${getMockServiceBinURL(server, r.name)}`)].join('\n'));
    }
    const route = pick(routes, ctx, args.route, 'route');
    const out = [`${route.method} ${route.name} → ${route.statusCode} ${route.statusText}`, getMockServiceBinURL(server, route.name), ...route.headers.map(h => `${h.name}: ${maskValue(h.name, h.value)}`), `body (${route.mimeType}):`, cut(maskBody(route.body), 12_000)];
    if (args.log) {
      const { insomniaFetch } = await import('../ui/insomniaFetch');
      const { id } = await models.userSession.getOrCreate();
      const result: any = await insomniaFetch({ origin: mockOrigin(server), path: `/bin/log/${route.parentId}${route.name}`, method: 'GET', headers: { 'insomnia-mock-method': route.method }, sessionId: id } as any);
      out.push('requests received:', ...(result?.log?.entries || []).slice(-30).map((e: any) => `  ${e.startedDateTime} ${e.request.method} ${maskUrl(e.request.url)}${e.request.postData?.text ? ` ${cut(maskBody(e.request.postData.text), 1000)}` : ''}`));
    }
    return read(out.join('\n'));
  },

  async save_mock_route(args, ctx, c) {
    const server = await mock(c);
    const routes = await models.mockRoute.findByParentId(server._id);
    const doc = args.id ? pick(routes, ctx, args.id, 'route') : null;
    const patch: Partial<MockRoute> = {};
    for (const [field, key] of [['path', 'name'], ['method', 'method'], ['status', 'statusCode'], ['status_text', 'statusText'], ['type', 'mimeType'], ['body', 'body']] as const) {
      if (args[field] !== undefined) {
        (patch as any)[key] = field === 'method' ? args[field].toUpperCase() : args[field];
      }
    }
    if (args.headers) {
      patch.headers = merge(doc?.headers || [], args.headers, false) as any;
    }
    const next = { ...models.mockRoute.init(), ...doc, ...patch };
    if (!next.name.startsWith('/')) {
      fail('"path" must start with /');
    }
    if (routes.some(r => r._id !== doc?._id && r.name === next.name && r.method === next.method)) {
      fail(`there is already a route ${next.method} ${next.name}`);
    }
    const saved = doc ? await ctx.journal.update(doc, patch) : await ctx.journal.create<MockRoute>(models.mockRoute.type, { ...patch, parentId: server._id });
    await publish(c, saved);
    return { text: `saved ${ctx.aliases.of(saved._id)}: ${saved.method} ${getMockServiceBinURL(server, saved.name)}`, label: tr(`Salvou a rota de mock ${saved.name}`, `Saved the mock route ${saved.name}`), icon: 'server' };
  },

  async delete_mock_routes(args, ctx, c) {
    const routes = await models.mockRoute.findByParentId((await mock(c))._id);
    const chosen = args.routes.map((r: string) => pick(routes, ctx, r, 'route'));
    await ensure(ctx.app, tr(`Excluir ${plural(chosen.length, 'rota', 'rotas')} de ${c.name}?`, `Delete ${plural(chosen.length, 'route', 'routes')} of ${c.name}?`), chosen.map((r: MockRoute) => `${r.method} ${r.name}`), tr('Excluir', 'Delete'));
    for (const route of chosen) {
      await ctx.journal.remove(route);
    }
    return { text: 'deleted', label: tr(`Excluiu rotas de ${c.name}`, `Deleted routes of ${c.name}`), icon: 'trash' };
  },

  async set_mock_server(args, ctx, c) {
    const server = await mock(c);
    if (args.url) {
      await ensure(ctx.app, tr(`Trocar o servidor de mocks de ${c.name}?`, `Change the mock server of ${c.name}?`), [args.url], tr('Trocar', 'Change'));
    }
    await ctx.journal.update(server, { useInsomniaCloud: !args.url, ...(args.url ? { url: args.url } : {}) });
    return { text: 'saved', label: tr(`Trocou o servidor de mocks de ${c.name}`, `Changed the mock server of ${c.name}`), icon: 'server' };
  },

  // ---------- cookies e certificados ----------

  async view_cookies(args, _ctx, c) {
    const jar = await models.cookieJar.getOrCreateForParentId(c.id);
    const list = jar.cookies.filter(k => !args.domain || k.domain?.includes(args.domain));
    return read(list.map(k => `${k.id} ${k.domain}${k.path} ${k.key}=${HIDDEN}${k.secure ? ' secure' : ''}${k.httpOnly ? ' http-only' : ''}${k.expires ? `, until ${k.expires}` : ''}`).join('\n') || 'there are no cookies');
  },

  async edit_cookies(args, ctx, c) {
    const jar = await models.cookieJar.getOrCreateForParentId(c.id);
    let cookies = args.clear ? [] : [...jar.cookies];
    for (const id of args.remove || []) {
      if (!cookies.some(k => k.id === id)) {
        fail(`there is no cookie "${id}"`);
      }
      cookies = cookies.filter(k => k.id !== id);
    }
    for (const k of args.set || []) {
      const expires = k.expires ? new Date(k.expires) : null;
      if (expires && !isValid(expires)) {
        fail(`"${k.expires}" is not a date`);
      }
      const at = cookies.findIndex(x => x.key === k.name && x.domain === k.domain && x.path === (k.path || '/'));
      const cookie: any = { ...(at >= 0 ? cookies[at] : { id: generateId('cookie') }), key: k.name, value: k.value, domain: k.domain, path: k.path || '/', secure: !!k.secure, httpOnly: !!k.http_only, expires };
      if (at >= 0) {
        cookies[at] = cookie;
      } else {
        cookies.push(cookie);
      }
    }
    await ctx.journal.update(jar, { cookies });
    return { text: `${cookies.length} cookie(s) now`, label: tr(`Alterou os cookies de ${c.name}`, `Changed the cookies of ${c.name}`), icon: 'cookie-bite' };
  },

  async view_certificates(_args, ctx, c) {
    const ca = await models.caCertificate.findByParentId(c.id);
    const list = await models.clientCertificate.findByParentId(c.id);
    return read([
      `CA certificate: ${ca ? `${ca.path}${ca.disabled ? ' (off)' : ''}` : 'none'}`,
      ...list.map(k => `${ctx.aliases.of(k._id)} ${k.host}: ${k.pfx || [k.cert, k.key].filter(Boolean).join(', ')}${k.passphrase ? ', with a passphrase' : ''}${k.disabled ? ' (off)' : ''}`),
    ].join('\n'));
  },

  async set_ca_certificate(args, ctx, c) {
    const doc = await models.caCertificate.findByParentId(c.id);
    if (args.file === null) {
      if (doc) {
        await ctx.journal.remove(doc);
      }
      return { text: 'removed', label: tr(`Tirou o certificado CA de ${c.name}`, `Removed the CA certificate of ${c.name}`), icon: 'certificate' };
    }
    const patch = { ...(args.file ? { path: absolute(args.file) } : {}), ...(args.enabled === undefined ? {} : { disabled: !args.enabled }) };
    if (!doc && !args.file) {
      fail('missing "file"');
    }
    await ensure(ctx.app, tr(`Confiar neste certificado CA em ${c.name}?`, `Trust this CA certificate in ${c.name}?`), [args.file || doc!.path!, ...(args.enabled === false ? [tr('Fica desligado.', 'It stays off.')] : [])], tr('Salvar', 'Save'));
    await (doc ? ctx.journal.update(doc, patch) : ctx.journal.create<any>(models.caCertificate.type, { ...patch, parentId: c.id }));
    return { text: 'saved', label: tr(`Certificado CA de ${c.name}`, `CA certificate of ${c.name}`), icon: 'certificate' };
  },

  async save_client_certificate(args, ctx, c) {
    const list = await models.clientCertificate.findByParentId(c.id);
    const doc = args.id ? list.find(k => k._id === ctx.aliases.id(args.id)) || fail(`there is no certificate "${args.id}"`) : null;
    if (!doc && (!args.host || (!args.pfx && !(args.cert && args.key)))) {
      fail('a new certificate needs "host", and "pfx" or "cert" with "key"');
    }
    const patch: Record<string, any> = { ...(args.host ? { host: args.host } : {}), ...(args.enabled === undefined ? {} : { disabled: !args.enabled }) };
    for (const key of ['cert', 'key', 'pfx']) {
      if (args[key]) {
        patch[key] = absolute(args[key]);
      }
    }
    if (args.pfx) {
      Object.assign(patch, { cert: null, key: null });
    } else if (args.cert) {
      patch.pfx = null;
    }
    const typed = await ask(ctx.app, tr(`Usar este certificado em ${c.name}?`, `Use this certificate in ${c.name}?`), [`${args.host || doc!.host}: ${[patch.pfx, patch.cert, patch.key].filter(Boolean).join(', ') || tr('mesmos arquivos', 'same files')}`], tr('Salvar', 'Save'), args.ask_passphrase ? [{ key: 'passphrase', label: tr('Senha do certificado', 'Certificate passphrase'), secret: true, optional: true }] : []);
    if (args.ask_passphrase) {
      patch.passphrase = typed.passphrase || null;
    }
    const saved = doc ? await ctx.journal.update<any>(doc, patch) : await ctx.journal.create<any>(models.clientCertificate.type, { ...patch, parentId: c.id });
    return { text: `saved ${ctx.aliases.of(saved._id)}`, label: tr(`Certificado de ${saved.host}`, `Certificate of ${saved.host}`), icon: 'certificate' };
  },

  async delete_client_certificates(args, ctx, c) {
    const list = await models.clientCertificate.findByParentId(c.id);
    const chosen = args.ids.map((id: string) => list.find(k => k._id === ctx.aliases.id(id)) || fail(`there is no certificate "${id}"`));
    await ensure(ctx.app, tr(`Excluir estes certificados de ${c.name}?`, `Delete these certificates of ${c.name}?`), [...chosen.map((k: any) => k.host), tr('Os arquivos continuam no computador.', 'The files stay in the computer.')], tr('Excluir', 'Delete'));
    for (const doc of chosen) {
      await ctx.journal.remove(doc);
    }
    return { text: 'deleted', label: tr('Excluiu certificados', 'Deleted certificates'), icon: 'trash' };
  },

  async activate_global_environment(args, ctx, c) {
    const meta = await models.workspaceMeta.getOrCreateByParentId(c.id);
    if (args.global_collection === null) {
      await models.workspaceMeta.update(meta, { activeGlobalEnvironmentId: null });
      return { text: 'no global environment now', label: tr(`Tirou o ambiente global de ${c.name}`, `Removed the global environment of ${c.name}`), icon: 'code' };
    }
    const workspace = await findWorkspace(args.global_collection, ctx.aliases, 'environment');
    const base = await models.environment.getOrCreateForParentId(workspace._id);
    const all = [base, ...await models.environment.findByParentId(base._id)];
    const found = args.environment ? environment({ ...c, id: workspace._id, environments: all }, ctx, args.environment) : base;
    await models.workspaceMeta.update(meta, { activeGlobalEnvironmentId: found._id });
    return { text: `global environment: "${found.name}"`, label: tr(`Usou o ambiente global ${found.name} em ${c.name}`, `Used the global environment ${found.name} in ${c.name}`), icon: 'code' };
  },
};

export const extraAppTools: Record<string, AppTool> = {
  async open_screen(args, { app, aliases }) {
    if (args.screen === 'project') {
      const project = await findProject(args.project, aliases);
      app.go(`/organization/${project.parentId}/project/${project._id}`);
      return read('opened');
    }
    const workspace = await findWorkspace(args.collection ?? fail('missing "collection"'), aliases);
    const needs: Record<string, string[]> = { requests: ['collection', 'design'], runner: ['collection', 'design'], document: ['design'], tests: ['collection', 'design'], mock_server: ['mock-server'], environments: ['environment'] };
    if (!needs[args.screen].includes(workspace.scope)) {
      fail(`"${workspace.name}" doesn't have this screen`);
    }
    const project = (await models.project.getById(workspace.parentId))!;
    const last: Record<string, string> = { requests: 'debug', runner: 'debug/runner?folder=', document: 'spec', tests: 'test', mock_server: 'mock-server', environments: 'environment' };
    app.go(`/organization/${project.parentId}/project/${project._id}/workspace/${workspace._id}/${last[args.screen]}`);
    return read('opened');
  },

  async view_settings() {
    const s = await models.settings.getOrCreate();
    const { getThemes } = await import('../plugins');
    const values = Object.entries(SETTINGS).map(([name, key]) => `${name}: ${typeof s[key] === 'string' ? maskUrl(s[key] as string) : JSON.stringify(s[key])}`);
    const keys = Object.entries(s.hotKeyRegistry).map(([id, k]) => `  ${id} (${keyboardShortcutDescriptions[id as keyof typeof keyboardShortcutDescriptions]}): ${(mac() ? k.macKeys : k.winLinuxKeys).map(shown).join(', ') || 'none'}`);
    return read([...values, `themes: ${(await getThemes()).map(t => t.theme.name).join(', ')}`, 'shortcuts:', ...keys].join('\n'));
  },

  async edit_settings(args, { app, journal }) {
    const before = await models.settings.getOrCreate();
    const { shortcuts, ...rest } = args;
    const patch: Record<string, any> = Object.fromEntries(Object.entries(rest).map(([name, value]) => [SETTINGS[name], value]));
    if (args.theme || args.light_theme || args.dark_theme) {
      const { getThemes } = await import('../plugins');
      const names = (await getThemes()).map(t => t.theme.name);
      const bad = [args.theme, args.light_theme, args.dark_theme].find(t => t && !names.includes(t));
      if (bad) {
        fail(`there is no theme "${bad}". There is: ${names.join(', ')}`);
      }
    }
    if (shortcuts) {
      const registry = structuredClone(before.hotKeyRegistry) as any;
      const original = newDefaultRegistry() as any;
      for (const [id, keys] of Object.entries(shortcuts as Record<string, string[] | null>)) {
        if (!registry[id]) {
          fail(`there is no shortcut "${id}"; see view_settings`);
        }
        registry[id] = keys === null ? original[id] : { ...registry[id], [mac() ? 'macKeys' : 'winLinuxKeys']: keys.map(shortcut) };
      }
      patch.hotKeyRegistry = registry;
    }
    if (!Object.keys(patch).length) {
      fail('nothing to change');
    }
    const risky = [...SENSITIVE.filter(k => args[k] !== undefined && args[k] !== before[SETTINGS[k]]), ...['validate_ssl', 'validate_auth_ssl'].filter(k => args[k] === false && before[SETTINGS[k]])];
    if (risky.length) {
      await ensure(app, tr('Mudar estas preferências? Elas valem para todos os envios.', 'Change these preferences? They apply to everything that is sent.'), risky.map(k => `${k}: ${maskUrl(String(args[k]))}`), tr('Mudar', 'Change'));
    }
    const after = await journal.update(before, patch as Partial<Settings>);
    const { applyColorScheme } = await import('../plugins/misc');
    await applyColorScheme(after);
    return { text: 'saved', label: tr('Mudou as preferências', 'Changed the preferences'), icon: 'gear' };
  },

  async list_plugins() {
    const { getPlugins } = await import('../plugins');
    return read((await getPlugins()).filter(p => p.directory).map(p => `${p.name} ${p.version}${p.config.disabled ? ' (off)' : ''}${p.description ? ` — ${p.description}` : ''}\n  ${p.directory}`).join('\n') || 'there are no plugins');
  },

  async install_plugin({ name }, { app }) {
    if (!/^(@[\w.-]+\/)?insomnia-plugin-[\w.-]+(@[\w.-]+)?$/.test(name)) {
      fail('the name must start with insomnia-plugin-');
    }
    await ensure(app, tr('Instalar este plugin? Ele roda dentro do Cometa e vê tudo o que você envia.', 'Install this plugin? It runs inside Cometa and sees everything you send.'), [tr(`${name}, baixado do npm`, `${name}, downloaded from npm`)], tr('Instalar', 'Install'));
    await window.main.installPlugin(name);
    await (await import('../plugins')).reloadPlugins();
    return { text: 'installed', label: tr(`Instalou o plugin ${name}`, `Installed the plugin ${name}`), icon: 'plug' };
  },

  async create_plugin({ name, code }, { app }) {
    if (!/^insomnia-plugin-[\w.-]+$/.test(name)) {
      fail('the name must start with insomnia-plugin-');
    }
    await ensure(app, tr(`Criar o plugin ${name}? Ele roda dentro do Cometa e vê tudo o que você envia.`, `Create the plugin ${name}? It runs inside Cometa and sees everything you send.`), [code], tr('Criar', 'Create'));
    await (await import('../plugins/create')).createPlugin(name, '0.0.1', code);
    await (await import('../plugins')).reloadPlugins();
    return { text: 'created', label: tr(`Criou o plugin ${name}`, `Created the plugin ${name}`), icon: 'plug' };
  },

  async set_plugin({ name, enabled }, { app, journal }) {
    const { getPlugins, reloadPlugins } = await import('../plugins');
    const plugin = (await getPlugins()).find(p => p.name === name) || fail(`there is no plugin "${name}"`);
    if (enabled && plugin.config.disabled) {
      await ensure(app, tr('Ligar este plugin? Ele roda dentro do Cometa e vê tudo o que você envia.', 'Turn on this plugin? It runs inside Cometa and sees everything you send.'), [plugin.directory], tr('Ligar', 'Turn on'));
    }
    const settings = await models.settings.getOrCreate();
    await journal.update(settings, { pluginConfig: { ...settings.pluginConfig, [name]: { ...plugin.config, disabled: !enabled } } });
    await reloadPlugins();
    return { text: enabled ? 'on' : 'off', label: enabled ? tr(`Ligou o plugin ${name}`, `Turned on the plugin ${name}`) : tr(`Desligou o plugin ${name}`, `Turned off the plugin ${name}`), icon: 'plug' };
  },

  async reload_plugins() {
    await (await import('../plugins')).reloadPlugins();
    return read('reloaded');
  },
};
