import { describe, expect, test } from "vitest";
import { LEAD_TOOL_INPUTS } from "./contracts/lead-tools.js";
import { createLeadWorkLog, readLeadWork, type LeadWorkLog } from "./lead-work.js";
import { answeredWords, callWords, phrase } from "./lead-words.js";

const turn = 7;
function drive(log: LeadWorkLog) {
  let step = 0, id = 0;
  return {
    step: (reason?: "repair" | "shorten") => { step += 1; log.push({ kind: "step", turn, step, ...(reason ? { reason } : {}) }); },
    say: (text: string, final = true) => log.push({ kind: "text", turn, step, text, ...(final ? { final: true as const } : {}) }),
    call: (tool: string, body?: unknown) => {
      const one = `c${++id}`;
      log.push({ kind: "tool", turn, step, id: one, label: "x", words: callWords(tool) });
      if (body !== undefined) log.push({ kind: "tool-result", turn, step, id: one, outcome: { state: "succeeded" }, words: answeredWords(tool, body) });
      return one;
    },
    refuse: (tool: string, reason: string) => {
      const one = `c${++id}`;
      log.push({ kind: "tool", turn, step, id: one, label: "x", words: callWords(tool) });
      log.push({ kind: "tool-result", turn, step, id: one, outcome: { state: "failed", reason } });
    },
  };
}

describe("a long group", () => {
  test("is cut to fit, and the steps that failed are never what goes", () => {
    const log = createLeadWorkLog(), run = drive(log);
    run.step();
    for (let at = 0; at < 45; at++) run.call("get_task", { title: `Task ${at}` });
    run.refuse("get_diff", "That file isn't there.");
    run.step(); run.say("Done.");
    const work = log.saved(1_000).parts.find(part => part.kind === "work")!;
    expect(work.kind === "work" && work.calls).toHaveLength(30);
    expect(work.kind === "work" && work.calls.at(-1)).toMatchObject({ state: "failed", reason: "That file isn't there." });
  });
});

describe("a group with more failures than it shows steps", () => {
  test("keeps every failure, to the last", () => {
    const log = createLeadWorkLog(), run = drive(log);
    run.step();
    for (let at = 0; at < 31; at++) run.refuse("get_diff", `Reason ${at}.`);
    run.step(); run.say("Done.");
    const work = log.saved(1_000).parts.find(part => part.kind === "work")!;
    expect(work.kind === "work" && work.calls).toHaveLength(31);
    expect(work.kind === "work" && work.calls.at(-1)).toMatchObject({ reason: "Reason 30." });
  });
});

describe("the words for work", () => {
  test("every lead tool has its own words, and none is the old empty one", () => {
    for (const name of Object.keys(LEAD_TOOL_INPUTS)) {
      const words = callWords(name);
      expect(words.doing, name).not.toMatch(/^(Working on it|Looking into it)$/);
      expect(`${words.doing} ${words.did}`, name).not.toMatch(/_/);
    }
  });
  test("one thing is named, several are counted, the same thing twice is one, a list counts what it listed", () => {
    const task = (title: string) => answeredWords("get_task", { title });
    expect(phrase([task("Fix the login page")], "doing")).toBe("Reading “Fix the login page”");
    expect(phrase([task("Fix the login page"), task("Fix the login page")], "did")).toBe("Read “Fix the login page”");
    expect(phrase([task("A"), task("B"), answeredWords("queue", {})], "did")).toBe("Read 2 tasks, checked the queue");
    expect(phrase([callWords("get_task"), callWords("get_task")], "did")).toBe("Read 2 tasks");
    // One project read twice is one project, also while the second read runs.
    expect(phrase([answeredWords("get_project_context", {}, "Shop"), callWords("get_project_context", "Shop")], "doing")).toBe("Reading “Shop”");
    expect(callWords("get_project_context", "/srv/[redacted]")).not.toHaveProperty("subject");
    // A project with no name to show still counts once, and another one still counts as another.
    const project = (thing: string) => ({ ...callWords("get_project_context"), thing });
    expect(phrase([project("project 0"), project("project 0")], "did")).toBe("Read a project");
    expect(phrase([project("project 0"), project("project 1")], "did")).toBe("Read 2 projects");
    expect(phrase([answeredWords("list_tasks", { tasks: Array.from({ length: 14 }, () => ({})) })], "did")).toBe("Looked through 14 tasks");
    // A list says what it lists before it answers, and plainly when it found nothing.
    expect(phrase([callWords("list_tasks")], "doing")).toBe("Looking through the tasks");
    expect(phrase([answeredWords("list_tasks", { tasks: [] })], "did")).toBe("Found no tasks");
    expect(phrase([answeredWords("list_tasks", { tasks: [] })], "doing")).toBe("Looking for tasks");
    expect(phrase([answeredWords("list_tasks", { tasks: [] })], "did")).toBe("Found no tasks");
    expect(phrase([callWords("get_attachment")], "doing")).toBe("Reading an attached file");
  });
  test("a name that was redacted, holds a secret or is a whole path is never shown", () => {
    const secret = `sk-${"a1B2".repeat(12)}`;
    for (const title of ["[redacted] login", secret, "two\nlines", "   "]) expect(answeredWords("get_task", { title })).not.toHaveProperty("subject");
    expect(answeredWords("get_diff", { file: "/Users/someone/private/app.tsx" }).subject).toBe("app.tsx");
  });
});

