import { randomBytes } from "node:crypto";
import { canvasReads } from "./canvas.js";
import { canvasProjectId, savedCanvas, savedCanvasImage } from "../canvas-reads.js";
import { canvasIdKey } from "../companion/canvas.js";
import { AttachmentFiles, attachmentRow, attachmentTextOf, chatAttachmentsRootFor, jpegProblem, pngProblem } from "../companion/attachments.js";
import type { LibraryDetail, LibraryItemView } from "../contracts/library-types.js";
import { readVerifiedReport } from "../evidence.js";
import { pageProjectId, pageSlugProblem, pageView, readPage } from "../pages.js";
import type { PageProject } from "../contracts/canvas-page.js";
import { knowledgeView } from "../project-knowledge.js";
import { MEMORY_REFERENCE, memoryReference } from "../memory-snapshot.js";
import { asReadOnlyRequest } from "../read-only-request.js";
import { personalLibrary, admitted, authorizeItem, type Item, type LibraryActor } from "./access.js";
import { libraryRow } from "./search.js";

// A console without a paired phone still has a Canvas. Its durable public link is the Library ID.
const localKey = randomBytes(32);
function projectKey(actor: LibraryActor) {
  try { return canvasIdKey(actor.store); } catch { return localKey; }
}
export function canvasAlias(actor: LibraryActor, alias: string): string | null {
  const key = projectKey(actor);
  const origins = actor.store.handle.prepare("SELECT item_id, scope_key FROM library_origin WHERE adapter='canvas'");
  for (const row of origins.all()) {
    const repo = String(row["scope_key"]), id = String(row["item_id"]);
    if (id !== alias && canvasProjectId(repo, key) !== alias) continue;
    const item = admitted(actor, id).items[0];
    if (item?.adapter === "canvas" && item.repo === repo) return id;
  }
  return null;
}

function pageRepos(actor: LibraryActor) {
  if (!actor.standing() || actor.store.isDemo()) return [];
  return actor.store.listProjects().filter(({ path }) => actor.visible(path) && actor.store.accountCanAccess(actor.name, path));
}

function pageDetail(actor: LibraryActor, repo: string, project: PageProject, slug: string, now: Date) {
  const repos = pageRepos(actor).map(p => p.path);
  if (!repos.includes(repo) || pageProjectId(repo) !== project.id) return null;
  const account = actor.store.accountOf(actor.name);
  const view = pageView(actor.store, repo, project, slug, { person: actor.name, repos,
    includeUnscoped: account?.projects === null, canEdit: actor.pages?.canEdit === true }, now);
  return view.ok ? { type: "page" as const, ...view, ...(view.page.frontmatter.genre === "app" ? {} : actor.pages) } : null;
}

export function pageAlias(actor: LibraryActor, slug: string, project: string | null): URLSearchParams | null {
  if (pageSlugProblem(slug)) return null;
  const personal = project && personalLibrary(actor);
  if (personal && project === personal.id && readPage(personal.path, slug).ok) return new URLSearchParams({ page: slug, project });
  let target: URLSearchParams | null = null;
  for (const { path } of pageRepos(actor)) {
    const id = pageProjectId(path);
    if (!id || (project !== null && project !== id)) continue;
    const read = readPage(path, slug);
    if (!read.ok) continue;
    if (target) return new URLSearchParams({ kind: "page", q: slug });
    const adapter = read.page.frontmatter.genre === "deck" ? "deck" : "page";
    const origin = actor.store.handle.prepare("SELECT item_id FROM library_origin WHERE adapter=? AND scope_key=? AND native_id=?")
      .get(adapter, path, slug);
    const item = origin && admitted(actor, String(origin["item_id"])).items[0];
    target = new URLSearchParams(item?.repo === path && item.project_identity === id && item.digest === read.page.digest
      ? { item: item.id } : { page: slug, project: id });
    if (project !== null) break;
  }
  return target;
}

export function libraryPage(actor: LibraryActor, id: string, slug: string, now: Date): LibraryItemView | null {
  if (pageSlugProblem(slug)) return null;
  const personal = personalLibrary(actor);
  const own = personal?.id === id;
  const project = own ? personal : pageRepos(actor).find(p => pageProjectId(p.path) === id);
  if (!project) return null;
  const view = own && pageView(actor.store, project.path, {id, name: project.name}, slug,
    {person: actor.name, repos: [], includeUnscoped: false, canEdit: true}, now);
  const detail = own ? view && view.ok ? {type: "page" as const, ...view, ...actor.pages, repo: "personal"} : null
    : pageDetail(actor, project.path, { id, name: project.name }, slug, now);
  if (!detail || !actor.standing()) return null;
  const f = detail.page.frontmatter;
  return { kind: "library-item", back: "/library", detail, item: {
    id: id + ":" + slug, title: f.title, snippet: "", kind: f.genre === "deck" ? "deck" : "page",
    project: project.name, state: f.status, updatedAt: f.updated_at, maker: f.updated_by ?? "",
  } };
}

