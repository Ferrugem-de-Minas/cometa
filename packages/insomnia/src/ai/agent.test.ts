import { beforeEach, describe, expect, it, vi } from 'vitest';

import { database as db } from '../common/database';
import * as models from '../models';
import type { Request } from '../models/request';
import { type Ask, Conversation, run, type Step } from './agent';
import { loadCollection } from './collection';
import { Journal } from './journal';
import type { Result } from './tools';

let counter = 0;
let workspaceId = '';

/** Roda um pedido com um Claude que devolve os passos dados. */
async function ask(text: string, steps: Partial<Step>[], { conversation = new Conversation(), confirm = true } = {}) {
  const journal = new Journal();
  const prompts: string[] = [];
  const results: Result[] = [];
  const messages: string[] = [];
  const fake: Ask = async (_system, prompt) => {
    prompts.push(prompt);
    return { mensagem: '', acoes: [], terminou: true, ...steps.shift() };
  };
  conversation.addUser(text);
  await run({
    conversation, ask: fake, cancelled: () => false,
    onMessage: m => messages.push(m), onResults: r => results.push(...r),
    context: { workspaceId, journal, confirm: async () => confirm, open: vi.fn() },
  });
  return { journal, prompts, results, messages, conversation };
}

/** A coleção como texto: "Pasta/rota", na ordem da tela. */
async function tree() {
  const c = await loadCollection(workspaceId);
  const walk = (id: string, path: string): string[] => (c.children.get(id) || []).flatMap(d => [`${path}${d.name}`, ...walk(d._id, `${path}${d.name}/`)]);
  return walk(workspaceId, '');
}

beforeEach(async () => {
  const n = ++counter;
  workspaceId = `wrk_ia_${n}`;
  await models.workspace.create({ _id: workspaceId, name: 'Escola', parentId: 'proj_x', scope: 'collection' });
  await models.requestGroup.create({ _id: `fld_ia_${n}`, name: 'Alunos', parentId: workspaceId, metaSortKey: 1 });
  await models.request.create({
    _id: `req_a_${n}`, name: 'Listar', parentId: workspaceId, metaSortKey: 2, url: 'https://x.com/alunos',
    headers: [{ name: 'Cookie', value: 'sid=segredo123' }], authentication: { type: 'bearer', token: 'tok-secreto' } as any,
  });
  await models.request.create({ _id: `req_b_${n}`, name: 'Turmas', parentId: workspaceId, metaSortKey: 3, url: 'https://x.com/turmas' });
});

