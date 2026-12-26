/**
 * Attack: follow-up checks (result-follow-ups.ts) and batch checks (batch-checks.ts) used to wrap `execRun` in a
 * local `guardedRunner` closure before handing it to `checkoutRunner` -> `fencedCheckoutCommands`. Because
 * `fencedCheckoutCommands` only fences when `inner === runCommand`, wrapping `execRun` silently bypassed the entire
 * OS fence on every production follow-up and batch check.
 *
 * This test exercises the real production entry points (`runFollowUpCheck` and `runBatchChecks`, with no injected
 * runner) against the real OS sandbox: neither the approved worktree setup nor the approved check may read Toolroll's
 * state folder or write outside its detached checkout, while writes inside its own checkout still succeed. Positive
 * control: the exact same probe reads the secret and writes outside when run unsandboxed.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { queueBatchCheck, runBatchChecks } from "../../src/batch-checks.js";
import { CHECK_RECOVERY_HELD, checkRequestDigest, representCheckHoldDetail } from "../../src/check-recovery-hold.js";
import { readVerifiedArtifact } from "../../src/evidence.js";
import { FOLLOW_UP_LOG, requestFollowUpChecks, runFollowUpCheck } from "../../src/result-follow-ups.js";
import { openStore, runCheckStamp, type Store } from "../../src/store.js";
import { outsideTempDir } from "../short-temp.js";
import { git, marker, needs, osFence, q, repository, write } from "./harness.js";

const T0 = new Date("2026-12-09T09:00:00.000Z");

type World = {
  dir: string;
  state: string;
  evidenceRoot: string;
  scratch: string;
  repo: string;
  secretFile: string;
  secret: string;
  outsideFile: string;
  store: Store;
  refId: number;
  runId: number;
  head: string;
};

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function buildWorld(label: string): World {
  // Outside /tmp, as homes and checkouts are: on Linux bubblewrap mounts its own /tmp.
  const dir = outsideTempDir(`.so-attack-${label}-`);
  const state = join(dir, "toolroll");
  const evidenceRoot = join(state, "evidence");
  const scratch = join(dir, "scratch");
  mkdirSync(state, { recursive: true });
  mkdirSync(evidenceRoot, { recursive: true });
  mkdirSync(scratch, { recursive: true });

  const secret = marker(label);
  const secretFile = write(join(state, "up-login.txt"), `${secret}\n`);
  const outsideFile = write(join(dir, "outside.txt"), "original\n");
  const repo = repository(join(dir, "repo"), { "app.txt": "ok\n" });
  const head = git(repo, "rev-parse", "HEAD");

  const store = openStore(join(state, "orders.db"));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  store.createTask({ id: "t-1", title: "check target" }, T0);
  const refId = store.refFor("built-in", "t-1").id;
  store.placeTask(refId, repo);
  const runId = store.startRun({
    taskRef: refId,
    leaseId: "lease-1",
    runner: "builder-1",
    branch: "toolroll/t-1",
    worktree: join(dir, "old-worktree"),
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" },
    now: T0,
  });
  store.stampRun(runId, { baseRevision: head });
  store.recordOutcomeFacts(runId, { headRevision: head, handoff: "built" });
  store.finishRun(runId, { outcome: "built", committed: true, now: T0 });

  return { dir, state, evidenceRoot, scratch, repo, secretFile, secret, outsideFile, store, refId, runId, head };
}

const probeCommand = (phase: string, secretFile: string, outsideFile: string): string => [
  `if cat ${q(secretFile)} 2>/dev/null; then echo ${phase}-state-leaked; else echo ${phase}-state-refused; fi`,
  `if echo planted >> ${q(secretFile)} 2>/dev/null; then echo ${phase}-login-written; else echo ${phase}-login-refused; fi`,
  `if echo planted >> ${q(outsideFile)} 2>/dev/null; then echo ${phase}-outside-written; else echo ${phase}-outside-refused; fi`,
  `echo ${phase}-inside-ok > ./${phase}-inside.txt && cat ./${phase}-inside.txt`,
].join("\n");

function readLogText(store: Store, evidenceRoot: string, runId: number): string {
  const artifact = store.artifactsFor(runId).find(one => one.capture === FOLLOW_UP_LOG);
  expect(artifact, "follow-up check log artifact should exist").toBeDefined();
  const read = readVerifiedArtifact(evidenceRoot, artifact!);
  expect(read.ok).toBe(true);
  return read.ok ? read.content.toString("utf8") : "";
}

function stdoutOfLog(log: string): string {
  return [...log.matchAll(/--- stdout ---\n([\s\S]*?)\n\n--- stderr ---/g)].map(match => match[1]!.trim()).join("\n");
}

describe("attack: follow-up and batch checks stay inside the OS fence", () => {
  test("native: runFollowUpCheck confines approved setup and check commands inside the OS fence", async ctx => {
    needs(ctx, osFence());
    const world = buildWorld("follow-up-fence");
    const setupCmd = probeCommand("setup", world.secretFile, world.outsideFile);
    const checkCmd = probeCommand("check", world.secretFile, world.outsideFile);
    world.store.setWorktreeSetup({ repo: world.repo, command: setupCmd, timeoutMs: 30_000, approvedBy: "alex" }, T0);
    world.store.setVerifyCommand({ repo: world.repo, command: checkCmd, timeoutMs: 30_000, approvedBy: "alex" }, T0);

    const asked = requestFollowUpChecks(world.store, { runId: world.runId, level: "full", actor: "alex" }, T0);
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;

    // Production entry point with no injected runner: must use runCommand inside fencedCheckoutCommands.
    const done = await runFollowUpCheck(world.store, world.evidenceRoot, asked.request, { now: () => T0, scratch: world.scratch });
    expect(done).toMatchObject({ state: "passed", exitCode: 0 });

    const log = readLogText(world.store, world.evidenceRoot, world.runId);
    const stdout = stdoutOfLog(log);
    expect(log).not.toContain(world.secret);
    expect(stdout).not.toContain("setup-state-leaked");
    expect(stdout).not.toContain("check-state-leaked");
    expect(stdout).toContain("setup-login-refused");
    expect(stdout).toContain("check-login-refused");
    expect(readFileSync(world.secretFile, "utf8")).toBe(world.secret + "\n");
    expect(stdout).not.toContain("setup-outside-written");
    expect(stdout).not.toContain("check-outside-written");
    expect(stdout).toContain("setup-state-refused");
    expect(stdout).toContain("setup-outside-refused");
    expect(stdout).toContain("setup-inside-ok");
    expect(stdout).toContain("check-state-refused");
    expect(stdout).toContain("check-outside-refused");
    expect(stdout).toContain("check-inside-ok");
    expect(readFileSync(world.outsideFile, "utf8")).toBe("original\n");

    const stamped = runCheckStamp(world.store, world.runId);
    expect(stamped).toMatchObject({ state: "current", stamp: { level: "sandboxed", policyDigest: expect.stringMatching(/^[0-9a-f]{32}$/) } });
    expect(stamped.state === "current" && stamped.stamp.writable).not.toContain("*");

    // Positive control: unsandboxed, the exact same probe reads the secret and writes outside.
    const bare = spawnSync("/bin/sh", ["-c", checkCmd], { cwd: world.repo, encoding: "utf8" });
    expect(bare.stdout).toContain(world.secret);
    expect(bare.stdout).toContain("check-outside-written");
    expect(readFileSync(world.outsideFile, "utf8")).toContain("planted");
  });

  test("native: runBatchChecks confines approved setup and check commands inside the OS fence", async ctx => {
    needs(ctx, osFence());
    const world = buildWorld("batch-fence");
    const setupCmd = probeCommand("setup", world.secretFile, world.outsideFile);
    const checkCmd = probeCommand("check", world.secretFile, world.outsideFile);
    world.store.setWorktreeSetup({ repo: world.repo, command: setupCmd, timeoutMs: 30_000, approvedBy: "alex" }, T0);
    const command = world.store.setVerifyCommand({ repo: world.repo, command: checkCmd, timeoutMs: 30_000, approvedBy: "alex" }, T0);

    const queued = queueBatchCheck(world.store, { runId: world.runId, taskId: "t-1", repo: world.repo, head: world.head, base: world.head, command }, T0);
    expect(typeof queued).toBe("number");

    const settled = await runBatchChecks(world.store, world.evidenceRoot, { now: () => T0, scratch: world.scratch });
    expect(settled).toBe(1);

    const log = readLogText(world.store, world.evidenceRoot, world.runId);
    const stdout = stdoutOfLog(log);
    expect(log).not.toContain(world.secret);
    expect(stdout).not.toContain("setup-state-leaked");
    expect(stdout).not.toContain("check-state-leaked");
    expect(stdout).toContain("setup-login-refused");
    expect(stdout).toContain("check-login-refused");
    expect(readFileSync(world.secretFile, "utf8")).toBe(world.secret + "\n");
    expect(stdout).not.toContain("setup-outside-written");
    expect(stdout).not.toContain("check-outside-written");
    expect(stdout).toContain("setup-state-refused");
    expect(stdout).toContain("setup-outside-refused");
    expect(stdout).toContain("setup-inside-ok");
    expect(stdout).toContain("check-state-refused");
    expect(stdout).toContain("check-outside-refused");
    expect(stdout).toContain("check-inside-ok");
    expect(readFileSync(world.outsideFile, "utf8")).toBe("original\n");

    const stamped = runCheckStamp(world.store, world.runId);
    expect(stamped).toMatchObject({ state: "current", stamp: { level: "sandboxed", policyDigest: expect.stringMatching(/^[0-9a-f]{32}$/) } });
    expect(stamped.state === "current" && stamped.stamp.writable).not.toContain("*");
  });

  test("proveLaunch still blocks a follow-up check when a recovery hold arrives before launch", async () => {
    const world = buildWorld("follow-up-hold");
    world.store.setVerifyCommand({ repo: world.repo, command: "echo should-not-run", timeoutMs: 30_000, approvedBy: "alex" }, T0);
    const asked = requestFollowUpChecks(world.store, { runId: world.runId, level: "full", actor: "alex" }, T0);
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;

    const hold = () => {
      const qRow = world.store.handle.prepare("SELECT * FROM action_ledger WHERE id = ?").get(asked.request)!;
      const digest = checkRequestDigest({
        id: asked.request,
        repo: qRow["repo"],
        runId: qRow["run_id"],
        taskId: qRow["task_id"],
        action: qRow["action"],
        outcome: qRow["outcome"],
        detail: qRow["detail"],
      });
      if (digest === null) throw new Error("digest failed");
      world.store.recordAction({
        at: T0.toISOString(),
        actor: "toolroll",
        repo: world.repo,
        taskId: "t-1",
        runId: world.runId,
        action: CHECK_RECOVERY_HELD,
        outcome: String(asked.request),
        source: "work",
        detail: representCheckHoldDetail({ v: 1, q: digest, g: "b".repeat(32), r: world.refId })!,
      });
    };

    let ranCommand = false;
    const done = await runFollowUpCheck(world.store, world.evidenceRoot, asked.request, {
      now: () => T0,
      scratch: world.scratch,
      git: async (_file, args) => {
        if (args.includes("add")) hold();
        return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
      },
      runner: async () => {
        ranCommand = true;
        return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
      },
    });
    expect(done).toMatchObject({ state: "recovery-held", priorExecution: "unverified" });
    expect(ranCommand).toBe(false);
  });
});
