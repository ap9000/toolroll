import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { canvasWorld, dropCanvasWorld, writePin } from "../../test/canvas-fixture.js";
import { openStore } from "../store.js";
import { canvasImagePiece, canvasList, canvasPins, canvasProjects, canvasProjectId } from "../canvas-reads.js";
import { CanvasFreshness } from "../canvas-freshness.js";
import { loadOrCreateCompanionHostKeys } from "../companion/store.js";
import { canvasIdKey } from "../companion/canvas.js";
import { libraryActor, libraryIdentity } from "./access.js";
import { prepareWorkspaceRevision } from "../workspace-revision.js";
import { libraryList } from "./search.js";
import { raceWrite } from "../../test/writer-race.js";
import { indexLibrary, indexLibraryOffThread, stopLibraryIndexing } from "./indexer.js";
import { libraryDetail, libraryImage } from "./items.js";
import { AttachmentFiles, chatAttachmentsRootFor } from "../companion/attachments.js";
import { storeEvidence } from "../evidence.js";
import { presented } from "../../test/serve-kit.js";
import { learningSha } from "../project-learning.js";

test("native origins survive repeated indexing, preserve pins, task IDs and capture hashes, and close on removal", async () => {
  const w = canvasWorld(), now = new Date();
  const store = openStore(join(w.base,"test.db")), db = store.handle;
  try {
    mkdirSync(join(w.repo,".git"));
    loadOrCreateCompanionHostKeys(db, now);
    store.upsertProject(w.repo,"Budget",now);
    store.createTask({id:"t1",title:"Adjust spacing"},now);
    store.placeTask(store.refFor("built-in","t1").id,w.repo,{},now);
    writePin(w.repo,"r-0000000012",{route:"/work",body:"Leave room for the total",linkedTaskId:"t1"});
    writeFileSync(join(w.repo,".youi","requests","r-0123456789.json"), JSON.stringify({
      schema:"youi.request/v1",id:"r-0123456789",kind:"options",status:"open",body:"Compare filters",
      target:{route:"/work"},canvas:{isDraft:true,optionsRequested:true},
    }));
    const revision = prepareWorkspaceRevision(store);
    for (const name of ["alex","other"]) db.prepare("INSERT INTO approver(name,credential_hash,added_at) VALUES(?,'unused','t')").run(name);
    const payload = JSON.stringify({version:1,instructions:"Do not index instructions",references:[
      {id:"ref-1",title:"Decisions",content:"Choose smaller tables",path:null,sourceRevision:null,sourceSha:null}]});
    const identity = libraryIdentity(w.repo);
    db.prepare("INSERT INTO project_knowledge VALUES(?,?,1,?,?)").run(w.repo,identity,payload,learningSha(payload));
    db.prepare("INSERT INTO knowledge_change(repo,identity,revision,actor,at,payload,sha) VALUES(?,?,1,'alex',?,?,?)")
      .run(w.repo,identity,now.toISOString(),payload,learningSha(payload));
    db.exec(`INSERT INTO lead_thread(id,approver,ceiling_digest,opened_at) VALUES(1,'alex','chat','t');
      INSERT INTO lead_message(id,thread,role,text,created_at) VALUES(1,1,'operator','test','t')`);
    db.prepare(`INSERT INTO chat_attachment(id,account,origin,kind,mime,bytes,sha256,filename,state,thread,message,created_at)
      VALUES('0123456789abcdef0123456789abcdef','alex','console','file','text/plain',4,?,'draft.txt','attached',1,1,'t')`).run(learningSha("text"));
    db.prepare(`INSERT INTO chat_attachment(id,account,origin,kind,mime,bytes,sha256,filename,state,thread,message,created_at,source,page)
      VALUES('1123456789abcdef0123456789abcdef','alex','console','page','image/jpeg',4,?,'page.jpg','attached',1,1,'t','0123456789abcdef0123456789abcdef',1)`).run(learningSha("page"));
    const files = new AttachmentFiles(chatAttachmentsRootFor(store)!);
    files.putBlob(learningSha("text"),Buffer.from("text"));
    const ref = store.refFor("built-in","t1").id;
    const run = store.startRun({ taskRef:ref, leaseId:"lease-scout", runner:"scout", provider:"claude", role:"scout",
      branch:"standing-orders/t1",worktree:"/pool/t1",now,...presented(store,ref,"builder") });
    const report = { title:"Annual costs", summary:"One adjustment",report:"Change the quarterly forecast." };
    storeEvidence(store,w.base,run,"report","report.json",Buffer.from(JSON.stringify(report)),"scout report",now);
    const alex = libraryActor(store,"alex",1,()=>true,"chat")!;
    const index = () => indexLibrary(store,w.base,()=>true,()=>w.home);
    const offThread = () => indexLibraryOffThread(store,join(w.base,"test.db"),w.base,[w.repo],w.home);
    const elapsed = await raceWrite(store, () => expect(offThread()).rejects.toMatchObject({ errcode: 5 }));
    expect.soft(elapsed).toBeLessThan(250);
    expect(db.prepare("SELECT id FROM library_item").all()).toEqual([]);
    // Shutdown between items leaves only a complete item. The next pass picks up the rest.
    const detach = store.onCommit(() => {
      detach();
      setImmediate(() => { void stopLibraryIndexing(); });
    });
    await expect(offThread()).rejects.toThrow(/stopped/);
    expect(db.prepare("SELECT id FROM library_item").all()).toHaveLength(1);
    expect(db.prepare("SELECT item_id FROM library_origin JOIN library_search_doc USING(item_id)").all()).toHaveLength(1);
    await offThread();
    const rows = libraryList(alex,{},now).items;
    expect(rows.map(i=>i.kind).sort()).toEqual(["canvas","file","reference","report"]);
    const previous = revision.current();
    index();
    expect(revision.current()).toBe(previous);
    expect(libraryList(alex,{},now).items).toEqual(rows);
    expect(libraryList(alex,{q:"smaller"},now).items[0]?.kind).toBe("reference");
    expect(libraryList(alex,{q:"instructions"},now).count).toBe(0);
    expect(libraryList(libraryActor(store,"other",1,()=>true,"chat")!,{kind:"file"},now).count).toBe(0);
    expect(libraryList(libraryActor(store,"alex",1,()=>true,"changed")!,{kind:"file"},now).count).toBe(0);
    const reportId = rows.find(i=>i.kind==="report")!.id;
    expect(libraryList(alex,{q:"quarterly",maker:"agent"},now).items.map(i=>i.id)).toEqual([reportId]);
    expect(libraryDetail(alex,reportId,w.base,now)?.detail).toMatchObject({type:"report",task:"t1",view:{run,report}});
    const fileId = rows.find(i=>i.kind==="file")!.id;
    expect(libraryList(alex,{q:"text",kind:"file"},now).items.map(i=>i.id)).toEqual([fileId]);
    expect(libraryDetail(alex,fileId,w.base,now)?.detail).toMatchObject({type:"file",text:"text"});
    expect(libraryDetail(alex,rows.find(i=>i.kind==="reference")!.id,w.base,now)?.detail)
      .toMatchObject({type:"reference",content:"Choose smaller tables"});
    const id = rows.find(one=>one.kind==="canvas")!.id;
    const home = () => w.home;
    const detail = libraryDetail(alex,id,w.base,now,home)?.detail;
    if (detail?.type !== "canvas") throw Error("Missing canvas");
    expect(detail.listing.sections.flatMap(s=>s.screens).flatMap(s=>s.variants).length).toBeGreaterThan(0);
    const scope = {idKey:canvasIdKey(store),candidates:()=>[w.repo],canSee:(repo:string)=>repo===w.repo};
    const project = canvasProjectId(w.repo,scope.idKey);
    expect([detail.listing.project.id]).toEqual(canvasProjects({home},scope).map(p=>p.id));
    const baseline = await canvasList({home,freshness:new CanvasFreshness({compute:async()=>null})},scope,project);
    expect(detail.listing.sections).toEqual(baseline.sections);
    const pins = canvasPins({home,task:()=>({id:"t1",title:"Adjust spacing",status:null})},scope,{project});
    expect(detail.notes.pins.map(p=>[p.id,p.task?.id])).toEqual(pins.pins.map(p=>[p.id,p.task?.id]));
    expect(detail.notes.pins[0]?.task?.id).toBe("t1");
    for (const section of detail.listing.sections) for (const screen of section.screens) for (const {variant,key} of screen.variants) {
      const params = {screen:screen.id,variant,key};
      const piece = canvasImagePiece({home},scope,{project,...params});
      expect(libraryImage(alex,id,params,home)?.digest).toBe(piece.digest);
    }
    expect(libraryList(alex,{q:"Compare"},now).count).toBe(0);
    db.prepare(`INSERT INTO youiyoux_request(repo,request,task_id,kind,proposal,filed_at)
      VALUES(?,'r-0123456789','t1','options','p-0123456789',?)`).run(w.repo,now.toISOString());
    index();
    expect(libraryList(alex,{q:"Compare"},now).items.map(i=>i.id)).toEqual([id]);
    const published = libraryDetail(alex,id,w.base,now,home)?.detail;
    expect(published?.type === "canvas" && published.notes.pins.find(p=>p.id==="r-0123456789")?.task?.id).toBe("t1");
    db.exec("UPDATE lead_thread SET closed_at='t'");
    expect(libraryList(alex,{q:"text"},now).count).toBe(0);
    expect(libraryDetail(alex,fileId,w.base,now)).toBeNull();
    db.exec("UPDATE lead_thread SET closed_at=NULL");
    db.exec("DELETE FROM project_knowledge; UPDATE chat_attachment SET state='retired',message=NULL");
    expect(libraryList(alex,{},now).count).toBe(2);
    expect(libraryDetail(alex,fileId,w.base,now)).toBeNull();
    expect(libraryList(alex,{q:"room"},now).items.map(i=>i.id)).toEqual([id]);
    index();
    expect(db.prepare("SELECT 1 FROM library_search_doc WHERE item_id=?").get(fileId)).toBeUndefined();
    store.forgetProject(w.repo);
    expect(libraryDetail(alex,id,w.base,now,home)).toBeNull();
    expect(libraryList(alex,{},now).count).toBe(0);
  } finally { store.close(); dropCanvasWorld(w); }
});
