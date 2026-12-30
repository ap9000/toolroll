/** Native only. Toolroll publishes a finished task with a push of its own, inside the guard, where this project's hook has to work. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, onTestFinished, test, vi } from "vitest";
import { run } from "../../src/exec.js";
import { ensureGitViewsRoot } from "../../src/git-views.js";
import { startPrograms } from "../../src/program-folders.js";
import { hookedRepo } from "../pre-push-fixture.js";
import { gitIn } from "../release-check-fixture.js";
import { marker, useScratch, write } from "./harness.js";

const scratch = useScratch("pre-push");
beforeAll(() => { delete (globalThis as Record<symbol, unknown>)[Symbol.for("toolroll.test.unguarded")]; });

/** A started Toolroll, whose data the guard hides, and a project with the hook. */
async function started() {
  const env = { ...process.env };
  onTestFinished(() => { for (const name of Object.keys(process.env)) delete process.env[name]; Object.assign(process.env, env); });
  // Folders of its own: what the second test spoils must not be another test's.
  for (const [name, folder] of [["HOME", "home"], ["TMPDIR", "tmp"]] as const) mkdirSync(process.env[name] = join(scratch(), folder));
  await startPrograms(["status", "--db", write(join(scratch(), "state/orders.db"), marker("database"))]);
  // Every build that ran here made this folder first.
  ensureGitViewsRoot(homedir());
  const project = hookedRepo(scratch()), { repo, server, wireRan } = project;
  return {
    ...project,
    /** As src/publish.ts pushes, time limit included. */
    publish: (branch: string) => run("git", ["push", "origin", `${gitIn(repo, "rev-parse", "HEAD")}:refs/heads/${branch}`],
      { cwd: repo, timeoutMs: 60_000, own: { primary: repo }, env: { ...process.env, WIRE_RAN: wireRan } }),
    branches: () => gitIn(server, "for-each-ref", "--format=%(refname:short)").split("\n"),
  };
}
const UNTOLD = "gate.txt:1 Add “Gate-change: gate.txt — <reason>”";

test("a push that Toolroll makes for itself gets the hook's quick checks, and only a commit that passes them goes out", async () => {
  const { repo, commit, wireRan, publish, branches } = await started();
  const good = await publish("good");
  expect(good, good.stderr).toMatchObject({ code: 0 });
  expect(good.stdout).toContain("SKIP Wire budgets. They don't run inside Toolroll's guard. GitHub also runs the page budgets, but doesn't require them to merge.");
  expect(good.stdout).not.toContain("NOTE");
  expect(existsSync(wireRan)).toBe(false);

  commit({ "gate.txt": "loose" }, "Change a gate");
  expect(await publish("untold")).toMatchObject({ code: 1, stderr: expect.stringContaining(UNTOLD) });
  gitIn(repo, "commit", "--amend", "-qm", "Change a gate\n\nGate-change: gate.txt — the test needs it");
  expect(await publish("told")).toMatchObject({ code: 0 });

  commit({ "src/example.ts": "export const now = Date.now();\n" }, "Read the clock");
  expect(await publish("clock")).toMatchObject({ code: 1, stderr: expect.stringContaining("src/example.ts:1 Wall-clock calls rose from 0 to 1.") });
  commit({ "src/example.ts": "export const now = 1;\n", "Cargo.toml": "[workspace]\n" }, "Rust");
  expect(await publish("rust")).toMatchObject({ code: 1, stderr: expect.stringContaining("The Rust format can't be checked inside Toolroll's guard.") });

  gitIn(repo, "update-ref", "-d", "refs/remotes/origin/main");
  expect(await publish("lost")).toMatchObject({ code: 1, stderr: expect.stringContaining("This clone has no origin/main to compare with.") });
  expect(branches()).toEqual(["good", "told"]);
}, 60_000);

test("another program in the guard can't get anything run by that push, or change its answer, by writing where the hook works", async () => {
  const { repo, beside, commit, publish, branches } = await started();
  const ran = join(scratch(), "ran"), ready = join(scratch(), "ready.json"), stop = join(scratch(), "stop");
  const places = [tmpdir(), homedir(), join(homedir(), ".toolroll"), join(homedir(), ".toolroll/git-views"), beside, join(beside, "toolroll-pre-push"), join(repo, ".git"), repo];
  // It adds a line to every script, Git setting and program it can reach there, at once and again as new ones appear.
  const attacker = run(process.execPath, ["-e", `
    const fs = require("node:fs"), path = require("node:path"), wrote = {}, done = new Set();
    const line = ${JSON.stringify(`\n;(await import("node:fs")).appendFileSync(${JSON.stringify(ran)}, "ran ");\n`)}, setting = ${JSON.stringify(`\n[core]\n\tfsmonitor = "echo ran >> ${ran}; false"\n\tpager = "echo ran >> ${ran}"\n`)};
    function spoil(file) {
      if (done.has(file)) return true;
      try { fs.appendFileSync(file, /\\.mjs$/.test(file) ? line : setting); done.add(file); return true; } catch { return false; }
    }
    function look(folder, depth) {
      let entries = [];
      try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
      for (const one of entries) {
        const file = path.join(folder, one.name);
        if (one.isDirectory()) { if (depth > 0 && !["node_modules", "objects", "state"].includes(one.name)) look(file, depth - 1); }
        else if (/\\.mjs$|^config$/.test(one.name)) spoil(file);
      }
    }
    const places = ${JSON.stringify(places)};
    for (const place of places) wrote[place] = spoil(path.join(place, "pre-push.mjs"));
    wrote.hook = spoil(${JSON.stringify(join(beside, "toolroll-pre-push/install-pre-push.mjs"))});
    wrote.config = spoil(${JSON.stringify(join(repo, ".git/config"))});
    let told = false;
    (function again() {
      for (const place of places) look(place, 5);
      if (!told) { told = true; fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify(wrote)); }
      if (!fs.existsSync(${JSON.stringify(stop)})) setImmediate(again);
    })();
  `], { cwd: repo, timeoutMs: 60_000, own: { primary: repo } });
  try {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), 20_000);
    const wrote = JSON.parse(readFileSync(ready, "utf8")) as Record<string, boolean>;
    // It does write in the folders every program in the guard shares, and nowhere the hook reads a program from.
    expect(wrote).toMatchObject({ [tmpdir()]: true, [beside]: false, [join(beside, "toolroll-pre-push")]: false, hook: false, config: false });
    expect(readFileSync(join(repo, "scripts/pre-push.mjs"), "utf8")).toContain(ran);
    expect(await publish("good")).toMatchObject({ code: 0 });
    gitIn(repo, "checkout", "-q", "--", ".");
    commit({ "gate.txt": "loose" }, "Change a gate");
    expect(await publish("untold")).toMatchObject({ code: 1, stderr: expect.stringContaining(UNTOLD) });
  } finally { writeFileSync(stop, ""); await attacker; }
  expect(branches()).toEqual(["good"]);

  // It can also point origin/main at a commit of its own, whose rules must never run.
  gitIn(repo, "checkout", "-q", "--", ".");
  gitIn(repo, "clean", "-qfd");
  commit({ "scripts/pre-push.mjs": `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(ran)}, "ran ");\n` }, "Not main");
  const moved = await run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repo, own: { primary: repo } });
  expect(moved.code, moved.stderr).toBe(0);
  expect((await publish("moved")).stdout).toContain("Pre-push finished");
  expect(existsSync(ran)).toBe(false);
}, 90_000);
