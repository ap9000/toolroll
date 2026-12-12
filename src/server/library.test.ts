import { createHash } from "node:crypto";
import { ceilingDigestOf } from "../principal.js";
import { AttachmentFiles, chatAttachmentsRootFor } from "../companion/attachments.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { canvasWorld, dropCanvasWorld, png, writePin } from "../../test/canvas-fixture.js";
import { serverRequest } from "../../test/server-request.js";
import { indexLibrary } from "../library/indexer.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore } from "../store.js";

test("Library HTTP reads require a current session and item scope independently of the selected project", async () => {
  const w = canvasWorld(), now = new Date();
  vi.stubEnv("HOME", w.home);
  const store = openStore(join(w.base,"library.db"));
  const db = store.handle;
  const owner = addApprover(store,"alex",now);
  if (!owner.ok) throw Error("fixture");
  const guest = addApprover(store,"guest",now,{ name:"alex",token:owner.token });
  if (!guest.ok) throw Error("fixture");
  db.exec("UPDATE approver SET projects_json='[]',role='viewer' WHERE name='guest'");
  mkdirSync(join(w.repo,".git"));
  writePin(w.repo,"r-0000000012",{body:"Private project budget",route:"/work",isDraft:false});
  store.upsertProject(w.repo,"Private studio",now);
  const bytes = png(48,32);
  const digest = createHash("sha256").update(bytes).digest("hex");
  new AttachmentFiles(chatAttachmentsRootFor(store)!).putBlob(digest,bytes);
  db.prepare("INSERT INTO lead_thread(id,approver,ceiling_digest,opened_at) VALUES(1,'alex',?,'t')").run(ceilingDigestOf([w.repo]));
  db.exec("INSERT INTO lead_message(id,thread,role,text,created_at) VALUES(1,1,'operator','test','t')");
  db.prepare(`INSERT INTO chat_attachment(id,account,origin,kind,mime,bytes,sha256,filename,state,thread,message,created_at)
    VALUES('0123456789abcdef0123456789abcdef','alex','console','image','image/png',?,?,'Report.png','attached',1,1,'t')`).run(bytes.length,digest);
  indexLibrary(store,w.base,()=>true);
  db.exec(`INSERT INTO library_item(id,kind,scope,owner,audience,created_by_kind,title,created_at,updated_at)
    VALUES('memo','page','general','alex','shared','person','Shared memo','t','t'),
          ('draft','page','general','alex','private','person','Private draft','t','t');
    INSERT INTO library_grant VALUES('memo','guest','viewer',1,1,'alex','t',NULL)`);
  const server = createDecisionServer({store, repos:[w.repo], evidenceRoot:w.base, configDir:w.base,
    backgroundChecks:true, readWorkers:0, allowedHosts:["127.0.0.1:4180"]});
  try {
    const login = async (name:string,token:string) => {
      const answer = await serverRequest(server,"/login",{"content-type":"application/x-www-form-urlencoded"},
        {method:"POST",body:new URLSearchParams({name,token}).toString()});
      expect(answer.status).toBe(303);
      return answer.headers.getSetCookie().map(s=>s.split(";")[0]!).find(s=>s.startsWith("standing-orders_session="))!;
    };
    const alex = await login("alex",owner.token);
    const member = await login("guest",guest.token);
    const get = (path:string,cookie=member) => serverRequest(server,path,{cookie});
    const list = await get("/engine/library/items?kind=canvas",alex);
    expect(list.status).toBe(200);
    const id = JSON.parse(list.body).items[0].id;
    const project = JSON.parse(list.body).projects[0][0];
    const subset = await get("/library?format=workspace&project="+project+"&kind=canvas&q=budget",alex);
    expect(subset.status).toBe(200);
    // No listener is running in this transport. The first background pass is still pending.
    expect(JSON.parse(subset.body).view.indexState).toBe("starting");
    expect(JSON.parse(subset.body).view.items.map((i:{id:string})=>i.id)).toEqual([id]);
    expect(JSON.parse((await get("/engine/library/items?project="+project)).body).count).toBe(0);
    expect(JSON.parse((await get("/engine/library/items?project=general")).body).count).toBe(1);
    const settings = await get("/settings/project?format=workspace&repo="+encodeURIComponent(w.repo),alex);
    expect(settings.status).toBe(200);
    expect(JSON.parse(settings.body).view.view.canvasHref).toBe("/library?item="+id);
    const item = "/engine/library/items/" + id;
    const detail = JSON.parse((await get(item,alex)).body).detail;
    expect(detail.notes.pins[0].body).toBe("Private project budget");
    expect((await get("/canvas",alex)).headers.get("location")).toBe("/library?kind=canvas");
    const alias = "/canvas/"+detail.listing.project.id;
    expect((await get(alias,alex)).headers.get("location")).toBe("/library?item="+id);
    expect((await get("/library?item="+id,alex)).status).toBe(200);
    expect((await get(alias)).status).toBe(404);
    expect((await get("/library?item="+id)).status).toBe(404);
    for (const suffix of ["","/image","/download"]) {
      const hidden = await get(item + suffix);
      expect(hidden.status).toBe(404);
      expect(hidden.body).not.toMatch(/Private studio|Private project budget/);
      expect((await get("/engine/library/items/unknown" + suffix)).status).toBe(hidden.status);
    }
    const files = JSON.parse((await get("/engine/library/items?kind=file",alex)).body);
    expect(files.count).toBe(1);
    const file = "/engine/library/items/" + files.items[0].id;
    expect((await get(file+"/download")).status).toBe(404);
    expect((await get(file+"/image")).status).toBe(404);
    const saved = await get(file+"/download",alex);
    expect(saved.headers.get("content-disposition")).toContain("attachment");
    expect(saved.headers.get("cache-control")).toContain("no-store");
    const preview = await get(file+"/image",alex);
    expect(preview.headers.get("content-type")).toBe("image/png");
    expect(preview.headers.get("etag")).toBe('"'+digest+'"');
    db.exec("UPDATE lead_thread SET closed_at='t'");
    expect((await get(file+"/image",alex)).status).toBe(404);
    expect((await get(file+"/download",alex)).status).toBe(404);
    const general = await get("/library?format=workspace");
    expect(general.status).toBe(200);
    expect(JSON.parse(general.body).view).toMatchObject({count:1,items:[{id:"memo"}],projects:[]});
    expect(general.body).not.toMatch(/Private studio|Private draft|Private project budget/);
    expect(JSON.parse((await get("/engine/library/search?q=budget")).body).count).toBe(0);
    expect((await get("/engine/library/items/memo")).status).toBe(200);
    db.exec("UPDATE library_grant SET revoked_at='t'");
    expect((await get("/engine/library/items/memo")).status).toBe(404);
    db.exec("UPDATE approver SET generation=generation+1 WHERE name='alex'");
    expect((await get(item,alex)).status).not.toBe(200);
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    store.close();
    vi.unstubAllEnvs();
    dropCanvasWorld(w);
  }
});
