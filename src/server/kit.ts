/** The page and its no-script fallback share the same symbols, outside the React mount. */
import { KIT_ICONS, symbolShapes, type KitIcon } from "../design/kit-icons.js";
import { attributes, html, htmlString, type Html } from "../html.js";

const symbols = new Map((Object.keys(KIT_ICONS) as KitIcon[]).map(name => {
  const shapes = symbolShapes(name).map(([tag, attrs]) => {
    switch (tag) {
      case "circle": return html`<circle${attributes(attrs)}/>`;
      case "path": return html`<path${attributes(attrs)}/>`;
      case "rect": return html`<rect${attributes(attrs)}/>`;
    }
  });
  return [name, html`<symbol id="ki-${name}" viewBox="0 0 24 24">${shapes}</symbol>`];
}));

/** Only kit references cost bytes. Later views get the rest from the browser bundle. */
export function kitSprite(...parts: Html[]): Html {
  const used = new Set<KitIcon>();
  for (const part of parts) {
    for (const match of htmlString(part).matchAll(/<use href="#ki-([a-z-]+)"/g)) used.add(match[1] as KitIcon);
  }
  return html`<svg id="ki" width="0" height="0" aria-hidden="true" focusable="false">${[...used].map(name => symbols.get(name))}</svg>`;
}
