import { lazy, Suspense, useState } from "react";
import { loadCanvas } from "../canvas/attached.js";
import { LIBRARY_LABEL, LIBRARY_KINDS, type LibraryView as Directory } from "../../contracts/library-types.js";
import { KActs, KButton, KCount, KDisclose, KEmpty, KInput, KLinkButton, KNotice, KNote, KPageHeader, KRow, KSelect } from "../ui/kit/index.js";
import { useBrowserState } from "../render-env.js";
import { threadWhen, whenTitle } from "./when.js";
import { libraryHref } from "./library-shared.js";
export { ensureStyles } from "./library-shared.js";

const NewPage = lazy(async () => ({default:(await loadCanvas()).NewPage}));

export function LibraryView({ view }: { view: Directory }) {
  const { query, items, count } = view;
  const offset = query.offset ?? 0;
  const filtered = Boolean(query.project || query.kind || query.maker || query.state || query.updated);
  const [ready] = useBrowserState(() => false, () => true);
  const [creating,create] = useState("");
  const target = view.projects.find(([id]) => id === query.project) ?? (!query.project && view.projects.length === 1 ? view.projects[0] : undefined);
  const writable = ready && view.projects.length > 0 && query.project !== "general" && view.draftScope;
  const firstPage = writable && query.kind === "page" && !query.q && !query.maker && !query.state && !query.updated && !offset;
  if (writable && creating && view.projects.some(([id]) => id === creating)) {
    return <Suspense fallback={<KNote>Opening Canvas…</KNote>}>
      <NewPage key={writable + creating} project={creating} owner={writable} cancel={() => create("")} />
    </Suspense>;
  }
  const newPage = writable && (target ? <KButton label="New page" onClick={() => create(target[0])} /> :
    <KSelect aria-label="New page in project" value="" onChange={e => create(e.target.value)} items={[["","New page in…"],...view.projects]} />);
  const kinds: [string,string][] = [["canvas", "Canvas"], ["report", "Report"], ["reference", "Reference"], ["file", "File"]];
  if (ready || query.kind === "page" || query.kind === "deck") kinds.unshift(["page", "Page"], ["deck", "Deck"]);
  const fields: [keyof typeof query, string, [string,string][]][] = [
    ["project", "Project", [...view.projects, ["general", "General"]]],
    ["kind", "Kind", kinds],
    ["maker", "Made by", [["me", "Me"], ["person", "People"], ["agent", "Agents"]]],
    ["state", "State", [["active", "Active"], ["archived", "Archived"], ["unavailable", "Unavailable"]]],
    ["updated", "Updated", [["day", "Past day"], ["week", "Past week"], ["month", "Past 30 days"]]],
  ];
  return <section className="so-library" data-kit-page>
    <KPageHeader title={LIBRARY_LABEL} ctx={<KCount n={count} />} right={newPage} />
    {newPage && <div className="k-phone-only library-create">{newPage}</div>}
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
    {items.length === 0 ? !view.indexState && <KEmpty title={firstPage ? "Create your first page in Canvas." : filtered || query.q || offset ? "No matching items" : "Nothing saved yet"} /> :
      <div className="library-list">{items.map(item => {
        const date = threadWhen(item.updatedAt);
        return <KRow key={item.id} href={item.personal ? "/library?" + new URLSearchParams({project:item.personal.id,page:item.personal.slug}) : libraryHref(query,item.id)} title={item.title}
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
