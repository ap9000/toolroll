/**
 * A workflow survives Toolroll dying anywhere in it. The whole workflow (test/flow-crash-world.ts: a script, a draft, a
 * web request, a tool, an email, an issue comment, a script with a secret, messages, a person's answers, a wait and a
 * build) is stopped at every point it can be, then carried on from what was left on disk: every step ends, none is
 * lost, nothing that can't be taken back happens twice, and a step nobody can know the outcome of asks its person.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { carryOn, CRASH_T0, crashFlow, crashIo, effectsOf, ONCE, onEachCommit, STEPS } from "../test/flow-crash-world.js";
import { advanceFlows, cancelFlowCard, decideFlowCard, moveCardInFlow } from "./flow-engine.js";
import { takeReply } from "./flow-replies.js";
import { runFlowSteps } from "./flow-steps.js";
import { openStore } from "./store.js";

/** How long after a crash the next worker looks: past the time a running step is held for the worker that started it. */
const RESTART_MS = 2 * 60_000;

let root: string, dir: string, repo: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-flow-crash-")));
  dir = join(root, "state");
  repo = join(root, "shop");
  mkdirSync(dir);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "Shop\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "seed"]);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const copy = (from: string, to: string) => { execFileSync("cp", ["-Rp", from, to]); };
const seed = () => { const store = openStore(join(dir, "orders.db")); crashFlow(store, dir, repo); store.close(); };

/** Carry on from what is on disk, as a new process would, and read how it went. */
async function restarted(from: Date): Promise<{ left: string | null; asked: string[]; notices: string[]; visits: string[]; tasks: number; outputs: string[] }> {
  const store = openStore(join(dir, "orders.db"));
  try {
    const row = store.handle.prepare("SELECT stage FROM flow_step_run WHERE state = 'running'").get(), clock = { now: new Date(from.getTime() + RESTART_MS) };
    const asked = await carryOn(store, dir, repo, 1, clock, crashIo(dir, () => clock.now));
    return { left: row === undefined ? null : String(row["stage"]), asked,
      notices: store.listNotifications("all").map(one => `${one.recipient}: ${one.subject}`).sort(),
      visits: store.flowEvents(1).map(one => one.toStage), tasks: store.listTasks().length, outputs: Object.keys(store.getFlowCard(1)!.outputs).sort() };
  } finally { store.close(); }
}

describe("Toolroll stops in the middle of a workflow", () => {
  test("after any commit, or just before or after anything a step does outside", async () => {
    seed();
    const images: { at: string; now: Date; files: string }[] = [];
    const store = openStore(join(dir, "orders.db")), clock = { now: CRASH_T0 };
    // What a killed process leaves: the database files as they are at that moment, and what already happened outside.
    const keep = (at: string) => { const files = join(root, `image-${images.length}`); copy(dir, files); rmSync(join(files, "orders.db-shm"), { force: true }); images.push({ at, now: clock.now, files }); };
    const stop = onEachCommit(join(dir, "orders.db"), keep);
    try { expect(await carryOn(store, dir, repo, 1, clock, crashIo(dir, () => clock.now, keep))).toEqual([]); } finally { stop(); store.close(); }
    const clean = await restarted(clock.now);
    expect(clean.visits).toEqual([...STEPS.map(one => one.id), "done"]);
    expect(images.length).toBeGreaterThan(50);
    const problems: string[] = [];
    for (const [number, image] of images.entries()) {
      rmSync(dir, { recursive: true });
      copy(image.files, dir);
      const say = (what: string) => problems.push(`image ${number}, ${image.at}: ${what}`);
      let went: Awaited<ReturnType<typeof restarted>>;
      try { went = await restarted(image.now); } catch (error) { say((error as Error).message); continue; }
      for (const once of Object.values(ONCE)) { const times = effectsOf(dir).filter(one => one === once).length; if (times !== 1) say(`${once} happened ${times} times`); }
      // Asked only about a step that may have acted, and about nothing else.
      const about = went.left !== null && went.left in ONCE ? [went.left] : [];
      if (String(went.asked) !== String(about)) say(`asked about ${went.asked}, not ${about}`);
      for (const notice of clean.notices) { const times = went.notices.filter(one => one === notice).length; if (times !== 1) say(`“${notice}” was said ${times} times`); }
      if (went.notices.length !== clean.notices.length + about.length) say(`also said ${went.notices.filter(one => !clean.notices.includes(one))}`);
      if (went.tasks !== 1) say(`${went.tasks} tasks were filed`);
      // A step its person answered for has no result of its own, when it had acted.
      const lost = clean.outputs.filter(one => !went.outputs.includes(one));
      if (String(lost) !== String(about.filter(one => effectsOf(image.files).includes(ONCE[one]!)))) say(`the results of ${lost} were lost`);
      if (about.length === 0 && String(went.visits) !== String(clean.visits)) say(`it went ${went.visits}`);
    }
    expect(problems).toEqual([]);
  });

  test.each(["draft", ...Object.values(ONCE)].flatMap(act => [`before ${act}`, `after ${act}`]))("killed %s", async at => {
    seed();
    const killed = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "../test/flow-crash-world.ts"), dir, repo, CRASH_T0.toISOString(), at, "die"], { encoding: "utf8", timeout: 60_000 });
    // Node 22 says so of its own SQLite, once; nothing else may be said.
    const said = killed.stderr.replace(/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n/, "");
    expect({ signal: killed.signal, stderr: said }).toEqual({ signal: "SIGKILL", stderr: "" });
    const went = await restarted(new Date(CRASH_T0.getTime() + STEPS.length * 60_000));
    const act = at.replace(/^(before|after) /, ""), step = Object.keys(ONCE).find(one => ONCE[one] === act);
    expect(went.asked).toEqual(step === undefined ? [] : [step]);
    for (const once of Object.values(ONCE)) expect(effectsOf(dir).filter(one => one === once), once).toHaveLength(1);
    if (step === undefined) expect(went.visits).toEqual([...STEPS.map(one => one.id), "done"]);
  });
});

