import { LIBRARY_LABEL, LIBRARY_KINDS, type LibraryView as Directory } from "../../contracts/library-types.js";
import { KActs, KButton, KCount, KDisclose, KEmpty, KInput, KLinkButton, KNotice, KNote, KPageHeader, KRow, KSelect } from "../ui/kit/index.js";
import { threadWhen, whenTitle } from "./when.js";
import { libraryHref } from "./library-shared.js";
export { ensureStyles } from "./library-shared.js";

import { PagesScreenView } from "./page-view.js";

export function LibraryView({ view }: { view: Directory }) {
  if (view.pages) return <PagesScreenView screen={view.pages} />;
  const { query, items, count } = view;
  const offset = query.offset ?? 0;
  const filtered = Boolean(query.project || query.kind || query.maker || query.state || query.updated);
  const fields: [keyof typeof query, string, [string,string][]][] = [
    ["project", "Project", [...view.projects, ["general", "General"]]],
    ["kind", "Kind", [["canvas", "Canvas"], ["report", "Report"], ["reference", "Reference"], ["file", "File"]]],
    ["maker", "Made by", [["me", "Me"], ["person", "People"], ["agent", "Agents"]]],
    ["state", "State", [["active", "Active"], ["archived", "Archived"], ["unavailable", "Unavailable"]]],
    ["updated", "Updated", [["day", "Past day"], ["week", "Past week"], ["month", "Past 30 days"]]],
  ];
  return <section className="so-library" data-kit-page>
    <KPageHeader title={LIBRARY_LABEL} ctx={<KCount n={count} />} />
    <form className="library-search" action="/library" method="get" role="search" key={libraryHref(query)}>
      <KInput type="search" name="q" defaultValue={query.q ?? ""} maxLength={200} aria-label="Search Library" placeholder="Search Library" />
      <KButton type="submit" variant="primary" label="Search" />
      <KDisclose summary="Filters" open={filtered}>
        <div className="library-fields">
          {fields.map(([key,label,choices]) => <label key={key}>{label}
            <KSelect wide name={key} defaultValue={query[key] ?? ""} items={[["", "All"], ...choices]} />
          </label>)}
        </div>
      </KDisclose>
      {(filtered || query.q || offset > 0) && <KLinkButton variant="ghost" label="Clear" href="/library" />}
    </form>
    {view.indexState === "starting" && <KNote>Checking for saved items…</KNote>}
    {view.indexState === "delayed" && <KNotice>Some items may be missing. Reload in a minute.</KNotice>}
    {items.length === 0 ? !view.indexState && <KEmpty title={filtered || query.q || offset ? "No matching items" : "Nothing saved yet"} /> :
      <div className="library-list">{items.map(item => {
        const date = threadWhen(item.updatedAt);
        return <KRow key={item.id} href={item.pageSlug && (item.kind === "page" || item.kind === "deck") ? "/pages/" + encodeURIComponent(item.pageSlug) + (item.pageRepo ? "?repo=" + encodeURIComponent(item.pageRepo) : "") : libraryHref(query,item.id)} title={item.title}
          chip={LIBRARY_KINDS[item.kind]} desc={[item.title === item.project ? "" : item.project, item.maker,
            item.state === "unavailable" ? "Unavailable" : item.state === "archived" ? "Archived" : "", item.snippet].filter(Boolean).join(" · ")}
          meta={date && <time dateTime={item.updatedAt} title={whenTitle(item.updatedAt)}>{date}</time>} />;
      })}</div>}
    {(offset > 0 || count > items.length) && <KActs>
      {offset > 0 && <KLinkButton variant="ghost" label="Previous" href={libraryHref({...query, offset: Math.max(0,offset-50)})} />}
      {offset + items.length < count && <KLinkButton variant="ghost" label="Next" href={libraryHref({...query, offset:offset+items.length})} />}
    </KActs>}
  </section>;
}
