/** List rows between hairlines under group headings. Rules: DESIGN.md; same markup as src/server/kit.ts. */
import type { ReactNode } from "react";
import { statusStateOf, type ChipTone, type StatusState } from "../../../design/kit.js";
import { VOCABULARY } from "../../../design/vocabulary.js";
import { cn } from "./utils.js";
import { KIcon } from "./k-icon.js";

const { status } = VOCABULARY;
const STATE_MARK = {
  working: status.building,
  needs: status.needsYou,
  error: status.failed,
  done: status.complete,
} as const;
const STATE_CLASS = {
  working: "live",
  needs: "needs",
  error: "failed",
  done: "done",
} as const;

export type RowStatus = { tone: ChipTone; verified?: boolean; word?: string; state?: StatusState; small?: boolean; className?: string };

/** One status glyph on web: four active filled-circle states (Working, Needs you, Error, Done); idle renders nothing. */
export function RowStatusGlyph(props: RowStatus) {
  const state = props.state ?? statusStateOf(props);
  if (state === "idle") return null;
  return <KIcon mark={STATE_MARK[state]} {...(props.small ? { small: true } : {})}
    className={cn("so-glyph", `so-glyph-${STATE_CLASS[state]}`, props.className)} />;
}

/** A group heading with its count; `right` puts one quiet tool at its end (an Add button, a window choice). */
export const KGroup = ({ label, count, right, id }: { label: ReactNode; count?: ReactNode; right?: ReactNode; id?: string }) =>
  <h2 className="k-grp" id={id}>{label}{count}{right !== undefined && <><span className="k-grow" />{right}</>}</h2>;

/** A list row: chip · title (the whole row is the link) · one muted line · meta · one action in one column. A row
 * with no `href` (a thing that has no page of its own, such as a computer) shows its title as text: its action is the
 * way in. A text action names the link itself. A separate control stays independent. */
export function KRow({ href, chip, glyph, title, desc, meta, action, wait, message, "aria-label": label }:
  ({ chip: ReactNode; glyph?: never } | { glyph: RowStatus; chip?: never }) &
  { "aria-label"?: string | undefined; href?: string; title: string; desc?: ReactNode; meta?: ReactNode; action?: ReactNode; wait?: boolean; message?: ReactNode }) {
  const linkAction = href !== undefined && typeof action === "string" ? action : null;
  return <div className={cn("k-row", wait && "wait", href === undefined && "k-row-static")}>
    <span className="k-row-c">{glyph ? <RowStatusGlyph {...glyph} /> : chip}</span>
    {href === undefined ? <span className="k-row-t">{title}</span>
      : <a className="k-row-t" href={href} aria-label={linkAction ? `${title}, ${linkAction}` : label}>{title}</a>}
    <span className="k-row-d">{desc}</span>
    <span className="k-row-m">{meta}</span>
    {(!glyph || (action != null && !linkAction)) && <span className="k-row-a">{!linkAction && action}</span>}
    {message && <div className="k-row-msg">{message}</div>}
  </div>;
}