describe("two processes work on the same workflow", () => {
  /** A worker standing still just before `act`, as a real process with the card's step in its hands. */
  async function slowWorker(act: string): Promise<{ letGo: () => Promise<void> }> {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "../test/flow-crash-world.ts"), dir, repo, CRASH_T0.toISOString(), `before ${act}`, "hold"], { stdio: ["pipe", "pipe", "inherit"] });
    const ended = once(child, "exit");
    const first = await Promise.race([once(child.stdout, "data").then(([said]) => String(said).trim()), ended.then(([code]) => `it ended (${code})`)]);
    expect(first).toBe("held");
    return { letGo: async () => { child.stdin.end("go\n"); expect((await ended)[0]).toBe(0); } };
  }
  const running = (store: ReturnType<typeof openStore>) => store.handle.prepare("SELECT * FROM flow_step_run WHERE state = 'running'").get() as { started_at: string; stage: string; entry: number };

  test("a step in one worker's hands is no other's; past its hold a safe one is done by the next, and the slow one's end counts for nothing", async () => {
    seed();
    const slow = await slowWorker("draft"), store = openStore(join(dir, "orders.db"));
    try {
      const run = running(store), began = new Date(run.started_at), clock = { now: new Date(began.getTime() + 60_000) };
      expect(await runFlowSteps(store, repo, clock.now, crashIo(dir, () => clock.now))).toEqual({ ran: 0, problems: [] });
      expect(effectsOf(dir)).toEqual(["tests"]);
      clock.now = new Date(began.getTime() + RESTART_MS);
      let words: string | null = null;
      const io = crashIo(dir, () => clock.now, at => { if (at === "before draft") words = store.getFlowCard(1)!.waiting; });
      expect((await runFlowSteps(store, repo, clock.now, io)).ran).toBe(1);
      expect(words).toBe("Toolroll restarted. This step is running again.");
      const after = store.getFlowCard(1), kept = store.flowStepRun(1, run.entry);
      expect(kept).toMatchObject({ state: "passed", attempts: 2 });
      await slow.letGo();
      expect(store.getFlowCard(1)).toEqual(after);
      expect(store.flowStepRun(1, run.entry)).toEqual(kept);
      expect(await carryOn(store, dir, repo, 1, clock, io)).toEqual([]);
      expect(store.flowEvents(1).map(one => one.toStage)).toEqual([...STEPS.map(one => one.id), "done"]);
    } finally { store.close(); }
  });

  test("an email in a slow worker's hands is never sent by another: its person is asked, in words that say where to look", async () => {
    seed();
    const slow = await slowWorker("email"), store = openStore(join(dir, "orders.db"));
    try {
      const run = running(store), clock = { now: new Date(Date.parse(run.started_at) + RESTART_MS) }, io = crashIo(dir, () => clock.now);
      for (let pass = 0; pass < 3; pass++) expect((await runFlowSteps(store, repo, clock.now, io)).ran).toBe(0);
      const said = "Toolroll stopped in the middle of this step. Toolroll can't tell whether the email went out. Check your sent mail, then use Move on the card: to the next step if it did, or to another step and back to send it again.";
      expect(store.getFlowCard(1)).toMatchObject({ stage: "mail", waiting: said });
      const asked = store.listNotifications("all").filter(one => one.subject.includes("Email them"));
      expect(asked.map(one => [one.recipient, one.subject, one.body])).toEqual([["alex", "Ship it: Did Email them finish for “Tidy the docs”?", said]]);
      await slow.letGo();
      // It did send it, after all: the card still waits for the person, who looks and moves it on.
      expect(store.getFlowCard(1)).toMatchObject({ stage: "mail", waiting: said });
      expect(await carryOn(store, dir, repo, 1, clock, io)).toEqual(["mail"]);
      expect(effectsOf(dir).filter(one => one === "email")).toHaveLength(1);
    } finally { store.close(); }
  });

  test("two passes at once over one database take each step once, and a long step stays held past its first hold", async () => {
    seed();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const [one, other] = [openStore(join(dir, "orders.db")), openStore(join(dir, "orders.db"))], clock = { now: CRASH_T0 };
    // Checked at the end: an error thrown inside a step is that step's own trouble, tried again.
    const alsoRan: number[] = [];
    try {
      const long = crashIo(dir, () => clock.now, async at => {
        if (at !== "before draft") return;
        // Ten minutes of drafting: the other worker looks all the while.
        for (let beat = 0; beat < 40; beat++) {
          clock.now = new Date(clock.now.getTime() + 15_000);
          vi.advanceTimersByTime(15_000);
          alsoRan.push((await runFlowSteps(other, repo, clock.now, crashIo(dir, () => clock.now))).ran);
        }
      });
      for (let pass = 0; pass < 40 && one.getFlowCard(1)!.stage !== "look"; pass++) {
        await Promise.all([runFlowSteps(one, repo, clock.now, long), runFlowSteps(other, repo, clock.now, long)]);
        advanceFlows(one, repo, clock.now, {}); advanceFlows(other, repo, clock.now, {});
        clock.now = new Date(clock.now.getTime() + 60_000);
      }
      expect(alsoRan).toEqual(Array(40).fill(0));
      expect(effectsOf(dir)).toEqual(["tests", "draft", "POST ticket", "post_message", "email", "issue comment", "issue closed", "publish"]);
      expect(one.flowEvents(1).map(event => event.toStage)).toEqual(STEPS.slice(0, STEPS.findIndex(step => step.id === "look") + 1).map(step => step.id));
    } finally { vi.useRealTimers(); one.close(); other.close(); }
  });
});

