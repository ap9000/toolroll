import { join } from "node:path";
import { test, expect } from "vitest";
import { serverRequest } from "../../test/server-request.js";
import { cleanTempDirs, makeGitRepo, mkTempDir, FakeCustody } from "../agent-thread/_test-kit.js";
import { makeTurnSpec } from "../../test/claude-chat.js";
import { mintApiToken } from "../api-tokens.js";
import { directChatDetailSchema } from "../contracts/engine-api.js";
import { declareNewInstallSolo } from "../install-mode.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore } from "../store.js";
import { recordStep,turboProject } from "../turbo.js";

test("only the signed-in approver who owns a Direct Chat can decide its exact pending step", async () => {
  const dirs:string[] = [], dir = mkTempDir(dirs), repo = makeGitRepo(dir), now = new Date();
  const store = openStore(join(dir,"db")), owner = addApprover(store,"alex",now);
  if (!owner.ok) throw Error("bootstrap");
  declareNewInstallSolo(store,"alex",now);
  const custody = new FakeCustody();
  custody.add(process.pid,process.pid,"s-test");
  const {threadId,turnId} = makeTurnSpec({store,stateRoot:dir,repo,binary:"/fake/claude",prompt:"Check the price"});
  const host = "127.0.0.1:49211",origin = "http://" + host;
  const server = createDecisionServer({store,repo,admittedRepos:()=>[repo],configDir:dir,evidenceRoot:dir,allowedHosts:[host],
    directChatSeams:{stateRoot:dir,custody,bootId:()=>"boot-1",locateBinary:()=>"/fake/claude"}});
  try {
    const headers = {host,origin,"content-type":"application/x-www-form-urlencoded"};
    const login = await serverRequest(server,"/login",headers,{method:"POST",body:new URLSearchParams({name:"alex",token:owner.token}).toString()});
    const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const page = await serverRequest(server,"/settings/project?repo="+encodeURIComponent(repo)+"&format=workspace",{host,cookie});
    const {csrf} = JSON.parse(page.body) as {csrf:string};
    expect(csrf).toBeTruthy();
    const w = { cookie,origin,csrf,token:owner.token,
      send:(path:string,method:string,extra:Record<string,string>,body?:string) => serverRequest(server,path,{host,...extra},{method,...(body ? {body} : {})}),
      post:(path:string,fields:Record<string,string>,extra:Record<string,string>={}) => serverRequest(server,path,{...headers,cookie,...extra},
        {method:"POST",body:new URLSearchParams({csrf,...fields}).toString()}) };
    const settings = "/settings/project/turbo";
    const on = { repo,action:"on",version:"0",scope:"checks" };
    await w.post(settings,on);
    expect(turboProject(store,repo).enabled).toBe(false);
    const enabled = await w.post(settings,{...on,password:w.token});
    expect(enabled.status,enabled.body).toBe(303);
    expect(turboProject(store,repo)).toMatchObject({enabled:true,selected:["checks"]});
    await w.post(settings,{repo,action:"scopes",version:"1"});
    expect(turboProject(store,repo).selected).toEqual([]);
    await w.post(settings,{...on,action:"scopes",version:"2"});
    await w.post(settings,{repo,action:"off",version:"2"});
    expect(turboProject(store,repo)).toMatchObject({enabled:true,version:2,selected:[]});
    const root = "/engine/direct-chats/" + threadId;
    const step = recordStep(store,{repo,threadId,turnId,person:"alex"},"push","Bash",{command:"git push"},{clone:repo,cwd:repo,isDirectory:() => true,resolvePath:p => p},now);
    const path = root + "/steps/" + step.id;
    const form = {decision:"allow",digest:step.digest};
    const api = mintApiToken();
    store.createApiToken({id:api.id,account:"alex",name:"chat",secretHash:api.hash,access:"act",expiresAt:"2099-01-01T00:00:00.000Z",by:"alex"},now);
    for (const token of [api.token,store.mintLeadCredential("alex","alex",now).token]) {
      const result = await w.post(path,form,{cookie:"",authorization:"Bearer "+token});
      expect([303,401,403]).toContain(result.status);
    }
    store.handle.prepare("UPDATE direct_chat_thread SET owner='jordan' WHERE id=?").run(threadId);
    expect((await w.post(path,form)).status).toBe(404);
    store.handle.prepare("UPDATE direct_chat_thread SET owner='alex' WHERE id=?").run(threadId);
    expect((await w.post(path,{...form,digest:"0".repeat(64)})).status).toBe(409);
    expect((await w.post(root+"/turbo",{action:"pause"})).status).toBe(200);
    const detail = await w.send(root,"GET",{cookie:w.cookie});
    expect(directChatDetailSchema.parse(JSON.parse(detail.body)).guardrails).toMatchObject({state:"paused",pending:[{digest:step.digest}]});
    expect((await w.post(root+"/turbo",{action:"resume"})).status).toBe(200);
    expect((await w.post(root+"/turbo",{action:"pause"})).status).toBe(200);
    await w.post(settings,{repo,action:"resume",version:"0"});
    expect(turboProject(store,repo).pausedBy).toBe("alex");
    await w.post(settings,{repo,action:"resume",version:String(turboProject(store,repo).version)});
    expect(turboProject(store,repo).pausedBy).toBeNull();
    const answer = await w.send(path,"POST",{cookie:w.cookie,origin:w.origin,"content-type":"application/json","x-csrf-token":w.csrf},JSON.stringify(form));
    expect(answer.status,answer.body).toBe(200);
    expect((await w.post(path,form)).body).toContain("alex already answered");
    expect(JSON.parse((await w.send(root+"/steps","GET",{cookie:w.cookie})).body)).toMatchObject({steps:[{outcome:"allowed",by:"alex"}],next:null});
    store.handle.prepare("UPDATE direct_chat_thread SET title=? WHERE id=?").run("Review /Users/alex/private",threadId);
    const next = recordStep(store,{repo,threadId,turnId,person:"alex"},"remove","Bash",{command:"rm a"},{clone:repo,cwd:repo,isDirectory:() => true,resolvePath:p => p},now);
    expect(store.listNotifications("pending").find(n => n.kind === "direct-chat-step")?.body).toBe("A Direct Chat needs your permission.");
    store.handle.prepare(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<1001)
      INSERT INTO turbo_step(repo,thread_id,turn_id,tool_use_id,input_digest,verdict,summary,detail,hidden,state,created_at)
      SELECT ?,?,?,'call-'||i,'digest','auto','Read a file','{}',0,'auto',? FROM ids`).run(repo,threadId,turnId,now.toISOString());
    const many = await w.send(root,"GET",{cookie:w.cookie});
    expect(directChatDetailSchema.parse(JSON.parse(many.body)).guardrails?.autoCount).toBe(1000);
    store.handle.prepare("UPDATE approver SET role='viewer' WHERE name='alex'").run();
    expect([303,401,403]).toContain((await w.post(root+"/steps/"+next.id,{...form,digest:next.digest})).status);
    expect(store.handle.prepare("SELECT state FROM turbo_step WHERE id=?").get(next.id)?.["state"]).toBe("pending");
  } finally {
    server.close();
    store.close();
    cleanTempDirs(dirs);
  }
});
