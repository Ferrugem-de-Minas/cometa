/**
 * Leitor de cURL do assistente. O comando é lido aqui, por inteiro e sem perder nada;
 * o Claude só vê um resumo com os segredos escondidos (ver secrets.ts).
 */
import type { RequestBody, RequestHeader, RequestParameter } from '../models/request';

export interface CurlRequest {
  method: string;
  url: string;
  parameters: RequestParameter[];
  headers: RequestHeader[];
  authentication: Record<string, any>;
  body: RequestBody;
  /** O que não deu para trazer do comando. */
  warnings: string[];
  /** Texto solto depois do comando, na mesma linha. */
  rest: string;
}

const SHORT_WITH_VALUE = new Set([...'XHdFubAeowmxcrTEKCDQUYyzPth']);
const LONG_SWITCHES = new Set([
  'get', 'head', 'location', 'insecure', 'silent', 'show-error', 'verbose', 'include', 'compressed', 'fail', 'globoff',
  'http1.0', 'http1.1', 'http2', 'http2-prior-knowledge', 'http3', 'ipv4', 'ipv6', 'no-buffer', 'no-keepalive',
  'location-trusted', 'path-as-is', 'progress-bar', 'remote-name', 'basic', 'digest', 'ntlm', 'negotiate', 'anyauth',
  'fail-with-body', 'no-progress-meter', 'tcp-nodelay', 'tlsv1.2', 'tlsv1.3', 'raw', 'ssl-reqd', 'create-dirs',
]);
const LONG_NAMES: Record<string, string> = {
  X: 'request', H: 'header', d: 'data', F: 'form', u: 'user', b: 'cookie', A: 'user-agent', e: 'referer', G: 'get', I: 'head',
};
/** Cabeçalhos que o navegador põe sozinho e que só atrapalham numa rota salva. */
const BROWSER_HEADER = /^(sec-ch-|sec-fetch-|content-length$|priority$|connection$|accept-encoding$)/i;

/** Separa as palavras como um shell: aspas, $'…', barra invertida. Para no fim do comando. */
export function tokenize(input: string): { tokens: string[]; end: number; closed: boolean } {
  const tokens: string[] = [];
  let word: string | null = null;
  let i = 0;
  const push = () => {
    if (word !== null) {
      tokens.push(word);
    }
    word = null;
  };
  while (i < input.length) {
    const ch = input[i];
    if (ch === '\\') {
      const eol = /^\\[ \t]*\r?\n/.exec(input.slice(i, i + 40));
      if (eol) {
        push();
        i += eol[0].length;
        continue;
      }
      word = (word ?? '') + (input[i + 1] ?? '');
      i += 2;
    } else if (ch === '\n' || ch === '`') {
      break;
    } else if (/\s/.test(ch)) {
      push();
      if (['&&', '||', '|', ';'].includes(tokens[tokens.length - 1])) {
        tokens.pop();
        return { tokens, end: i, closed: true };
      }
      i++;
    } else if (ch === "'" || (ch === '$' && input[i + 1] === "'")) {
      const ansi = ch === '$';
      i += ansi ? 2 : 1;
      let text = '';
      while (i < input.length && input[i] !== "'") {
        if (ansi && input[i] === '\\') {
          const [value, size] = ansiEscape(input.slice(i));
          text += value;
          i += size;
        } else {
          text += input[i++];
        }
      }
      if (i >= input.length) {
        return { tokens, end: i, closed: false };
      }
      word = (word ?? '') + text;
      i++;
    } else if (ch === '"') {
      i++;
      let text = '';
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\' && /["\\$`\n]/.test(input[i + 1] ?? '')) {
          text += input[i + 1] === '\n' ? '' : input[i + 1];
          i += 2;
        } else {
          text += input[i++];
        }
      }
      if (i >= input.length) {
        return { tokens, end: i, closed: false };
      }
      word = (word ?? '') + text;
      i++;
    } else {
      word = (word ?? '') + ch;
      i++;
    }
  }
  push();
  return { tokens, end: i, closed: true };
}

