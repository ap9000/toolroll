import { appendFileSync,readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach,expect,test,vi } from "vitest";
import { makeTurnSpec,makeFakeClaude } from "../../test/claude-chat.js";
import { cleanTempDirs,mkTempDir } from "./_test-kit.js";
import { openStore } from "../store.js";
import { changeTurbo,decideStep } from "../turbo.js";
import { scopes } from "../turbo-guardrails.js";
import { runChatTurn } from "./chat-turn.js";
import { initError } from "./turbo-channel.js";

const dirs:string[] = [];
afterEach(() => { vi.useRealTimers(); cleanTempDirs(dirs); });
test.each(["allow","deny","changed","expired","stop","pause","initialize","parallel","unmatched"])("Claude step control channel – %s",async scenario => {
  const repo = mkTempDir(dirs), file = join(repo,"messages"), store = openStore(join(repo,"db"));
  let now = new Date("2026-12-20T12:00:00Z");
  const controller = new AbortController();
  appendFileSync(file,"");
  const binary = makeFakeClaude(repo,`
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    const mode = ${JSON.stringify(scenario)};
    const log = value => appendFileSync(${JSON.stringify(file)},JSON.stringify(value)+"\\n");
    log(process.argv.slice(2));
    const send = frame => console.log(JSON.stringify(frame));
    const step = (use,command,hook=true) => send({ type:"control_request",request_id:use+(hook?"Hook":"Ask"),
      request:hook ? { subtype:"hook_callback",tool_use_id:use,input:{ tool_name:"Bash",tool_input:{command} } }
      : { subtype:"can_use_tool",tool_use_id:use,tool_name:"Bash",input:{command} } });
    let answers = 0;
    for await (const line of createInterface({input:process.stdin})) {
      const frame = JSON.parse(line);
      log(frame);
      if(frame.type==="control_request") send({type:"control_response",response:{request_id:frame.request_id,subtype:mode==="initialize"?"error":"success"}});
      if(frame.type==="user") step("one","npm test");
      const id = frame.response?.request_id;
      if(id==="oneHook") {
        step("two","git push",mode!=="unmatched");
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
  changeTurbo(store,repo,"alex",now,{action:"on",version:0,selected:scopes,proved:true});
  const out:unknown[] = [];
  // Advance just the idle deadline once a request exists. Real child startup and the database poll
  // do not compete with a short wall-clock deadline under parallel test load.
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  const run = runChatTurn(specPath,line => out.push(line),{ prepareTools:async () => null,clock:()=>now,signal:controller.signal,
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
    if (scenario === "initialize") {
      expect(await run).toBe(1);
      expect(out).toEqual([expect.objectContaining({message:expect.stringContaining(initError)})]);
      expect(messages()).toHaveLength(2);
      return;
    }
    if (scenario !== "changed") {
      await waitForPending(scenario === "parallel" ? 2 : 1);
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
    expect(frames[3].response.response.hookSpecificOutput.permissionDecision).toBe("allow");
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
