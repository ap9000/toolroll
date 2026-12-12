/** List rows between hairlines under group headings. Rules: DESIGN.md; same markup as src/server/kit.ts. */
import type { ReactNode } from "react";
import type { ChipTone } from "../../../design/kit.js";
import { VOCABULARY } from "../../../design/vocabulary.js";
import { cn } from "./utils.js";
import { KIcon } from "./k-icon.js";

const { status } = VOCABULARY;
const byTone = { needs: status.needsYou, ask: status.needsYou, live: status.building,
  done: status.complete, failed: status.failed, "": status.waiting };

/** Keep a machine check distinct from a person's completion. */
export function RowStatusGlyph({ tone, verified, word }: { tone: ChipTone; verified?: boolean; word?: string }) {
  const state = Object.values(status).find(one => one.word === word);
  const mark = tone === "failed" ? status.failed : state ?? (verified ? status.ready : byTone[tone]);
  return <span className={`so-glyph so-glyph-${verified ? "done" : tone || "muted"}`} aria-hidden="true">
    <KIcon mark={mark} />
  </span>;
}

/** A group heading with its count; `right` puts one quiet tool at its end (an Add button, a window choice). */
export const KGroup = ({ label, count, right, id }: { label: ReactNode; count?: ReactNode; right?: ReactNode; id?: string }) =>
  <h2 className="k-grp" id={id}>{label}{count}{right !== undefined && <><span className="k-grow" />{right}</>}</h2>;

/** A list row: chip · title (the whole row is the link) · one muted line · meta · one action in one column. A row
 * with no `href` (a thing that has no page of its own, such as a computer) shows its title as text: its action is the
 * way in. A text action names the link itself. A separate control stays independent. */
export function KRow({ href, chip, title, desc, meta, action, wait, message, "aria-label": label }: { "aria-label"?: string | undefined; href?: string; chip: ReactNode; title: string; desc?: ReactNode; meta?: ReactNode; action?: ReactNode; wait?: boolean; message?: ReactNode }) {
  const linkAction = href !== undefined && typeof action === "string" ? action : null;
  return <div className={cn("k-row", wait && "wait", href === undefined && "k-row-static")}>
    <span className="k-row-c">{chip}</span>
    {href === undefined ? <span className="k-row-t">{title}</span>
      : <a className="k-row-t" href={href} aria-label={linkAction ? `${title}, ${linkAction}` : label}>{title}</a>}
    <span className="k-row-d">{desc}</span>
    <span className="k-row-m">{meta}</span><span className="k-row-a">{!linkAction && action}</span>{message && <div className="k-row-msg">{message}</div>}
  </div>;
}
