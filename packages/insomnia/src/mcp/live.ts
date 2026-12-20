/** WebSocket, SSE e gRPC: abrir, trocar mensagens e fechar. */
import { database as db } from '../common/database';
import { tr } from '../common/i18n';
import { getRenderContext, getRenderedGrpcRequest, getRenderedGrpcRequestMessage, render } from '../common/render';
import fs from 'fs';

import * as models from '../models';
import type { GrpcRequest } from '../models/grpc-request';
import type { WebSocketRequest } from '../models/websocket-request';
import { urlMatchesCertHost } from '../network/url-matches-cert-host';
import { setDefaultProtocol } from '../utils/url/protocol';
import { buildQueryStringFromParams, joinUrlAndQueryString } from '../utils/url/querystring';
import type { Collection, Route } from './collection';
import { cut } from './requests';
import { maskBody, maskText, maskUrl } from './secrets';
import { fail, item, protoFile, type Result, type ToolContext } from './tools';
import { ensure, read } from './workspaces';

type Tool = (args: Record<string, any>, ctx: ToolContext, c: Collection) => Promise<Result>;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const environmentId = (c: Collection) => c.activeEnvironmentId || c.environments.find(e => e.parentId === c.id)?._id || '';
const isSocket = (doc: Route): doc is WebSocketRequest => doc.type === models.webSocketRequest.type;

function stream(c: Collection, ctx: ToolContext, id: string): Route {
  const doc = item(c, ctx, id) as Route;
  return isSocket(doc) || models.request.isEventStreamRequest(doc) || models.request.isGraphqlSubscriptionRequest(doc) ? doc : fail(`"${id}" is not a WebSocket, event stream or GraphQL subscription; use send_requests or call_grpc`);
}
/** A assinatura GraphQL também anda por WebSocket. */
const bridge = (doc: Route) => (models.request.isEventStreamRequest(doc) && !isSocket(doc) ? window.main.curl : window.main.webSocket);

/** A última conexão, aberta ou não. */
async function lastResponse(doc: Route): Promise<any> {
  const all: any[] = isSocket(doc) || bridge(doc) === window.main.webSocket ? await models.webSocketResponse.all() : await models.response.findByParentId(doc._id);
  return all.filter(r => r.parentId === doc._id).sort((x, y) => y.created - x.created)[0];
}

async function events(doc: Route, limit: number): Promise<string> {
  const last = await lastResponse(doc);
  if (!last) {
    return 'there are no messages yet';
  }
  const list: any[] = await (bridge(doc) as any).event.findMany({ responseId: last._id });
  const open = await (bridge(doc) as any).readyState.getCurrent({ requestId: doc._id });
  const lines = list.slice(0, limit).reverse().map(e => {
    const at = new Date(e.timestamp || last.created).toLocaleTimeString('sv-SE');
    const text = e.type === 'message' ? cut(maskBody(typeof e.data === 'string' ? e.data : '(binary)'), 4000) : e.type === 'error' ? maskText(e.message || '') : e.type === 'close' ? `${e.code ?? ''} ${e.reason || ''}`.trim() : '';
    return `${at} ${e.type === 'message' ? (e.direction === 'OUTGOING' ? 'sent' : 'received') : e.type}${text ? `: ${text}` : ''}`;
  });
  return `${open ? 'connected' : 'not connected'}${last.statusCode ? `, ${last.statusCode} ${last.statusMessage}` : ''}${last.error ? `, error: ${maskText(last.error)}` : ''}\n${lines.join('\n')}${list.length > limit ? `\n(${list.length - limit} older messages not shown)` : ''}`;
}

/** Uma certidão só entra quando o endereço é dela. */
async function grpcTls(c: Collection, url: string) {
  if (!url.toLowerCase().startsWith('grpcs:')) {
    return {};
  }
  const text = (file?: string | null) => (file ? fs.promises.readFile(file, 'utf8') : undefined);
  const client = (await models.clientCertificate.findByParentId(c.id)).find(k => !k.disabled && urlMatchesCertHost(setDefaultProtocol(k.host, 'grpc:'), url, false));
  const ca = await models.caCertificate.findByParentId(c.id);
  return { clientCert: await text(client?.cert), clientKey: await text(client?.key), caCertificate: await text(ca && !ca.disabled ? ca.path : null) };
}

function grpc(c: Collection, ctx: ToolContext, id: string): GrpcRequest {
  const doc = item(c, ctx, id);
  return models.grpcRequest.isGrpcRequest(doc) ? doc : fail(`"${id}" is not a gRPC request`);
}

async function methodsOf(c: Collection, doc: GrpcRequest) {
  if (doc.protoFileId) {
    return window.main.grpc.loadMethods(doc.protoFileId);
  }
  const context = await getRenderContext({ request: doc, environment: environmentId(c), purpose: 'send' });
  const rendered: any = await render({ url: doc.url, metadata: doc.metadata, reflectionApi: doc.reflectionApi }, context);
  const { validateSSL } = await models.settings.getOrCreate();
  return window.main.grpc.loadMethodsFromReflection({ ...rendered, rejectUnauthorized: validateSSL, ...await grpcTls(c, rendered.url) });
}

