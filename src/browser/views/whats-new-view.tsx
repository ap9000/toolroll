import { GlassPreview } from "../ui/glass-shelf.js";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { compareVersions, versionPattern, type NoteItem, type NoteText, type WhatsNew } from "../../whats-new.js";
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
  const { versions, before, earlier } = view;
  const newest = versions[0]?.version;
  const [seen, setSeen] = useState<string | null>(null);
  useEffect(() => {
    if (!newest) return;
    try {
      // Snapshot even a first visit ("") before advancing the version for the next tab.
      const last = localStorage.getItem(seenKey) ?? "";
      const saved = sessionStorage.getItem(seenKey) ?? last;
      // A date from the old page covers every release that day.
      const previous = /^\d{4}-\d\d-\d\d$/.test(saved)
        ? versions.find(v => v.date <= saved)?.version ?? saved : saved;
      sessionStorage.setItem(seenKey, previous);
      setSeen(previous);
      if (!before && (!versionPattern.test(last) || compareVersions(last, newest) < 0)) localStorage.setItem(seenKey, newest);
    } catch { /* Reading still works with storage disabled. */ }
  }, [newest, before, versions]);
  const boundary = seen && versionPattern.test(seen) && (!before || compareVersions(seen, before) < 0)
    ? versions.find(v => compareVersions(v.version, seen) <= 0) : undefined;
  const divider = !before && boundary === versions[0] ? undefined : boundary;

  return <>
    <KPageHeader title="What's new" />
    <div className="whats-new">
      {!versions.length && <p>No updates to show yet.</p>}
      {versions.map(entry => {
        const { version, date, actions, additions, improvements } = entry;
        const Preview = !before && version === newest ? GlassPreview : "section";
        const onlyImprovements = !actions.length && !additions.length;
        return <Fragment key={version}>
          {entry === divider && <p className="whats-new-seen">You've seen the updates below</p>}
          <Preview>
            <header>
              <h2>{version}</h2>
              <time dateTime={date}>
                {(date.startsWith(`${view.currentYear}-`) ? dateLabel : fullDateLabel).format(new Date(date))}
              </time>
            </header>
            {actions.length > 0 && <div className="whats-new-group">
              <h3>Action needed</h3>
              <div className="whats-new-items"><Items items={actions} Heading="h4" /></div>
            </div>}
            <Items items={additions} />
            {improvements.length > 0 && (onlyImprovements
              ? <div className="whats-new-group">
                <h3>Improvements</h3>
                <div className="whats-new-items"><Items items={improvements} Heading="h4" /></div>
              </div>
              : <KDisclose summary={`Improvements · ${improvements.length}`}>
                <div className="whats-new-items"><Items items={improvements} /></div>
              </KDisclose>)}
          </Preview>
        </Fragment>;
      })}
      <nav className="whats-new-more" aria-label="More updates">
        {earlier && <a className="k-link" href={`/whats-new?before=${earlier}`}>Show earlier</a>}
        <a className="k-link" href="https://github.com/ap9000/toolroll/releases">All release notes</a>
      </nav>
    </div>
  </>;
}
