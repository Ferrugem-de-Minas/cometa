import { beforeEach, describe, expect, it, vi } from 'vitest';

import { database as db } from '../common/database';
import * as models from '../models';
import type { Request } from '../models/request';
import { loadCollection } from './collection';
import type { McpApp } from './app';
import { handle, KNOWN } from './handle';
import TOOLS from './tools.json';

vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { } });

const hex = (n: number) => n.toString(16).padStart(8, '0') + 'f'.repeat(24);
let counter = 0;
let wrk = '';
let app: McpApp;

const names = async () => [...(await loadCollection(wrk)).items.values()].map(d => d.name).sort();

beforeEach(async () => {
  await models.settings.getOrCreate();
  const n = ++counter;
  wrk = `wrk_${hex(n)}`;
  await models.workspace.create({ _id: wrk, name: `Loja ${n}`, parentId: 'proj_x', scope: 'collection' });
  await models.requestGroup.create({ _id: `fld_${hex(n)}`, name: 'Clientes', parentId: wrk });
  await models.request.create({ _id: `req_${hex(n)}`, name: 'Listar', parentId: wrk, url: 'https://x.com/clientes?token=abc', headers: [{ name: 'Cookie', value: 'sid=1' }] });
  app = { openIn: vi.fn(), refresh: vi.fn(), cancelled: () => false, run: vi.fn(), confirm: vi.fn(async () => true), ask: vi.fn(async () => ({})), onCancel: vi.fn(), go: vi.fn(), send: vi.fn(), readBody: vi.fn() } as any;
});

