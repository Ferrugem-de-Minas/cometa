/**
 * Interface language: Portuguese when the system is in Portuguese, English otherwise.
 * It is fixed when the app opens, so texts can also live in module-level constants.
 */
const pt = import.meta.env.MODE === 'test' || navigator.language.toLowerCase().startsWith('pt');

export const locale = pt ? 'pt-BR' : 'en-US';

if (typeof document !== 'undefined') document.documentElement.lang = locale;

/** Picks the text in the interface language. Both versions stay side by side in the code. */
export function tr(portuguese: string, english: string): string {
  return pt ? portuguese : english;
}
