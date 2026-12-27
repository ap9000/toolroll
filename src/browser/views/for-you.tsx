/** "Up first": linked tasks as one item, headed by what unblocks them. The engine decides the groups, their order and
 * every word (src/for-you.ts); this only draws them, on Work and in the phone's Needs-you sheet. */
import { useState } from "react";
import { createLazyStyleLoader } from "../lazy-style.js";
import type { ForYouGroup, ForYouRow, ForYouView } from "../../for-you.js";
import { KButton, KDisclose, KGroup, KLinkButton, RowStatusGlyph } from "../ui/kit/index.js";

/** Its stylesheet (scripts/browser-build.mjs LAZY_STYLES): loaded only where a group is drawn. */
declare const __SO_FOR_YOU_CSS__: string | undefined;
export const ensureStyles = createLazyStyleLoader(() => typeof __SO_FOR_YOU_CSS__ === "string" ? __SO_FOR_YOU_CSS__ : "", 2_000);

const Rows = ({ rows }: { rows: ForYouRow[] }) => rows.map(row =>
  <a key={row.id} className="so-fy-row" href={row.href} data-fy-row={row.id}><span className="so-fy-rt">{row.title}</span><span className="so-fy-s">{row.line}</span></a>);

function Waiting({ waiting }: { waiting: NonNullable<ForYouGroup["waiting"]> }) {
  const [open, setOpen] = useState(waiting.open);
  const [all, setAll] = useState(false);
  const { labels, rows, first, seeAll, more } = waiting;
  if (labels === null) return <div className="so-fy-wait"><Rows rows={rows} /></div>;
  return <div className="so-fy-wait"><KDisclose summary={open ? labels.open : labels.closed} open={open} onToggle={setOpen}>
    <Rows rows={all ? rows : rows.slice(0, first)} />
    {!all && seeAll !== null && <KButton variant="ghost" label={seeAll} onClick={() => setAll(true)} />}
    {(all || seeAll === null) && more !== null && <a className="so-fy-row so-fy-more" href={more.href}>{more.label}</a>}
  </KDisclose></div>;
}

/** `lead`: whether the first group's act is the page's main one (a task opened below has its own). */
export function ForYou({ view, lead = true }: { view: ForYouView; lead?: boolean }) {
  return <section className="so-fy" aria-label={view.labels.first} data-for-you={view.count}>
    <KGroup label={view.labels.first} />
    {view.groups.map((group, index) => <article key={group.id} className="so-fy-card" aria-label={group.title} data-fy={group.id} data-fy-kind={group.kind}>
      <div className="so-fy-head">
        {group.before && <p className="so-fy-s so-fy-before">{group.before.working && <RowStatusGlyph tone="live" small />}
          {group.before.href === null ? group.before.line : <a href={group.before.href}>{group.before.line}</a>}</p>}
        {group.project !== null && <p className="so-fy-p">{group.project}</p>}
        <h3 className="so-fy-t">{(group.kind === "failed" || group.kind === "review") && <RowStatusGlyph tone={group.kind === "failed" ? "failed" : "ask"} />}
          <a href={group.href}>{group.title}</a></h3>
        {group.sentence !== null && <p className="so-fy-s">{group.sentence}</p>}
        <KLinkButton variant={lead && index === 0 ? "primary" : "tinted"} label={group.action.label} href={group.action.href} aria-label={`${group.action.label}, ${group.title}`} />
      </div>
      {group.waiting !== null && <Waiting waiting={group.waiting} />}
    </article>)}
  </section>;
}
