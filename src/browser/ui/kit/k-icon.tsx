/** One 24×24 stroke icon from the document sprite (src/server/kit.ts). */
import { KIT_ICONS, symbolShapes, type KitIcon } from "../../../design/kit.js";
import { VOCABULARY } from "../../../design/vocabulary.js";
import { cn } from "./utils.js";

type Status = typeof VOCABULARY.status;
type Mark = Status[keyof Status] | typeof VOCABULARY.marks["passed" | "failed" | "running"];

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

export function KIcon(props: ({ name: KitIcon } | { mark: Mark }) & { small?: boolean; className?: string }) {
  const mark = "mark" in props ? props.mark : undefined;
  const name = "name" in props ? props.name : props.mark.web;
  return <svg className={cn("k-i", props.small && "k-i-sm", mark?.filled && "k-i-filled", props.className)}
    data-role={mark?.role} data-icon={name} aria-hidden="true" focusable="false">
    <use href={`#ki-${name}`} />
  </svg>;
}
