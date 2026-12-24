import { useEffect, useState, type ReactNode } from "react";
import type { NoteItem, NoteText, WhatsNew } from "../../whats-new.js";
import { KDisclose, KPageHeader } from "../ui/kit/index.js";

const dateLabel = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
const fullDateLabel = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });
const seenKey = "toolroll.whats-new.seen";

function inline(text: NoteText): ReactNode {
  return text.map((part, i) => typeof part === "string" ? part
    : "code" in part ? <code key={i}>{part.code}</code> : <strong key={i}>{inline(part.strong)}</strong>);
}

function Items({ items, Heading = "h3" }: { items: NoteItem[]; Heading?: "h3" | "h4" }) {
  return items.map(({ title, sentence }, i) => <div key={i}>
    {title && <Heading>{inline(title)}</Heading>}
    {sentence.length > 0 && <p>{inline(sentence)}</p>}
  </div>);
}

export function WhatsNewView({ view }: { view: WhatsNew }) {
  const { days, before, earlier } = view;
  const newest = days[0]?.date;
  const [seen, setSeen] = useState<string | null>(null);
  useEffect(() => {
    if (!newest) return;
    try {
      // Snapshot even a first visit ("") before advancing the date for the next tab.
      const last = localStorage.getItem(seenKey) ?? "";
      const previous = sessionStorage.getItem(seenKey) ?? last;
      sessionStorage.setItem(seenKey, previous);
      setSeen(previous);
      if (!before && last < newest) localStorage.setItem(seenKey, newest);
    } catch { /* Reading still works with storage disabled. */ }
  }, [newest, before]);
  const boundary = seen && (!before || seen < before) ? days.find(day => day.date <= seen) : undefined;
  // Nothing new: no line above the newest day.
  const divider = !before && boundary === days[0] ? undefined : boundary;

  return <>
    <KPageHeader title="What's new" />
    <div className="whats-new">
      {!days.length && <p>No updates to show yet.</p>}
      {days.map(day => <section key={day.date}>
        {day === divider && <p className="whats-new-seen">You've seen the updates below</p>}
        <header>
          <h2><time dateTime={day.date}>
            {(day.date.startsWith(`${view.currentYear}-`) ? dateLabel : fullDateLabel).format(new Date(day.date))}
          </time></h2>
          <small>{day.firstVersion === day.lastVersion ? day.firstVersion : day.firstVersion + " to " + day.lastVersion}</small>
        </header>
        <div className="whats-new-items">
          {day.actions.length > 0 && <div className="whats-new-actions">
            <h3>Action needed</h3>
            <Items items={day.actions} Heading="h4" />
          </div>}
          <Items items={day.additions} />
          {day.improvements.length > 0 && <KDisclose summary={`Improvements · ${day.improvements.length}`}
            open={!day.additions.length && !day.actions.length}>
            <div className="whats-new-items"><Items items={day.improvements} /></div>
          </KDisclose>}
        </div>
      </section>)}
      <nav className="whats-new-more" aria-label="More updates">
        {earlier && <a className="k-link" href={`/whats-new?before=${earlier}`}>Show earlier</a>}
        <a className="k-link" href="https://github.com/ap9000/toolroll/releases">All release notes</a>
      </nav>
    </div>
  </>;
}
