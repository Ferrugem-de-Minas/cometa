import { beforeEach, describe, expect, it, vi } from 'vitest';

import { database as db } from '../common/database';
import * as models from '../models';
import type { Request } from '../models/request';
import { loadCollection } from './collection';
import { handle, type McpApp } from './mcp';
import TOOLS from './mcp-tools.json';
import { TOOL_NAMES } from './tools';

const hex = (n: number) => n.toString(16).padStart(8, '0') + 'f'.repeat(24);
let counter = 0;
let wrk = '';
let app: McpApp;

const names = async () => [...(await loadCollection(wrk)).items.values()].map(d => d.name).sort();

beforeEach(async () => {
  const n = ++counter;
  wrk = `wrk_${hex(n)}`;
  await models.workspace.create({ _id: wrk, name: `Loja ${n}`, parentId: 'proj_x', scope: 'collection' });
  await models.requestGroup.create({ _id: `fld_${hex(n)}`, name: 'Clientes', parentId: wrk });
  await models.request.create({ _id: `req_${hex(n)}`, name: 'Listar', parentId: wrk, url: 'https://x.com/clientes?token=abc', headers: [{ name: 'Cookie', value: 'sid=1' }] });
  app = { open: vi.fn(), openIn: vi.fn(), refresh: vi.fn(), confirm: vi.fn(async () => true), send: vi.fn(), readBody: vi.fn() } as any;
});

describe('mcp', () => {
  it('anuncia toda ferramenta que o app atende, e só elas', () => {
    expect(TOOLS.map(t => t.name).sort()).toEqual([...TOOL_NAMES, 'listar_colecoes', 'ver_colecao', 'enviar_requisicao', 'desfazer'].sort());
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
    await handle('criar_rota_de_curl', { colecao: wrk, nome: 'Criar', pasta: `fld_${id}`, curl: "curl https://x.com/c -d '{\"a\":\"b@c=\"}'" }, app);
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
});
