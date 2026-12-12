/**
 * Archive ("/archive"): the third place beside Work and Roadmap. Lists put-away
 * tasks (done with it, distinct from tasks moved to the Roadmap) with search,
 * reason, who/when, and Restore.
 */
import { useState, type FormEvent } from "react";
import type { BrowserArchiveView } from "../../browser-workspace.js";
import { KButton, KChip, KCount, KEmpty, KFilter, KLinkButton, KPageHeader, KRow, KSelect } from "../ui/kit/index.js";
import { PostForm } from "../ui/index.js";

export function ArchiveView({ view }: { view: BrowserArchiveView }) {
  const [query, setQuery] = useState(view.q);
  const needle = query.trim().toLowerCase();
  const visibleRows = needle === "" || needle === view.q.trim().toLowerCase()
    ? view.rows
    : view.rows.filter(row => `${row.title} ${row.id} ${row.reason} ${row.by}`.toLowerCase().includes(needle));

  const scope = new URLSearchParams(view.project === null ? { scope: "all" } : { project: view.project });
  const clear = `/archive?${scope}`;
  const empty = !view.totalCount && !view.q && !view.pages.first;
  const putAway = view.putAway && <KLinkButton sm label={view.putAway.label} href={view.putAway.href} />;
  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    const params = new URLSearchParams(scope);
    if (needle) params.set("q", query.trim());
    window.location.assign(`/archive?${params}`);
  };

  return (
    <div className="so-home so-archive" data-kit-page data-archive-page="">
      <KPageHeader title="Archive" ctx={view.totalCount > 0 && <KCount n={view.totalCount} />} />
      {(view.projects || !empty) && <form className="so-archive-search" method="GET" action="/archive" onSubmit={submitSearch}>
        {view.projects && <KSelect aria-label="Project" value={view.project ?? ""}
          items={view.projects.map(one => [one.key, one.key ? one.label : "All projects"] as const)}
          onChange={event => {
            const project = view.projects?.find(one => one.key === event.target.value);
            if (project) window.location.assign(project.href);
          }} />}
        {!empty && <>
          <KFilter label="Search archive" value={query} onChange={setQuery} />
          {needle && query.trim() !== view.q && <KButton sm type="submit" label="Search" />}
          {(view.q || needle) && <KLinkButton sm variant="ghost" label="Clear search" href={clear} />}
          {!view.q && !needle && putAway}
        </>}
      </form>}

      {empty ? (
        <KEmpty title="No archived tasks" action={putAway ?? <KLinkButton sm label="Open Work" href={`/?${scope}`} />} />
      ) : visibleRows.length === 0 ? (
        <KEmpty title="No matching tasks" />
      ) : (
        <div className="k-list" data-archive-list="">
          {visibleRows.map(row => (
            <div key={row.id} data-archive-row={row.id}>
              <KRow
                href={row.href}
                chip={<KChip word="Archived" />}
                title={row.title}
                desc={row.reason}
                meta={[row.project, row.byKind === "tidy" ? "Archived by tidy" : `Archived by ${row.by}`, row.age].filter(Boolean).join(" · ")}
                action={
                  row.restore === null ? undefined : (
                    <PostForm action={row.restore.action}>
                      <input type="hidden" name="return" value={row.restore.returnTo} />
                      <KButton type="submit" sm variant="outline" label="Restore" data-restore={row.id} />
                    </PostForm>
                  )
                }
              />
            </div>
          ))}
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
