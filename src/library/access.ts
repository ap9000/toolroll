import { MEMORY_REFERENCE, memoryReference } from "../memory-snapshot.js";
import { personalPages } from "../personal-pages.js";
import { ALL_PROJECTS_HISTORY, admitsHistory } from "../principal.js";
import type { PageRights } from "../contracts/canvas-page.js";
import type { LibraryKind } from "../contracts/library-types.js";
import { acceptedIdentities, learningIdentity, learningSha } from "../project-learning.js";
import { asReadOnlyRequest } from "../read-only-request.js";
import type { Store } from "../store.js";
import { pageFileStands } from "../pages.js";

/** A request-local personal session. Never constructed from query parameters or project headers. */
export interface LibraryActor {
  store: Store;
  name: string;
  generation: number;
  visible: (repo: string) => boolean;
  standing: () => boolean;
  ceiling: string;
  pages?: PageRights;
}

export function libraryActor(store: Store, name: string, generation: number, visible: LibraryActor["visible"],
  ceiling = "", session = () => true): LibraryActor | null {
  const standing = () => {
    const account = store.accountOf(name);
    return account?.revokedAt === null && account.generation === generation && session();
  };
  return standing() ? { store, name, generation, visible, standing, ceiling } : null;
}

export function libraryIdentity(repo: string): string | null {
  try { return asReadOnlyRequest(() => learningIdentity(repo)); }
  catch { return null; }
}

function projectsOf(actor: LibraryActor, id?: string) {
  const projects = new Map<string, { identity: string; name: string }>();
  if (!actor.standing() || actor.store.isDemo()) return projects;
  const repo = id === undefined ? undefined : actor.store.handle.prepare("SELECT repo FROM library_item WHERE id=?").get(id)?.["repo"];
  if (id !== undefined && !repo) return projects;
  for (const { path, name } of actor.store.listProjects()) {
    if (repo !== undefined && path !== repo) continue;
    if (!actor.visible(path) || !actor.store.accountCanAccess(actor.name, path)) continue;
    const identity = libraryIdentity(path);
    if (identity) projects.set(path, { identity, name });
  }
  return projects;
}

export interface Item {
  id: string; scope: string; kind: LibraryKind; owner: string | null; audience: string;
  repo: string | null; project_identity: string | null; acl_version: number; visible_from_rev: number;
  title: string; summary: string; state: string; archived_at: string | null; updated_at: string;
  created_by_kind: string; actor_ref: string | null; adapter: string | null; native_id: string | null;
  policy_ref: string | null; digest: string | null; version: string | null;
}
const ITEM_SQL = `SELECT i.*,o.adapter,o.native_id,o.policy_ref,o.digest,o.version,
  g.role AS grant_role,g.since_revision AS grant_since
  FROM library_item i LEFT JOIN library_origin o ON o.item_id=i.id
  LEFT JOIN library_grant g ON g.item_id=i.id AND g.account=? AND g.acl_version=i.acl_version AND g.revoked_at IS NULL
  WHERE (i.repo IS NULL OR i.repo IN (SELECT value FROM json_each(?)))
    AND (i.owner=? OR i.audience='project' OR (i.audience='shared' AND g.role IS NOT NULL))`;

type Verb = "read" | "comment" | "edit" | "manage";

