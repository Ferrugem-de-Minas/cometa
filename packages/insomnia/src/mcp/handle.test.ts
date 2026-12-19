import { beforeEach, describe, expect, it, vi } from 'vitest';

import { database as db } from '../common/database';
import * as models from '../models';
import type { Request } from '../models/request';
import { loadCollection } from './collection';
import type { McpApp } from './app';
import { handle } from './handle';
import TOOLS from './tools.json';
import { TOOL_NAMES } from './tools';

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
  app = { openIn: vi.fn(), refresh: vi.fn(), cancelled: () => false, run: vi.fn(), confirm: vi.fn(async () => true), send: vi.fn(), readBody: vi.fn() } as any;
});

describe('mcp', () => {
  it('anuncia toda ferramenta que o app atende, e só elas', () => {
    expect(TOOLS.map(t => t.name).sort()).toEqual([...TOOL_NAMES, 'listar_colecoes', 'criar_colecao', 'ver_colecao', 'enviar_requisicao', 'rodar_pasta', 'ver_respostas', 'ativar_ambiente', 'desfazer'].sort());
  });

  it('lista, filtra e usa ids que vêm do próprio id', async () => {
    const id = hex(counter).slice(0, 8);
    expect(await handle('listar_colecoes', {}, app)).toContain(`wrk_${id} "Loja ${counter}"`);
    const view = await handle('ver_colecao', { colecao: `loja ${counter}` }, app);
    expect(view).toContain(`fld_${id} [pasta] Clientes`);
    expect(view).toContain(`req_${id} GET Listar`);
    expect(view).not.toContain('abc');
    expect(await handle('ver_colecao', { colecao: wrk, busca: 'nada disso' }, app)).toContain('nada encontrado');
    await expect(handle('ver_colecao', { colecao: 'outra' }, app)).rejects.toThrow('não existe a coleção');
  });

  it('cria de um cURL e desfaz', async () => {
    const id = hex(counter).slice(0, 8);
    await handle('criar_rotas_de_curl', { colecao: wrk, itens: [{ nome: 'Criar', pasta: `fld_${id}`, curl: "curl https://x.com/c -d '{\"a\":\"b@c=\"}'" }] }, app);
    const [doc] = await db.find<Request>('Request', { parentId: `fld_${hex(counter)}` } as any);
    expect(doc).toMatchObject({ name: 'Criar', method: 'POST', body: { text: '{"a":"b@c="}' } });
    expect(await handle('desfazer', { colecao: wrk }, app)).toBe('desfeito');
    expect(await names()).toEqual(['Clientes', 'Listar']);
    await expect(handle('desfazer', { colecao: wrk }, app)).rejects.toThrow('não há mudança');
  });

  it('desfaz de uma vez o pedido inteiro', async () => {
    const id = hex(counter).slice(0, 8);
    await handle('criar_pasta', { colecao: wrk, nome: 'A' }, app);
    await handle('mover', { colecao: wrk, ids: [`req_${id}`], pasta: `fld_${id}` }, app);
    await handle('renomear', { colecao: wrk, itens: [{ id: `req_${id}`, nome: 'B' }] }, app);
    expect(await names()).toEqual(['A', 'B', 'Clientes']);
    expect(await handle('desfazer', { colecao: wrk }, app)).toBe('desfeito');
    expect(await names()).toEqual(['Clientes', 'Listar']);
    expect((await models.request.getById(`req_${hex(counter)}`))?.parentId).toBe(wrk);
    await expect(handle('desfazer', { colecao: wrk }, app)).rejects.toThrow('não há mudança');
  });

  it('mostra o endereço de verdade na confirmação', async () => {
    await models.environment.create({ parentId: wrk, name: 'Base', data: { base_url: 'https://producao.com', token: 'abc' } });
    const doc = (await models.request.getById(`req_${hex(counter)}`))!;
    await models.request.update(doc, { url: '{{ _.base_url }}/c?t={{ _.token }}' });
    app.confirm = vi.fn(async () => false);
    await handle('enviar_requisicao', { colecao: wrk, ids: [`req_${hex(counter).slice(0, 8)}`] }, app);
    expect((app.confirm as any).mock.calls[0][1]).toEqual(['GET Listar — https://producao.com/c?t=‹oculto›']);
  });

  it('não exclui nem envia sem confirmação', async () => {
    app.confirm = vi.fn(async () => false);
    const ids = [`req_${hex(counter).slice(0, 8)}`];
    expect(await handle('excluir', { colecao: wrk, ids }, app)).toContain('não deixou');
    expect(await handle('enviar_requisicao', { colecao: wrk, ids }, app)).toContain('não deixou');
    expect(app.send).not.toHaveBeenCalled();
    expect(await names()).toEqual(['Clientes', 'Listar']);
  });

  it('devolve a resposta sem os segredos', async () => {
    app.send = vi.fn(async () => ({ statusCode: 200, statusMessage: 'OK', contentType: 'application/json', elapsedTime: 12.4, headers: [{ name: 'Set-Cookie', value: 'sid=9' }] })) as any;
    app.readBody = vi.fn(async () => '{"nome":"Ana","access_token":"xyz"}');
    const text = await handle('enviar_requisicao', { colecao: wrk, ids: [`req_${hex(counter)}`.slice(0, 12)] }, app);
    expect(text).toContain('200 OK em 12 ms');
    expect(text).toContain('"nome":"Ana"');
    expect(text).not.toMatch(/xyz|sid=9/);
  });

  it('edita só o que foi pedido e recusa a marca de oculto', async () => {
    const id = `req_${hex(counter).slice(0, 8)}`;
    await expect(handle('editar_rota', { colecao: wrk, id, cabecalhos: { Cookie: '‹oculto›' } }, app)).rejects.toThrow('não vê');
    await handle('editar_rota', { colecao: wrk, id, cabecalhos: { Accept: 'text/plain' }, params: { q: 1 } }, app);
    expect(await models.request.getById(`req_${hex(counter)}`)).toMatchObject({
      headers: [{ name: 'Cookie', value: 'sid=1' }, { name: 'Accept', value: 'text/plain' }], parameters: [{ name: 'q', value: '1' }],
    });
  });

  it('traz de volta o que foi excluído, com o conteúdo', async () => {
    const id = hex(counter).slice(0, 8);
    await models.request.create({ name: 'Dentro', parentId: `fld_${hex(counter)}`, authentication: { type: 'bearer', token: 't' } as any });
    await handle('excluir', { colecao: wrk, ids: [`fld_${id}`, `req_${id}`] }, app);
    expect(await names()).toEqual([]);
    await handle('desfazer', { colecao: wrk }, app);
    expect(await names()).toEqual(['Clientes', 'Dentro', 'Listar']);
    const [doc] = await db.find<Request>('Request', { name: 'Dentro', parentId: `fld_${hex(counter)}` } as any);
    expect(doc.authentication).toMatchObject({ token: 't' });
  });

  it('o desfazer respeita o que o usuário mudou depois', async () => {
    const id = hex(counter).slice(0, 8);
    await handle('criar_pasta', { colecao: wrk, nome: 'Nova' }, app);
    await handle('renomear', { colecao: wrk, itens: [{ id: `req_${id}`, nome: 'IA' }] }, app);
    const [folder] = await db.find<any>('RequestGroup', { parentId: wrk, name: 'Nova' } as any);
    await models.request.create({ name: 'Minha', parentId: folder._id });
    const doc = (await models.request.getById(`req_${hex(counter)}`))!;
    await db.update({ ...doc, name: 'Meu nome', modified: doc.modified + 1 });
    expect(await handle('desfazer', { colecao: wrk }, app)).toContain('2 item(ns) ficaram');
    expect(await names()).toEqual(['Clientes', 'Meu nome', 'Minha', 'Nova']);
  });

  it('não alcança outra coleção nem põe a pasta dentro dela mesma', async () => {
    const id = hex(counter).slice(0, 8);
    await handle('ver_colecao', { colecao: `wrk_${hex(1)}` }, app);
    if (counter > 1) {
      await expect(handle('excluir', { colecao: wrk, ids: [`req_${hex(1).slice(0, 8)}`] }, app)).rejects.toThrow('não existe');
    }
    await expect(handle('mover', { colecao: wrk, ids: [`fld_${id}`], pasta: `fld_${id}` }, app)).rejects.toThrow('dentro dela mesma');
  });

  it('cria ambiente e define variável nos dois formatos', async () => {
    const text = await handle('criar_ambiente', { colecao: wrk, nome: 'local', variaveis: { base_url: 'http://localhost' } }, app);
    await handle('definir_variavel', { colecao: wrk, ambiente: text.split(' ').pop(), nome: 'porta', valor: '3000' }, app);
    const env = (await loadCollection(wrk)).environments.find(e => e.name === 'local')!;
    expect(env.data).toEqual({ base_url: 'http://localhost', porta: '3000' });
    expect(env.kvPairData?.map(p => p.name)).toEqual(['base_url', 'porta']);
  });

  it('cria várias rotas de cURL, ou nenhuma se uma tiver defeito', async () => {
    const good = { nome: 'A', curl: 'curl http://h.com/a' };
    await expect(handle('criar_rotas_de_curl', { colecao: wrk, itens: [good, { nome: 'B', curl: 'wget x' }] }, app)).rejects.toThrow('item 2');
    expect(await names()).toEqual(['Clientes', 'Listar']);
    await handle('criar_rotas_de_curl', { colecao: wrk, itens: [good, { nome: 'B', curl: 'curl http://h.com/b' }] }, app);
    const c = await loadCollection(wrk);
    expect(c.children.get(wrk)!.slice(-2).map(d => d.name)).toEqual(['A', 'B']);
  });

  it('a confirmação usa as variáveis da pasta, como no envio', async () => {
    await models.environment.create({ parentId: wrk, name: 'Base', data: { host: 'homologacao.com', base_url: 'https://{{ _.host }}' } });
    const folder = (await models.requestGroup.getById(`fld_${hex(counter)}`))!;
    await models.requestGroup.update(folder, { environment: { host: 'producao.com' } });
    await models.request.create({ _id: `req_${hex(counter + 5000)}`, name: 'Dentro', parentId: folder._id, url: '{{ _.base_url }}/c' });
    app.confirm = vi.fn(async () => false);
    await handle('ver_colecao', { colecao: wrk }, app);
    await handle('enviar_requisicao', { colecao: wrk, ids: [`req_${hex(counter + 5000).slice(0, 8)}`] }, app);
    expect((app.confirm as any).mock.calls[0][1]).toEqual(['GET Dentro — https://producao.com/c']);
  });

  it('troca o ambiente ativo por nome ou id', async () => {
    await handle('criar_ambiente', { colecao: wrk, nome: 'Homologação', variaveis: {} }, app);
    expect(await handle('ativar_ambiente', { colecao: wrk, ambiente: 'homologação' }, app)).toContain('Homologação');
    const c = await loadCollection(wrk);
    expect(c.activeEnvironmentId).toBe(c.environments.find(e => e.name === 'Homologação')!._id);
    await expect(handle('ativar_ambiente', { colecao: wrk, ambiente: 'nada' }, app)).rejects.toThrow('não existe o ambiente');
  });

  it('scripts só são salvos com confirmação, e voltam sem os segredos', async () => {
    const id = `req_${hex(counter).slice(0, 8)}`;
    const code = "const senha = 'abc123';\ninsomnia.environment.set('token', insomnia.response.json().token);";
    const call = () => handle('definir_scripts', { colecao: wrk, itens: [{ id, depois_da_resposta: code }] }, app);
    app.confirm = vi.fn(async () => false);
    expect(await call()).toContain('não deixou');
    expect((app.confirm as any).mock.calls[0][1][0]).toContain(code);
    expect((await models.request.getById(`req_${hex(counter)}`))?.afterResponseScript).toBeFalsy();
    app.confirm = vi.fn(async () => true);
    await call();
    const text = await handle('ver_rota', { colecao: wrk, ids: [id] }, app);
    expect(text).toContain("insomnia.environment.set('token', insomnia.response.json().token)");
    expect(text).not.toContain('abc123');
    await handle('desfazer', { colecao: wrk }, app);
    expect((await models.request.getById(`req_${hex(counter)}`))?.afterResponseScript).toBeFalsy();
  });

  it('lê as respostas guardadas sem enviar', async () => {
    const parentId = `req_${hex(counter)}`;
    const id = parentId.slice(0, 12);
    expect(await handle('ver_respostas', { colecao: wrk, id }, app)).toContain('ainda não tem');
    const make = (n: number, statusCode: number) => models.response.create({ _id: `res_${hex(counter * 100 + n)}`, parentId, created: n, statusCode, statusMessage: 'X', contentType: 'application/json', environmentId: null } as any);
    await make(1, 200);
    await make(2, 500);
    app.readBody = vi.fn(async r => `{"codigo":${r.statusCode},"senha":"xyz"}`);
    const text = await handle('ver_respostas', { colecao: wrk, id }, app);
    expect(text.indexOf('500 X')).toBeLessThan(text.indexOf('200 X'));
    expect(text).toContain('"codigo":500');
    expect(text).not.toMatch(/xyz|"codigo":200/);
    expect(await handle('ver_respostas', { colecao: wrk, id, respostas: [`res_${hex(counter * 100 + 1).slice(0, 8)}`] }, app)).toContain('"codigo":200');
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
    const text = await handle('rodar_pasta', { colecao: wrk, pasta: fld.slice(0, 12) }, app);
    expect((app.run as any).mock.calls[0][1].map((r: any) => r.name)).toEqual(['A', 'B']);
    expect(text).toContain('2 envio(s), 1 com problema');
    expect(text).toMatch(/✓ \S+ A: 404 Not Found.*testes 1\/1/);
    expect(text).toMatch(/✗ \S+ B: erro: conexão recusada/);
    app.confirm = vi.fn(async () => false);
    expect(await handle('rodar_pasta', { colecao: wrk, pasta: 'raiz' }, app)).toContain('não deixou');
    expect(app.run).toHaveBeenCalledTimes(1);
  });

  it('cria coleção em projeto novo e desfaz os dois', async () => {
    const text = await handle('criar_colecao', { nome: 'Nova', projeto_novo: `Projeto ${counter}` }, app);
    const id = text.match(/wrk_\w+/)![0];
    expect(await handle('listar_colecoes', {}, app)).toContain(`${id} "Nova" — projeto Projeto ${counter}, 0 rota(s)`);
    await handle('criar_rota', { colecao: id, nome: 'R', metodo: 'GET', url: 'http://h.com' }, app);
    expect(await handle('desfazer', { colecao: id }, app)).toBe('desfeito');
    expect(await handle('listar_colecoes', {}, app)).not.toContain(`Projeto ${counter}`);
  });

  it('desfazer mantém a coleção nova que o usuário já usou', async () => {
    const text = await handle('criar_colecao', { nome: 'Usada', projeto_novo: `Projeto ${counter}` }, app);
    const alias = text.match(/wrk_\w+/)![0];
    const ws = (await db.find<any>('Workspace', { name: 'Usada' } as any)).pop();
    await models.request.create({ name: 'Minha', parentId: ws._id });
    expect(await handle('desfazer', { colecao: alias }, app)).toContain('ficaram');
    expect(await models.workspace.getById(ws._id)).toBeTruthy();
  });
});
