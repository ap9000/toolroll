/** Archive ("/archive"): put-away tasks, with search, reason, who/when, and Restore. */
import { useState } from "react";
import type { BrowserArchiveView } from "../../browser-workspace.js";
import { KButton, KCount, KEmpty, KFilter, KLinkButton, KPageHeader, KRow, KSelect, RowStatusGlyph } from "../ui/kit/index.js";
import { PostForm } from "../ui/index.js";

export function ArchiveView({ view }: { view: BrowserArchiveView }) {
  const [query, setQuery] = useState(view.q);
  const needle = query.trim().toLowerCase();
  const visibleRows = needle === "" || needle === view.q.toLowerCase()
    ? view.rows
    : view.rows.filter(row => `${row.title} ${row.id} ${row.reason} ${row.by}`.toLowerCase().includes(needle));

  // An omitted scope would fall back to the shell's project, even when All was selected.
  const scope = view.project === null ? "scope" : "project";
  const value = view.project ?? "all";
  const suffix = `?${new URLSearchParams({ [scope]: value })}`;
  const empty = !view.q && !view.rows.length && !view.pages.first;
  const putAway = view.putAway && <KLinkButton label={view.putAway.label} href={view.putAway.href} />;

  return (
    <div className="so-home so-archive" data-kit-page data-archive-page="">
      <KPageHeader title="Archive" ctx={view.totalCount > 0 && <KCount n={view.totalCount} />} />
      {(view.projects || !empty) && (
        <form className="so-archive-search" method="GET" action="/archive">
          {view.projects && <KSelect aria-label="Project" value={view.project ?? ""}
            items={view.projects.map(one => [one.key, one.key ? one.label : "All projects"] as const)}
            onChange={event => {
              const project = view.projects?.find(one => one.key === event.target.value);
              if (project) window.location.assign(project.href);
            }} />}
          {!empty && <>
            <input type="hidden" name={scope} value={value} />
            {needle && <input type="hidden" name="q" value={query.trim()} />}
            <KFilter label="Search archive" value={query} onChange={setQuery} />
            {needle && query.trim() !== view.q && <KButton type="submit" label="Search" />}
            {(needle || view.q) && <KLinkButton variant="ghost" label="Clear" href={`/archive${suffix}`} />}
            {!needle && !view.q && putAway}
          </>}
        </form>
      )}

      {empty ? (
        <KEmpty title="No archived tasks" action={putAway ?? <KLinkButton label="Open Work" href={`/${suffix}`} />} />
      ) : visibleRows.length === 0 ? (
        <KEmpty title={needle || view.q ? "No matching tasks" : "No tasks on this page"} />
      ) : (
        <div className="so-work-list so-inset">
          <section data-archive-list="">
            {visibleRows.map(row => (
              <div key={row.id} className="so-work-row" data-archive-row={row.id}>
                <KRow
                  href={row.href}
                  chip={<RowStatusGlyph tone="" />}
                  title={row.title}
                  desc={[row.reason, row.project, `Archived by ${row.byKind === "tidy" ? "tidy" : row.by}`, row.age].filter(Boolean).join(" · ")}
                  action={row.restore && (
                    <PostForm action={row.restore.action}>
                      <input type="hidden" name="return" value={row.restore.returnTo} />
                      <KButton type="submit" sm label="Restore" data-restore={row.id} />
                    </PostForm>
                  )}
                />
              </div>
            ))}
          </section>
        </div>
      )}

      {(view.pages.first || view.pages.next) && (
        <p className="k-foot so-work-pages">
          {view.pages.first && <a href={view.pages.first}>First page</a>}
          {view.pages.first && view.pages.next && " · "}
          {view.pages.next && <a href={view.pages.next} rel="next">Next page</a>}
        </p>
      )}
    </div>
  );
}
