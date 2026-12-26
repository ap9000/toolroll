/** Reconcile the read models outside page visits. No checkout commands or writes to native sources. */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { homedir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { canvasReads } from "./canvas.js";
import { canvasProjectId, savedCanvas } from "../canvas-reads.js";
import { AttachmentFiles, attachmentRow, attachmentTextOf, chatAttachmentsRootFor } from "../companion/attachments.js";
import { readKnowledge } from "../contracts/project-knowledge.js";
import { MEMORY_REFERENCE, memoryReference } from "../memory-snapshot.js";
import { readVerifiedReport } from "../evidence.js";
import { acceptedIdentities, learningSha } from "../project-learning.js";
import { asReadOnlyRequest } from "../read-only-request.js";
import { backgroundWrites, type Store } from "../store.js";
import { libraryIdentity } from "./access.js";
import { pageProjections } from "../pages.js";

export type Projection = {
  kind: "canvas" | "report" | "reference" | "file" | "page" | "deck";
  repo: string | null;
  identity: string | null;
  addedAt: string | null;
  native: string;
  version: string;
  digest: string;
  policy: string;
  owner?: string;
  creator: string | null;
  agent?: boolean;
  title: string;
  body: string;
  at: string;
  unavailable?: boolean;
};

/** The chat store owns retention. Discard the projection too when it retires the message. */
function retireLibraryFiles(store: Store): void {
  store.handle.exec(`DELETE FROM library_item WHERE id IN (SELECT item_id FROM library_origin o
    WHERE o.adapter='file' AND NOT EXISTS (SELECT 1 FROM chat_attachment f
    WHERE f.id=o.native_id AND f.state='attached' AND f.kind!='page'))`);
}

/** Writes one projection through the console's own connection (small transaction per item). */
function project(store: Store, p: Projection) {
  const db = store.handle;
  const scope = p.repo ?? "general";
  const prior = db.prepare(`SELECT o.*,i.project_identity,i.title FROM library_origin o JOIN library_item i ON i.id=o.item_id
    WHERE o.adapter=? AND o.scope_key=? AND o.native_id=?`).get(p.kind,scope,p.native);
  // A path reused for a different checkout must not inherit old items, grants or links.
  if (prior && prior["project_identity"] !== p.identity) return;
  const state = p.unavailable ? "unavailable" : "active";
  if (prior && prior["digest"] === p.digest && prior["version"] === p.version && prior["policy_ref"] === p.policy
    && prior["availability"] === state && prior["title"] === p.title) return;
  const id = prior ? String(prior["item_id"]) : randomUUID();
  store.transact(() => {
    // A worker can finish reading a source after the project has been removed or re-added.
    if (p.repo !== null && !db.prepare("SELECT 1 FROM project WHERE path=? AND added_at=?").get(p.repo,p.addedAt)) return;
    // Retention can run while the console yields between items.
    if (p.kind === "file" && !db.prepare("SELECT 1 FROM chat_attachment WHERE id=? AND state='attached' AND kind!='page' AND message=? AND sha256=?")
      .get(p.native, p.version, p.digest)) return;
    db.prepare(`INSERT INTO library_item(id,kind,scope,repo,project_identity,owner,audience,created_by_kind,actor_ref,title,summary,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,summary=excluded.summary,
      state=excluded.state,updated_at=excluded.updated_at,actor_ref=excluded.actor_ref`).run(id,p.kind,p.repo ? "project":"general",
      p.repo,p.identity,p.owner ?? null,p.owner ? "private":"project",p.agent ? "agent":"person",p.creator,p.title,
      p.body.replace(/\s+/g," ").slice(0,180),state,p.at,p.at);
    db.prepare(`INSERT INTO library_origin VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET
      version=excluded.version,digest=excluded.digest,policy_ref=excluded.policy_ref,availability=excluded.availability`)
      .run(id,p.kind,scope,p.native,p.version,p.digest,p.policy,state);
    db.prepare("DELETE FROM library_search_doc WHERE item_id=?").run(id);
    db.prepare(`INSERT INTO library_search_doc(item_id,object_ref,revision,policy_key,title,body)
      VALUES(?,?,1,'1',?,?)`).run(id,p.native,p.title,p.body);
  });
}

/**
 * One pass over the sources. With `collect`, the pass only reads: it hands each projection to the caller (an index
 * worker posts them to the console, whose own connection writes them), so the console's database keeps one writer.
 */
export function indexLibrary(store: Store, root: string, visible: (repo: string) => boolean, home?: () => string, collect?: Projection[]) {
  if (store.isDemo()) return;
  const db = store.handle;
  const emit = (one: Projection): void => { if (collect) collect.push(one); else project(store, one); };
  const projects = new Map<string, { identity: string; addedAt: string }>();
  for (const {path:repo,name,addedAt} of store.listProjects()) {
    if (!visible(repo)) continue;
    const identity = libraryIdentity(repo);
    if (!identity) continue;
    projects.set(repo,{identity,addedAt});
    // Canvas owns the manifests, pin draft rules and capture keys. Never run its capture or git paths.
    const scope = { idKey:Buffer.from(identity,"hex"), candidates:()=>[repo],
      canSee:(path:string)=>path === repo && visible(repo) && libraryIdentity(repo) === identity };
    try {
      const {listing,notes} = savedCanvas(canvasReads(store,home),scope,canvasProjectId(repo,scope.idKey));
      const screens = listing.sections.flatMap(s=>s.screens);
      const captures = screens.flatMap(s=>s.variants);
      const dates = [...captures.map(v=>v.capturedAt), ...notes.pins.map(p=>p.createdAt)];
      const at = dates.filter((t):t is string=>!!t && Number.isFinite(Date.parse(t))).sort().at(-1) ?? addedAt;
      const digest = learningSha(JSON.stringify([screens,notes.pins]));
      emit({kind:"canvas",repo,identity,addedAt,native:"canvas",version:at,digest,
        policy:identity,creator:null,title:name,body:[...screens.map(s=>s.title),...notes.pins.map(p=>p.body)].join("\n"),at});
    } catch { /* An unreadable Canvas cannot contribute new search text. */ }
    // Pages (Canvas Phase 1): docs/pages/<slug>.md in the project. The files stay the only store.
    try {
      for (const page of pageProjections(repo)) {
        const at = Number.isFinite(Date.parse(page.updatedAt)) ? page.updatedAt : addedAt;
        emit({kind:page.kind,repo,identity,addedAt,native:page.slug,version:page.digest,digest:page.digest,policy:identity,
          creator:page.actor,title:page.title,body:page.body,at});
      }
    } catch { /* An unreadable pages folder contributes nothing. */ }
    const k = db.prepare(`SELECT k.*,c.actor,c.at FROM project_knowledge k JOIN knowledge_change c
      USING(repo,identity,revision,sha) WHERE k.repo=?`).get(repo);
    if (k && learningSha(String(k["payload"])) === k["sha"]) {
      const source = String(k["identity"]);
      try {
        // Knowledge saved for another checkout is left out. The project's own memory below is still indexed.
        const accepted = asReadOnlyRequest(()=>acceptedIdentities(store,repo)).has(source);
        const read = accepted ? readKnowledge(JSON.parse(String(k["payload"]))) : null;
        if (read?.ok) for (const ref of read.value.references) {
          emit({kind:"reference",repo,identity,addedAt,native:ref.id,version:String(k["revision"]),digest:String(k["sha"]),
            policy:source,creator:String(k["actor"]),title:ref.title,body:ref.content,at:String(k["at"])});
        }
      } catch { /* Unreadable knowledge is never imported. */ }
    }
    const memory = memoryReference(store, repo);
    if (memory) emit({kind:"reference",repo,identity,addedAt,native:MEMORY_REFERENCE,version:String(memory.revision),
      digest:memory.digest,policy:identity,creator:null,title:`${name} — Project Memory`,body:memory.content,at:memory.at});
  }
  for (const row of db.prepare(`SELECT DISTINCT t.id,t.repo,t.external_id FROM artifact a JOIN run r ON r.id=a.run
    JOIN task_ref t ON t.id=r.task_ref WHERE r.role='scout' AND a.kind='report'`).all()) {
    const repo = String(row["repo"]), source = projects.get(repo);
    if (!source) continue;
    const { identity, addedAt } = source;
    const ref = Number(row["id"]), task = String(row["external_id"]);
    const artifact = store.latestReportArtifact(ref);
    if (!artifact) continue;
    const result = readVerifiedReport(store,root,ref);
    const report = result?.ok ? result.report : null;
    emit({kind:"report",repo,identity,addedAt,native:task,policy:String(ref),version:String(artifact.id),digest:artifact.sha256,
      at:artifact.createdAt,creator:null,agent:true,title:report?.title ?? task,unavailable:!report,
      body:report ? [report.summary,report.report,...report.items.map(i=>i.title+" "+i.why)].join("\n") : ""});
  }
  if (!collect) retireLibraryFiles(store);
  const path = chatAttachmentsRootFor(store);
  let files: AttachmentFiles | null = null;
  try { if (path) files = new AttachmentFiles(path,undefined,true); } catch { /* missing storage */ }
  for (const f of db.prepare(`SELECT f.*,t.scope_kind,t.scope_key FROM chat_attachment f
    JOIN lead_thread t ON t.id=f.thread AND t.approver=f.account AND t.closed_at IS NULL JOIN lead_message m ON m.thread=t.id AND m.id=f.message
    WHERE f.state='attached' AND f.kind!='page' AND NOT EXISTS(SELECT 1 FROM team_conversation WHERE thread=t.id)`).all()) {
    const kind = f["scope_kind"], key = String(f["scope_key"]);
    const repo = kind === "task" ? store.lookupRef(key)?.repo : kind === "project" ? key : null;
    const source = repo ? projects.get(repo) : null;
    if (kind !== "lead" && (!repo || !source)) continue;
    const existing = db.prepare(`SELECT 1 FROM library_origin WHERE adapter='file' AND scope_key=? AND native_id=?
      AND digest=? AND version=? AND availability='active'`).get(repo ?? "general",String(f["id"]),String(f["sha256"]),String(f["message"]));
    if (existing) continue;
    const row = attachmentRow(store,String(f["id"]));
    if (!row || row.state !== "attached" || row.sha256 !== f["sha256"]) continue;
    const text = attachmentTextOf(files,row);
    const unavailable = text === null && !files?.readBlob(row.sha256,row.bytes);
    emit({kind:"file",repo:repo ?? null,identity:source?.identity ?? null,addedAt:source?.addedAt ?? null,native:String(f["id"]),version:String(f["message"]),
      digest:String(f["sha256"]),policy:String(f["thread"]),owner:String(f["account"]),creator:String(f["account"]),
      agent:f["origin"] === "lead",title:row.filename,body:text ?? "",unavailable,at:String(f["created_at"])});
  }
}

/** Keep each worker registered through its last projection so shutdown cancels both phases. */
const runningIndexers = new Set<Worker>();

/** Stops every running index worker; the next maintenance pass indexes again. */
export function stopLibraryIndexing(): Promise<void> {
  const stopping = [...runningIndexers].map(worker => worker.terminate().then(() => undefined, () => undefined));
  runningIndexers.clear();
  return Promise.all(stopping).then(() => undefined);
}

export async function indexLibraryOffThread(store: Store, databaseFile: string, root: string, repos: string[], home = homedir()): Promise<void> {
  const workerData = { databaseFile, root, repos, home };
  const env = { HOME: home };
  const worker = import.meta.url.endsWith(".ts")
    ? new Worker(`import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(new URL("./index-thread.ts", import.meta.url).href)}); });`, { eval: true, workerData, env })
    : new Worker(new URL("./index-thread.js", import.meta.url), { workerData, env });
  runningIndexers.add(worker);
  let received: Projection[] = [];
  worker.once("message", (found: Projection[]) => { received = found; });
  try {
    const [code] = await once(worker, "exit");
    if (code !== 0 || !runningIndexers.has(worker)) throw new Error(`Library indexing stopped (exit ${code})`);
    // A busy write rejects the pass. The next scan recomputes missing or changed items from the native sources.
    backgroundWrites(store, () => retireLibraryFiles(store));
    for (const one of received) {
      await setImmediate();
      if (!runningIndexers.has(worker)) throw new Error("Library indexing stopped");
      backgroundWrites(store, () => project(store, one));
    }
  } finally {
    runningIndexers.delete(worker);
  }
}
