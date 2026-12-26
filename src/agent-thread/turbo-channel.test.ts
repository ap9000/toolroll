import { appendFileSync,readFileSync,mkdirSync,realpathSync,symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach,expect,test,vi } from "vitest";
import { makeTurnSpec,makeFakeClaude } from "../../test/claude-chat.js";
import { cleanTempDirs,mkTempDir } from "./_test-kit.js";
import { openStore } from "../store.js";
import { changeTurbo,decideStep,guardrails } from "../turbo.js";
import { scopes } from "../turbo-guardrails.js";
import { runChatTurn } from "./chat-turn.js";
import { initError,channelError,turboChannel } from "./turbo-channel.js";

const dirs:string[] = [];
afterEach(() => { vi.useRealTimers(); cleanTempDirs(dirs); });
test.each(["off","disable","allow","deny","changed","expired","stop","pause","initialize","parallel","unmatched"])("Claude step control channel – %s",async scenario => {
  const repo = mkTempDir(dirs), file = join(repo,"messages"), store = openStore(join(repo,"state","orders.db"));
  let now = new Date("2026-12-20T12:00:00Z");
  const controller = new AbortController();
  appendFileSync(file,"");
  const binary = makeFakeClaude(mkTempDir(dirs),`
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    const mode = ${JSON.stringify(scenario)};
    const log = value => appendFileSync(${JSON.stringify(file)},JSON.stringify(value)+"\\n");
    if (process.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR !== (mode === "off" ? undefined : "1")) throw Error("Unexpected cwd reset");
    log(process.argv.slice(2));
    const send = frame => console.log(JSON.stringify(frame));
    const step = (use,command,hook=true) => send({ type:"control_request",request_id:use+(hook?"Hook":"Ask"),
      request:hook ? { subtype:"hook_callback",tool_use_id:use,input:{ cwd:process.cwd(),tool_name:"Bash",tool_input:{command} } }
      : { subtype:"can_use_tool",tool_use_id:use,tool_name:"Bash",input:{command} } });
    let answers = 0;
    for await (const line of createInterface({input:process.stdin})) {
      const frame = JSON.parse(line);
      log(frame);
      if(frame.type==="control_request") send({type:"control_response",response:{request_id:frame.request_id,subtype:mode==="initialize"?"error":"success"}});
      if(frame.type==="user" && mode==="off") send({type:"result",is_error:false,result:"done"});
      else if(frame.type==="user") step("one","npm test");
      const id = frame.response?.request_id;
      if(id==="oneHook") {
        if(mode==="disable" && frame.response.response.hookSpecificOutput.permissionDecision==="ask") step("one","npm test",false);
        else step("two","git push",mode!=="unmatched");
        if(mode==="parallel") step("three","rm a");
      }
      if(id==="twoHook") step("two",mode==="changed"?"git push --force":"git push",false);
      if(id==="threeHook") step("three",mode==="pause"?"npm test":"rm a",false);
      if(id?.endsWith("Ask")) {
        answers++;
        if(mode==="pause" && answers===1) step("three","npm test");
        else if(mode!=="parallel" || answers===2) send({type:"result",is_error:false,result:"done"});
      }
    }
  `);
  const { specPath,threadId } = makeTurnSpec({ store,repo,stateRoot:join(repo,"state"),binary,prompt:"start" });
  if (scenario !== "off") changeTurbo(store,repo,"alex",now,{action:"on",version:0,selected:scopes,proved:true});
  const out:unknown[] = [];
  // Advance just the idle deadline once a request exists. Real child startup and the database poll
  // do not compete with a short wall-clock deadline under parallel test load.
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  const rails = () => guardrails(store,{id:threadId,repo,provider:"claude"},"Claude");
  const run = runChatTurn(specPath,line => out.push(line),{ prepareTools:async () => {
    // The launch mode is fixed, but Claude has not yet requested a tool.
    if (scenario === "off") {
      changeTurbo(store,repo,"alex",now,{action:"on",version:0,selected:scopes,proved:true});
      expect.soft(rails()).toMatchObject({governed:false,line:expect.stringMatching(/next message/i),canPause:false,canResume:false});
    }
    if (scenario === "disable") {
      expect.soft(rails()).toMatchObject({governed:true,canPause:true});
      changeTurbo(store,repo,"alex",now,{action:"off",version:1,selected:[],proved:true});
      expect.soft(rails()).toMatchObject({governed:true,state:"paused",line:"Turbo mode off",canPause:false,canResume:false,scopes:[]});
    }
    return null;
  },clock:()=>now,signal:controller.signal,
    spawnedIdentity:pid => ({ pid,pgid:pid,startIdentity:"stand-in" }) });
  const pending = () => store.handle.prepare("SELECT * FROM turbo_step WHERE state='pending' ORDER BY id").all();
  async function waitForPending(count:number) {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([run, new Promise<void>(resolve => {
        timer = setInterval(() => { if (pending().length === count) resolve(); },20);
      })]);
      expect(pending(),JSON.stringify(out)).toHaveLength(count);
    } finally { clearInterval(timer); }
  }
  const messages = () => readFileSync(file,"utf8").trim().split("\n").map(line => JSON.parse(line));
  try {
    if (scenario === "off") {
      expect(await run).toBe(0);
      const frames = messages();
      expect(frames).toHaveLength(2);
      expect(frames[0]).toEqual(["-p","--input-format","stream-json","--output-format","stream-json","--verbose","--include-partial-messages","--permission-mode","auto","--model","opus"]);
      expect(frames[1].type).toBe("user");
      expect(store.handle.prepare("SELECT 1 FROM turbo_step").get()).toBeUndefined();
      return;
    }
    if (scenario === "initialize") {
      expect(await run).toBe(1);
      expect(out).toEqual([expect.objectContaining({message:expect.stringContaining(initError)})]);
      expect(messages()).toHaveLength(2);
      return;
    }
    if (scenario !== "changed") {
      await waitForPending(scenario === "parallel" ? 2 : 1);
      if (scenario === "disable") expect(pending()[0]?.["tool_use_id"]).toBe("one");
      expect(store.listNotifications("pending").find(n => n.kind === "direct-chat-step")?.body).toBe("BG test");
      vi.advanceTimersByTime(31 * 60_000);
      if (scenario === "stop") controller.abort();
      else if (scenario === "expired") now = new Date(now.getTime() + 4*3600_000);
      else {
        if (scenario === "pause") changeTurbo(store,repo,"alex",now,{action:"pause"});
        const answer = () => {
          for (const row of pending()) expect(decideStep(store,threadId,"alex",Number(row["id"]),String(row["input_digest"]),
            scenario === "allow" ? "allow" : "deny",now).ok).toBe(true);
        };
        answer();
        if (scenario === "pause") {
          await waitForPending(1);
          expect(pending()[0]?.["reason"]).toBe("Turbo mode is paused.");
          answer();
        }
      }
    }
    expect(await run).toBe(0);
    const frames = messages();
    expect(frames[0]).toEqual(expect.arrayContaining(["--permission-mode","default","--permission-prompt-tool","stdio"]));
    expect(frames[1].request.hooks.PreToolUse).toEqual([{matcher:"*",hookCallbackIds:["g1"],timeout:20}]);
    expect(frames[2].type).toBe("user");
    expect(frames[3].response.response.hookSpecificOutput.permissionDecision).toBe(scenario === "disable" ? "ask" : "allow");
    const results = frames.flatMap(f => f.response?.response.behavior ? [f.response.response] : []);
    if (scenario !== "stop") {
      expect(results).toHaveLength(["pause","parallel"].includes(scenario) ? 2 : 1);
      expect(results[0]).toMatchObject(scenario === "allow" ? {behavior:"allow",updatedInput:{command:"git push"}} : {behavior:"deny"});
      if (scenario === "expired") expect(results[0].message).toBe("Nobody answered");
    }
    expect(pending()).toHaveLength(0);
    expect(store.listNotifications("pending").filter(n => n.kind === "direct-chat-step")).toHaveLength(0);
    if (scenario === "stop") expect(store.handle.prepare("SELECT state FROM turbo_step WHERE tool_use_id='two'").get()?.["state"]).toBe("withdrawn");
  } finally { controller.abort(); await run; store.close(); }
});

