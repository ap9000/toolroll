/**
 * Attack suite: per-attempt isolated builder session boundaries (review-loop Slice 2, plan-v2 §2.5).
 *
 * Verifies:
 * 1. Sibling tasks in the same revision family NEVER share a Pi or Codex kept-sessions folder (family-keyed sessions
 *    are wrong: Sibling B's isolated home must never receive Sibling A's or Root's transcripts).
 * 2. Single-file session carry (carryPiSession / carryCodexSession) copies ONLY the one authorized predecessor file
 *    and refuses symlinks, hardlinks, spoofed Pi session headers, and path-traversal session IDs.
 * 3. Cross-task, cross-sibling, and cross-repo resume bindings fail closed inside the transaction.
 * 4. Post-prompt ACP failures never withdraw provider_started_at or reset the one-try resume guard.
 */
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { allowWhereUnfenced } from "../unfenced-test-support.js";
import { codexSessionsFolder, piSessionsFolder } from "../../src/agent-fence.js";
import { writeEvidenceFile } from "../../src/evidence.js";
import { keptCodexSessions, keptPiSessions } from "../../src/invoke.js";
import { isolatedPiHome, piCredentialSnapshot } from "../../src/pi-build.js";
import { isolatedCodexHome } from "../../src/provider-home.js";
import { register } from "../../src/runner.js";
import { addApprover, approve, propose } from "../../src/scope.js";
import { carryCodexSession, carryPiSession } from "../../src/send-back-resume.js";
import {
  bindHandBackResume,
  bindPersonRevisionResume,
  bindRepairResume,
  bindSendBackResume,
  clearUnstartedResume,
  openStore,
  type Store,
} from "../../src/store.js";

const T0 = new Date("2026-12-09T11:00:00.000Z");
const REPO_A = "/code/repo-alpha";
const REPO_B = "/code/repo-beta";

let store: Store;
let dirs: string[] = [];
let token: string;

const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

function startOn(ref: number, fields: { leaseId: string; branch: string; worktree: string; provider: string; model?: string | null }): number {
  const fromRoute = store.routeAuthorityFor(ref, "builder");
  const authority = fromRoute?.ok ? fromRoute : store.routeAuthorityFor(ref, "builder", { provider: fields.provider, model: fields.model ?? null });
  return store.startRun({
    taskRef: ref,
    runner: "builder-1",
    leaseId: fields.leaseId,
    branch: fields.branch,
    worktree: fields.worktree,
    now: T0,
    ...(authority?.ok ? { route: authority.stamp } : {}),
  });
}

function makeTask(id: string, repo = REPO_A): number {
  store.createTask({ id, title: `Task ${id}` }, T0);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, repo);
  propose(store, { taskId: id, goal: `goal for ${id}`, now: T0 });
  const yes = approve(store, id, "alex", T0, store.getScope(id)!.digest, token);
  expect(yes, JSON.stringify(yes)).toMatchObject({ ok: true });
  return ref;
}

function finishBuild(taskId: string, provider: string, sessionId: string, profileDigest = "p".repeat(32)): number {
  const ref = store.refFor("built-in", taskId).id;
  const run = startOn(ref, { leaseId: `lease-${taskId}`, branch: `toolroll/${taskId}`, worktree: `/wt/${taskId}`, provider });
  store.handle.prepare("UPDATE run SET provider = ? WHERE id = ?").run(provider, run);
  store.stampRun(run, { scopeDigest: store.getScope(taskId)!.digest, profileDigest, baseRevision: "base", sessionId });
  store.recordOutcomeFacts(run, { headRevision: "h".repeat(40), handoff: "Done." });
  store.finishRun(run, { outcome: "built", committed: true, now: T0 });
  return run;
}

function sealChild(sourceTask: string, sourceRun: number, evidenceRoot: string): { id: string; ref: number } {
  const bytes = Buffer.from(JSON.stringify({
    schema: 1,
    sourceTask,
    sourceRun,
    sourceScopeDigest: store.getScope(sourceTask)!.digest,
    head: "h".repeat(40),
    comments: [],
  }), "utf8");
  const key = writeEvidenceFile(evidenceRoot, sourceRun, `brief-${Math.random().toString(16).slice(2)}.json`, bytes);
  const sealed = store.sealRevision({
    source: { task: sourceTask, run: sourceRun, scopeDigest: store.getScope(sourceTask)!.digest },
    brief: { evidenceRoot, key, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), capture: "machine-authored revision brief" },
    child: { title: `Child of ${sourceTask}`, repair: "fix review note" },
    commentIds: null,
  }, T0);
  if (!sealed.ok) throw new Error(sealed.detail);
  expect(approve(store, sealed.id, "alex", T0, store.getScope(sealed.id)!.digest, token).ok).toBe(true);
  return { id: sealed.id, ref: store.refFor("built-in", sealed.id).id };
}

