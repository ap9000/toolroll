/**
 * Save as branch for interactive agent threads (flexible-save.ts, everyday 9 B1), against real git repositories: a
 * local project with no pull requests takes a thread's committed work as `toolroll/code-<id>` through the controlled
 * import (every check in quarantine first; a refused import moves no ref), only for the thread's owner at their current
 * generation and with the caller's proof held, never while a turn runs; the words name the exact git merge; a later
 * Ship follows from the saved branch; and removing the thread's copy keeps the branch the person saved.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareFlexibleThread, removeFlexibleThread, type FlexibleThreadPaths, type FlexibleThreadRow } from "./flexible-thread.js";
import { flexibleSaveDigestOf, flexibleSavedWords, flexibleUncommittedFiles, saveFlexibleBranch } from "./flexible-save.js";
import { LEFTOVER_COMMIT_MESSAGE } from "./flexible-import.js";
import { flexibleShipsOf, flexibleShipTerms, mergeArmedFlexible, reconcileFlexibleShips, removeFlexibleImport, shipFlexible } from "./flexible-ship.js";
import { canonicalJson } from "./canonical-json.js";
import { enableFlexible, proposedFlexibleTerms } from "./flexible.js";
import { addApprover } from "./scope.js";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";
import { savePublishing } from "./pull-request-flow.js";
import { register } from "./runner.js";
import type { Store } from "./store.js";
import { tgit, threadWorld, type ThreadWorld } from "../test/flexible-thread-world.js";

const switched = vi.hoisted(() => ({ on: true }));
vi.mock("./flexible-available.js", async original => ({ ...await original<typeof import("./flexible-available.js")>(), flexibleAvailable: () => switched.on }));

const NOW = new Date("2026-11-25T12:00:00.000Z");
let world: ThreadWorld, store: Store, token: string;
let thread: FlexibleThreadRow, paths: FlexibleThreadPaths;

beforeEach(async () => {
  switched.on = true;
  world = threadWorld();
  store = allowWhereUnfenced(world.store);
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex");
  token = alex.token;
  const sam = addApprover(store, "sam", NOW, { name: "alex", token: alex.token });
  if (!sam.ok) throw new Error("sam");
  const proposed = proposedFlexibleTerms(store, world.project, "alex");
  if (!proposed.ok) throw new Error(proposed.message);
  const on = enableFlexible(store, { repo: world.project, by: "alex", proof: "password-now", shownDigest: proposed.digest, now: NOW });
  if (!on.ok) throw new Error(on.message);
  const made = await prepareFlexibleThread(store, { repo: world.project, base: "HEAD", by: "alex", now: NOW });
  if (!made.ok) throw new Error(made.message);
  ({ thread, paths } = made);
});
afterEach(() => { store.close(); rmSync(world.dir, { recursive: true, force: true }); });

function commit(files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(paths.repo, name, ".."), { recursive: true });
    writeFileSync(join(paths.repo, name), text);
    tgit(paths.repo, "add", "-f", "--", name);
  }
  tgit(paths.repo, "commit", "-qm", "thread work");
  return tgit(paths.repo, "rev-parse", "HEAD");
}
const branch = () => `toolroll/code-${thread.id}`;
const branchAt = (): string | null => { try { return tgit(world.project, "rev-parse", "--verify", "--quiet", `refs/heads/${branch()}`); } catch { return null; } };
const generation = (name = "alex") => store.accountOf(name)!.generation;
const save = (as: { name?: string; generation?: number; prove?: () => boolean } = {}) =>
  saveFlexibleBranch(store, { thread: thread.id, by: { name: as.name ?? "alex", generation: as.generation ?? generation(as.name ?? "alex") }, now: NOW, prove: as.prove ?? (() => true) });
const rows = () => store.handle.prepare("SELECT seq, state, reason, json_extract(terms_json, '$.kind') AS kind FROM flexible_ship ORDER BY seq").all().map(row => ({ ...row }));

describe("Save as branch", () => {
  test("a local project takes the thread's work as its branch, with the exact merge to run; again is a no-op; more work moves it", async () => {
    const candidate = commit({ "math.js": "export const square = n => n * n;\n" });
    const saved = await save();
    expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, already: false, branch: branch(), candidate, seq: 1, changedPaths: ["math.js"] });
    expect(branchAt()).toBe(candidate);
    const head = tgit(world.project, "symbolic-ref", "--short", "HEAD");
    if (saved.ok) expect(saved.next).toBe(`To put it on ${head}: \`git -C '${world.project}' merge --ff-only ${branch()}\`.`);
    expect(rows()).toEqual([{ seq: 1, state: "imported", reason: null, kind: "flexible-save" }]);
    // The same commit again: nothing new is recorded or moved.
    expect(await save()).toMatchObject({ ok: true, already: true, seq: null });
    expect(rows()).toHaveLength(1);
    const next = commit({ "math.js": "export const square = n => n * n;\nexport const cube = n => n ** 3;\n" });
    expect(await save()).toMatchObject({ ok: true, already: false, seq: 2, candidate: next });
    expect(branchAt()).toBe(next);
    // The person's merge really fast-forwards.
    tgit(world.project, "merge", "--ff-only", branch());
    expect(tgit(world.project, "rev-parse", "HEAD")).toBe(next);
    // Merged, and later work on main: saving again says it's already in, with no merge to run (everyday-9 E5).
    tgit(world.project, "commit", "-q", "--allow-empty", "-m", "later work");
    const again = await save();
    expect(again).toMatchObject({ ok: true, already: true, next: `It's already in ${head}: nothing to merge.` });
  });

  test("the project's branch moved since the thread started: the words say so and give a real merge", async () => {
    commit({ "math.js": "x\n" });
    tgit(world.project, "commit", "-qm", "moved on");
    const saved = await save();
    expect(saved.ok).toBe(true);
    if (saved.ok) expect(saved.next).toMatch(/moved since the thread started, so it won't fast-forward\. To merge it: `git -C .* merge toolroll\/code-/);
  });

  test("only the owner, at their current generation, with the caller's proof held; never while a turn runs; nothing moves on a refusal", async () => {
    commit({ "math.js": "x\n" });
    expect(await save({ name: "sam" })).toMatchObject({ ok: false, reason: "not-owner" });
    expect(await save({ generation: generation() + 1 })).toMatchObject({ ok: false, reason: "stale-generation" });
    expect(await save({ prove: () => false })).toMatchObject({ ok: false, reason: "stale-generation" });
    const at = NOW.toISOString();
    store.handle.prepare(`INSERT INTO thread_turn (id, thread, seq, repo, owner, owner_generation, terms_id, terms_digest, level, provider, model, billing,
      request_key, holder, admitted_at, utc_day, status, started_at) VALUES (?, ?, 1, ?, 'alex', 1, 1, 'd', 'supervised', 'claude', 'sonnet', 'subscription', 'k', 'h', ?, ?, 'running', ?)`)
      .run("c".repeat(32), thread.id, world.project, at, at.slice(0, 10), at);
    expect(await save()).toMatchObject({ ok: false, reason: "thread-running" });
    expect(rows()).toEqual([]);
    expect(branchAt()).toBeNull();
  });

  test("a commit the import refuses (a secret) moves no ref, and the save is recorded refused", async () => {
    commit({ "config.js": `const key = "${["AKIA", "Q7ZK", "M3XW", "P9TR", "B2NV"].join("")}";\n` });
    const saved = await save();
    expect(saved).toMatchObject({ ok: false, reason: "import-refused", check: "secret" });
    expect(branchAt()).toBeNull();
    expect(rows()).toEqual([{ seq: 1, state: "refused", reason: "secret", kind: "flexible-save" }]);
  });

  test("saving needs no switch (a person recovering past work), and a later Ship follows from the saved branch", async () => {
    commit({ "a.txt": "one\n" });
    switched.on = false;
    expect(await save()).toMatchObject({ ok: true, seq: 1 });
    switched.on = true;
    register(store, { name: "worker-1", host: "test", capacity: 4, repos: [world.project], now: NOW, newToken: () => "tok-worker-1" });
    for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", NOW);
    store.setVerifyCommand({ repo: world.project, command: "test -f README.md", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
    savePublishing(store, { repo: world.project, githubRepo: "alex/shop", remote: "origin", base: "main", account: "alex" }, "alex", { mergeMethod: "squash", mergeWhenGreen: true }, NOW);
    const shown = await flexibleShipTerms(store, { thread: thread.id, by: "alex" });
    if (!shown.ok) throw new Error(shown.message);
    expect(shown.terms.seq).toBe(2);
    const shipped = await shipFlexible(store, { thread: thread.id, by: "alex", proof: { kind: "password-now", password: token }, shownDigest: shown.digest, shownKey: shown.summary.key, now: NOW });
    expect(shipped, JSON.stringify(shipped)).toMatchObject({ ok: true, seq: 2 });
  });

  test("removing the thread's copy keeps the branch the person saved", async () => {
    const candidate = commit({ "a.txt": "one\n" });
    expect(await save()).toMatchObject({ ok: true });
    const removed = await removeFlexibleThread(store, { id: thread.id, by: "alex", now: NOW });
    expect(removed.ok, JSON.stringify(removed)).toBe(true);
    expect(branchAt()).toBe(candidate);
    expect(await save()).toMatchObject({ ok: false, reason: "thread-removed" });
  });

  // Codex round 1, finding 2: what the repository really holds decides "already saved".
  test("saved, then the branch deleted or moved in the repository: saving again says so and overwrites nothing", async () => {
    const candidate = commit({ "a.txt": "one\n" });
    expect(await save()).toMatchObject({ ok: true, already: false });
    tgit(world.project, "update-ref", "-d", `refs/heads/${branch()}`);
    expect(await save()).toMatchObject({ ok: false, reason: "branch-gone" });
    expect(branchAt()).toBeNull();
    tgit(world.project, "update-ref", `refs/heads/${branch()}`, world.second);
    expect(await save()).toMatchObject({ ok: false, reason: "branch-moved" });
    expect(branchAt()).toBe(world.second);
    expect(branchAt()).not.toBe(candidate);
    expect(rows()).toHaveLength(1);
  });

  test("a save's record is never a Ship's authority: its digest, its id and a forged arming are all refused", async () => {
    commit({ "a.txt": "one\n" });
    const saved = await save();
    expect(saved.ok).toBe(true);
    const row = store.handle.prepare("SELECT id, digest FROM flexible_ship WHERE seq = 1").get()!;
    const digest = String(row["digest"]);
    store.setVerifyCommand({ repo: world.project, command: "test -f README.md", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
    savePublishing(store, { repo: world.project, githubRepo: "alex/shop", remote: "origin", base: "main", account: "alex" }, "alex", { mergeMethod: "squash", mergeWhenGreen: true }, NOW);
    // Pressing Ship with the save's digest and key: not the terms shown, so nothing is shipped.
    expect(await shipFlexible(store, { thread: thread.id, by: "alex", proof: { kind: "password-now", password: token }, shownDigest: digest, shownKey: digest, now: NOW }))
      .toMatchObject({ ok: false, reason: "changed" });
    expect(flexibleShipsOf(store, thread.id)).toEqual({ ok: true, ships: [] });
    expect(await removeFlexibleImport(store, { ship: digest, by: { name: "alex", generation: generation() }, now: NOW })).toMatchObject({ ok: false, reason: "not-found" });
    // A row forged into "armed" with a task: the armed merge reads no Ship from it.
    store.handle.prepare("UPDATE flexible_ship SET state = 'armed', task_id = ?, scope_digest = 'forged' WHERE id = ?").run(`flexible-${digest}`, digest);
    expect(await mergeArmedFlexible(store, { taskId: `flexible-${digest}`, root: join(world.dir, "evidence") })).toMatchObject({ ok: false, reason: "not-found" });
  });

  test("a save a crash interrupted mid-import is settled: its refs put back, then saving works again", async () => {
    const first = commit({ "a.txt": "one\n" });
    expect(await save()).toMatchObject({ ok: true, seq: 1 });
    const second = commit({ "a.txt": "two\n" });
    // What a save writes before its import (the record, born approved), then the import half done: its ref and the branch.
    const terms = { kind: "flexible-save" as const, version: 1 as const, thread: thread.id, repo: world.project, owner: "alex", ownerGeneration: generation(), seq: 2,
      base: thread.baseSha, candidate: second, branch: branch(), importRef: `refs/toolroll/import/${thread.id}/2`, changedPaths: ["a.txt"] };
    const digest = flexibleSaveDigestOf(terms);
    const at = NOW.toISOString();
    store.handle.prepare(`INSERT INTO flexible_ship (id, thread, seq, repo, base_sha, candidate, import_ref, branch, branch_before, terms_json, digest, summary_key, approved_by, approved_generation, proof, approved_at, delegation_id, state, state_at)
      VALUES (?, ?, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'alex', ?, 'session', ?, 0, 'approved', ?)`).run(digest, thread.id, world.project, thread.baseSha, second, terms.importRef, branch(), first,
      canonicalJson(terms), digest, digest, generation(), at, at);
    tgit(world.project, "fetch", "-q", "--no-tags", paths.repo, `HEAD:${terms.importRef}`);
    tgit(world.project, "update-ref", `refs/heads/${branch()}`, second, first);
    expect(await reconcileFlexibleShips(store, { now: NOW })).toMatchObject({ ok: true, settled: 1 });
    expect(rows().find(one => one["seq"] === 2)).toMatchObject({ state: "failed", reason: "interrupted", kind: "flexible-save" });
    expect(branchAt()).toBe(first);
    expect(() => tgit(world.project, "rev-parse", "--verify", "--quiet", terms.importRef)).toThrow();
    expect(await save()).toMatchObject({ ok: true, seq: 3, candidate: second });
    expect(branchAt()).toBe(second);
  });

  // Stranger 17: the thread's last edit was left uncommitted; after End, saving said "Already saved … nothing to merge"
  // and the edit was never saved, with no word anywhere.
  describe("edits the agent left uncommitted", () => {
    const leave = (files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) writeFileSync(join(paths.repo, name), text); };
    const launch = (state: string) => store.handle.prepare(`INSERT INTO flexible_thread_launch (id, thread, provider, level, fence_digest, holder, host, marker, state, started_at)
      VALUES (?, ?, 'claude', 'full', ?, 'h', 'here', ?, ?, ?)`).run("d".repeat(32), thread.id, "f".repeat(32), "9".repeat(32), state, NOW.toISOString());

    test("with its agent stopped, saving commits them with the project's identity, after an earlier save too; then it's really already saved", async () => {
      tgit(world.project, "config", "user.name", "Sam Stranger");
      tgit(world.project, "config", "user.email", "sam@example.com");
      const first = commit({ "math.js": "export const f1 = a => a;\n" });
      expect(await save()).toMatchObject({ ok: true, already: false, candidate: first });
      // The agent's next edit, never committed (the thread then ended: no launch is unsettled).
      leave({ "math.js": "export const f1 = a => a;\nexport const f2 = a => a * 2;\n", "notes.md": "new file\n" });
      expect(await flexibleUncommittedFiles(store, { thread: thread.id })).toEqual(["math.js", "notes.md"]);
      const saved = await save();
      expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, already: false, seq: 2, changedPaths: ["math.js", "notes.md"] });
      if (!saved.ok) return;
      expect(saved.candidate).not.toBe(first);
      expect(saved).toMatchObject({ leftover: "committed", uncommitted: "It includes the edits the agent hadn't committed (2 files)." });
      expect(saved.next).toMatch(/^To put it on /);
      expect(branchAt()).toBe(saved.candidate);
      expect(tgit(world.project, "rev-parse", `${saved.candidate}^`)).toBe(first);
      expect(tgit(world.project, "show", "-s", "--format=%an <%ae>|%cn <%ce>|%B", saved.candidate)).toBe(`Sam Stranger <sam@example.com>|Sam Stranger <sam@example.com>|${LEFTOVER_COMMIT_MESSAGE.trim()}`);
      expect(tgit(world.project, "show", `${saved.candidate}:math.js`)).toContain("f2");
      // The thread's copy is clean and on its branch, as if the agent had committed; its placeholders stay out.
      expect(tgit(paths.repo, "status", "--porcelain")).toBe("");
      expect(tgit(world.project, "show", "--name-only", "--format=", saved.candidate).split("\n").sort()).toEqual(["math.js", "notes.md"]);
      expect(await flexibleUncommittedFiles(store, { thread: thread.id })).toEqual([]);
      // Nothing new now: already saved, with no note.
      const again = await save();
      expect(again).toMatchObject({ ok: true, already: true, candidate: saved.candidate });
      expect(again).toMatchObject({ leftover: "none", uncommitted: null });
      if (again.ok) expect(flexibleSavedWords(again)).toBe(`Already saved as ${branch()} (commit ${saved.candidate.slice(0, 12)}).`);
    });

    test("with nothing committed at all, the uncommitted edits alone are saved", async () => {
      leave({ "app.js": "console.log('changed');\n" });
      const saved = await save();
      expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, already: false, changedPaths: ["app.js"] });
    });

    test("while its agent may still write, they're only found and said, never committed", async () => {
      const first = commit({ "math.js": "one\n" });
      leave({ "math.js": "one\ntwo\n" });
      launch("spawning");
      const saved = await save();
      expect(saved).toMatchObject({ ok: true, already: false, candidate: first });
      expect(saved).toMatchObject({ leftover: "found", uncommitted: "The agent's uncommitted edits (1 file) aren't in it while its agent is running: end the thread, then save again." });
      expect(tgit(paths.repo, "status", "--porcelain")).toBe("M math.js");
      expect(tgit(paths.repo, "rev-parse", "HEAD")).toBe(first);
      // End's words don't read a copy its agent may still write.
      expect(await flexibleUncommittedFiles(store, { thread: thread.id })).toEqual([]);
      // Saving again isn't "already saved" in silence: the edits are said again.
      const again = await save();
      expect(again).toMatchObject({ ok: true, already: true });
      expect(again).toMatchObject({ leftover: "found" });
      // Never "Already saved" while the copy holds work the save didn't take (Codex round 1, finding 4).
      if (again.ok) expect(flexibleSavedWords(again)).toMatch(/^Its committed work is already saved as toolroll\/code-[0-9a-f]+ \(commit [0-9a-f]{12}\)\. The agent's uncommitted edits \(1 file\) aren't in it/);
    });

    // The thread's copy is the agent's (attacker input): committing what it left runs no command it planted.
    test("a filter or hook planted in the thread's copy never runs: a config that names a command is refused, a hook is skipped", async () => {
      const marker = join(world.dir, "ran");
      const first = commit({ "a.txt": "one\n" });
      writeFileSync(join(paths.repo, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      writeFileSync(join(paths.repo, ".git", "hooks", "post-commit"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      leave({ "a.txt": "one\ntwo\n" });
      // A hook alone: the commit is made, and no hook ran.
      const saved = await save();
      expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, already: false, changedPaths: ["a.txt"] });
      expect(existsSync(marker)).toBe(false);
      // A filter driver in its config, named by its attributes: refused before git runs, nothing committed, and said.
      tgit(paths.repo, "config", "filter.evil.clean", `touch '${marker}'; cat`);
      tgit(paths.repo, "config", "filter.evil.smudge", `touch '${marker}'; cat`);
      leave({ ".gitattributes": "* filter=evil\n", "a.txt": "one\ntwo\nthree\n" });
      const tip = tgit(paths.repo, "rev-parse", "HEAD");
      const again = await save();
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true, already: true });
      expect(again).toMatchObject({ leftover: "unknown" });
      if (again.ok) expect(again.uncommitted).toMatch(/^Toolroll couldn't check the thread's copy for uncommitted edits: /);
      if (again.ok) expect(flexibleSavedWords(again)).not.toMatch(/^Already saved/);
      expect(existsSync(marker)).toBe(false);
      expect(tgit(paths.repo, "rev-parse", "HEAD")).toBe(tip);
      expect(first).not.toBe(tip);
    });

    // Codex round 1, finding 1: the person is proved again right before the branch moves; until then only objects exist.
    test("a person whose proof lapses while the edits are read moves nothing: the thread's branch and copy stay as they were", async () => {
      const first = commit({ "a.txt": "one\n" });
      leave({ "a.txt": "one\ntwo\n" });
      let asked = 0;
      expect(await save({ prove: () => ++asked === 1 })).toMatchObject({ ok: false, reason: "stale-generation" });
      expect(asked).toBe(2);
      expect(tgit(paths.repo, "rev-parse", "HEAD")).toBe(first);
      expect(tgit(paths.repo, "status", "--porcelain")).toBe("M a.txt");
      expect(rows()).toEqual([]);
      expect(branchAt()).toBeNull();
    });

    // Codex round 1, finding 2: a planted MERGE_HEAD (or any state file) never makes a merge.
    test("the commit has exactly one parent, the thread's recorded tip, whatever state files the copy holds", async () => {
      const first = commit({ "a.txt": "one\n" });
      for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD"]) writeFileSync(join(paths.repo, ".git", name), `${world.first}\n`);
      leave({ "a.txt": "one\ntwo\n" });
      const saved = await save();
      expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, already: false, leftover: "committed" });
      if (!saved.ok) return;
      expect(tgit(world.project, "rev-list", "--parents", "-n", "1", saved.candidate)).toBe(`${saved.candidate} ${first}`);
    });

    // Codex round 1, finding 3: the copy's own index is never trusted to say what changed.
    test("edits hidden by the copy's index (assume-unchanged, skip-worktree) are still found and saved", async () => {
      commit({ "a.txt": "one\n", "b.txt": "one\n" });
      tgit(paths.repo, "update-index", "--assume-unchanged", "a.txt");
      tgit(paths.repo, "update-index", "--skip-worktree", "b.txt");
      leave({ "a.txt": "two\n", "b.txt": "two\n" });
      expect(tgit(paths.repo, "status", "--porcelain")).toBe("");
      expect(await flexibleUncommittedFiles(store, { thread: thread.id })).toEqual(["a.txt", "b.txt"]);
      const saved = await save();
      expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, already: false, leftover: "committed", changedPaths: ["a.txt", "b.txt"] });
      if (saved.ok) expect(tgit(world.project, "show", `${saved.candidate}:b.txt`)).toBe("two");
    });

    test("what the import would refuse for good is kept out, said, and the committed work is still saved", async () => {
      const first = commit({ "a.txt": "one\n" });
      leave({ "config.js": `const key = "${["AKIA", "Q7ZK", "M3XW", "P9TR", "B2NV"].join("")}";\n` });
      const saved = await save();
      expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, already: false, candidate: first });
      expect(saved).toMatchObject({ leftover: "kept", uncommitted: "The agent's uncommitted edits (1 file) weren't saved: an added line looks like a real key. They stay in the thread's copy." });
      expect(tgit(paths.repo, "rev-parse", "HEAD")).toBe(first);
      expect(tgit(paths.repo, "status", "--porcelain")).toBe("?? config.js");
    });
  });
});
