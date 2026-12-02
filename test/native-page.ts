/**
 * A console document as a browser without script reads it. The server draws the workspace into the document
 * (src/workspace-ssr.ts) and keeps the native page whole inside one <noscript> (src/browser-shell.ts); this gives back
 * the document as it was before the server drew anything: the native page in the workspace's mount, beside its data
 * and scripts. A document the server did not draw comes back as it is.
 */
const DRAWN = /<div id="standing-orders-workspace" data-live-reader="stream" data-render="[^"]*">[\s\S]*?<noscript data-so-native>/;

export function nativePage(html: string): string {
  if (!DRAWN.test(html)) return html;
  const opened = html.replace(DRAWN, '<div id="standing-orders-workspace" data-live-reader="stream">');
  const end = opened.lastIndexOf("</noscript>");
  return `${opened.slice(0, end)}</div>${opened.slice(end + "</noscript>".length)}`;
}

/** The document as a browser with script first paints it: the server's drawing of the workspace beside its data and
 * scripts, the native page (whole inside its one <noscript>) left out. A document the server did not draw comes back as
 * it is. */
export function drawnPage(html: string): string {
  return html.replace(/<noscript data-so-native>[\s\S]*<\/noscript>/, "");
}
