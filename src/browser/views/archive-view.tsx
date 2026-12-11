/**
 * Archive ("/archive"): the third place beside Work and Roadmap. Lists put-away
 * tasks (done with it, distinct from tasks moved to the Roadmap) with search,
 * reason, who/when, and Restore.
 */
import { useState, type FormEvent } from "react";
import type { BrowserArchiveView } from "../../browser-workspace.js";
import { KButton, KChip, KCount, KEmpty, KFilter, KLinkButton, KLinkSeg, KPageHeader, KRow } from "../ui/kit/index.js";
import { PostForm } from "../ui/index.js";

export function ArchiveView({ view }: { view: BrowserArchiveView }) {
  const [query, setQuery] = useState(view.q);
  const needle = query.trim().toLowerCase();
  const visibleRows = needle === "" || needle === view.q.trim().toLowerCase()
    ? view.rows
    : view.rows.filter(row => `${row.title} ${row.id} ${row.reason} ${row.by}`.toLowerCase().includes(needle));

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    const params = new URLSearchParams();
    if (view.project !== null) params.set("project", view.project);
    if (query.trim() !== "") params.set("q", query.trim());
    const qs = params.toString();
    window.location.assign(qs === "" ? "/archive" : `/archive?${qs}`);
  };

  return (
    <div className="so-home so-archive" data-kit-page data-archive-page="">
      <KPageHeader
        title="Archive"
        ctx={view.totalCount > 0 ? <KCount n={view.totalCount} /> : undefined}
        right={
          <div className="k-acts">
            {view.projects && (
              <KLinkSeg
                label="Project"
                current={view.project ?? ""}
                items={view.projects.map(one => ({ key: one.key, label: one.label, href: one.href }))}
              />
            )}
            {view.putAway && <KLinkButton sm variant="outline" label={view.putAway.label} href={view.putAway.href} />}
          </div>
        }
      />

      <form className="so-archive-search" method="GET" action="/archive" onSubmit={submitSearch}>
        {view.project !== null && <input type="hidden" name="project" value={view.project} />}
        <KFilter label="Search archive" placeholder="Search title, ID, or reason…" value={query} onChange={setQuery} />
        {query.trim() !== view.q.trim() && <KButton sm variant="outline" type="submit" label="Search" />}
        {view.q !== "" && <KLinkButton sm variant="ghost" label="Clear" href={view.project === null ? "/archive" : `/archive?project=${encodeURIComponent(view.project)}`} />}
      </form>

      {visibleRows.length === 0 ? (
        view.q !== "" || needle !== "" ? (
          <KEmpty
            title={`No archived tasks match “${query.trim()}”.`}
            text="Try another word, or clear the search to see every put-away task."
            action={<KLinkButton sm variant="outline" label="Clear search" href="/archive" />}
          />
        ) : (
          <KEmpty
            title="Archive is empty."
            text="Put-away tasks you're done with live here. Tasks you still want tracked belong on the Roadmap."
            action={<KLinkButton sm variant="outline" label="Open Work" href="/" />}
          />
        )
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
