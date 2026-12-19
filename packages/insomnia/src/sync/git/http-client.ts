import type { GitHttpRequest, GitHttpResponse, HttpClient } from 'isomorphic-git';

/*
 * This is a client for isomorphic-git {@link https://isomorphic-git.org/docs/en/http}
 *
 * Cometa: the request goes through Rust (src-tauri/src/githttp.rs), because a webview fetch to a
 * Git host is blocked by CORS.
 */
async function collect(body: GitHttpRequest['body']): Promise<Uint8Array | null> {
  if (!body) {
    return null;
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
  }
  const size = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

async function request({ url, method = 'GET', headers = {}, body }: GitHttpRequest): Promise<GitHttpResponse> {
  const { invoke } = await import('@tauri-apps/api/core');
  const bytes = await collect(body);
  const res = await invoke<{ url: string; method: string; statusCode: number; statusMessage: string; headers: [string, string][]; body: string }>('git_http', {
    request: {
      url,
      method,
      headers: Object.entries(headers),
      body: bytes ? Buffer.from(bytes).toString('base64') : null,
    },
  });
  const responseHeaders: Record<string, string> = {};
  for (const [k, v] of res.headers) {
    responseHeaders[k] = responseHeaders[k] ? `${responseHeaders[k]}, ${v}` : v;
  }
  const data = new Uint8Array(Buffer.from(res.body, 'base64'));
  return {
    url: res.url,
    method: res.method,
    statusCode: res.statusCode,
    statusMessage: res.statusMessage,
    headers: responseHeaders,
    body: [data] as any,
  };
}

export const httpClient: HttpClient = { request };