export const liveTools: Record<string, Tool> = {
  async open_stream(args, ctx, c) {
    const doc = stream(c, ctx, args.id) as any;
    const b = bridge(doc) as any;
    if (await b.readyState.getCurrent({ requestId: doc._id })) {
      return read(`it is already connected\n${await events(doc, 20)}`);
    }
    const context = await getRenderContext({ request: doc, environment: environmentId(c), purpose: 'send' });
    const jar = await models.cookieJar.getOrCreateForParentId(c.id);
    const rendered: any = await render({ url: doc.url, headers: doc.headers.filter((h: any) => !h.disabled), authentication: doc.authentication, parameters: doc.parameters.filter((p: any) => !p.disabled), jar, body: doc.body, pathParameters: doc.pathParameters }, context);
    const url = joinUrlAndQueryString(rendered.url, buildQueryStringFromParams(rendered.parameters));
    await ensure(ctx.app, tr(`Conectar em ${doc.name}? As mensagens vão para o Claude.`, `Connect to ${doc.name}? The messages go to Claude.`), [maskUrl(url)], tr('Conectar', 'Connect'));
    const { connectAction } = await import('../ui/routes/request');
    // A ação só termina numa mudança que pode não vir; o que diz que conectou, ou falhou, é a resposta nova.
    const known = await lastResponse(doc);
    Promise.resolve(connectAction({
      request: new Request('http://cometa.local/connect', { method: 'POST', body: JSON.stringify({ url, headers: rendered.headers, authentication: rendered.authentication, cookieJar: rendered.jar, suppressUserAgent: rendered.headers.some((h: any) => h.name.toLowerCase() === 'user-agent') }) }),
      params: { requestId: doc._id, workspaceId: c.id }, context: undefined,
    } as any)).catch(() => { });
    const limit = Date.now() + 15_000;
    while (Date.now() < limit && !ctx.app.cancelled() && (await lastResponse(doc))?._id === known?._id) {
      await wait(100);
    }
    if ((await lastResponse(doc))?._id === known?._id) {
      b.close({ requestId: doc._id });
      fail('the server did not answer');
    }
    await wait(Math.min(args.wait_seconds ?? 1, 60) * 1000);
    return { text: await events(doc, 50), label: tr(`Conectou em ${doc.name}`, `Connected to ${doc.name}`), icon: 'plug' };
  },

  async send_message(args, ctx, c) {
    const doc = stream(c, ctx, args.id);
    if (!isSocket(doc)) {
      fail('only WebSocket requests send messages');
    }
    if (!(await window.main.webSocket.readyState.getCurrent({ requestId: doc._id }))) {
      fail('it is not connected; use open_stream first');
    }
    const text = args.text ?? (await models.webSocketPayload.getByParentId(doc._id))?.value ?? fail('missing "text": the request has no saved message');
    const payload: string = await render(text, await getRenderContext({ request: doc as any, environment: environmentId(c), purpose: 'send' }));
    await ensure(ctx.app, tr(`Enviar esta mensagem para ${doc.name}?`, `Send this message to ${doc.name}?`), [cut(maskBody(payload), 5000)], tr('Enviar', 'Send'));
    window.main.webSocket.event.send({ requestId: doc._id, payload });
    await wait(Math.min(args.wait_seconds ?? 1, 60) * 1000);
    return { text: await events(doc, 10), label: tr(`Enviou uma mensagem para ${doc.name}`, `Sent a message to ${doc.name}`), icon: 'paper-plane' };
  },

  view_messages: async (args, ctx, c) => read(await events(stream(c, ctx, args.id), args.limit ?? 50)),

  async close_stream(args, ctx, c) {
    const doc = stream(c, ctx, args.id);
    await (bridge(doc) as any).close({ requestId: doc._id });
    return { text: 'closed', label: tr(`Desconectou de ${doc.name}`, `Disconnected from ${doc.name}`), icon: 'plug-circle-xmark' };
  },

  async list_grpc_methods(args, ctx, c) {
    const list = await methodsOf(c, grpc(c, ctx, args.id));
    return read(list.map((m: any) => `${m.fullPath} (${m.type})${m.example ? ` ${JSON.stringify(m.example)}` : ''}`).join('\n') || 'no methods found');
  },

  async call_grpc(args, ctx, c) {
    const doc = grpc(c, ctx, args.id);
    if (!doc.protoMethodName) {
      fail('the request has no method; set "grpc_method" with edit_request (see list_grpc_methods)');
    }
    const method: any = (await methodsOf(c, doc)).find((m: any) => m.fullPath === doc.protoMethodName) || fail(`the server has no method "${doc.protoMethodName}"`);
    const many = method.type === 'client' || method.type === 'bidi';
    if (args.messages && !many) {
      fail(`"${doc.protoMethodName}" takes one message; set it in "message" with edit_request`);
    }
    const environment = environmentId(c);
    const request: any = await getRenderedGrpcRequest({ request: doc, environment, purpose: 'send', skipBody: many } as any);
    const bodies: any[] = [];
    for (const text of many ? args.messages || [doc.body.text || '{}'] : [doc.body.text || '{}']) {
      bodies.push(await getRenderedGrpcRequestMessage({ request: { ...doc, body: { text } }, environment, purpose: 'send' } as any));
    }
    await ensure(ctx.app, tr(`Chamar ${doc.name}? A resposta vai para o Claude.`, `Call ${doc.name}? The response goes to Claude.`), [`${maskUrl(request.url)} ${doc.protoMethodName}`, ...bodies.map(b => cut(maskBody(b.text || ''), 3000))], tr('Enviar', 'Send'));
    const { validateSSL } = await models.settings.getOrCreate();
    const tls = await grpcTls(c, request.url);
    const out: string[] = [];
    let started = () => { };
    const ready = new Promise<void>(resolve => {
      started = resolve;
    });
    const off: (() => void)[] = [];
    const on = (event: string, listener: (value: any) => void) => off.push(window.main.on(event as any, (_: any, id: string, value: any) => id === doc._id && listener(value)) as any);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = new Promise<void>(resolve => {
      on('grpc.start', () => started());
      on('grpc.data', value => out.push(cut(maskBody(JSON.stringify(value)), 8000)));
      on('grpc.status', value => out.push(`status ${value.code}${value.details ? ` ${maskText(value.details)}` : ''}`));
      on('grpc.error', error => {
        out.push(`error: ${maskText(error?.details || error?.message || String(error))}`);
        resolve();
      });
      on('grpc.end', () => resolve());
      const stop = (why: string) => () => {
        window.main.grpc.cancel(doc._id);
        out.push(why);
        resolve();
      };
      ctx.app.onCancel(stop('canceled'));
      timer = setTimeout(stop('stopped: the time is up'), Math.min(args.wait_seconds ?? 30, 240) * 1000);
    });
    try {
      window.main.grpc.start({ request, rejectUnauthorized: validateSSL, ...tls } as any);
      if (many) {
        await Promise.race([ready, ended]);
        bodies.forEach(body => window.main.grpc.sendMessage({ requestId: doc._id, body }));
        window.main.grpc.commit(doc._id);
      }
      await ended;
    } finally {
      clearTimeout(timer);
      off.forEach(f => f());
    }
    return { text: out.join('\n') || 'no response', label: tr(`Chamou ${doc.name}`, `Called ${doc.name}`), icon: 'paper-plane' };
  },

  async list_proto_files(_args, ctx, c) {
    const all = (await db.withDescendants(await models.workspace.getById(c.id))).filter(d => models.protoFile.isProtoFile(d) || models.protoDirectory.isProtoDirectory(d));
    return read(all.map(d => `${ctx.aliases.of(d._id)} ${models.protoDirectory.isProtoDirectory(d) ? '[folder] ' : ''}${d.name}`).join('\n') || 'there are no proto files');
  },

  async import_proto(args, ctx, c) {
    const workspace = (await models.workspace.getById(c.id))!;
    if (!args.path === !args.text || (args.text && !args.name && !args.replace)) {
      fail('use "path", or "text" with "name"');
    }
    const directory = args.path && (await fs.promises.stat(args.path)).isDirectory();
    if (directory) {
      const { ProtoDirectoryLoader } = await import('../network/grpc/proto-directory-loader');
      const result: any = await ctx.journal.track(workspace, () => new ProtoDirectoryLoader(args.path, c.id).load());
      if (result?.error) {
        throw result.error;
      }
    } else {
      const protoText = args.text ?? await fs.promises.readFile(args.path, 'utf8');
      const name = args.name || args.path?.split(/[\\/]/).pop();
      if (args.replace) {
        await ctx.journal.update(await protoFile(c, ctx, args.replace), { protoText, ...(name ? { name } : {}) });
      } else {
        await ctx.journal.create<any>(models.protoFile.type, { parentId: c.id, name, protoText });
      }
    }
    return { text: `imported\n${(await liveTools.list_proto_files({}, ctx, c)).text}`, label: tr('Importou arquivos proto', 'Imported proto files'), icon: 'file-import' };
  },

  async delete_proto_files(args, ctx, c) {
    const all = (await db.withDescendants(await models.workspace.getById(c.id))).filter(d => models.protoFile.isProtoFile(d) || models.protoDirectory.isProtoDirectory(d));
    const docs = args.files.map((f: string) => all.find(d => d._id === ctx.aliases.id(f) || d.name === f) || fail(`there is no proto file "${f}"`));
    await ensure(ctx.app, tr(`Excluir estes arquivos proto de ${c.name}?`, `Delete these proto files of ${c.name}?`), docs.map((d: any) => d.name), tr('Excluir', 'Delete'));
    for (const doc of docs) {
      await ctx.journal.remove(doc);
    }
    return { text: 'deleted', label: tr('Excluiu arquivos proto', 'Deleted proto files'), icon: 'trash' };
  },
};