test.each(["changed path","different directory"])("Turbo refuses launch before tool setup – %s", async scenario => {
  const repo = mkTempDir(dirs), store = openStore(join(repo,"state","orders.db"));
  const native = realpathSync.native;
  const resolve = vi.spyOn(realpathSync, "native");
  try {
    const { specPath, turnId, threadId } = makeTurnSpec({ store, repo, stateRoot: join(repo,"state"), binary: "/fake/claude", prompt: "Review" });
    changeTurbo(store, repo, "owner", new Date("2026-12-20T12:00:00Z"), { action: "on", version: 0, selected: scopes, proved: true });
    const update = store.handle.prepare("UPDATE direct_chat_thread SET clone_path = ? WHERE id = ?");
    // A second connection must be able to commit during resolution, even if both strings name the same folder.
    store.handle.exec("PRAGMA busy_timeout = 0");
    if (scenario === "different directory") update.run(mkTempDir(dirs), threadId);
    else resolve.mockImplementation((path, options) => {
      const resolved = native(path, options);
      if (path === repo) update.run(repo + "/.", threadId);
      return resolved;
    });
    const out: unknown[] = [];
    const prepareTools = vi.fn(async () => ({ refused: "Unexpected tool setup" }));
    expect(await runChatTurn(specPath, line => out.push(line), { prepareTools })).toBe(1);
    expect(out).toEqual([{ kind: "failed", message: initError }]);
    expect(prepareTools).not.toHaveBeenCalled();
    expect(store.handle.prepare("SELECT value FROM service_cursor WHERE key = ?").get("turbo-turn:" + turnId)).toBeUndefined();
  } finally { resolve.mockRestore(); store.close(); }
});

