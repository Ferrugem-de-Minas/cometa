
import { getApiBaseURL, getClientString, getMockServiceURL, INSOMNIA_FETCH_TIME_OUT, PLAYWRIGHT } from '../common/constants';
import { generateId } from '../common/misc';
import { localApi } from '../tauri/local-account';

interface FetchConfig {
  method: 'POST' | 'PUT' | 'GET' | 'DELETE' | 'PATCH';
  path: string;
  sessionId: string | null;
  organizationId?: string | null;
  data?: unknown;
  retries?: number;
  origin?: string;
  headers?: Record<string, string>;
  onlyResolveOnSuccess?: boolean;
  timeout?: number;
}

export class ResponseFailError extends Error {
  constructor(msg: string, response: Response) {
    super(msg);
    this.response = response;
  }
  response;
  name = 'ResponseFailError';
}

// Adds headers, retries and opens deep links returned from the api
export async function insomniaFetch<T = void>({
  method,
  path,
  data,
  sessionId,
  organizationId,
  origin,
  headers,
  onlyResolveOnSuccess = false,
  timeout = INSOMNIA_FETCH_TIME_OUT,
}: FetchConfig): Promise<T> {
  // Cometa: there is no cloud backend, answer locally.
  if (!origin || origin === getApiBaseURL() || isKongCloud(origin)) {
    return localApi<T>(method, path);
  }
  // The built-in mock server is reached directly, without HTTP.
  if (origin.replace(/\/+$/, '') === getMockServiceURL()) {
    return localMockApi<T>(method, path, headers, data);
  }
  const config: RequestInit = {
    method,
    headers: {
      ...headers,
      'X-Insomnia-Client': getClientString(),
      'insomnia-request-id': generateId('desk'),
      'X-Origin': origin || getApiBaseURL(),
      ...(sessionId ? { 'X-Session-Id': sessionId } : {}),
      ...(data ? { 'Content-Type': 'application/json' } : {}),
      ...(organizationId ? { 'X-Insomnia-Org-Id': organizationId } : {}),
      ...(PLAYWRIGHT ? { 'X-Mockbin-Test': 'true' } : {}),
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
    signal: AbortSignal.timeout(timeout),
  };
  if (sessionId === undefined) {
    throw new Error(`No session ID provided to ${method}:${path}`);
  }

  try {
    const response = await fetch((origin || getApiBaseURL()) + path, config);
    const uri = response.headers.get('x-insomnia-command');
    if (uri) {
      window.main.openDeepLink(uri);
    }
    const isJson =
      response.headers.get('content-type')?.includes('application/json') ||
      path.match(/\.json$/);
    if (onlyResolveOnSuccess && !response.ok) {
      let errMsg = '';
      if (isJson) {
        try {
          const json = await response.json();
          if (typeof json?.message === 'string') {
            errMsg = json.message;
          }
        } catch (err) {}
      }
      throw new ResponseFailError(errMsg, response);
    }
    return isJson ? response.json() : response.text();
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('insomniaFetch timed out');
    } else {
      throw err;
    }
  }
}

const isKongCloud = (origin: string) => {
  try {
    const host = new URL(origin).hostname;
    return /(^|\.)(insomnia\.rest|konghq\.com)$/.test(host);
  } catch {
    return false;
  }
};

async function localMockApi<T>(method: string, path: string, headers?: Record<string, string>, data?: unknown): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  const reply = await invoke<{ status: number; headers: [string, string][]; body: string }>('mock_api', {
    method,
    path,
    headers: Object.entries(headers || {}),
    body: data === undefined ? null : JSON.stringify(data),
  });
  try {
    return JSON.parse(reply.body) as T;
  } catch {
    return reply.body as unknown as T;
  }
}
