/** Esconde tokens, senhas e cookies de tudo o que vai para o Claude. */
export const HIDDEN = '‹oculto›';

const SECRET_NAME = /token|secret|segredo|senha|passw|pwd|api[-_]?key|authoriz|credential|cookie|session|jwt|signature|private[-_]?key|^auth$|^key$|^pass$/i;
const SECRET_VALUE = /eyJ[\w-]{8,}\.[\w-]+\.?[\w-]*|\b(?:sk|pk|rk|ghp|gho|xox[a-z]|AKIA)[-_]?[\w-]{14,}|(?<=\b(?:Bearer|Basic)\s+)[\w.+/=-]{8,}/g;
const TEMPLATE_ONLY = /^(\w+\s+)?(\{\{[^}]*\}\}|\{%[^%]*%\})$/;

export function maskValue(name: string, value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  if (!text || TEMPLATE_ONLY.test(text.trim())) {
    return text;
  }
  return SECRET_NAME.test(name) ? HIDDEN : maskText(text);
}

export function maskText(text: string): string {
  return text.replace(SECRET_VALUE, HIDDEN);
}

export function maskUrl(url: string): string {
  return maskText(url
    .replace(/\/\/[^/@\s{}]+@/, `//${HIDDEN}@`)
    .replace(/([?&])([^=&#]+)=([^&#]*)/g, (_, sep, name, value) => `${sep}${name}=${maskValue(name, value)}`));
}

export function maskBody(text: string): string {
  try {
    return JSON.stringify(walk(JSON.parse(text)));
  } catch {
    // JSON com template ({{ _.x }} sem aspas) ou texto comum: esconde por nome de campo.
    return maskText(text.replace(/("([^"]+)"\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (_, head, name, value) => `${head}"${maskValue(name, value)}"`));
  }
}

/** Em scripts: `senha = 'x'`, `token: "x"` e `set('token', 'x')`. */
export function maskScript(code: string): string {
  const hide = (all: string, head: string, name: string, quote: string, value: string) => (SECRET_NAME.test(name) && !TEMPLATE_ONLY.test(value) && value ? `${head}${quote}${HIDDEN}${quote}` : all);
  return maskText(code
    .replace(/(([\w$-]+)["'`]?\s*(?:[:=]|===?|!==?)\s*)(["'`])((?:\\.|(?!\3)[^\\])*)\3/g, hide)
    .replace(/(\(\s*["'`]([\w.-]+)["'`]\s*,\s*)(["'`])((?:\\.|(?!\3)[^\\])*)\3/g, hide));
}

function walk(value: any, name = ''): any {
  if (Array.isArray(value)) {
    return value.map(v => walk(v, name));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
  }
  return typeof value === 'string' || (typeof value === 'number' && SECRET_NAME.test(name)) ? maskValue(name, value) : value;
}
