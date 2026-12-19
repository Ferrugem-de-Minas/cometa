/**
 * Replacement for upstream's main/network/libcurl-promise.ts.
 *
 * The request is prepared here (headers, AWS signature, body description) with
 * the same rules upstream used for libcurl, then sent by the Rust HTTP engine
 * (src-tauri/src/http.rs), which returns the same CurlRequestOutput shape.
 */
import { invoke } from '@tauri-apps/api/core';

import { preloadFiles } from '../bridge/fs-core';
import aws4 from 'aws4';
import clone from 'clone';

import {
  AUTH_AWS_IAM,
  AUTH_DIGEST,
  AUTH_NTLM,
  CONTENT_TYPE_FORM_DATA,
  CONTENT_TYPE_FORM_URLENCODED,
} from '../../common/constants';
import {
  getContentTypeHeader,
  getHostHeader,
  hasAcceptEncodingHeader,
  hasAcceptHeader,
  hasAuthHeader,
  hasContentTypeHeader,
} from '../../common/misc';
import { cometaEnv, getPath } from '../env';

export const DEFAULT_BOUNDARY = 'X-COMETA-BOUNDARY';
const DISABLE_HEADER_VALUE = '__Di$aB13d__';

type BodyPayload =
  | { type: 'none' }
  | { type: 'text'; text: string }
  | { type: 'file'; path: string }
  | { type: 'multipart'; params: { name: string; value: string; type?: string; fileName?: string; multiline?: string | boolean }[] };

function describeBody(body: any, method: string): { payload: BodyPayload; requestBody?: string; requestBodyPath?: string } {
  if (body.mimeType === CONTENT_TYPE_FORM_DATA) {
    return { payload: { type: 'multipart', params: body.params || [] }, requestBodyPath: 'multipart' };
  }
  if (body.fileName) {
    return { payload: { type: 'file', path: body.fileName }, requestBodyPath: body.fileName };
  }
  if (body.mimeType === CONTENT_TYPE_FORM_URLENCODED) {
    const usp = new URLSearchParams();
    (body.params || []).forEach((p: { name: string; value: any; disabled?: boolean }) => {
      if (!p.disabled) usp.append(p.name, p?.value || '');
    });
    const text = usp.toString();
    return { payload: { type: 'text', text }, requestBody: text };
  }
  const expectsBody = ['POST', 'PUT', 'PATCH'].includes(method.toUpperCase());
  if (typeof body.mimeType === 'string' || expectsBody) {
    const text = body.text || '';
    return { payload: { type: 'text', text }, requestBody: text };
  }
  return { payload: { type: 'none' } };
}

function getAwsAuthHeaders(o: {
  authentication: any;
  url: string;
  method: string;
  hostHeader?: string;
  contentTypeHeader?: string;
  body?: string;
}) {
  const u = new URL(o.url);
  const onlyContentTypeHeader = o.contentTypeHeader ? { 'content-type': o.contentTypeHeader } : {};
  const { service, region, accessKeyId, secretAccessKey, sessionToken } = o.authentication;
  const signature = aws4.sign(
    {
      service,
      region,
      body: o.body,
      method: o.method,
      headers: onlyContentTypeHeader,
      path: u.pathname + u.search || undefined,
      host: o.hostHeader || u.host || undefined,
    },
    { accessKeyId, secretAccessKey, sessionToken },
  );
  if (!signature.headers) return [];
  return Object.entries(signature.headers)
    .filter(([name]) => name !== 'content-type')
    .map(([name, value]) => ({ name, value }));
}

/** Same rules as upstream parse-header-strings.ts, returning curl-style header strings. */
function buildHeaderStrings(req: any, finalUrl: string, requestBody: string | undefined, requestBodyPath: string | undefined, authHeader?: { name: string; value: string }) {
  const headers = clone(req.headers || []);
  const { authentication = {}, method } = req;
  const isDigest = authentication.type === AUTH_DIGEST;
  const isNTLM = authentication.type === AUTH_NTLM;
  const isAWSIAM = authentication.type === AUTH_AWS_IAM;
  if (!hasAuthHeader(headers) && !authentication.disabled && !isAWSIAM && !isDigest && !isNTLM && authHeader) {
    headers.push(authHeader);
  }
  if (isAWSIAM && !authentication.disabled) {
    getAwsAuthHeaders({
      authentication,
      url: finalUrl,
      hostHeader: getHostHeader(headers)?.value,
      contentTypeHeader: getContentTypeHeader(headers)?.value,
      body: requestBody,
      method,
    }).forEach(h => headers.push(h));
  }
  if (req.body?.mimeType === CONTENT_TYPE_FORM_DATA && requestBodyPath) {
    const ct = getContentTypeHeader(headers);
    if (ct) ct.value = `multipart/form-data; boundary=${DEFAULT_BOUNDARY}`;
    else headers.push({ name: 'Content-Type', value: `multipart/form-data; boundary=${DEFAULT_BOUNDARY}` });
  }
  if (!hasAcceptHeader(headers)) headers.push({ name: 'Accept', value: '*/*' });
  if (!hasAcceptEncodingHeader(headers)) headers.push({ name: 'Accept-Encoding', value: DISABLE_HEADER_VALUE });
  if (!hasContentTypeHeader(headers)) headers.push({ name: 'content-type', value: DISABLE_HEADER_VALUE });

  return headers
    .filter((h: any) => h.name && !h.disabled)
    .filter((h: any) => h.value !== DISABLE_HEADER_VALUE)
    .map(({ name, value }: any) => [name, value ?? ''] as [string, string]);
}

