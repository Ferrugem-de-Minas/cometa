import React, { type FC, useMemo } from 'react';

interface Props {
  body: string;
  url: string;
}

/** Makes relative addresses of the page point to the server it came from. */
export function withBase(body: string, url: string) {
  const base = `<base href="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`;
  // Before <html> or <head> the browser would ignore the doctype or open a second <head>.
  const tag = /<head(\s[^>]*)?>/i.exec(body) || /<html(\s[^>]*)?>/i.exec(body) || /<!doctype[^>]*>/i.exec(body);
  const at = tag ? tag.index + tag[0].length : 0;
  return body.slice(0, at) + base + body.slice(at);
}

/**
 * Cometa: upstream used Electron's <webview>, which does not exist here. The empty sandbox keeps the
 * page away from the app, its files and its storage, and does not run its scripts.
 */
export const ResponseWebView: FC<Props> = ({ body, url }) => {
  const html = useMemo(() => withBase(body, url), [body, url]);
  return (
    <iframe
      data-testid="ResponseWebView"
      title="Response preview"
      className="w-full h-full border-0 bg-white"
      sandbox=""
      referrerPolicy="no-referrer"
      srcDoc={html}
    />
  );
};