describe("what a person or an email does to a card is one write", () => {
  test("a move, a decision, a reply and a cancel each commit once, with their notice", () => {
    seed();
    const store = openStore(join(dir, "orders.db")), now = CRASH_T0;
    try {
      store.setFlowCardOwner(1, "sam", "alex", now);
      const person = { actor: "alex", repos: [repo], note: "Shorter, please." };
      const commits = (act: () => object | null): number => {
        let count = 0;
        const stop = onEachCommit(join(dir, "orders.db"), () => { count++; });
        try { store.getFlowCard(1); expect(act()).not.toMatchObject({ ok: false }); } finally { stop(); }
        return count;
      };
      const to = (stage: string) => { store.moveFlowCard(1, { to: stage, outcome: "moved", actor: "alex" }, now); return store.getFlowCard(1)!; };
      expect(commits(() => moveCardInFlow(store, store.getFlowCard(1)!, "me", "alex", now))).toBe(1);
      to("look");
      advanceFlows(store, repo, now, {});
      expect(commits(() => decideFlowCard(store, { card: 1, decision: "send-back", ...person }, now))).toBe(1);
      expect(store.getFlowCard(1)!.stage).toBe("words");
      to("look");
      advanceFlows(store, repo, now, {});
      expect(commits(() => decideFlowCard(store, { card: 1, decision: "approve", draft: "Better words.", ...person }, now))).toBe(1);
      expect(store.getFlowCard(1)).toMatchObject({ stage: "pick" });
      store.recordFlowMail({ messageId: "<one@shop.example>", card: 1, direction: "sent", address: "priya@example.com" }, now);
      expect(commits(() => takeReply(store, { messageId: "<two@example.com>", inReplyTo: "<one@shop.example>", references: [], from: "priya@example.com", fromName: "Priya", subject: "Re: Hi", text: "Thanks", automatic: false } as never, "team@shop.example", now))).toBe(1);
      expect(commits(() => cancelFlowCard(store, store.getFlowCard(1)!, "alex", now))).toBe(1);
      expect(store.getFlowCard(1)!.state).toBe("cancelled");
    } finally { store.close(); }
  });
});

test("steps left by cards that moved on are found by an index, however long the history", () => {
  seed();
  const store = openStore(join(dir, "orders.db"));
  try {
    const asked: string[] = [], prepare = store.handle.prepare.bind(store.handle);
    store.handle.prepare = sql => { asked.push(sql); return prepare(sql); };
    expect(store.leftFlowSteps(CRASH_T0, 100)).toEqual([]);
    const plan = asked.filter(sql => sql.includes("FROM flow_step_run")).flatMap(sql => prepare(`EXPLAIN QUERY PLAN ${sql}`).all(CRASH_T0.toISOString(), 100)).map(row => String(row["detail"]));
    expect(plan).toEqual(["SEARCH r USING INDEX flow_step_run_recent (started_at>?)", "SEARCH c USING INTEGER PRIMARY KEY (rowid=?)", "SEARCH f USING INTEGER PRIMARY KEY (rowid=?)"]);
  } finally { store.close(); }
});