// Exercise the real SQLite writer, hook protocol and clock without a child process.
test.each(["repeat","changed","pause","disable","scopes","cwd","busy","blocked","question","cancelled"])("permission follow-up – %s",scenario => {
  const repo = mkTempDir(dirs), db = join(repo,"state","orders.db"), store = openStore(db);
  const turn = {...makeTurnSpec({store,repo,stateRoot:join(repo,"state"),binary:"/fake/claude",prompt:"Review"}),repo,person:"alex"};
  let now = new Date("2026-12-20T12:00:00Z");
  changeTurbo(store,repo,"alex",now,{action:"on",version:0,selected:scopes,proved:true});
  const frames:unknown[] = [], failures:string[] = [];
  vi.useFakeTimers({toFake:["setInterval","clearInterval","setTimeout","clearTimeout"]});
  const channel = turboChannel(store,turn,repo,()=>now,f=>frames.push(f),()=>{},()=>{},s=>failures.push(s));
  const folder = join(repo,"sub");
  mkdirSync(folder);
  symlinkSync(mkTempDir(dirs),join(folder,"escape"));
  const rows = () => store.handle.prepare("SELECT id,state,input_digest,summary FROM turbo_step ORDER BY id").all();
  const hook = (id:string,cwd:string | undefined,tool = "Read",input = {file_path:"app.ts"}) => channel.handle({
    type:"control_request",request_id:id+"Hook",request:{subtype:"hook_callback",tool_use_id:id,input:{cwd,tool_name:tool,tool_input:input}}});
  const check = (id:string,file_path = "app.ts",tool_name = "Read") => channel.handle({
    type:"control_request",request_id:id+"Ask",request:{subtype:"can_use_tool",tool_use_id:id,tool_name,input:{file_path}}});
  channel.start();
  channel.handle({type:"control_response",response:{request_id:"init1",subtype:"success"}});
  try {
    if (scenario === "question") {
      hook("one",repo,"AskUserQuestion");
      expect(frames.at(-1)).toMatchObject({response:{response:{hookSpecificOutput:{permissionDecision:"deny"}}}});
      check("one","app.ts","AskUserQuestion");
      expect(frames.at(-1)).toMatchObject({response:{response:{behavior:"deny"}}});
      expect(rows()).toHaveLength(0);
    } else if (scenario === "cancelled") {
      hook("one",undefined);
      check("one");
      channel.handle({type:"control_cancel_request",request_id:"other"});
      expect(rows()[0]?.["state"]).toBe("pending");
      channel.handle({type:"control_cancel_request",request_id:"oneAsk"});
      expect(rows()[0]?.["state"]).toBe("withdrawn");
      expect(channel.pending()).toBe(false);
    } else if (scenario === "cwd") {
      hook("one",folder);
      hook("two",undefined);
      hook("three",mkTempDir(dirs));
      hook("four",folder,"Read",{file_path:"escape/file"});
      hook("five",repo,"Read",{file_path:"escape/file"});
      hook("six",join(repo,".git"));
      expect(rows().map(row=>row["state"])).toEqual(["auto","pending","pending","pending","auto","pending"]);
      expect(rows()[0]?.["summary"]).toBe("Read sub/app.ts");
      // File changed under the actual cwd, not under the clone root.
      symlinkSync(join(folder,"escape"),join(folder,"app.ts"));
      check("one");
      expect(rows().at(-1)?.["state"]).toBe("pending");
    } else if (scenario === "busy" || scenario === "blocked") {
      const writer = openStore(db);
      try {
        writer.transact(() => {
          hook("one",undefined);
          // A later request waits its turn behind the blocked one.
          hook("later",folder);
          expect(rows()).toHaveLength(0);
          if (scenario === "blocked") vi.runAllTimers();
        });
        if (scenario === "blocked") {
          expect(failures).toEqual([channelError]);
          expect(rows()).toHaveLength(0);
          return;
        }
        vi.advanceTimersByTime(50);
        expect(rows().map(row=>row["state"])).toEqual(["pending","auto"]);
        check("one");
        now = new Date(now.getTime() + 4 * 3600_000);
        writer.transact(() => vi.advanceTimersByTime(500));
        expect(channel.pending()).toBe(true);
        vi.advanceTimersByTime(500);
        expect(rows()[0]?.["state"]).toBe("expired");
        expect(frames.at(-1)).toMatchObject({response:{response:{behavior:"deny",message:"Nobody answered"}}});
      } finally { writer.close(); }
    } else {
      hook("one",folder);
      expect(rows()[0]?.["state"]).toBe("auto");
      if (scenario === "pause") changeTurbo(store,repo,"alex",now,{action:"pause"});
      if (scenario === "disable") changeTurbo(store,repo,"alex",now,{action:"off",version:1,selected:[],proved:true});
      if (scenario === "scopes") {
        changeTurbo(store,repo,"alex",now,{action:"scopes",version:1,selected:[],proved:false});
        expect(guardrails(store,{id:turn.threadId,repo,provider:"claude"},"Claude")).toMatchObject({governed:true,canPause:true,scopes:[]});
      }
      check("one",scenario === "changed" ? "other.ts" : "app.ts");
      if (scenario === "repeat" || scenario === "changed") {
        expect(frames.at(-1)).toMatchObject({response:{response:{behavior:scenario === "repeat" ? "allow" : "deny"}}});
        expect(rows()).toHaveLength(1);
      } else {
        expect(rows().map(row=>row["state"])).toEqual(["auto","pending"]);
        const step = rows()[1]!;
        expect(decideStep(store,turn.threadId,"alex",Number(step["id"]),String(step["input_digest"]),"allow",now).ok).toBe(true);
        vi.advanceTimersByTime(500);
        expect(frames.at(-1)).toMatchObject({response:{response:{behavior:"allow",updatedInput:{file_path:"app.ts"}}}});
      }
      check("one");
      expect(frames.at(-1)).toMatchObject({response:{response:{behavior:"deny"}}});
    }
    expect(failures).toEqual([]);
  } finally { channel.close(); }
});