beforeEach(() => {
  dirs = [];
  const dbDir = temp("atk-br-");
  store = allowWhereUnfenced(openStore(join(dbDir, "orders.db")));
  store.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", T0);
  store.setPhaseConfig("installation", "review", "claude", "sonnet", "test", T0);
  store.setPhaseConfig("installation", "build", "pi", "anthropic/claude-sonnet-4-5", "test", T0);
  store.setPhaseConfig("installation", "repair", "pi", "anthropic/claude-sonnet-4-5", "test", T0);
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error("bootstrap");
  token = added.token;
  register(store, { name: "builder-1", host: "h", capacity: 9, repos: [REPO_A, REPO_B], now: T0, newToken: () => "tok-builder-1" });
});

afterEach(() => {
  store.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("Attack: sibling and cross-task builder session isolation", () => {
  test("Pi and Codex kept session folders are task-scoped, never family-keyed — sibling tasks never see each other's transcripts", () => {
    const evidence = temp("atk-ev-");
    const rootRef = makeTask("t-fam");
    const rootRun = finishBuild("t-fam", "pi", "ses_root");
    const sibA = sealChild("t-fam", rootRun, evidence);
    const sibB = sealChild("t-fam", rootRun, evidence);

    // Every task in the same revision family gets its OWN distinct kept folder (never the family root's).
    const rootPi = keptPiSessions(store, rootRef)!;
    const sibAPi = keptPiSessions(store, sibA.ref)!;
    const sibBPi = keptPiSessions(store, sibB.ref)!;
    expect(new Set([rootPi, sibAPi, sibBPi]).size).toBe(3);

    const rootCodex = keptCodexSessions(store, rootRef)!;
    const sibACodex = keptCodexSessions(store, sibA.ref)!;
    const sibBCodex = keptCodexSessions(store, sibB.ref)!;
    expect(new Set([rootCodex, sibACodex, sibBCodex]).size).toBe(3);

    // Plant secrets in Root and Sibling A's Pi & Codex kept folders.
    mkdirSync(join(rootPi, "--wt--"), { recursive: true });
    writeFileSync(join(rootPi, "--wt--", "2026-12-09_ses_root.jsonl"), '{"type":"session","id":"ses_root","secret":"ROOT_SECRET"}\n');
    mkdirSync(join(sibAPi, "--wt--"), { recursive: true });
    writeFileSync(join(sibAPi, "--wt--", "2026-12-09_ses_sib_a.jsonl"), '{"type":"session","id":"ses_sib_a","secret":"SIB_A_SECRET"}\n');
    mkdirSync(join(sibACodex, "2026"), { recursive: true });
    writeFileSync(join(sibACodex, "2026", "rollout-ses_sib_a.jsonl"), "CODEX_SIB_A_SECRET\n");

    // Launching Sibling B with isolatedPiHome / isolatedCodexHome must expose ZERO files from Root or Sibling A!
    const fakeHome = temp("atk-home-");
    mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(fakeHome, ".pi", "agent", "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "k" } }));
    const piHomeB = isolatedPiHome(piCredentialSnapshot("anthropic/claude-sonnet-4-5", fakeHome), fakeHome, temp("atk-run-"), { sessions: sibBPi });
    const codexHomeB = isolatedCodexHome(join(fakeHome, ".codex"), temp("atk-run-"), { signIn: false, sessions: sibBCodex });
    try {
      expect(readdirSync(join(piHomeB.dir, "sessions"))).toEqual([]);
      expect(readdirSync(join(codexHomeB.dir, "sessions"))).toEqual([]);
    } finally {
      piHomeB.cleanup();
      codexHomeB.cleanup();
    }
  });

  test("carryPiSession and carryCodexSession refuse symlinks, hardlinks, spoofed headers, and path traversal IDs", () => {
    const srcRef = makeTask("t-src");
    const dstRef = makeTask("t-dst");
    const identity = store.workspaceIdentity();
    const piSrc = piSessionsFolder(store.databaseFile(), identity, srcRef)!;
    const piDst = piSessionsFolder(store.databaseFile(), identity, dstRef)!;
    const codexSrc = codexSessionsFolder(store.databaseFile(), identity, srcRef)!;
    const codexDst = codexSessionsFolder(store.databaseFile(), identity, dstRef)!;
    mkdirSync(join(piSrc, "--wt--"), { recursive: true });
    mkdirSync(join(codexSrc, "2026"), { recursive: true });

    const outside = join(temp("atk-out-"), "secret.jsonl");
    writeFileSync(outside, '{"type":"session","id":"ses_trap"}\n');

    // Symlink trap in Pi & Codex kept folders: refused, nothing written to destination.
    symlinkSync(outside, join(piSrc, "--wt--", "2026-12-09_ses_trap.jsonl"));
    expect(carryPiSession(store, srcRef, dstRef, "ses_trap")).toBe("the earlier session's saved files are gone");
    expect(existsSync(piDst)).toBe(false);
    rmSync(join(piSrc, "--wt--", "2026-12-09_ses_trap.jsonl"));

    // Hardlink trap (nlink === 2): refused.
    linkSync(outside, join(piSrc, "--wt--", "2026-12-09_ses_trap.jsonl"));
    expect(carryPiSession(store, srcRef, dstRef, "ses_trap")).toBe("the earlier session's saved files are gone");
    rmSync(join(piSrc, "--wt--", "2026-12-09_ses_trap.jsonl"));

    linkSync(outside, join(codexSrc, "2026", "rollout-ses_trap.jsonl"));
    expect(carryCodexSession(store, srcRef, dstRef, "ses_trap")).toBe("the earlier session's saved files are gone");
    expect(existsSync(codexDst)).toBe(false);
    rmSync(join(codexSrc, "2026", "rollout-ses_trap.jsonl"));

    // Spoofed Pi header (filename claims ses_wanted, header says ses_other): refused.
    writeFileSync(join(piSrc, "--wt--", "2026-12-09_ses_wanted.jsonl"), '{"type":"session","id":"ses_other"}\n');
    expect(carryPiSession(store, srcRef, dstRef, "ses_wanted")).toBe("the earlier session's saved files are gone");
    expect(existsSync(piDst)).toBe(false);

    // Path-traversal / dot / leading-dash session IDs: refused before any filesystem touch.
    for (const badId of ["../etc/passwd", "../../x", ".hidden", "-dash", "a/b", "a\\b"]) {
      expect(carryPiSession(store, srcRef, dstRef, badId)).toContain("isn't one Toolroll can resume");
      expect(carryCodexSession(store, srcRef, dstRef, badId)).toContain("isn't one Toolroll can resume");
    }
  });

  test("cross-task, cross-sibling, and cross-repo transactional bindings all fail closed", () => {
    const evidence = temp("atk-ev2-");
    const rootRef = makeTask("t-root-x", REPO_A);
    const otherRef = makeTask("t-other-x", REPO_B);
    const rootRun = finishBuild("t-root-x", "pi", "ses_root_x");
    const otherRun = finishBuild("t-other-x", "pi", "ses_other_x");
    const sibA = sealChild("t-root-x", rootRun, evidence);
    const sibB = sealChild("t-root-x", rootRun, evidence);
    const sibARun = finishBuild(sibA.id, "pi", "ses_siba");

    const attemptB = startOn(sibB.ref, { leaseId: "l-b", branch: "feat/b", worktree: "/wt/b", provider: "pi", model: "anthropic/claude-sonnet-4-5" });
    store.stampRun(attemptB, { scopeDigest: store.getScope(sibB.id)!.digest, profileDigest: "p".repeat(32) });

    // Sibling B trying to steal Sibling A's or Other Repo's session through EVERY cause binder:
    for (const [stolenRun, stolenSid] of [[sibARun, "ses_siba"], [otherRun, "ses_other_x"]] as const) {
      expect(store.bindWarmResume(attemptB, stolenRun, stolenSid)).toMatchObject({ ok: false });
      expect(bindHandBackResume(store, attemptB, stolenRun, stolenSid)).toMatchObject({ ok: false });
      expect(bindRepairResume(store, attemptB, stolenRun, stolenSid)).toMatchObject({ ok: false });
      expect(bindSendBackResume(store, attemptB, stolenRun, stolenSid)).toMatchObject({ ok: false });
      expect(bindPersonRevisionResume(store, attemptB, stolenRun, stolenSid)).toMatchObject({ ok: false });
    }
    expect(store.getRun(attemptB)).toMatchObject({ parentRun: null, sessionId: null });

    // Post-prompt rollback refusal: once provider_started_at is stamped, clearUnstartedResume NEVER resets the try guard.
    expect(bindPersonRevisionResume(store, attemptB, rootRun, "ses_root_x")).toEqual({ ok: true });
    store.stampProviderStart(attemptB, T0);
    expect(clearUnstartedResume(store, attemptB)).toBe(false);
    expect(store.getRun(attemptB)).toMatchObject({ parentRun: rootRun, sessionId: "ses_root_x" });
    expect(rootRef).toBeGreaterThan(0);
    expect(otherRef).toBeGreaterThan(0);
  });
});