/** Native projections only stand while their source still belongs to this audience and version. */
function sourceStands(actor: LibraryActor, item: Item): boolean {
  const db = actor.store.handle;
  if (item.adapter === null) return !["file","reference","report","canvas"].includes(item.kind);
  if (actor.store.isDemo() || item.adapter !== item.kind || !item.native_id) return false;
  switch (item.adapter) {
    case "page": case "deck": return item.repo !== null && item.native_id !== null && item.policy_ref === item.project_identity
      && pageFileStands(item.repo, item.native_id, item.digest);
    case "board": return false;
    case "canvas": return item.repo !== null && item.policy_ref === item.project_identity;
    case "reference": {
      if (item.native_id === MEMORY_REFERENCE) return item.repo !== null && item.policy_ref === item.project_identity
        && memoryReference(actor.store, item.repo)?.digest === item.digest;
      if (!item.repo || !item.policy_ref) return false;
      const row = db.prepare(`SELECT k.payload FROM project_knowledge k JOIN knowledge_change c
        USING(repo,identity,revision,sha) WHERE k.repo=? AND k.revision=? AND k.sha=? AND k.identity=?`)
        .get(item.repo,item.version,item.digest,item.policy_ref);
      if (!row || learningSha(String(row["payload"])) !== item.digest) return false;
      try { return asReadOnlyRequest(() => acceptedIdentities(actor.store,item.repo!)).has(item.policy_ref); }
      catch { return false; }
    }
    case "report": {
      const ref = actor.store.lookupRef(item.native_id);
      if (!ref || !item.repo || ref.repo !== item.repo || String(ref.id) !== item.policy_ref) return false;
      const latest = actor.store.latestReportArtifact(ref.id);
      return latest?.sha256 === item.digest && String(latest.id) === item.version;
    }
    case "file": {
      if (item.owner !== actor.name || item.audience !== "private" || !actor.ceiling) return false;
      const file = db.prepare(`SELECT t.scope_kind,t.scope_key,t.ceiling_digest FROM chat_attachment f
        JOIN lead_thread t ON t.id=f.thread AND t.approver=f.account AND t.closed_at IS NULL
        JOIN lead_message m ON m.thread=t.id AND m.id=f.message
        WHERE f.id=? AND f.account=? AND f.sha256=? AND f.state='attached' AND f.kind!='page'
        AND t.id=? AND f.message=? AND NOT EXISTS
        (SELECT 1 FROM team_conversation WHERE thread=t.id)`).get(item.native_id,actor.name,item.digest,item.policy_ref,item.version);
      if (!file || !admitsHistory(actor.ceiling, file["ceiling_digest"])) return false;
      switch (file["scope_kind"]) {
        case "lead": return file["scope_key"] === null && item.scope === "general";
        case "project": return item.repo !== null && file["scope_key"] === item.repo;
        case "task": return item.repo !== null && actor.store.lookupRef(String(file["scope_key"]))?.repo === item.repo;
        default: return false;
      }
    }
    default: return false;
  }
}

/** A single synchronous read snapshot. No rank, snippet or limit is computed before this intersection. */
export function admitted(actor: LibraryActor, id?: string, verb: Verb = "read") {
  const projects = projectsOf(actor,id);
  const items: Item[] = [];
  if (!actor.standing()) return { projects, items };
  const db = actor.store.handle;
  const rows = db.prepare(ITEM_SQL + (id === undefined ? "" : " AND i.id=?"))
    .all(actor.name, JSON.stringify([...projects.keys()]), actor.name, ...(id === undefined ? [] : [id])) as unknown as
    (Item & { grant_role: string | null; grant_since: number | null })[];
  const excerpt = db.prepare(`SELECT substr(body,1,180) AS text FROM library_search_doc
    WHERE item_id=? AND policy_key=? AND revision>=? ORDER BY revision DESC,rowid LIMIT 1`);
  const writable = !actor.store.isDemo() && actor.store.accountOf(actor.name)?.role === "approver";
  for (const item of rows) {
    if (item.scope === "project") {
      if (!item.repo || projects.get(item.repo)?.identity !== item.project_identity) continue;
    } else if (item.scope !== "general" || item.repo !== null || item.project_identity !== null) continue;
    const owner = item.owner === actor.name;
    if (!owner && item.audience === "private") continue;
    const role = owner ? "owner" : item.grant_role ?? (item.scope === "project" && item.audience === "project" ? "viewer" : null);
    if (!role || (verb !== "read" && (!writable || item.adapter || role === "viewer"
      || (verb === "edit" && role === "commenter") || (verb === "manage" && !owner)))) continue;
    if (!sourceStands(actor,item)) continue;
    const first = Math.max(item.visible_from_rev, owner ? 1 : item.grant_since ?? 1);
    // A cached summary can predate the grant. Only a projection inside this audience can supply its text.
    const summary = first === 1 && item.acl_version === 1 ? item.summary
      : String(excerpt.get(item.id,String(item.acl_version),first)?.["text"] ?? "");
    items.push({ ...item, summary, visible_from_rev: first });
  }
  return { projects, items };
}

export function authorizeItem(actor: LibraryActor, id: string, verb: Verb, destination?: LibraryActor): boolean {
  return admitted(actor,id,verb).items.length === 1 && (!destination ||
    (destination.store === actor.store && admitted(destination,id).items.length === 1));
}

export function personalLibrary(actor: LibraryActor) {
  return actor.pages?.draftScope && actor.ceiling === ALL_PROJECTS_HISTORY && actor.standing()
    ? personalPages(actor.store, actor.name) : null;
}
