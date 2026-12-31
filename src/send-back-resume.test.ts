/**
 * A review send-back resumes the same agent session (decision 71, carry-session): the revision an automatic review
 * filed continues its source build's session in its own new folder, the saved session carried there first; anything
 * that stops it starts fresh with one note saying why; every other revision is untouched; and the measurement reads
 * rounds per family and revision build times from the store alone.
 */
import { answerTo } from "./asked-first.js";
import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";
import { claudeProjectFolder, codexSessionsFolder } from "./agent-fence.js";
import { build, type Runner } from "./builder.js";
import { acquire } from "./claim.js";
import { writeEvidenceFile } from "./evidence.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { carryClaudeTranscript, carryCodexSession, freshSessionNote, sendBackMeasures, sendBackResumeOf } from "./send-back-resume.js";
import { bindSendBackResume, openStore, type Store } from "./store.js";

const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const T0 = new Date("2026-12-07T09:00:00.000Z");
const REPO = "/code/thing";
const SESSION = "0b6f2a1c-5d4e-4f3a-9b2c-1d0e9f8a7b6c";

let store: Store, token: string, dirs: string[] = [];
const temp = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };

/** Records every agent argv; writes the handoff named in the brief; echoes a resumed session as Claude does. */
function agentOf(calls: string[][]): Runner {
  return async (_file, args, options) => {
    calls.push([...args]);
    const prompt = args[args.indexOf("-p") + 1] ?? "";
    const name = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(prompt)?.[0];
    if (name !== undefined && options?.cwd !== undefined) writeFileSync(join(options.cwd, name), JSON.stringify({ version: 1, status: "completed", conclusion: "Fixed the review's findings." }));
    const resumeAt = args.indexOf("--resume");
    return { ...OK, stdout: JSON.stringify({ result: "Fixed.", ...(resumeAt < 0 ? {} : { session_id: args[resumeAt + 1] }) }) };
  };
}

const git: Runner = async (_file, args) => {
  if (args.includes("rev-parse")) return { ...OK, stdout: "feat/a\n" };
  if (args.includes("symbolic-ref")) return args.includes("refs/remotes/origin/HEAD") ? { ...OK, code: 1 } : { ...OK, stdout: "main\n" };
  return args.includes("status") ? { ...OK, stdout: " M src/index.ts\n" } : { ...OK };
};

/** A task placed in REPO with an approved scope. */
function approvedTask(id: string): number {
  store.createTask({ id, title: "the work" }, T0);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, REPO);
  propose(store, { taskId: id, goal: "add a guard on the payout path", now: T0 });
  expect(approve(store, id, "alex", T0, store.getScope(id)!.digest, token).ok).toBe(true);
  return ref;
}

/** A finished source build of `taskId` in `worktree`, on `provider`, carrying `session`. */
function sourceBuild(taskId: string, worktree: string, provider: string, session: string | null): number {
  const ref = store.refFor("built-in", taskId).id;
  const run = startOn(ref, { leaseId: `lease-${taskId}`, branch: `toolroll/${taskId}`, worktree, now: T0 });
  store.handle.prepare("UPDATE run SET provider = ? WHERE id = ?").run(provider, run);
  store.stampRun(run, { scopeDigest: store.getScope(taskId)!.digest, baseRevision: "base", ...(session === null ? {} : { sessionId: session }) });
  store.recordOutcomeFacts(run, { headRevision: "h".repeat(40), handoff: "Built." });
  store.finishRun(run, { outcome: "built", committed: true, now: T0 });
  store.setTaskState(taskId, "done", T0);
  return run;
}

