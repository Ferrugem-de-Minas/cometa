import { CookieJar } from 'tough-cookie';
import { expect, it, vi } from 'vitest';

import { cookiesFromJar } from '../../common/cookies';
import { curlRequest } from './http';

const invoke = vi.hoisted(() => vi.fn(async (..._args: any[]) => ({})));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../bridge/fs-core', () => ({ preloadFiles: vi.fn() }));
vi.mock('../env', () => ({ cometaEnv: { sep: '/' }, getPath: () => '/tmp' }));

it('manda o cookie de valor vazio com o campo value', async () => {
  const jar = new CookieJar();
  jar.setCookieSync('vazio=; Path=/', 'http://h.com');
  jar.setCookieSync('cheio=1; Path=/', 'http://h.com');
  const cookies = await cookiesFromJar(jar);
  expect(cookies.find(c => c.key === 'vazio')).not.toHaveProperty('value');

  await curlRequest({
    requestId: 'r', finalUrl: 'http://h.com', settings: {},
    req: { method: 'GET', headers: [], settingSendCookies: true, cookieJar: { cookies }, cookies: [{ name: 'extra' }] },
  });
  const { options } = invoke.mock.calls.find(c => c[0] === 'curl_request')![1];
  expect(options.cookies.map((c: any) => [c.key, c.value])).toEqual([['vazio', ''], ['cheio', '1']]);
  expect(options.extraCookies).toEqual([['extra', '']]);
});
