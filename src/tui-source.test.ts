/**
 * The terminal UI on the real plane (easy-start plan C3, E): tui-source.ts over a
 * temporary laptop database, every write through the real runOperate as the local owner. Filing and approving (the
 * full plan first, then exactly its digest) succeed and are recorded as the local owner's from the terminal; local mode
 * turned off refuses the screen's writes with words that lead to a password; and the commands the screen must never
 * reach as the local owner (the background service, stop, settings, credentials) are refused before they run.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeEvidence } from "./evidence.js";
import { createTuiSource } from "./tui-source.js";
import { runAsLocalOwner } from "./local-owner.js";
import { runOperate } from "./operate.js";
import { saveRepos } from "./repos.js";
import { propose } from "./scope.js";
import { initLocalMode, openStore, setLocalModeOff } from "./store.js";

const now = new Date("2026-11-04T09:00:00Z");
let root: string, file: string, repo: string;
const check = async () => ({ state: "connected" as const, mode: "subscription" as const, checkedAt: now.toISOString() });

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-tui-real-")));
  file = join(root, "state.db");
  repo = join(root, "shop");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  await saveRepos(join(root, "repos.json"), [repo]);
  const store = openStore(file, { createdBy: "laptop" });
  try {
    if (!initLocalMode(store, { owner: "alex", fenceAvailable: true, now }).ok) throw Error("local mode");
    for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", now);
    const made = store.createConsoleTask({ id: "one", title: "Fix the footer link", repo, goal: "Make the footer link work.", acceptance: [{ id: "c1", statement: "The footer link opens the page.", evidence: ["manual-review"] }], filedVia: "cli" }, now);
    if (!made.ok) throw Error(made.reason);
    propose(store, { now, taskId: "one", goal: "Make the footer link work." });
  } finally { store.close(); }
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("the terminal UI on a laptop database", () => {
  test("a saved plan is shown whole before a yes covers it, and one that can't be read takes no yes", async () => {
    const store = openStore(file), evidence = join(root, "evidence");
    let sha = "", kept = "";
    try {
      const ref = store.lookupRef("one")!.id;
      store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, role, branch, worktree, started_at, planning_generation)
        VALUES (?, 'lease', 'worker', 'planner', 'toolroll-plan/one', ?, ?, (SELECT planning_generation FROM task_ref WHERE id = ?))`).run(ref, join(root, "plan"), now.toISOString(), ref);
      const run = Number(store.handle.prepare("SELECT max(id) AS id FROM run").get()!["id"]);
      storeEvidence(store, evidence, run, "plan", "plan.md", Buffer.from("# Plan\nPoint the footer link at the help page.\n"), "Plan", now);
      const artifact = store.latestPlanArtifact(ref)!;
      sha = artifact.sha256;
      kept = readdirSync(evidence, { recursive: true, encoding: "utf8" }).map(name => join(evidence, name)).find(name => statSync(name).isFile() && readFileSync(name, "utf8").includes("help page"))!;
    } finally { store.close(); }
    const source = createTuiSource({ databaseFile: file, operate: { now }, check });
    try {
      const shown = (await source.task("one"))!.plan!;
      expect(sha).not.toBe("");
      expect(shown.lines).toContain("Point the footer link at the help page.");
      writeFileSync(kept, "changed on disk");
      const lost = (await source.task("one"))!.plan!;
      expect(lost.terms).toBeUndefined();
      expect(lost.lines).toContain("The saved plan could not be verified. Ask for a new plan.");
      expect(await source.act({ kind: "approve", id: "one", digest: shown.digest, terms: shown.terms! })).toMatchObject({ ok: false });
    } finally { source.close(); }
  });

  test("while a new plan is being written there is nothing to approve", async () => {
    const store = openStore(file);
    try { expect(store.requestPlan(store.lookupRef("one")!.id, now)).toMatchObject({ ok: true }); } finally { store.close(); }
    const source = createTuiSource({ databaseFile: file, operate: { now }, check });
    try { expect((await source.task("one"))!.plan).toBeNull(); } finally { source.close(); }
  });

  test("a: the whole plan, then y approves exactly it, as the local owner from the terminal", async () => {
    const source = createTuiSource({ databaseFile: file, operate: { now }, check });
    try {
      const snap = await source.snapshot();
      expect(snap.rows.some(r => r.id === "one" && r.title === "Fix the footer link")).toBe(true);
      const task = await source.task("one");
      expect(task?.plan).not.toBeNull();
      expect(task!.plan!.lines.join("\n")).toContain("Make the footer link work.");
      const res = await source.act({ kind: "approve", id: "one", digest: task!.plan!.digest, ...(task!.plan!.terms === undefined ? {} : { terms: task!.plan!.terms }) });
      expect(res).toEqual({ ok: true, message: "Approved. An agent starts on it." });
    } finally { source.close(); }
    const store = openStore(file);
    try {
      const proof = store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = 'one' AND action = 'approval proved'").get()!;
      expect(proof["outcome"]).toBe("local-owner");
      expect(String(proof["detail"])).toContain(" · local 1 terminal · ");
    } finally { store.close(); }
  });

  test("n files a task in the project from the composer", async () => {
    const source = createTuiSource({ databaseFile: file, operate: { now }, check });
    try {
      const terms = await source.fastTerms("Add a dark mode toggle", repo);
      expect(terms).not.toBeNull();
      const res = await source.act({ kind: "new", text: "Add a dark mode toggle", repo });
      expect(res.ok).toBe(true);
      expect(res.message).toContain("Filed.");
      const snap = await source.snapshot();
      expect(snap.rows.some(r => r.title === "Add a dark mode toggle")).toBe(true);
    } finally { source.close(); }
    const store = openStore(file);
    try {
      const row = store.handle.prepare("SELECT title, repo FROM task_ref r JOIN task t ON t.id = r.external_id WHERE t.title = 'Add a dark mode toggle'").get();
      expect(row?.["repo"]).toBe(repo);
    } finally { store.close(); }
  });

  test("local mode turned off: the screen's write is refused, and it leads to a password", async () => {
    const source = createTuiSource({ databaseFile: file, operate: { now }, check });
    try {
      await source.snapshot();
      const store = openStore(file);
      try { expect(setLocalModeOff(store, { name: "alex", authority: "full" }, now)).toMatchObject({ ok: true }); } finally { store.close(); }
      const res = await source.act({ kind: "new", text: "Anything", repo });
      expect(res).toMatchObject({
        ok: false,
        needsPassword: true,
        message: expect.stringContaining("Local mode is off. Sign in with your password in the browser."),
      });
    } finally { source.close(); }
  });

  test("what the screen must never do as the local owner is refused before it runs; its own acts are allowed", async () => {
    const asOwner = async (argv: string[]) => {
      let out = "";
      const code = await runAsLocalOwner(() => runOperate(argv[0]!, [...argv.slice(1), "--json", "--db", file], text => { out += text; }, { now, laptopSeams: { home: root } }));
      return { code, envelope: JSON.parse(out) as Record<string, unknown> };
    };
    const refused = [
      ["background", "on"], ["background", "off"], ["background", "show"], ["stop"], ["open"], ["password", "set"],
      // Spend stays credentialed (the phase agents are Settings → Models' and the local owner's since 2026-12-02).
      ["config", "set", "budgets", "--build-usd", "5"], ["config", "set", "chat", "--provider", "openrouter-api"], ["mode", "set", "--repo", repo], ["tokens", "create"], ["approver", "add", "eve"],
      ["project", "network", "--repo", repo, "--open"], ["up"], ["keys", "set", "anthropic"], ["people", "invite", "eve"],
    ];
    const wrong: string[] = [];
    for (const argv of refused) {
      const { code, envelope } = await asOwner(argv);
      if (code === 0 || envelope["reason"] !== "refused") wrong.push(`${argv.join(" ")}: ${code} ${JSON.stringify(envelope).slice(0, 120)}`);
    }
    expect(wrong).toEqual([]);
    for (const argv of [["task", "list"], ["task", "show", "one"], ["welcome"], ["status"]]) expect((await asOwner(argv)).code, argv.join(" ")).toBe(0);
  }, 60_000);
});

test("the classic screen's setup says who the first task goes to, in the same words as every other screen", async () => {
  const source = createTuiSource({ databaseFile: file, operate: { now }, check });
  try {
    const setup = await source.setup();
    expect(setup?.lines).toContain("   Your first task goes to Claude Code.");
  } finally { source.close(); }
});

test("the screen closing while setup waits on the sign-in checks answers nothing, and opens nothing again", async () => {
  let go = (): void => {};
  const gate = new Promise<void>(resolve => { go = resolve; });
  const source = createTuiSource({ databaseFile: file, operate: { now }, check: async () => { await gate; return check(); } });
  const asked = source.setup();
  source.close();
  go();
  await expect(asked).resolves.toBeNull();
  await expect(source.setup()).resolves.toBeNull();
});

describe("text someone else wrote reaches the screen clean", () => {
  test("a title and a plan line carrying escapes and overwrite tricks come out of the source as plain text, the whole plan kept", async () => {
    const hostile = "Make the footer link work.\x1b[2J\x1b]8;;https://evil.example\x07 see docs\x1b]8;;\x07\x1b[1A\x9b2K done\rhidden";
    const store = openStore(file);
    try {
      store.handle.prepare("UPDATE task SET title = ? WHERE id = 'one'").run("Fix the footer link\x1b[31m\x1b]0;owned\x07");
      store.handle.prepare("UPDATE task_scope SET goal = ? WHERE task_id = 'one'").run(hostile);
    } finally { store.close(); }
    const source = createTuiSource({ databaseFile: file, operate: { now }, check });
    try {
      const control = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;
      const listed = await source.snapshot();
      const row = listed.rows.find(one => one.id === "one")!;
      expect(row.title).toBe("Fix the footer link");
      // Home's group, by the same rule over the same work index item: a plan waiting for approval waits on you.
      expect(row.group).toBe("you");
      const task = (await source.task("one"))!;
      expect(task.title).toBe("Fix the footer link");
      const lines = task.plan!.lines;
      expect(lines.some(line => line.includes("Make the footer link work. see docs donehidden"))).toBe(true);
      for (const text of [row.title, row.status, row.detail, task.title, task.status, task.detail, ...lines]) expect(text, text).not.toMatch(control);
    } finally { source.close(); }
  });
});

describe("Settings → Advanced off (the owner's own switch)", () => {
  test("a memory suggestion waiting on a person still shows on the learning line", async () => {
    const store = openStore(file);
    try {
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM view_preference").get()?.["n"]).toBe(0);
      store.handle.prepare(`INSERT INTO memory_proposal (repo, kind, fingerprint, title, rationale, after_text, evidence, sessions, status, created_at, surface)
        VALUES (?, 'instruction-add', 'f1', 'Run the linter', 'seen twice', 'Run the linter first.', '[]', 2, 'pending', ?, 'lesson-note')`).run(repo, now.toISOString());
    } finally { store.close(); }
    const source = createTuiSource({ databaseFile: file, operate: { now }, check });
    try {
      expect((await source.snapshot()).learning).toBe("1 project memory suggestion: ask the Lead about project memory");
    } finally { source.close(); }
  }, 30_000);
});
