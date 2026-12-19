/**
 * Event Stream (Server-Sent Events) requests.
 * Ported from upstream main/network/curl.ts (Apache-2.0); the libcurl
 * streaming handle is replaced by the Rust streaming client (sse.rs).
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import path from 'path';
import { v4 as uuidV4 } from 'uuid';

import { generateId, getSetCookieHeaders } from '../../common/misc';
import * as models from '../../models';
import type { CookieJar } from '../../models/cookie-jar';
import type { Environment } from '../../models/environment';
import type { RequestAuthentication, RequestHeader } from '../../models/request';
import type { Response } from '../../models/response';
import { filterClientCertificates } from '../../network/certificate';
import { addSetCookiesToToughCookieJar } from '../../network/set-cookie-util';
import { getPath } from '../env';
import { emitToRenderer } from '../shims/electron';
import fs from '../shims/fs-promises';

interface OpenCurlRequestOptions {
  requestId: string;
  workspaceId: string;
  url: string;
  headers: RequestHeader[];
  authHeader?: { name: string; value: string };
  authentication: RequestAuthentication;
  cookieJar: CookieJar;
  initialPayload?: string;
  suppressUserAgent: boolean;
}

interface Conn {
  responseId: string;
  bodyPath: string;
  timelinePath: string;
  statusCode: number;
  open: boolean;
  queue: Promise<void>;
}

const connections = new Map<string, Conn>();

const writeLine = (conn: Conn, file: 'body' | 'timeline', value: unknown) => {
  const target = file === 'body' ? conn.bodyPath : conn.timelinePath;
  conn.queue = conn.queue.then(() => fs.appendFile(target, JSON.stringify(value) + '\n')).catch(console.error);
};

let listening = false;
function ensureListener() {
  if (listening) return;
  listening = true;
  listen<any>('sse-event', ({ payload }) => onEvent(payload));
}

const handlers = new Map<string, (e: any) => void>();
function onEvent(e: any) {
  handlers.get(e.id)?.(e);
}

const openCurlConnection = async (options: OpenCurlRequestOptions): Promise<void> => {
  if (connections.get(options.requestId)?.open) {
    console.warn('Connection still open to ' + options.url);
    return;
  }
  const request = await models.request.getById(options.requestId);
  if (!request) return;
  ensureListener();
  const responseId = generateId('res');
  const responsesDir = path.join(getPath('userData'), 'responses');
  const conn: Conn = {
    responseId,
    bodyPath: path.join(responsesDir, uuidV4() + '.response'),
    timelinePath: path.join(responsesDir, responseId + '.timeline'),
    statusCode: 0,
    open: true,
    queue: Promise.resolve(),
  };
  connections.set(options.requestId, conn);
  await fs.writeFile(conn.bodyPath, '');
  await fs.writeFile(conn.timelinePath, '');
  writeLine(conn, 'timeline', { value: `Preparing request to ${options.url}`, name: 'Text', timestamp: Date.now() });

  const workspaceMeta = await models.workspaceMeta.getOrCreateByParentId(options.workspaceId);
  const environmentId: string = workspaceMeta.activeEnvironmentId || 'n/a';
  const environment: Environment | null = await models.environment.getById(environmentId || 'n/a');
  const responseEnvironmentId = environment ? environment._id : null;
  const caCert = await models.caCertificate.findByParentId(options.workspaceId);
  const settings = await models.settings.get();
  const clientCertificates = await models.clientCertificate.findByParentId(options.workspaceId);
  const certificates = filterClientCertificates(clientCertificates, options.url, 'https:');
  const readyStateChannel = `curl.${request._id}.readyState`;
  const start = performance.now();

  const headers: [string, string][] = (options.headers || [])
    .filter(h => h.name && !h.disabled)
    .map(h => [h.name, h.value]);
  if (options.authHeader && !headers.some(([k]) => k.toLowerCase() === 'authorization')) {
    headers.push([options.authHeader.name, options.authHeader.value]);
  }
  if (request.settingSendCookies && options.cookieJar.cookies.length) {
    const { jarFromCookies } = await import('../../common/cookies');
    const cookie = jarFromCookies(options.cookieJar.cookies).getCookieStringSync(options.url);
    if (cookie) headers.push(['Cookie', cookie]);
  }
  if (options.suppressUserAgent) headers.push(['User-Agent', '']);

  const finish = (event: Record<string, unknown> | null, message: string) => {
    if (event) writeLine(conn, 'body', event);
    writeLine(conn, 'timeline', { value: message, name: 'Text', timestamp: Date.now() });
    conn.open = false;
    handlers.delete(options.requestId);
    emitToRenderer(readyStateChannel, false);
  };

  const createErrorResponse = async (message: string) => {
    const res = await models.response.create({
      _id: responseId,
      parentId: request._id,
      environmentId: responseEnvironmentId,
      timelinePath: conn.timelinePath,
      statusMessage: 'Error',
      error: message,
    }, settings.maxHistoryResponses);
    models.requestMeta.updateOrCreateByParentId(request._id, { activeResponseId: res._id });
  };

  let responseCreated = false;
  handlers.set(options.requestId, async e => {
    switch (e.kind) {
      case 'timeline':
        (e.entries || []).forEach((entry: any) => writeLine(conn, 'timeline', entry));
        break;
      case 'response': {
        conn.statusCode = e.statusCode;
        emitToRenderer(readyStateChannel, true);
        const responseHeaders = e.headers || [];
        const responsePatch: Partial<Response> = {
          _id: responseId,
          parentId: request._id,
          environmentId: responseEnvironmentId,
          headers: responseHeaders,
          url: options.url,
          statusCode: e.statusCode,
          statusMessage: e.statusMessage,
          httpVersion: e.httpVersion,
          elapsedTime: performance.now() - start,
          timelinePath: conn.timelinePath,
          bodyPath: conn.bodyPath,
          settingSendCookies: request.settingSendCookies,
          settingStoreCookies: request.settingStoreCookies,
          bodyCompression: null,
        };
        responseCreated = true;
        const res = await models.response.create(responsePatch, settings.maxHistoryResponses);
        models.requestMeta.updateOrCreateByParentId(request._id, { activeResponseId: res._id });
        writeLine(conn, 'timeline', {
          value: `HTTP ${e.statusCode} ${e.statusMessage}\n` + responseHeaders.map((h: any) => `${h.name}: ${h.value}`).join('\n'),
          name: 'HeaderIn',
          timestamp: Date.now(),
        });
        if (request.settingStoreCookies) {
          const setCookieStrings: string[] = getSetCookieHeaders(responseHeaders).map(h => h.value);
          if (setCookieStrings.length) {
            const { cookies } = await addSetCookiesToToughCookieJar({ setCookieStrings, currentUrl: request.url, cookieJar: options.cookieJar });
            await models.cookieJar.update(options.cookieJar, { cookies });
          }
        }
        break;
      }
      case 'data':
        writeLine(conn, 'body', {
          _id: uuidV4(),
          requestId: options.requestId,
          data: e.data,
          type: 'message',
          timestamp: e.timestamp,
          direction: 'INCOMING',
        });
        writeLine(conn, 'timeline', { value: `Received ${e.size} B chunk`, name: 'Text', timestamp: e.timestamp });
        break;
      case 'end':
        finish({
          _id: uuidV4(),
          requestId: options.requestId,
          type: 'close',
          timestamp: Date.now(),
          statusCode: conn.statusCode,
          reason: '',
          code: 0,
          wasClean: true,
        }, 'Closing connection');
        break;
      case 'error':
        finish({
          _id: uuidV4(),
          requestId: options.requestId,
          message: e.message,
          type: 'error',
          error: { message: e.message },
          timestamp: Date.now(),
        }, e.message);
        if (!responseCreated) await createErrorResponse(e.message || 'Something went wrong');
        break;
    }
  });

  try {
    await invoke('sse_connect', {
      options: {
        requestId: options.requestId,
        method: (request.method || 'GET').toUpperCase(),
        url: options.url,
        headers,
        body: request.body?.text ? { type: 'text', text: request.body.text } : { type: 'none' },
        boundary: '',
        responsesDir,
        socketPath: null,
        userAgent: options.suppressUserAgent ? '' : null,
        followRedirects: settings.followRedirects,
        maxRedirects: settings.maxRedirects,
        timeoutMs: 0,
        validateSsl: settings.validateSSL,
        preferredHttpVersion: settings.preferredHttpVersion,
        maxTimelineDataSizeKb: settings.maxTimelineDataSizeKB,
        proxy: { enabled: settings.proxyEnabled, http: settings.httpProxy, https: settings.httpsProxy, noProxy: settings.noProxy },
        sendCookies: false,
        cookies: [],
        extraCookies: [],
        auth: { type: 'none', username: '', password: '' },
        certificates: certificates.filter(c => !c.disabled).map(c => ({ cert: c.cert, key: c.key, pfx: c.pfx, passphrase: c.passphrase })),
        caCertPath: caCert && !caCert.disabled ? caCert.path : null,
      },
    });
  } catch (err: any) {
    finish(null, String(err));
    await createErrorResponse(String(err));
  }
};

const closeCurlConnection = (options: { requestId: string }) => {
  invoke('sse_close', { requestId: options.requestId }).catch(() => {});
};

const closeAllCurlConnections = () => {
  connections.forEach((conn, requestId) => conn.open && closeCurlConnection({ requestId }));
};

const getCurlReadyState = async (options: { requestId: string }) => connections.get(options.requestId)?.open ?? false;

const findMany = async (options: { responseId: string }) => {
  const response = await models.response.getById(options.responseId);
  if (!response || !response.bodyPath) return [];
  const body = await fs.readFile(response.bodyPath, 'utf8').catch(() => '');
  return body.split('\n').filter((e: string) => e?.trim()).map((e: string) => JSON.parse(e)).reverse() || [];
};

export const curlBridge = {
  open: openCurlConnection,
  close: closeCurlConnection,
  closeAll: closeAllCurlConnections,
  readyState: { getCurrent: getCurlReadyState },
  event: { findMany },
};