describe('assistente', () => {
  it('organiza em pastas e desfaz tudo', async () => {
    const before = await tree();
    const { journal, messages } = await ask('organiza', [{
      mensagem: 'Feito',
      acoes: [
        { ferramenta: 'criar_pasta', args: { nome: 'Escola', ref: 'nova' } },
        { ferramenta: 'mover', args: { ids: ['r2', 'f1'], pasta: 'nova' } },
        { ferramenta: 'mover', args: { ids: ['r1'], pasta: 'f1' } },
        { ferramenta: 'renomear', args: { itens: [{ id: 'r1', nome: 'Listar alunos' }] } },
      ],
    }]);
    expect(await tree()).toEqual(['Escola', 'Escola/Turmas', 'Escola/Alunos', 'Escola/Alunos/Listar alunos']);
    expect(messages).toEqual(['Feito']);
    expect(await journal.undo()).toBe(0);
    expect(await tree()).toEqual(before);
  });

  it('cria a rota do cURL inteira sem mostrar os segredos ao Claude', async () => {
    const { prompts } = await ask(`põe em Alunos: curl -X PUT https://x.com/alunos/1 -H 'Authorization: Bearer tk-9x8' -H 'X-Api-Key: k-77' --json '{"email":"a@b.c=","senha":"abc123"}'`, [{
      acoes: [{ ferramenta: 'criar_rota_de_curl', args: { curl: 'c1', nome: 'Atualizar aluno', pasta: 'f1' } }],
    }]);
    for (const secret of ['tk-9x8', 'k-77', 'abc123', 'segredo123', 'tok-secreto']) {
      expect(prompts.join()).not.toContain(secret);
    }
    const [doc] = await db.find<Request>('Request', { name: 'Atualizar aluno', parentId: `fld_ia_${counter}` } as any);
    expect(doc).toMatchObject({
      method: 'PUT', url: 'https://x.com/alunos/1', authentication: { type: 'bearer', token: 'tk-9x8' },
      body: { mimeType: 'application/json', text: '{"email":"a@b.c=","senha":"abc123"}' },
    });
    expect(doc.headers).toContainEqual({ name: 'X-Api-Key', value: 'k-77' });
  });

  it('edita só o que foi pedido e recusa a marca de oculto', async () => {
    const { results, prompts, messages } = await ask('muda', [
      { mensagem: 'Pronto', acoes: [{ ferramenta: 'editar_rota', args: { id: 'r1', cabecalhos: { Cookie: '‹oculto›' } } }] },
      { mensagem: 'Agora sim', acoes: [{ ferramenta: 'editar_rota', args: { id: 'r1', cabecalhos: { Accept: 'text/plain' }, params: { q: 1 } } }] },
    ]);
    expect(results.map(r => r.ok)).toEqual([false, true]);
    expect(messages).toEqual(['Agora sim']);
    expect(prompts[1]).toContain('erro em editar_rota');
    expect(await models.request.getById(`req_a_${counter}`)).toMatchObject({
      headers: [{ name: 'Cookie', value: 'sid=segredo123' }, { name: 'Accept', value: 'text/plain' }],
      parameters: [{ name: 'q', value: '1' }], authentication: { token: 'tok-secreto' },
    });
  });

  it('só exclui com confirmação, e o desfazer traz de volta com o conteúdo', async () => {
    const del = [{ acoes: [{ ferramenta: 'excluir', args: { ids: ['f1', 'r1'] } }] }, { mensagem: 'ok' }];
    await models.request.create({ name: 'Dentro', parentId: `fld_ia_${counter}`, metaSortKey: 9 });
    const before = await tree();
    await ask('apaga', structuredClone(del), { confirm: false });
    expect(await tree()).toEqual(before);
    const { journal } = await ask('apaga', [{ acoes: [{ ferramenta: 'excluir', args: { ids: ['f1', 'r2'] } }] }]);
    expect(await tree()).toEqual(['Turmas']);
    await journal.undo();
    expect(await tree()).toEqual(before);
    expect((await models.request.getById(`req_a_${counter}`))?.authentication).toMatchObject({ token: 'tok-secreto' });
  });

  it('o desfazer respeita o que o usuário mudou depois', async () => {
    const { journal } = await ask('x', [{ acoes: [
      { ferramenta: 'criar_pasta', args: { nome: 'Nova' } },
      { ferramenta: 'renomear', args: { itens: [{ id: 'r1', nome: 'IA' }] } },
    ] }]);
    const [folder] = await db.find<any>('RequestGroup', { parentId: workspaceId, name: 'Nova' } as any);
    await models.request.create({ name: 'Minha', parentId: folder._id });
    const doc = (await models.request.getById(`req_a_${counter}`))!;
    await db.update({ ...doc, name: 'Meu nome', modified: doc.modified + 1 });
    expect(await journal.undo()).toBe(2);
    expect(await tree()).toEqual(expect.arrayContaining(['Nova/Minha', 'Meu nome']));
  });

  it('não alcança outra coleção nem cria pasta em círculo', async () => {
    const conversation = new Conversation();
    const other = conversation.aliases.of('req_de_outra', 'r');
    const { results } = await ask('x', [
      { acoes: [{ ferramenta: 'excluir', args: { ids: [other] } }, { ferramenta: 'mover', args: { ids: ['f1'], pasta: 'f1' } }] },
      {},
    ], { conversation });
    expect(results.every(r => !r.ok)).toBe(true);
  });

  it('cria ambiente e define variável nos dois formatos', async () => {
    const { results } = await ask('x', [
      { terminou: false, acoes: [{ ferramenta: 'criar_ambiente', args: { nome: 'local', variaveis: { base_url: 'http://localhost' } } }] },
      { acoes: [{ ferramenta: 'definir_variavel', args: { ambiente: 'e1', nome: 'porta', valor: '3000' } }] },
    ]);
    expect(results.map(r => r.text)).toEqual(['criado o ambiente e1', 'porta definida em e1']);
    const env = (await loadCollection(workspaceId)).environments.find(e => e.name === 'local')!;
    expect(env.data).toEqual({ base_url: 'http://localhost', porta: '3000' });
    expect(env.kvPairData?.map(p => p.name)).toEqual(['base_url', 'porta']);
  });
});