/** A revision of `taskId` sealed against `sourceRun`; `sentBack` records it as the automatic review's send-back. */
function revisionOf(taskId: string, sourceRun: number, evidenceRoot: string, sentBack: boolean): { id: string; ref: number } {
  const bytes = Buffer.from(JSON.stringify({ schema: 1, sourceTask: taskId, sourceRun, sourceScopeDigest: store.getScope(taskId)!.digest, head: "h".repeat(40), comments: [] }), "utf8");
  const key = writeEvidenceFile(evidenceRoot, sourceRun, "revision-brief.json", bytes);
  const sealed = store.sealRevision({
    source: { task: taskId, run: sourceRun, scopeDigest: store.getScope(taskId)!.digest },
    brief: { evidenceRoot, key, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), capture: "machine-authored revision brief (exit 0)" },
    child: { title: "Fix the review's findings", repair: "fix the HIGH findings" },
    commentIds: null,
  }, T0);
  if (!sealed.ok) throw new Error(sealed.detail);
  if (sentBack) {
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, sent_back_as, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', '{}', ?, ?, ?)")
      .run(sourceRun, taskId, REPO, sealed.id, T0.toISOString(), T0.toISOString());
  }
  expect(approve(store, sealed.id, "alex", T0, store.getScope(sealed.id)!.digest, token).ok).toBe(true);
  return { id: sealed.id, ref: store.refFor("built-in", sealed.id).id };
}

/** Builds revision `rev` in `worktree` with the stand-in agent; returns the run and the agent's argv. */
async function buildRevision(rev: { id: string; ref: number }, worktree: string, evidenceRoot: string, lease: string): Promise<{ run: number; calls: string[][] }> {
  store.saveWorktree({ path: worktree, repo: REPO, branch: "feat/a", runner: "builder-1", taskRef: rev.ref, createdAt: T0.toISOString(), leasedAt: T0.toISOString(), releasedAt: null, verified: true });
  expect(acquire(store, rev.ref, "builder-1", { token: "tok-builder-1", now: T0, ttlMs: 3_600_000, newLeaseId: () => lease }).ok).toBe(true);
  const run = startOn(rev.ref, { leaseId: lease, branch: "feat/a", worktree, now: T0 });
  const calls: string[][] = [];
  const result = await build(store, { taskId: rev.id, taskRef: rev.ref, runner: "builder-1", worktree, runId: run, evidenceRoot, branch: "feat/a", now: T0, leaseId: lease, agent: agentOf(calls), git });
  expect(result).toMatchObject({ ok: true });
  return { run, calls };
}

/** A run opened as a real dispatch opens one: presenting the task's own route authority. */
function startOn(ref: number, fields: { leaseId: string; branch: string; worktree: string; now: Date }): number {
  const authority = store.routeAuthorityFor(ref, "builder") ?? store.routeAuthorityFor(ref, "builder", { provider: "claude", model: null });
  return store.startRun({ taskRef: ref, runner: "builder-1", ...fields, ...(authority?.ok ? { route: authority.stamp } : {}) });
}

const notesOf = (run: number) => store.handle.prepare("SELECT note FROM run_note WHERE run = ? ORDER BY id").all(run).map(row => String(row["note"]));
const freshNotes = (run: number) => notesOf(run).filter(note => note.startsWith("This send-back started a fresh session"));
const transcriptOf = (worktree: string) => join(claudeProjectFolder(homedir(), realpathSync(worktree)).path, `${SESSION}.jsonl`);