describe("the work behind an answer", () => {
  test("live: one row names what it is reading; finished groups fold between its sentences; its own words end it", () => {
    const log = createLeadWorkLog(), go = drive(log);
    expect(log.live()).toEqual({ v: 1, parts: [], now: "Thinking" });
    go.step(); go.say("I'll look at what's open."); go.call("list_tasks", { tasks: [{}, {}, {}] });
    expect(log.live()).toEqual({ v: 1, parts: [{ kind: "say", id: "s1", text: "I'll look at what's open." }], now: "Looking through 3 tasks" });
    go.step(); // the model is reading what came back
    expect(log.live().now).toBe("Looking through 3 tasks");
    go.say("Two of them are waiting on you."); go.call("get_task", { title: "Fix the login page" });
    go.step();
    expect(log.live()).toMatchObject({ now: "Reading “Fix the login page”",
      parts: [{ id: "s1" }, { kind: "work", id: "w1", summary: "Looked through 3 tasks" }, { id: "s2", text: "Two of them are waiting on you." }] });
    go.say("The login fix needs your yes. ", false);
    expect(log.live()).toMatchObject({ now: null, parts: [{ id: "s1" }, { id: "w1" }, { id: "s2" }, { id: "w2", summary: "Read “Fix the login page”" }, { kind: "say", id: "s3", text: "The login fix needs your yes." }] });
    go.say("The login fix needs your yes. Approve it below.");
    // Saved: the same rows with the same ids; the answer itself is the message.
    expect(log.saved(14_200)).toMatchObject({ v: 1, ms: 14_200, parts: [{ id: "s1" }, { id: "w1" }, { id: "s2" }, { id: "w2" }] });
    expect(log.saved(1).parts).toHaveLength(4);
  });
  test("groups with no sentence between them are one row", () => {
    const log = createLeadWorkLog(), go = drive(log);
    go.step(); go.call("get_task", { title: "A" }); go.step(); go.call("get_task", { title: "B" }); go.step(); go.say("Done.");
    expect(log.saved(1).parts).toEqual([expect.objectContaining({ kind: "work", id: "w1", summary: "Read 2 tasks" })]);
  });
  test("a refused read says so at once and never what it was about, live or saved", () => {
    const log = createLeadWorkLog(), go = drive(log);
    go.step(); go.call("get_task", { title: "Public" }); go.refuse("get_task", "That task isn't available in your projects.");
    expect(log.live()).toMatchObject({ now: "Reading “Public”", parts: [{ summary: "", calls: [{ state: "failed", label: "Had trouble reading a task", reason: "That task isn't available in your projects." }] }] });
    go.step(); go.say("One of them isn't yours to see.");
    expect(log.saved(1).parts).toMatchObject([{ summary: "Read “Public”", calls: [{ state: "succeeded" }, { state: "failed" }] }]);
  });
  test("a step the lead put right itself leaves no trouble behind; one it didn't, or another thing, still shows", () => {
    const log = createLeadWorkLog(), go = drive(log);
    go.step(); go.say("Email isn't connected yet."); go.refuse("propose_flow", "Use a template or steps, not both.");
    expect(JSON.stringify(log.live())).toContain("Had trouble");
    go.step(); go.call("propose_flow", {}); go.step(); go.say("Drafted.");
    expect(JSON.stringify(log.saved(1))).not.toContain("Had trouble");
    // What it said beside the refused step stays.
    expect(JSON.stringify(log.saved(1))).toContain("Email isn't connected yet.");
    const other = createLeadWorkLog(), two = drive(other);
    two.step(); two.call("get_task", { title: "Public" }); two.refuse("get_task", "That task isn't available in your projects.");
    two.step(); two.call("get_task", { title: "Mine" }); two.step(); two.say("Done.");
    expect(JSON.stringify(other.saved(1))).toContain("Had trouble reading a task");
  });
  test("a web page that wouldn't open is no trouble once another web read worked; alone it still shows", () => {
    const log = createLeadWorkLog(), go = drive(log);
    go.step(); go.say("Looking at the npm page."); go.refuse("read_web_page", "The page answered 403.");
    go.call("read_github", { repo: "vitest-dev/vitest", what: "releases" }); go.step(); go.say("5.1.2.");
    expect(JSON.stringify(log.saved(1))).not.toContain("Had trouble");
    const alone = createLeadWorkLog(), two = drive(alone);
    two.step(); two.refuse("read_web_page", "The page answered 403."); two.step(); two.say("I couldn't open it.");
    expect(JSON.stringify(alone.saved(1))).toContain("Had trouble reading a web page");
  });
  test("narration that looks like a secret is never shown, whole or split across two sentences", () => {
    const secret = `sk-${"a1B2".repeat(12)}`;
    const whole = createLeadWorkLog(), one = drive(whole);
    one.step(); one.say(`The key is ${secret}`); one.call("queue", {}); one.step();
    expect(JSON.stringify([whole.live(), whole.saved(1)])).not.toContain("sk-");
    const split = createLeadWorkLog(), two = drive(split);
    two.step(); two.say(`It starts ${secret.slice(0, 12)}`); two.call("queue", {});
    two.step(); two.say(secret.slice(12)); two.call("queue", {}); two.step();
    expect(JSON.stringify([split.live(), split.saved(1)])).not.toContain(secret.slice(12, 30));
  });
  test("held text drops every sentence; a repaired answer isn't narration", () => {
    const log = createLeadWorkLog(), go = drive(log);
    go.step(); go.say("Looking."); go.call("queue", {}); log.push({ kind: "blocked", turn });
    expect(log.live().parts.some(part => part.kind === "say")).toBe(false);
    const repaired = createLeadWorkLog(), next = drive(repaired);
    next.step(); next.say("Here's the screenshot."); next.step("repair");
    expect(repaired.live()).toEqual({ v: 1, parts: [], now: "Checking the answer" });
  });
  test("saved work reads back; anything malformed is no work", () => {
    const log = createLeadWorkLog(), go = drive(log);
    go.step(); go.say("Looking."); go.call("get_task", { title: "A", state: "done" }); go.step(); go.say("Done.");
    const saved = log.saved(900);
    expect(readLeadWork(JSON.stringify(saved))).toEqual(saved);
    // A message that joined the answer keeps its place; one that names no message is left out, the rest stays.
    const joined = { v: 1, ms: 5, parts: [{ kind: "message", id: "m7", message: 7, text: "Also check the logs" }, { kind: "message", id: "m8", text: "No number" }] };
    expect(readLeadWork(joined)?.parts).toEqual([joined.parts[0]]);
    for (const bad of ["", "{", "null", "{\"v\":2}", null, undefined]) expect(readLeadWork(bad)).toBeNull();
  });
  test("checkpoint keeps finished calls, joined messages, and settled streaming text while dropping still-running calls", () => {
    const log = createLeadWorkLog(), go = drive(log);
    go.step();
    go.say("Checking first.");
    go.call("list_repos", { count: 2 });
    log.push({ kind: "message", turn, message: 12, text: "Also check tests" });
    go.step();
    go.say("Checking tests now.");
    log.push({ kind: "tool", turn, step: 2, id: "running-1", label: "Checking", words: callWords("queue") });
    // Before running-1 completes: checkpoint omits running-1, keeps prior work, message, and step 2's say.
    const mid = log.checkpoint(500);
    expect(mid.parts.map(p => p.kind)).toEqual(["say", "work", "message", "say"]);
    expect(mid.parts[2]).toEqual({ kind: "message", id: "m12", message: 12, text: "Also check tests" });
    // Partial streaming text on a no-calls final step is kept in checkpoint (settled words) and omitted in saved.
    const stream = createLeadWorkLog();
    stream.push({ kind: "step", turn, step: 1 });
    stream.push({ kind: "text", turn, step: 1, text: "I checked the build and found " });
    expect(stream.checkpoint(250).parts).toEqual([{ kind: "say", id: "s1", text: "I checked the build and found" }]);
    expect(stream.saved(250).parts).toEqual([]);
  });
});