function ansiEscape(s: string): [string, number] {
  const code = /^\\(?:x([0-9a-f]{1,2})|u([0-9a-f]{1,4}))/i.exec(s);
  if (code) {
    return [String.fromCharCode(parseInt(code[1] || code[2], 16)), code[0].length];
  }
  const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t' };
  return [simple[s[1]] ?? s[1] ?? '', 2];
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
};

const splitPairs = (s: string) => s.split('&').filter(Boolean).map(pair => {
  const at = pair.indexOf('=');
  return at < 0 ? { name: decode(pair), value: '' } : { name: decode(pair.slice(0, at)), value: decode(pair.slice(at + 1)) };
});

const looksLikeJson = (s: string) => {
  try {
    return typeof JSON.parse(s) === 'object';
  } catch {
    return false;
  }
};

export function parseCurl(command: string): CurlRequest {
  return fromTokens(tokenize(command).tokens);
}

function fromTokens(tokens: string[]): CurlRequest {
  const flags: { name: string; value: string }[] = [];
  const positional: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.startsWith('--') && token.length > 2) {
      const name = token.slice(2);
      const next = tokens[i + 1];
      flags.push({ name, value: LONG_SWITCHES.has(name) || name.startsWith('no-') || next === undefined ? '' : tokens[++i] });
    } else if (token.startsWith('-') && token.length > 1) {
      for (let j = 1; j < token.length; j++) {
        const name = LONG_NAMES[token[j]] || token[j];
        if (SHORT_WITH_VALUE.has(token[j])) {
          flags.push({ name, value: token.slice(j + 1) || (tokens[++i] ?? '') });
          break;
        }
        flags.push({ name, value: '' });
      }
    } else {
      positional.push(token);
    }
  }
  const all = (name: string) => flags.filter(f => f.name === name).map(f => f.value);
  const has = (name: string) => flags.some(f => f.name === name);
  const warnings: string[] = [];

  let url = all('url')[0] ?? positional.shift() ?? '';
  if (!/^(https?:\/\/|\{\{)/i.test(url) && !/^(localhost|[\w-]+(\.[\w-]+)+)(:\d+)?([/?#]|$)/i.test(url)) {
    throw new Error('O cURL não tem uma URL válida.');
  }
  if (!/^(https?:\/\/|\{\{)/i.test(url)) {
    url = `http://${url}`;
  }
  url = url.replace(/#.*$/, '');
  const at = url.indexOf('?');
  const parameters: RequestParameter[] = at < 0 ? [] : splitPairs(url.slice(at + 1));
  if (at >= 0) {
    url = url.slice(0, at);
  }

  // Cabeçalhos
  let dropped = 0;
  let headers: RequestHeader[] = [];
  for (const line of all('header')) {
    const colon = line.indexOf(':');
    const name = (colon < 0 ? line.replace(/;$/, '') : line.slice(0, colon)).trim();
    if (!name || BROWSER_HEADER.test(name)) {
      dropped++;
      continue;
    }
    headers.push({ name, value: colon < 0 ? '' : line.slice(colon + 1).trim() });
  }
  if (dropped) {
    warnings.push(`${dropped} cabeçalho(s) automáticos do navegador ficaram de fora`);
  }
  const header = (name: string) => headers.find(h => h.name.toLowerCase() === name);
  const setDefault = (name: string, value: string) => {
    if (!header(name.toLowerCase())) {
      headers.push({ name, value });
    }
  };
  all('user-agent').forEach(v => setDefault('User-Agent', v));
  all('referer').forEach(v => setDefault('Referer', v));
  const cookies = all('cookie');
  const inline = cookies.filter(c => c.includes('='));
  if (inline.length < cookies.length) {
    warnings.push('o arquivo de cookies (-b) não foi lido');
  }
  if (inline.length) {
    const current = header('cookie');
    if (current) {
      current.value = [current.value, ...inline].join('; ');
    } else {
      headers.push({ name: 'Cookie', value: inline.join('; ') });
    }
  }

  // Autenticação
  let authentication: Record<string, any> = {};
  const bearer = /^Bearer\s+(.+)$/i.exec(header('authorization')?.value || '');
  if (bearer) {
    authentication = { type: 'bearer', token: bearer[1], prefix: '' };
    headers = headers.filter(h => h.name.toLowerCase() !== 'authorization');
  } else if (has('user')) {
    const [user, ...password] = all('user')[0].split(':');
    authentication = { type: has('digest') ? 'digest' : 'basic', username: user, password: password.join(':') };
  }

  // Corpo
  const data: string[] = [];
  for (const { name, value } of flags) {
    if (name === 'data-raw' || name === 'json') {
      data.push(value);
    } else if (name === 'data' || name === 'data-ascii' || name === 'data-binary') {
      if (value.startsWith('@')) {
        warnings.push(`o corpo vem do arquivo ${value.slice(1)}, que não foi lido`);
      } else {
        data.push(value);
      }
    } else if (name === 'data-urlencode') {
      const eq = value.indexOf('=');
      data.push(eq < 0 ? encodeURIComponent(value) : `${value.slice(0, eq)}${eq ? '=' : ''}${encodeURIComponent(value.slice(eq + 1))}`);
    }
  }
  if (has('json')) {
    setDefault('Content-Type', 'application/json');
    setDefault('Accept', 'application/json');
  }
  const form = [...all('form'), ...all('form-string')];
  const text = data.join('&');
  let body: RequestBody = {};
  if (data.length && has('get')) {
    parameters.push(...splitPairs(text));
  } else if (data.length) {
    if (!header('content-type')) {
      setDefault('Content-Type', looksLikeJson(text) ? 'application/json' : 'application/x-www-form-urlencoded');
    }
    const mimeType = header('content-type')!.value.split(';')[0].trim();
    body = mimeType === 'application/x-www-form-urlencoded' ? { mimeType, params: splitPairs(text) } : { mimeType, text };
  } else if (form.length) {
    // O limite (boundary) é gerado de novo a cada envio.
    headers = headers.filter(h => h.name.toLowerCase() !== 'content-type');
    headers.push({ name: 'Content-Type', value: 'multipart/form-data' });
    body = {
      mimeType: 'multipart/form-data',
      params: form.map(item => {
        const eq = item.indexOf('=');
        const name = item.slice(0, eq);
        const value = item.slice(eq + 1);
        return value.startsWith('@') ? { name, value: '', fileName: value.slice(1).split(';')[0], type: 'file' } : { name, value };
      }),
    };
  }

  const method = (all('request')[0] || (has('head') ? 'HEAD' : body.mimeType ? 'POST' : 'GET')).toUpperCase();
  return { method, url, parameters, headers, authentication, body, warnings, rest: positional.join(' ') };
}

/**
 * Tira os comandos cURL de uma mensagem. Cada um vira uma marca no texto, dada por `mark`,
 * e "curl" como palavra comum ("um curl que passei") continua no texto.
 */
export function extractCurls(text: string, mark: (curl: CurlRequest) => string): string {
  let out = '';
  let rest = text;
  while (true) {
    const found = /(^|[\s`(:$])curl(?=\s)/i.exec(rest);
    if (!found) {
      return out + rest;
    }
    const start = found.index + found[1].length;
    let curl: CurlRequest | null = null;
    let { tokens, end, closed } = tokenize(rest.slice(start));
    if (!closed) {
      // Aspas que nunca fecham: considera só a linha.
      const line = rest.slice(start).split('\n')[0];
      ({ tokens } = tokenize(line));
      end = line.length;
    }
    try {
      curl = fromTokens(tokens);
    } catch {
      // não é um comando
    }
    out += rest.slice(0, start);
    out += curl ? mark(curl) + (curl.rest ? ` ${curl.rest}` : '') : rest.slice(start, start + 4);
    rest = rest.slice(start + (curl ? end : 4));
  }
}
