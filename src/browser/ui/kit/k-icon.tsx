/** One 24×24 stroke icon from the kit set (src/design/kit.ts KIT_ICONS). Rules: DESIGN.md; same markup as src/server/kit.ts. */
import { createElement } from "react";
import { KIT_ICONS, type IconShape, type KitIcon } from "../../../design/kit.js";
import { VOCABULARY } from "../../../design/vocabulary.js";
import { cn } from "./utils.js";

type Status = typeof VOCABULARY.status;
type Mark = Status[keyof Status] | typeof VOCABULARY.marks["passed" | "failed" | "running"];

export function KIcon(props: ({ name: KitIcon } | { mark: Mark }) & { small?: boolean }) {
  const { small } = props;
  const mark = "mark" in props ? props.mark : undefined;
  const name = "name" in props ? props.name : props.mark.web;
  return <svg className={cn("k-i", small && "k-i-sm", mark?.filled && "k-i-filled")}
    data-role={mark?.role} data-icon={name} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    {(KIT_ICONS[name] as readonly IconShape[]).map((shape, index) => createElement(shape[0], { key: index, ...shape[1] }))}
  </svg>;
}
