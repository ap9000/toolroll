import type { LibraryQuery, LibraryRow, LibraryView } from "../contracts/library-types.js";
import { admitted, type Item, type LibraryActor } from "./access.js";

export function libraryRow(item: Item, project: string): LibraryRow {
  return {
    id: item.id, kind: item.kind, title: item.title, snippet: item.summary.slice(0,200),
    project, updatedAt: item.updated_at, state: item.archived_at ? "archived" : item.state,
    maker: item.created_by_kind === "agent" ? "Agent" : item.actor_ref ?? "",
  };
}

export function libraryList(actor: LibraryActor, query: LibraryQuery, now: Date): LibraryView {
  return actor.store.savepoint(() => readList(actor, query, now));
}

function readList(actor: LibraryActor, query: LibraryQuery, now: Date): LibraryView {
  const { projects, items } = admitted(actor);
  const since = query.updated ? now.getTime() - {day:1,week:7,month:30}[query.updated] * 86_400_000 : null;
  const eligible = items.filter(item =>
    (!query.project || (item.project_identity ?? "general") === query.project)
    && (!query.kind || item.kind === query.kind)
    && (!query.state || (item.archived_at ? "archived" : item.state) === query.state)
    && (!query.maker || (query.maker === "me" ? item.actor_ref === actor.name && item.created_by_kind === "person" : item.created_by_kind === query.maker))
    && (since === null || Date.parse(item.updated_at) >= since));
  const words = query.q?.match(/[\p{L}\p{N}]+/gu) ?? [];
  const hits = new Map<string,string>();
  if (words.length && eligible.length) {
    // FTS5's bm25 uses global document statistics. Use only local title matches, time and
    // stable IDs for ordering. A document from an earlier audience cannot contribute a hit.
    const match = words.map(word => `"${word}"*`).join(" AND ");
    const allowed = eligible.map(i => [i.id, i.visible_from_rev, String(i.acl_version)]);
    const rows = actor.store.handle.prepare(`WITH allowed AS MATERIALIZED (
      SELECT value->>0 AS id,value->>1 AS rev,value->>2 AS policy FROM json_each(?))
      SELECT d.item_id,snippet(library_search_fts,1,'','','…',22) AS excerpt
      FROM library_search_fts JOIN library_search_doc d ON d.rowid=library_search_fts.rowid
      JOIN allowed a ON a.id=d.item_id AND d.revision>=a.rev AND d.policy_key=a.policy
      WHERE library_search_fts MATCH ? ORDER BY d.item_id,d.revision DESC,d.rowid`).all(JSON.stringify(allowed), match);
    for (const row of rows) {
      const id = String(row["item_id"]);
      if (!hits.has(id)) hits.set(id,String(row["excerpt"]));
    }
  }
  const score = (item: Item) => words.reduce((n,word) => n + Number(item.title.toLowerCase().includes(word.toLowerCase())),0);
  const sorted = eligible.filter(i => !query.q || hits.has(i.id)
    || ((i.adapter === "page" || i.adapter === "deck") && i.native_id === query.q)).sort((a,b) =>
    score(b)-score(a) || b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
  const offset = query.offset ?? 0;
  return { kind:"library", ...(actor.pages?.draftScope && { draftScope: actor.pages.draftScope }), query, count:sorted.length,
    projects: [...projects.values()].map(p => [p.identity,p.name]),
    items:sorted.slice(offset,offset+50).map(i => {
      const row = libraryRow(i, i.repo ? projects.get(i.repo)!.name : "General");
      row.snippet = hits.get(i.id)?.slice(0,240) || row.snippet;
      return row;
    }) };
}
