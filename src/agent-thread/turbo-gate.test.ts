import { join } from "node:path";
import { afterEach,expect,test,vi } from "vitest";
import { makeTurnSpec } from "../../test/claude-chat.js";
import { cleanTempDirs,mkTempDir } from "./_test-kit.js";
import { openStore } from "../store.js";
import { changeTurbo,decideStep } from "../turbo.js";
import { scopes } from "../turbo-guardrails.js";
import { turboGate } from "./turbo-gate.js";

const dirs:string[] = [];
afterEach(() => { vi.useRealTimers(); cleanTempDirs(dirs); });

/** An agent that asks once for each step, and shows nothing before it. Claude's two questions are in turbo-channel.test.ts. */
function world() {
  vi.useFakeTimers({toFake:["setInterval","clearInterval","setTimeout","clearTimeout"]});
  const repo = mkTempDir(dirs), db = join(repo,"state","orders.db"), store = openStore(db);
  const turn = {...makeTurnSpec({store,repo,stateRoot:join(repo,"state"),binary:"/fake/agent",prompt:"Review"}),repo,person:"alex"};
  const at = {now:new Date("2026-12-20T12:00:00Z")}, answers:string[] = [], failed = vi.fn();
  changeTurbo(store,repo,"alex",at.now,{action:"on",version:0,selected:scopes,proved:true});
  const gate = turboGate(openStore(db),turn,repo,()=>at.now,()=>{},failed);
  const rows = () => store.handle.prepare("SELECT id,state,input_digest FROM turbo_step ORDER BY id").all();
  return { repo,db,store,at,answers,failed,gate,rows,states:() => rows().map(row => row["state"]),
    ask:(use:string,command:string,cwd:string | null = repo) => gate.run(() => gate.ask({use,tool:"Bash",input:{command},cwd},use,
      answer => answers.push(`${use}: ${answer.allow ? "yes" : answer.message}`))),
    decide(use:number,decision:string) {
      const row = rows()[use]!;
      expect(decideStep(store,turn.threadId,"alex",Number(row["id"]),String(row["input_digest"]),decision,at.now).ok).toBe(true);
      vi.advanceTimersByTime(500);
    },
    close() { gate.close(); store.close(); } };
}

test("a routine step runs, and any other waits for its person",() => {
  const w = world();
  try {
    w.ask("one","git status");
    expect(w.answers).toEqual(["one: yes"]);
    w.ask("two","rm a"); w.ask("three","rm b"); w.ask("four","rm c"); w.ask("five","git status",null);
    vi.advanceTimersByTime(60_000);
    expect(w.answers).toHaveLength(1);
    w.decide(1,"allow"); w.decide(2,"deny");
    w.at.now = new Date(w.at.now.getTime() + 4*3600_000);
    vi.advanceTimersByTime(500);
    expect(w.answers.slice(1)).toEqual(["two: yes","three: Not allowed.","four: Nobody answered","five: Nobody answered"]);
    expect(w.states()).toEqual(["auto","allowed","denied","expired","expired"]);
    expect(w.gate.pending()).toBe(false);
  } finally { w.close(); }
});

test("one yes answers one question, whatever a second one with the same id asks",() => {
  const w = world();
  try {
    w.ask("one","git status"); w.ask("one","git status"); w.ask("one","rm a");
    w.ask("two","rm a"); w.ask("two","rm b");
    w.decide(1,"allow");
    w.ask("two","rm a"); w.ask("turbo:recheck:1","rm a");
    const again = "This step was already handled.";
    expect(w.answers).toEqual(["one: yes",`one: ${again}`,`one: ${again}`,`two: ${again}`,"two: yes",`two: ${again}`,`turbo:recheck:1: ${again}`]);
    expect(w.states()).toEqual(["auto","allowed"]);
  } finally { w.close(); }
});

test("a step nobody waits for any more can't be answered",() => {
  const w = world();
  try {
    w.ask("one","rm a"); w.ask("two","rm b");
    w.gate.run(() => w.gate.cancel("one"));
    expect(w.states()).toEqual(["withdrawn","pending"]);
    w.gate.close();
    expect(w.states()).toEqual(["withdrawn","withdrawn"]);
    vi.advanceTimersByTime(60_000);
    w.ask("three","git status");
    expect(w.answers).toEqual([]);
    expect(w.failed).not.toHaveBeenCalled();
  } finally { w.close(); }
});

test("a step waits its turn behind a busy database, and is never let through by one",() => {
  const w = world(), writer = openStore(w.db);
  try {
    writer.transact(() => { w.ask("one","git status"); w.ask("two","git diff"); expect(w.answers).toEqual([]); });
    vi.advanceTimersByTime(50);
    expect(w.answers).toEqual(["one: yes","two: yes"]);
    writer.transact(() => { w.ask("three","git status"); vi.runAllTimers(); });
    expect(w.failed).toHaveBeenCalledOnce();
    expect(w.answers).toHaveLength(2);
  } finally { writer.close(); w.close(); }
});

test("an answer that brings the next step at once is given once",() => {
  const w = world(), writer = openStore(w.db);
  try {
    const next = (use:string,then?:() => void) => w.gate.run(() => w.gate.ask({use,tool:"Bash",input:{command:"git status"},cwd:w.repo},use,
      answer => { w.answers.push(`${use}: ${answer.allow ? "yes" : answer.message}`); then?.(); }));
    next("one",() => { expect(w.answers).toEqual(["one: yes"]); next("two"); });
    expect(w.answers).toEqual(["one: yes","two: yes"]);
    // Work that has to start again brings the next one once too.
    let tries = 0;
    w.gate.run(() => { next("three"); if (++tries === 1) writer.transact(() => w.gate.look({use:"busy",tool:"Bash",input:{command:"git status"},cwd:w.repo})); });
    vi.advanceTimersByTime(50);
    expect([tries,w.answers.at(-1),w.answers.length,w.failed.mock.calls]).toEqual([2,"three: yes",3,[]]);
  } finally { writer.close(); w.close(); }
});

test("a step shown in one folder isn't let through in another",() => {
  const w = world();
  try {
    const both = (use:string,command:string,folder:string | null) => w.gate.run(() => {
      w.gate.look({use,tool:"Bash",input:{command},cwd:w.repo});
      w.gate.ask({use,tool:"Bash",input:{command},cwd:folder},use,answer => w.answers.push(`${use}: ${answer.allow ? "yes" : answer.message}`));
    });
    both("one","git status",w.repo); both("two","git status",null); both("three","git status","/"); both("four","rm a","/");
    expect(w.answers).toEqual(["one: yes","two: yes","three: The requested step changed.","four: The requested step changed."]);
    expect(w.states()).toEqual(["auto","auto","auto","withdrawn"]);
    expect(w.gate.pending()).toBe(false);
  } finally { w.close(); }
});
