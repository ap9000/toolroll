import { randomBytes } from "node:crypto";
import { canvasReads } from "./canvas.js";
import { canvasProjectId, savedCanvas, savedCanvasImage } from "../canvas-reads.js";
import { canvasIdKey } from "../companion/canvas.js";
import { AttachmentFiles, attachmentRow, attachmentTextOf, chatAttachmentsRootFor, jpegProblem, pngProblem } from "../companion/attachments.js";
import type { LibraryDetail, LibraryItemView } from "../contracts/library-types.js";
import { readVerifiedReport } from "../evidence.js";
import { knowledgeView } from "../project-knowledge.js";
import { readMemorySnapshotFile, renderMemorySnapshot } from "../memory-snapshot.js";
import { asReadOnlyRequest } from "../read-only-request.js";
import { admitted, authorizeItem, type Item, type LibraryActor } from "./access.js";
import { libraryRow } from "./search.js";

// A console without a paired phone still has a Canvas. Its durable public link is the Library ID.
const localKey = randomBytes(32);
function projectKey(actor: LibraryActor) {
  try { return canvasIdKey(actor.store); } catch { return localKey; }
}
export function canvasAlias(actor: LibraryActor, alias: string): string | null {
  const key = projectKey(actor);
  return admitted(actor).items.find(i => i.adapter === "canvas" && i.repo &&
    (i.id === alias || canvasProjectId(i.repo,key) === alias))?.id ?? null;
}

function canvasScope(actor: LibraryActor, item: Item) {
  return { idKey:projectKey(actor), candidates:()=>[item.repo!],
    canSee:(path:string)=>path === item.repo && authorizeItem(actor,item.id,"read") };
}

function detailOf(actor: LibraryActor, item: Item, root: string, now: Date, home?: () => string): LibraryDetail {
  const store = actor.store;
  switch (item.adapter) {
    case null: return {type:"unavailable"};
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
      if (item.native_id === "toolroll:memory.md" && item.repo) {
        const content = readMemorySnapshotFile(item.repo)?.content ?? renderMemorySnapshot(store, item.repo);
        return { type: "reference", content, revision: 1 };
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

export function libraryDetail(actor: LibraryActor, id: string, root: string, now: Date, home?: () => string): LibraryItemView | null {
  const { items, projects } = admitted(actor,id);
  const item = items[0];
  if (!item) return null;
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