function canvasScope(actor: LibraryActor, item: Item) {
  return { idKey:projectKey(actor), candidates:()=>[item.repo!],
    canSee:(path:string)=>path === item.repo && authorizeItem(actor,item.id,"read") };
}

function detailOf(actor: LibraryActor, item: Item, root: string, now: Date, home?: () => string): LibraryDetail {
  const store = actor.store;
  switch (item.adapter) {
    case null: return {type:"unavailable"};
    case "page": case "deck": {
      const project = store.listProjects().find(p => p.path === item.repo);
      if (!project || !item.project_identity || !item.native_id) break;
      const detail = pageDetail(actor, project.path, { id: item.project_identity, name: project.name }, item.native_id, now);
      if (detail && detail.page.digest === item.digest) return detail;
      break;
    }
    case "canvas": {
      const scope = canvasScope(actor,item);
      const deps = canvasReads(store,home,now);
      return {type:"canvas", ...savedCanvas(deps,scope,canvasProjectId(item.repo!,scope.idKey))};
    }
    case "report": {
      const view = readVerifiedReport(store,root,Number(item.policy_ref));
      if (view?.ok) return {type:"report",task:item.native_id!,view};
      break;
    }
    case "reference": {
      if (item.native_id === MEMORY_REFERENCE && item.repo) {
        const memory = memoryReference(store, item.repo);
        if (memory && memory.digest === item.digest) return { type: "reference", content: memory.content, revision: memory.revision };
        break;
      }
      const view = asReadOnlyRequest(()=>knowledgeView(store,item.repo!,actor.name));
      const ref = view.knowledge.references.find(one=>one.id === item.native_id);
      if (ref && String(view.revision) === item.version) return {type:"reference",content:ref.content,revision:view.revision};
      break;
    }
    case "file": {
      const file = libraryBlob(actor,item.id);
      if (file) return {type:"file",bytes:file.row.bytes,mime:file.row.mime,digest:file.row.sha256,
        text:attachmentTextOf(file.files,file.row)?.slice(0,48_000) ?? null};
      break;
    }
  }
  return {type:"unavailable"};
}

/** A Page changed since it was indexed: its own file answers until the index catches up, under the same checks as a link
 * to it by name (libraryPage). */
function changedPage(actor: LibraryActor, id: string, now: Date): LibraryItemView | null {
  const row = actor.store.handle.prepare(`SELECT i.project_identity,o.native_id FROM library_item i JOIN library_origin o ON o.item_id=i.id
    WHERE i.id=? AND i.audience='project' AND o.adapter IN ('page','deck')`).get(id);
  const view = row ? libraryPage(actor,String(row["project_identity"]),String(row["native_id"]),now) : null;
  return view && { ...view, item: { ...view.item, id } };
}

export function libraryDetail(actor: LibraryActor, id: string, root: string, now: Date, home?: () => string): LibraryItemView | null {
  const { items, projects } = admitted(actor,id);
  const item = items[0];
  if (!item) return changedPage(actor,id,now);
  let detail: LibraryDetail;
  try { detail = detailOf(actor,item,root,now,home); } catch { detail = {type:"unavailable"}; }
  if (!authorizeItem(actor,id,"read")) return null;
  return {kind:"library-item",item:libraryRow(item,item.repo ? projects.get(item.repo)!.name : "General"),detail,back:"/library"};
}

export function libraryImage(actor: LibraryActor,id: string, params: {screen:string;variant:string;key:string},home?:()=>string) {
  const item = admitted(actor,id).items[0];
  if (item?.adapter === "file") {
    const file = libraryBlob(actor,id);
    if (!file || file.row.kind !== "image") return null;
    const mime = file.row.mime;
    if (mime === "image/png" ? pngProblem(file.data) : mime === "image/jpeg" ? jpegProblem(file.data) : true) return null;
    return { data:file.data, digest:file.row.sha256, mime };
  }
  if (item?.adapter !== "canvas") return null;
  const scope = canvasScope(actor,item);
  try { return savedCanvasImage(home ? {home} : {},scope,{...params,project:canvasProjectId(item.repo!,scope.idKey)}); }
  catch { return null; }
}

export function libraryBlob(actor: LibraryActor,id: string) {
  const item = admitted(actor,id).items[0];
  if (item?.adapter !== "file") return null;
  const row = attachmentRow(actor.store,item.native_id!), path = chatAttachmentsRootFor(actor.store);
  if (!row || !path || row.sha256 !== item.digest || row.account !== actor.name) return null;
  try {
    const files = new AttachmentFiles(path,undefined,true);
    const data = files.readBlob(row.sha256,row.bytes);
    return data && authorizeItem(actor,id,"read") ? { row, data, files } : null;
  } catch { return null; }
}