beforeEach(() => {
  dirs = [];
  store = allowWhereUnfenced(openStore(":memory:"));
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error("bootstrap");
  token = added.token;
  register(store, { name: "builder-1", host: "h", capacity: 9, repos: [REPO], now: T0, newToken: () => "tok-builder-1" });
});
afterEach(() => {
  store.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("a send-back revision resumes its source build's session (c2)", () => {
  test("Claude: the transcript is carried into the new folder, the session rides --resume, and the run is bound to the source", async () => {
    approvedTask("t-1");
    const sourceWt = temp("sb-src-"), revisionWt = temp("sb-rev-"), evidence = temp("sb-ev-");
    const source = sourceBuild("t-1", sourceWt, "claude", SESSION);
    const transcript = transcriptOf(sourceWt);
    mkdirSync(join(transcript, ".."), { recursive: true });
    writeFileSync(transcript, '{"type":"user","message":"the first build"}\n');
    const rev = revisionOf("t-1", source, evidence, true);

    const { run, calls } = await buildRevision(rev, revisionWt, evidence, "rev-lease");

    expect(calls).toHaveLength(1);
    expect(calls[0]![calls[0]!.indexOf("--resume") + 1]).toBe(SESSION);
    expect(readFileSync(transcriptOf(revisionWt), "utf8")).toBe('{"type":"user","message":"the first build"}\n');
    expect(statSync(transcriptOf(revisionWt)).mode & 0o777).toBe(0o600);
    expect(store.getRun(run)).toMatchObject({ parentRun: source, sessionId: SESSION });
    // The resumed prompt names the new checkout, so the session's memory of the old folder doesn't steer it there.
    expect(calls[0]![calls[0]!.indexOf("-p") + 1]).toContain(`continues in a new checkout, ${revisionWt}`);
    expect(freshNotes(run)).toEqual([]);
  });

  test("Codex: the saved session is copied from the source task's kept folder into the revision's", () => {
    const file = temp("sb-db-");
    const disk = allowWhereUnfenced(openStore(join(file, "orders.db")));
    try {
      disk.createTask({ id: "c-1", title: "a" }, T0);
      disk.createTask({ id: "c-2", title: "b" }, T0);
      const from = disk.refFor("built-in", "c-1").id, to = disk.refFor("built-in", "c-2").id;
      const kept = codexSessionsFolder(disk.databaseFile(), disk.workspaceIdentity(), from)!;
      mkdirSync(join(kept, "2026", "12", "07"), { recursive: true });
      writeFileSync(join(kept, "2026", "12", "07", `rollout-2026-12-07T09-00-00-${SESSION}.jsonl`), "codex session\n");
      expect(carryCodexSession(disk, from, to, SESSION)).toBeNull();
      const into = codexSessionsFolder(disk.databaseFile(), disk.workspaceIdentity(), to)!;
      expect(readFileSync(join(into, "2026", "12", "07", `rollout-2026-12-07T09-00-00-${SESSION}.jsonl`), "utf8")).toBe("codex session\n");
      // Gone from the source's kept folder: refused with its reason, nothing guessed.
      rmSync(kept, { recursive: true, force: true });
      expect(carryCodexSession(disk, from, to, SESSION)).toBe("the earlier session's saved files are gone");
    } finally { disk.close(); }
  });

  test("the binding refuses anything but this revision's own source, once", () => {
    approvedTask("t-1");
    const evidence = temp("sb-ev-");
    const source = sourceBuild("t-1", temp("sb-src-"), "claude", SESSION);
    const rev = revisionOf("t-1", source, evidence, true);
    const open = () => startOn(rev.ref, { leaseId: "l", branch: "feat/a", worktree: "/w", now: T0 });
    const first = open();
    expect(bindSendBackResume(store, first, source, "another-session")).toMatchObject({ ok: false });
    expect(bindSendBackResume(store, first, source + 99, SESSION)).toMatchObject({ ok: false });
    expect(bindSendBackResume(store, first, source, SESSION)).toEqual({ ok: true });
    store.finishRun(first, { outcome: "failed", now: T0 });
    expect(bindSendBackResume(store, open(), source, SESSION)).toMatchObject({ ok: false, problem: expect.stringContaining("already resumed once") });
  });
});

describe("a send-back revision that can't resume starts fresh and says why (c3)", () => {
  test("a missing Claude transcript: fresh session, unbound run, one note", async () => {
    approvedTask("t-1");
    const sourceWt = temp("sb-src-"), revisionWt = temp("sb-rev-"), evidence = temp("sb-ev-");
    const source = sourceBuild("t-1", sourceWt, "claude", SESSION);
    const rev = revisionOf("t-1", source, evidence, true);

    const { run, calls } = await buildRevision(rev, revisionWt, evidence, "rev-lease");

    expect(calls[0]).not.toContain("--resume");
    expect(store.getRun(run)?.parentRun).toBeNull();
    expect(freshNotes(run)).toEqual([freshSessionNote("the earlier session's transcript is gone")]);
    expect(existsSync(transcriptOf(revisionWt))).toBe(false);
  });

  test("a resume already tried for that revision: the next attempt goes fresh with its note", async () => {
    approvedTask("t-1");
    const sourceWt = temp("sb-src-"), revisionWt = temp("sb-rev-"), evidence = temp("sb-ev-");
    const source = sourceBuild("t-1", sourceWt, "claude", SESSION);
    const transcript = transcriptOf(sourceWt);
    mkdirSync(join(transcript, ".."), { recursive: true });
    writeFileSync(transcript, "{}\n");
    const rev = revisionOf("t-1", source, evidence, true);
    const tried = startOn(rev.ref, { leaseId: "l0", branch: "feat/a", worktree: revisionWt, now: T0 });
    expect(bindSendBackResume(store, tried, source, SESSION)).toEqual({ ok: true });
    store.finishRun(tried, { outcome: "failed", now: T0 });

    const { run, calls } = await buildRevision(rev, revisionWt, evidence, "rev-lease");

    expect(calls[0]).not.toContain("--resume");
    expect(freshNotes(run)).toEqual([freshSessionNote("resuming the earlier session was already tried once")]);
  });

  test.each([
    { name: "a different provider", provider: "codex", session: SESSION, ask: "claude", reason: "this revision runs on claude, the earlier build ran on codex" },
    { name: "no recorded session", provider: "claude", session: null, ask: "claude", reason: "the earlier build recorded no session" },
    { name: "a provider that can't resume", provider: "gemini", session: SESSION, ask: "gemini", reason: "gemini can't resume a session" },
    { name: "a session id that is path-shaped", provider: "claude", session: "../../x", ask: "claude", reason: "the earlier build's session id isn't one Toolroll can resume" },
  ])("$name is refused with its reason", ({ provider, session, ask, reason }) => {
    approvedTask("t-1");
    const source = sourceBuild("t-1", temp("sb-src-"), provider, session);
    const rev = revisionOf("t-1", source, temp("sb-ev-"), true);
    expect(sendBackResumeOf(store, rev.ref, ask, 0)).toEqual({ refused: reason });
  });

  test("the transcript carry never follows a link, never overwrites, and never guesses a shortened folder", () => {
    const config = temp("sb-cfg-");
    const from = temp("sb-src-"), to = temp("sb-rev-");
    const folderOf = (cwd: string) => join(config, "projects", realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(folderOf(from), { recursive: true });
    const outside = join(temp("sb-out-"), "secret.jsonl");
    writeFileSync(outside, "not a transcript\n");
    symlinkSync(outside, join(folderOf(from), `${SESSION}.jsonl`));
    expect(carryClaudeTranscript(config, from, to, SESSION)).toBe("the earlier session's transcript is gone");
    rmSync(join(folderOf(from), `${SESSION}.jsonl`));
    // A hard link to a file elsewhere is that file: refused.
    linkSync(outside, join(folderOf(from), `${SESSION}.jsonl`));
    expect(carryClaudeTranscript(config, from, to, SESSION)).toBe("the earlier session's transcript is gone");
    rmSync(join(folderOf(from), `${SESSION}.jsonl`));
    // A source folder swapped for a link: refused, the file behind it never read.
    const hidden = temp("sb-hidden-");
    writeFileSync(join(hidden, `${SESSION}.jsonl`), "behind a link\n");
    const swapped = temp("sb-src2-");
    symlinkSync(hidden, folderOf(swapped));
    expect(carryClaudeTranscript(config, swapped, to, SESSION)).toBe("the earlier session's transcript is gone");
    expect(existsSync(join(folderOf(to), `${SESSION}.jsonl`))).toBe(false);
    writeFileSync(join(folderOf(from), `${SESSION}.jsonl`), "mine\n");
    expect(() => store.transact(() => {
      expect(carryClaudeTranscript(config, from, to, SESSION)).toBeNull();
      const left = answerTo(() => ["before carry"], () => existsSync(join(folderOf(to), `${SESSION}.jsonl`)));
      expect(left).toBe(false);
      throw new Error("abandon");
    })).toThrow("abandon");
    expect(existsSync(join(folderOf(to), `${SESSION}.jsonl`))).toBe(false);
    mkdirSync(folderOf(to), { recursive: true });
    writeFileSync(join(folderOf(to), `${SESSION}.jsonl`), "someone else's\n");
    expect(carryClaudeTranscript(config, from, to, SESSION)).toBe("a different session file is already in the new folder");
    expect(readFileSync(join(folderOf(to), `${SESSION}.jsonl`), "utf8")).toBe("someone else's\n");
    // A target folder that is a link: refused, nothing written through it.
    const linked = temp("sb-rev2-"), elsewhere = temp("sb-else-");
    symlinkSync(elsewhere, folderOf(linked));
    expect(carryClaudeTranscript(config, from, linked, SESSION)).toBe("the new folder's Claude session folder isn't a real folder");
    expect(existsSync(join(elsewhere, `${SESSION}.jsonl`))).toBe(false);
    expect(lstatSync(folderOf(linked)).isSymbolicLink()).toBe(true);
    const long = join(temp("sb-long-"), "x".repeat(200));
    mkdirSync(long);
    expect(carryClaudeTranscript(config, from, long, SESSION)).toBe("a checkout path is too long for Claude's session folder");
  });
});

describe("other revisions keep their session behaviour (c4)", () => {
  test("a person's revision builds as before: no send-back resume and no note", async () => {
    approvedTask("t-1");
    const sourceWt = temp("sb-src-"), revisionWt = temp("sb-rev-"), evidence = temp("sb-ev-");
    const source = sourceBuild("t-1", sourceWt, "claude", SESSION);
    const transcript = transcriptOf(sourceWt);
    mkdirSync(join(transcript, ".."), { recursive: true });
    writeFileSync(transcript, "{}\n");
    const rev = revisionOf("t-1", source, evidence, false);
    expect(sendBackResumeOf(store, rev.ref, "claude", 0)).toBeNull();

    const { run, calls } = await buildRevision(rev, revisionWt, evidence, "rev-lease");

    expect(calls[0]).not.toContain("--resume");
    expect(store.getRun(run)?.parentRun).toBeNull();
    expect(freshNotes(run)).toEqual([]);
    expect(existsSync(transcriptOf(revisionWt))).toBe(false);
  });

  test("a first build and a repair-style revision with no send-back read as not a send-back", () => {
    const ref = approvedTask("t-1");
    expect(sendBackResumeOf(store, ref, "claude", 0)).toBeNull();
    const source = sourceBuild("t-1", temp("sb-src-"), "pi", SESSION);
    const rev = revisionOf("t-1", source, temp("sb-ev-"), false);
    expect(sendBackResumeOf(store, rev.ref, "pi", 0)).toBeNull();
  });
});

describe("the send-back measurement reads the store alone (c5)", () => {
  test("rounds per family and each revision's build time, split resumed and fresh, inside the date range", () => {
    approvedTask("t-1");
    const evidence = temp("sb-ev-");
    const source = sourceBuild("t-1", temp("sb-src-"), "claude", SESSION);
    const first = revisionOf("t-1", source, evidence, true);
    const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
    const finished = (ref: number, start: number, end: number, parent: number | null) => {
      const run = startOn(ref, { leaseId: "l", branch: "feat/a", worktree: "/w", now: at(start) });
      store.stampRun(run, { sessionId: `s-${run}`, scopeDigest: store.getScope(store.externalIdFor(ref)!)!.digest, baseRevision: "base" });
      store.recordOutcomeFacts(run, { headRevision: "h".repeat(40), handoff: "Built." });
      store.handle.prepare("UPDATE run SET parent_run = ? WHERE id = ?").run(parent, run);
      store.finishRun(run, { outcome: "built", committed: true, now: at(end) });
      return run;
    };
    const resumed = finished(first.ref, 10, 16, source);
    store.setTaskState(first.id, "done", T0);
    const second = revisionOf(first.id, resumed, evidence, true);
    const fresh = finished(second.ref, 30, 50, null);
    finished(second.ref, 60 * 48, 60 * 48 + 5, null); // outside the range

    const measured = sendBackMeasures(store, { since: T0, until: at(60 * 24) });

    expect(measured.families).toEqual([{ root: "t-1", sendBacks: 2 }]);
    expect(measured.meanSendBacksPerFamily).toBe(2);
    expect(measured.revisions.map(one => [one.taskId, one.run, one.ms, one.session])).toEqual([
      [first.id, resumed, 6 * 60_000, "resumed"],
      [second.id, fresh, 20 * 60_000, "new"],
    ]);
    expect(measured.summary).toEqual({ resumed: { builds: 1, medianMs: 360_000, meanMs: 360_000 }, new: { builds: 1, medianMs: 1_200_000, meanMs: 1_200_000 } });
    expect(sendBackMeasures(store, { since: at(60 * 24), until: at(60 * 72) }).families).toEqual([]);
  });
});