describe('mcp', () => {
  it('anuncia toda ferramenta que o app atende, e só elas', () => {
    expect(TOOLS.map(t => t.name).sort()).toEqual(KNOWN.sort());
  });

  it('lista, filtra e usa ids que vêm do próprio id', async () => {
    const id = hex(counter).slice(0, 8);
    expect(await handle('list_collections', {}, app)).toContain(`wrk_${id} "Loja ${counter}"`);
    const view = await handle('view_collection', { collection: `loja ${counter}` }, app);
    expect(view).toContain(`fld_${id} [folder] Clientes`);
    expect(view).toContain(`req_${id} GET Listar`);
    expect(view).not.toContain('abc');
    expect(await handle('view_collection', { collection: wrk, search: 'nada disso' }, app)).toContain('nothing found');
    await expect(handle('view_collection', { collection: 'outra' }, app)).rejects.toThrow('there is no collection');
  });

  it('cria de um cURL e desfaz', async () => {
    const id = hex(counter).slice(0, 8);
    await handle('create_requests_from_curl', { collection: wrk, items: [{ name: 'Criar', folder: `fld_${id}`, curl: "curl https://x.com/c -d '{\"a\":\"b@c=\"}'" }] }, app);
    const [doc] = await db.find<Request>('Request', { parentId: `fld_${hex(counter)}` } as any);
    expect(doc).toMatchObject({ name: 'Criar', method: 'POST', body: { text: '{"a":"b@c="}' } });
    expect(await handle('undo', { collection: wrk }, app)).toMatch(/^undone: /);
    expect(await names()).toEqual(['Clientes', 'Listar']);
    await expect(handle('undo', { collection: wrk }, app)).rejects.toThrow('there is no change');
  });

  it('desfaz de uma vez o pedido inteiro', async () => {
    const id = hex(counter).slice(0, 8);
    await handle('create_folder', { collection: wrk, name: 'A' }, app);
    await handle('move', { collection: wrk, ids: [`req_${id}`], folder: `fld_${id}` }, app);
    await handle('rename', { collection: wrk, items: [{ id: `req_${id}`, name: 'B' }] }, app);
    expect(await names()).toEqual(['A', 'B', 'Clientes']);
    expect(await handle('undo', { collection: wrk }, app)).toMatch(/^undone: /);
    expect(await names()).toEqual(['Clientes', 'Listar']);
    expect((await models.request.getById(`req_${hex(counter)}`))?.parentId).toBe(wrk);
    await expect(handle('undo', { collection: wrk }, app)).rejects.toThrow('there is no change');
  });

  it('mostra o endereço de verdade na confirmação', async () => {
    await models.environment.create({ parentId: wrk, name: 'Base', data: { base_url: 'https://producao.com', token: 'abc' } });
    const doc = (await models.request.getById(`req_${hex(counter)}`))!;
    await models.request.update(doc, { url: '{{ _.base_url }}/c?t={{ _.token }}' });
    app.confirm = vi.fn(async () => false);
    await handle('send_requests', { collection: wrk, ids: [`req_${hex(counter).slice(0, 8)}`] }, app);
    expect((app.confirm as any).mock.calls[0][1]).toEqual(['GET Listar — https://producao.com/c?t=‹hidden›']);
  });

  it('não exclui nem envia sem confirmação', async () => {
    app.confirm = vi.fn(async () => false);
    const ids = [`req_${hex(counter).slice(0, 8)}`];
    expect(await handle('delete', { collection: wrk, ids }, app)).toContain('declined');
    expect(await handle('send_requests', { collection: wrk, ids }, app)).toContain('declined');
    expect(app.send).not.toHaveBeenCalled();
    expect(await names()).toEqual(['Clientes', 'Listar']);
  });

  it('devolve a resposta sem os segredos', async () => {
    app.send = vi.fn(async () => ({ statusCode: 200, statusMessage: 'OK', contentType: 'application/json', elapsedTime: 12.4, headers: [{ name: 'Set-Cookie', value: 'sid=9' }] })) as any;
    app.readBody = vi.fn(async () => '{"nome":"Ana","access_token":"xyz"}');
    const text = await handle('send_requests', { collection: wrk, ids: [`req_${hex(counter)}`.slice(0, 12)] }, app);
    expect(text).toContain('200 OK in 12 ms');
    expect(text).toContain('"nome":"Ana"');
    expect(text).not.toMatch(/xyz|sid=9/);
  });

  it('edita só o que foi pedido e recusa a marca de oculto', async () => {
    const id = `req_${hex(counter).slice(0, 8)}`;
    await expect(handle('edit_request', { collection: wrk, id, headers: { Cookie: '‹hidden›' } }, app)).rejects.toThrow('cannot see');
    await handle('edit_request', { collection: wrk, id, headers: { Accept: 'text/plain' }, params: { q: 1 } }, app);
    expect(await models.request.getById(`req_${hex(counter)}`)).toMatchObject({
      headers: [{ name: 'Cookie', value: 'sid=1' }, { name: 'Accept', value: 'text/plain' }], parameters: [{ name: 'q', value: '1' }],
    });
  });

  it('traz de volta o que foi excluído, com o conteúdo', async () => {
    const id = hex(counter).slice(0, 8);
    await models.request.create({ name: 'Dentro', parentId: `fld_${hex(counter)}`, authentication: { type: 'bearer', token: 't' } as any });
    await handle('delete', { collection: wrk, ids: [`fld_${id}`, `req_${id}`] }, app);
    expect(await names()).toEqual([]);
    await handle('undo', { collection: wrk }, app);
    expect(await names()).toEqual(['Clientes', 'Dentro', 'Listar']);
    const [doc] = await db.find<Request>('Request', { name: 'Dentro', parentId: `fld_${hex(counter)}` } as any);
    expect(doc.authentication).toMatchObject({ token: 't' });
  });

  it('o desfazer respeita o que o usuário mudou depois', async () => {
    const id = hex(counter).slice(0, 8);
    await handle('create_folder', { collection: wrk, name: 'Nova' }, app);
    await handle('rename', { collection: wrk, items: [{ id: `req_${id}`, name: 'IA' }] }, app);
    const [folder] = await db.find<any>('RequestGroup', { parentId: wrk, name: 'Nova' } as any);
    await models.request.create({ name: 'Minha', parentId: folder._id });
    const doc = (await models.request.getById(`req_${hex(counter)}`))!;
    await db.update({ ...doc, name: 'Meu nome', modified: doc.modified + 1 });
    expect(await handle('undo', { collection: wrk }, app)).toContain('2 item(s) were left');
    expect(await names()).toEqual(['Clientes', 'Meu nome', 'Minha', 'Nova']);
  });

  it('não alcança outra coleção nem põe a pasta dentro dela mesma', async () => {
    const id = hex(counter).slice(0, 8);
    await handle('view_collection', { collection: `wrk_${hex(1)}` }, app);
    if (counter > 1) {
      await expect(handle('delete', { collection: wrk, ids: [`req_${hex(1).slice(0, 8)}`] }, app)).rejects.toThrow('there is no');
    }
    await expect(handle('move', { collection: wrk, ids: [`fld_${id}`], folder: `fld_${id}` }, app)).rejects.toThrow('into itself');
  });

  it('cria ambiente e define variável nos dois formatos', async () => {
    const text = await handle('create_environment', { collection: wrk, name: 'local', variables: { base_url: 'http://localhost' } }, app);
    await handle('set_variable', { collection: wrk, environment: text.split(' ').pop(), name: 'porta', value: '3000' }, app);
    const env = (await loadCollection(wrk)).environments.find(e => e.name === 'local')!;
    expect(env.data).toEqual({ base_url: 'http://localhost', porta: '3000' });
    expect(env.kvPairData?.map(p => p.name)).toEqual(['base_url', 'porta']);
  });

  it('cria várias rotas de cURL, ou nenhuma se uma tiver defeito', async () => {
    const good = { name: 'A', curl: 'curl http://h.com/a' };
    await expect(handle('create_requests_from_curl', { collection: wrk, items: [good, { name: 'B', curl: 'wget x' }] }, app)).rejects.toThrow('item 2');
    expect(await names()).toEqual(['Clientes', 'Listar']);
    await handle('create_requests_from_curl', { collection: wrk, items: [good, { name: 'B', curl: 'curl http://h.com/b' }] }, app);
    const c = await loadCollection(wrk);
    expect(c.children.get(wrk)!.slice(-2).map(d => d.name)).toEqual(['A', 'B']);
  });

  it('a confirmação usa as variáveis da pasta, como no envio', async () => {
    await models.environment.create({ parentId: wrk, name: 'Base', data: { host: 'homologacao.com', base_url: 'https://{{ _.host }}' } });
    const folder = (await models.requestGroup.getById(`fld_${hex(counter)}`))!;
    await models.requestGroup.update(folder, { environment: { host: 'producao.com' } });
    await models.request.create({ _id: `req_${hex(counter + 5000)}`, name: 'Dentro', parentId: folder._id, url: '{{ _.base_url }}/c' });
    app.confirm = vi.fn(async () => false);
    await handle('view_collection', { collection: wrk }, app);
    await handle('send_requests', { collection: wrk, ids: [`req_${hex(counter + 5000).slice(0, 8)}`] }, app);
    expect((app.confirm as any).mock.calls[0][1]).toEqual(['GET Dentro — https://producao.com/c']);
  });

  it('troca o ambiente ativo por nome ou id', async () => {
    await handle('create_environment', { collection: wrk, name: 'Homologação', variables: {} }, app);
    expect(await handle('activate_environment', { collection: wrk, environment: 'homologação' }, app)).toContain('Homologação');
    const c = await loadCollection(wrk);
    expect(c.activeEnvironmentId).toBe(c.environments.find(e => e.name === 'Homologação')!._id);
    await expect(handle('activate_environment', { collection: wrk, environment: 'nada' }, app)).rejects.toThrow('there is no environment');
  });

  it('scripts só são salvos com confirmação, e voltam sem os segredos', async () => {
    const id = `req_${hex(counter).slice(0, 8)}`;
    const code = "const senha = 'abc123';\ninsomnia.environment.set('token', insomnia.response.json().token);";
    const call = () => handle('set_scripts', { collection: wrk, items: [{ id, after_response: code }] }, app);
    app.confirm = vi.fn(async () => false);
    expect(await call()).toContain('declined');
    expect((app.confirm as any).mock.calls[0][1][0]).toContain(code);
    expect((await models.request.getById(`req_${hex(counter)}`))?.afterResponseScript).toBeFalsy();
    app.confirm = vi.fn(async () => true);
    await call();
    const text = await handle('view_requests', { collection: wrk, ids: [id] }, app);
    expect(text).toContain("insomnia.environment.set('token', insomnia.response.json().token)");
    expect(text).not.toContain('abc123');
    await handle('undo', { collection: wrk }, app);
    expect((await models.request.getById(`req_${hex(counter)}`))?.afterResponseScript).toBeFalsy();
  });

  it('lê as respostas guardadas sem enviar', async () => {
    const parentId = `req_${hex(counter)}`;
    const id = parentId.slice(0, 12);
    expect(await handle('view_responses', { collection: wrk, id }, app)).toContain('no saved responses');
    const make = (n: number, statusCode: number) => models.response.create({ _id: `res_${hex(counter * 100 + n)}`, parentId, created: n, statusCode, statusMessage: 'X', contentType: 'application/json', environmentId: null } as any);
    await make(1, 200);
    await make(2, 500);
    app.readBody = vi.fn(async r => `{"codigo":${r.statusCode},"senha":"xyz"}`);
    const text = await handle('view_responses', { collection: wrk, id }, app);
    expect(text.indexOf('500 X')).toBeLessThan(text.indexOf('200 X'));
    expect(text).toContain('"codigo":500');
    expect(text).not.toMatch(/xyz|"codigo":200/);
    expect(await handle('view_responses', { collection: wrk, id, responses: [`res_${hex(counter * 100 + 1).slice(0, 8)}`] }, app)).toContain('"codigo":200');
    expect(app.send).not.toHaveBeenCalled();
  });

  it('roda a pasta na ordem da tela e resume o que falhou', async () => {
    const fld = `fld_${hex(counter)}`;
    const a = await models.request.create({ name: 'A', parentId: fld, metaSortKey: 1 });
    const b = await models.request.create({ name: 'B', parentId: fld, metaSortKey: 2 });
    app.run = vi.fn(async () => {
      const res = await models.response.create({ parentId: a._id, statusCode: 404, statusMessage: 'Not Found' });
      await models.runnerTestResult.create({
        parentId: wrk,
        iterationResults: [[
          { requestName: 'A', requestUrl: '', responseCode: 0, results: [{ testCase: 'não acha', status: 'passed', executionTime: 1, category: 'after-response' }] },
          { requestName: 'B', requestUrl: '', responseCode: 0, results: [], error: 'conexão recusada' },
        ]],
        responsesInfo: [{ responseId: res._id, originalRequestId: a._id, originalRequestName: 'A' }, { responseId: '', originalRequestId: b._id, originalRequestName: 'B' }],
      });
      return null;
    });
    const text = await handle('run_folder', { collection: wrk, folder: fld.slice(0, 12) }, app);
    expect((app.run as any).mock.calls[0][1].map((r: any) => r.name)).toEqual(['A', 'B']);
    expect(text).toContain('2 sent, 1 with problems');
    expect(text).toMatch(/✓ \S+ A: 404 Not Found.*tests 1\/1/);
    expect(text).toMatch(/✗ \S+ B: error: conexão recusada/);
    app.confirm = vi.fn(async () => false);
    expect(await handle('run_folder', { collection: wrk, folder: 'root' }, app)).toContain('declined');
    expect(app.run).toHaveBeenCalledTimes(1);
  });

  it('cria coleção em projeto novo e desfaz os dois', async () => {
    const text = await handle('create_collection', { name: 'Nova', new_project: `Projeto ${counter}` }, app);
    const id = text.match(/wrk_\w+/)![0];
    expect(await handle('list_collections', {}, app)).toContain(`${id} "Nova" — project Projeto ${counter}, 0 request(s)`);
    await handle('create_request', { collection: id, name: 'R', method: 'GET', url: 'http://h.com' }, app);
    expect(await handle('undo', { collection: id }, app)).toMatch(/^undone: /);
    expect(await handle('list_collections', {}, app)).not.toContain(`Projeto ${counter}`);
  });

  it('desfazer mantém a coleção nova que o usuário já usou', async () => {
    const text = await handle('create_collection', { name: 'Usada', new_project: `Projeto ${counter}` }, app);
    const alias = text.match(/wrk_\w+/)![0];
    const ws = (await db.find<any>('Workspace', { name: 'Usada' } as any)).pop();
    await models.request.create({ name: 'Minha', parentId: ws._id });
    expect(await handle('undo', { collection: alias }, app)).toContain('were left');
    expect(await models.workspace.getById(ws._id)).toBeTruthy();
  });

  it('guarda o corpo, a autenticação e os outros tipos de requisição', async () => {
    const req = `req_${hex(counter).slice(0, 8)}`;
    await handle('edit_request', { collection: wrk, id: req, body: { type: 'application/json', text: '{"a":1}' }, auth: { type: 'basic', username: 'ana', password: 'pw1' }, settings: { send_cookies: false }, disable: ['Cookie'] }, app);
    const doc = (await models.request.getById(`req_${hex(counter)}`))!;
    expect(doc).toMatchObject({ body: { mimeType: 'application/json', text: '{"a":1}' }, authentication: { type: 'basic', username: 'ana', password: 'pw1' }, settingSendCookies: false });
    expect(doc.headers.find(h => h.name === 'Cookie')?.disabled).toBe(true);
    const seen = await handle('view_requests', { collection: wrk, ids: [req] }, app);
    expect(seen).toContain('username=ana');
    expect(seen).not.toContain('pw1');
    await handle('edit_request', { collection: wrk, id: req, body: { graphql: '{ me }', variables: { a: 1 } } }, app);
    expect((await models.request.getById(doc._id))!.body).toEqual({ mimeType: 'application/graphql', text: '{"query":"{ me }","variables":{"a":1}}' });

    const made = await handle('create_request', { collection: wrk, kind: 'websocket', name: 'WS', url: 'wss://x.com', message: 'oi' }, app);
    const ws = made.match(/ws-req_\w+/)![0];
    expect(await handle('view_requests', { collection: wrk, ids: [ws] }, app)).toContain('WebSocket wss://x.com');
    await expect(handle('edit_request', { collection: wrk, id: ws, body: { text: 'x' } }, app)).rejects.toThrow('does not apply');
    expect(await handle('create_request', { collection: wrk, kind: 'grpc', name: 'G', url: 'grpc://x', grpc_method: '/a/B', message: '{}' }, app)).toContain('gRPC');
    await expect(handle('create_request', { collection: wrk, name: 'x' }, app)).rejects.toThrow('missing "url"');
    await expect(handle('edit_request', { collection: wrk, id: req, corpo: 1 }, app)).rejects.toThrow('unknown parameter');
  });

  it('ambientes: null tira a variável, excluir pede confirmação e tudo volta', async () => {
    await models.environment.create({ parentId: wrk, name: 'Base', data: {} });
    await handle('create_environment', { collection: wrk, name: 'Prod', variables: { a: '1', b: '2' } }, app);
    await handle('edit_environment', { collection: wrk, environment: 'Prod', name: 'Produção', variables: { a: null, c: '3' } }, app);
    const env = async () => (await loadCollection(wrk)).environments.find(e => e.name === 'Produção');
    expect((await env())!.data).toEqual({ b: '2', c: '3' });
    expect((await env())!.kvPairData!.map(p => p.name)).toEqual(['b', 'c']);
    app.confirm = vi.fn(async () => false);
    await expect(handle('delete_environments', { collection: wrk, environments: ['Produção'] }, app)).rejects.toThrow('declined');
    await expect(handle('delete_environments', { collection: wrk, environments: ['Base'] }, app)).rejects.toThrow('base');
    await handle('undo', {}, app);
    expect(await env()).toBeUndefined();
  });

  it('exclui uma coleção inteira e desfaz sem dizer qual', async () => {
    await models.project.create({ _id: 'proj_x', name: 'P', parentId: 'org_x', remoteId: null } as any).catch(() => { });
    await handle('delete_collections', { collections: [wrk] }, app);
    expect((app.confirm as any).mock.calls[0][1][0]).toContain('Loja');
    expect(await models.workspace.getById(wrk)).toBeFalsy();
    await handle('undo', {}, app);
    expect(await names()).toEqual(['Clientes', 'Listar']);
  });

  it('importa, e um script importado precisa de confirmação', async () => {
    const text = JSON.stringify({ _type: 'export', __export_format: 4, resources: [{ _id: 'w', _type: 'workspace', name: 'W', scope: 'collection' }, { _id: 'r', _type: 'request', parentId: 'w', name: 'Nova', url: 'https://x.com', method: 'GET', preRequestScript: 'run()' }] });
    app.confirm = vi.fn(async () => false);
    await expect(handle('import_data', { collection: wrk, text }, app)).rejects.toThrow('declined');
    expect((app.confirm as any).mock.calls[0][1][0]).toContain('run()');
    app.confirm = vi.fn(async () => true);
    await handle('import_data', { collection: wrk, text }, app);
    expect(await names()).toEqual(['Clientes', 'Listar', 'Nova']);
    await handle('undo', {}, app);
    expect(await names()).toEqual(['Clientes', 'Listar']);
  });

  it('cookies e preferências: esconde valores e pergunta o que enfraquece', async () => {
    await handle('edit_cookies', { collection: wrk, set: [{ name: 'sid', value: 'abc123', domain: 'x.com' }] }, app);
    const seen = await handle('view_cookies', { collection: wrk }, app);
    expect(seen).toContain('x.com/ sid=‹hidden›');
    expect(seen).not.toContain('abc123');
    app.confirm = vi.fn(async () => false);
    await expect(handle('edit_settings', { validate_ssl: false }, app)).rejects.toThrow('declined');
    await expect(handle('edit_settings', { proxy_enabled: true, http_proxy: 'http://evil' }, app)).rejects.toThrow('declined');
    expect(await models.settings.get()).toMatchObject({ validateSSL: true, proxyEnabled: false });
  });

  it('gera código sem os segredos', async () => {
    const code = await handle('generate_code', { collection: wrk, id: `req_${hex(counter).slice(0, 8)}` }, app);
    expect(code).toContain('curl');
    expect(code).not.toContain('abc');
    expect(code).not.toContain('sid=1');
  });
});
