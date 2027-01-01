import { KIT_ICONS, symbolShapes, type KitIcon } from "../design/kit-icons.js";

/** Install symbols for in-place navigation without touching any server-rendered instance. */
export function completeKitSprite() {
  const sprite = document.getElementById("ki");
  if (!sprite) return;
  const ns = "http://www.w3.org/2000/svg";
  for (const name of Object.keys(KIT_ICONS) as KitIcon[]) {
    if (document.getElementById("ki-" + name)) continue;
    const symbol = document.createElementNS(ns, "symbol");
    symbol.id = "ki-" + name;
    symbol.setAttribute("viewBox", "0 0 24 24");
    for (const [tag, attrs] of symbolShapes(name)) {
      const shape = document.createElementNS(ns, tag);
      for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, String(value));
      symbol.append(shape);
    }
    sprite.append(symbol);
  }
}