export async function curlRequest(options: any) {
  const { requestId, req, finalUrl, settings, certificates, caCertficatePath, socketPath, authHeader } = options;
  try {
    const { payload, requestBody, requestBodyPath } = describeBody(req.body || {}, req.method || 'GET');
    const headers = buildHeaderStrings(req, finalUrl, requestBody, requestBodyPath, authHeader);
    const sep = cometaEnv.sep;
    const responsesDir = getPath('userData') + sep + 'responses';
    const followRedirects = ({ off: false, on: true, global: settings.followRedirects } as Record<string, boolean>)[req.settingFollowRedirects] ?? true;

    const auth = req.authentication || {};
    const jarCookies = req.settingSendCookies ? (req.cookieJar?.cookies || []) : [];
    const extraCookies = req.settingSendCookies ? (req.cookies || []) : [];

    const result: any = await invoke('curl_request', {
      options: {
        requestId,
        method: (req.method || 'GET').toUpperCase(),
        url: finalUrl,
        headers,
        body: payload,
        boundary: DEFAULT_BOUNDARY,
        responsesDir,
        socketPath: socketPath || null,
        userAgent: req.suppressUserAgent ? '' : null,
        followRedirects,
        maxRedirects: settings.maxRedirects ?? -1,
        timeoutMs: settings.timeout ?? 0,
        validateSsl: settings.validateSSL ?? true,
        preferredHttpVersion: settings.preferredHttpVersion || 'default',
        maxTimelineDataSizeKb: settings.maxTimelineDataSizeKB || 10,
        proxy: {
          enabled: !!settings.proxyEnabled,
          http: settings.httpProxy || '',
          https: settings.httpsProxy || '',
          noProxy: settings.noProxy || '',
        },
        sendCookies: !!req.settingSendCookies,
        cookies: jarCookies.map((c: any) => ({
          key: c.key || '',
          // O tough-cookie não grava campos com o valor padrão: cookie vazio vem sem `value`.
          value: c.value ?? '',
          domain: c.domain || '',
          path: c.path || '/',
          secure: !!c.secure,
          httpOnly: !!c.httpOnly,
          hostOnly: !!c.hostOnly,
          expires: c.expires && !isNaN(new Date(c.expires).getTime()) ? new Date(c.expires).toUTCString() : null,
        })),
        extraCookies: extraCookies.map((c: any) => [c.name || '', c.value ?? '']),
        auth: {
          type: auth.disabled || hasAuthHeader(req.headers || []) ? 'none' : auth.type || 'none',
          username: auth.username || '',
          password: auth.password || '',
          domain: auth.domain || '',
          workstation: auth.workstation || '',
        },
        certificates: (certificates || [])
          .filter((c: any) => !c.disabled)
          .map((c: any) => ({ cert: c.cert || null, key: c.key || null, pfx: c.pfx || null, passphrase: c.passphrase || null })),
        caCertPath: caCertficatePath || null,
      },
    });
    // Load the new body into the file cache: several viewers read it synchronously.
    const bodyPath = result?.responseBodyPath || result?.patch?.bodyPath;
    if (bodyPath && (result?.patch?.bytesContent ?? 0) < 8 * 1024 * 1024) {
      await preloadFiles([bodyPath]).catch(() => {});
    }
    return result;
  } catch (err: any) {
    const error = typeof err === 'string' ? err : err?.message || 'Something went wrong';
    return {
      patch: { statusMessage: 'Error', error, elapsedTime: 0 },
      debugTimeline: [],
      headerResults: [{ version: '', code: 0, reason: '', headers: [] }],
    };
  }
}

export async function cancelCurlRequest(requestId: string) {
  await invoke('cancel_curl_request', { requestId });
}
