/** One 24×24 stroke icon from the document sprite (src/server/kit.ts). */
import { type KitIcon } from "../../../design/kit.js";
import { VOCABULARY } from "../../../design/vocabulary.js";
import { cn } from "./utils.js";

type Status = typeof VOCABULARY.status;
type Mark = Status[keyof Status] | typeof VOCABULARY.marks["passed" | "failed" | "running"];

export function KIcon(props: ({ name: KitIcon } | { mark: Mark }) & { small?: boolean; className?: string }) {
  const mark = "mark" in props ? props.mark : undefined;
  const name = "name" in props ? props.name : props.mark.web;
  return <svg className={cn("k-i", props.small && "k-i-sm", mark?.filled && "k-i-filled", props.className)}
    data-role={mark?.role} data-icon={name} aria-hidden="true" focusable="false">
    <use href={`#ki-${name}`} />
  </svg>;
}
