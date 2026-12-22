import { describe, expect, it } from 'vitest';

import { withBase } from './response-web-view';

describe('withBase()', () => {
  const base = '<base href="http://a.test/x?a=1&amp;b=2">';
  const url = 'http://a.test/x?a=1&b=2';

  it('goes at the start of the head', () => {
    expect(withBase('<!DOCTYPE html><html><HEAD lang="en"><title>x</title>', url)).toBe(`<!DOCTYPE html><html><HEAD lang="en">${base}<title>x</title>`);
  });
  it('works without a head and does not confuse it with <header>', () => {
    expect(withBase('<!doctype html><header>x</header>', url)).toBe(`<!doctype html>${base}<header>x</header>`);
    expect(withBase('<p>x</p>', url)).toBe(`${base}<p>x</p>`);
  });
  it('does not let the address close the attribute', () => {
    expect(withBase('', 'http://a.test/"><script>')).toBe('<base href="http://a.test/&quot;><script>">');
  });
});
