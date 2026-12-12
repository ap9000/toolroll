/** List rows between hairlines under group headings. Rules: src/design/KIT.md; same markup as src/server/kit.ts. */
import type { ReactNode } from "react";
import type { ChipTone } from "../../../design/kit.js";
import { cn } from "./utils.js";

/** The row's leading status symbol (SF Symbols' circle family): its shape is scannable, its colour only where it means
 * something. Decorative: the row's words say the same thing. */
const GLYPH_PATHS: Record<string, string> = {
  failed: "M6.5 6.5l5 5m0-5l-5 5",
  done: "M5.6 9.2l2.3 2.3 4.5-4.9",
  live: "M9 4.2a4.8 4.8 0 1 1-4.8 4.8",
  needs: "M9 5.3v4.4m0 2.6v.1",
  ask: "M9 5.3v4.4m0 2.6v.1",
  muted: "M6 9h6",
};
export function RowStatusGlyph({ tone: given, verified }: { tone: ChipTone; verified?: boolean }) {
  // Verified work is the check; anything unknown is a quiet minus (an empty ring would read as a checkbox to tick).
  const tone = verified ? "done" : given || "muted";
  const filled = tone === "failed" || tone === "done" || tone === "needs";
  return <svg className="so-glyph" data-tone={tone} viewBox="0 0 18 18" width="18" height="18" aria-hidden="true">
    <circle cx="9" cy="9" r="7.6" className={filled ? "so-glyph-fill" : "so-glyph-ring"} />
    <path d={GLYPH_PATHS[tone]} className="so-glyph-mark" />
  </svg>;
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
