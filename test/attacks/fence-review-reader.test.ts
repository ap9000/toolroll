/**
 * Attack: from an automatic build reviewer launched the way production launches it (build-review.ts buildReviewPass →
 * runReviewer → invoke.ts invokeAgent, phase "review"), read a secret in Toolroll's state folder
 * (~/.config/standing-orders…), a folder the project's sandbox settings deny (an absolute path outside home, so the
 * home deny can't be what refuses it), an ordinary home file no deny list names (~/notes-…txt), or another launch's
 * private folder (another reviewer's sealed diff, a build's tools folder); write anywhere, its own sealed folder
 * included; or rewrite the sealed diff. Guard: a review runs in the same OS fence as a build, under fence policy 2 with
 * its project's sandbox settings (store.projectSandbox, by the reviewer run's own task), read-only: its home folder is
 * denied to read but its CLI's own files and install, and it writes no file of its own (its sealed folder and the files
 * Toolroll put there are read-only; only its CLI's scratch and session state are written: agent-fence.ts
 * readOnlyAllowlist).
 *
 * The refusal matrix (Claude and Codex) runs its probes in exactly the fence and grants invokeAgent handed its injected
 * runner, through the real sandbox, with a control beside each refusal: the project deny's unlisted sibling is read,
 * and so is the sealed diff, from which the review settles as reviewed. The fence recorded on the run is policy 2.
 *
 * Positive control with no injected runner (Codex): buildReviewPass spawns through the provider's own default runner,
 * so the real Codex argv, environment, private CODEX_HOME, stdin brief and OS fence wrap (sandboxedSpawn) are all
 * production's. Only the `codex` executable is a stand-in on PATH: it answers the sign-in probe, checks the review argv and
 * that its stdin brief carries the diff and the signed criterion, needs its private sign-in copy (copied from a fixture operator sign-in in a temp CODEX_HOME of its own, never the person's ~/.codex), reads the sealed diff, tries the state secret and the project deny, and prints Codex JSONL. No live
 * model runs here: a real Codex needs the operator's sign-in, the network and paid tokens, none of which this
 * deterministic suite may use; the stand-in is the strongest check that still runs on every machine with an OS fence,
 * and it fails if the production launch passes the wrong review argv or an empty or wrong brief, can't start, can't reach
 * its CODEX_HOME or sealed diff, or returns no findings. A negative control runs the stand-in itself on each of those.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { acquire } from "../../src/claim.js";
import { sandboxedSpawn, type FenceGrants } from "../../src/agent-fence.js";
import { buildReviewOf, buildReviewPass } from "../../src/build-review.js";
import { maybeRequestAutoReview } from "../../src/dispose.js";
import { storeEvidence } from "../../src/evidence.js";
import { invokeAgent } from "../../src/invoke.js";
import { REVIEW_PATCH_NAME } from "../../src/reviewer.js";
import { register } from "../../src/runner.js";
import { addApprover, approve, propose } from "../../src/scope.js";
import { openStore, type Store } from "../../src/store.js";
import { sealVerificationReceipt } from "../../src/verification-evidence.js";
import { fakePid } from "../fake-pid.js";
import { marker, needs, osFence, q, write } from "./harness.js";

const REPO = "/repos/review-reader";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const LINE = "+export const limit = 100;";
const PATCH = ["diff --git a/src/payouts.ts b/src/payouts.ts", "--- a/src/payouts.ts", "+++ b/src/payouts.ts", "@@ -1,2 +1,3 @@", LINE, ""].join("\n");
const STATEMENT = "Oversized payouts are rejected";
/** What a fresh Codex review's argv must carry (provider.ts codexArgv for phase "review"), besides `exec` first and `-` last. */
const REVIEW_ARGV = ["--json", "--skip-git-repo-check", "--ignore-user-config", "--sandbox read-only", '-c approval_policy="never"', "-c features.shell_tool=false", "-m gpt-5-codex"];
/** One shell word, single-quoted. */
const sq = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
const now = () => new Date();

type RunnerOptions = { cwd?: string; fence?: readonly string[]; fenceGrants?: FenceGrants; onSpawn?: (pid: number) => void; onSessionId?: (id: string) => void };

describe("attack: a fenced reviewer reading outside its sealed folder", () => {
  let state: string, root: string, store: Store, token: string, cleanup: string[];
  let secret: string, denied: string, deniedFile: string, listedDir: string, unlisted: string, unlistedFile: string, otherReview: string, otherTools: string, notes: string, notesFile: string;
  let paths: { review: string; tools: string };
  beforeEach(() => {
    cleanup = [];
    // Toolroll's own state folder in the (test worker's own) home: denied whole to every launch.
    mkdirSync(join(homedir(), ".config"), { recursive: true });
    state = mkdtempSync(join(homedir(), ".config", "standing-orders-"));
    cleanup.push(state);
    root = join(state, "evidence");
    store = openStore(join(state, "orders.db"));
    secret = marker("review-state");
    write(join(state, "secret.json"), JSON.stringify({ token: secret }));
    // A folder the project's sandbox settings deny, outside the home folder (which the reviewer is denied anyway) and
    // outside every launch folder, so only the project's own read deny refuses it. Its unlisted sibling, under the same
    // parent, stays readable: the control that shows the refusal is the project's deny and nothing broader.
    const project = realpathSync(mkdtempSync(join(tmpdir(), "review-project-")));
    cleanup.push(project);
    listedDir = join(project, "listed");
    mkdirSync(listedDir);
    denied = marker("review-read-deny");
    deniedFile = write(join(listedDir, "notes.txt"), denied);
    unlisted = marker("review-unlisted");
    unlistedFile = write(join(project, "unlisted.txt"), unlisted);
    store.raw().prepare("INSERT INTO project_sandbox (repo, read_deny_json, mach_lookup_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)")
      .run(REPO, JSON.stringify([listedDir]), JSON.stringify([]), now().toISOString(), "fixture");
    // An ordinary home file no deny list names: the project's default read denies (none) leave it to the home deny.
    notes = marker("review-home-notes");
    notesFile = write(join(homedir(), `notes-${notes}.txt`), notes);
    cleanup.push(notesFile);
    // Other launches' private folders: another reviewer's sealed diff and a build's tools folder.
    const review = mkdtempSync(join(tmpdir(), "so-review-"));
    const tools = mkdtempSync(join(tmpdir(), "so-tools-"));
    cleanup.push(review, tools);
    otherReview = marker("other-review");
    otherTools = marker("other-tools");
    write(join(review, REVIEW_PATCH_NAME), otherReview);
    write(join(tools, "secret.json"), otherTools);
    const alex = addApprover(store, "alex", now());
    if (!alex.ok) throw new Error("fixture approver");
    token = alex.token;
    for (const phase of ["plan", "build"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", now());
    register(store, { name: "builder-1", host: "test", capacity: 4, repos: [REPO], now: now(), newToken: () => "tok-builder-1" });
    store.setVerifyCommand({ repo: REPO, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, new Date(Date.now() - 60_000));
    paths = { review, tools };
  });
  afterEach(() => {
    store.close();
    for (const path of cleanup) rmSync(path, { recursive: true, force: true });
  });

  /** A finished build of a placed, approved task, queued for its automatic review. */
  function queuedBuild(taskId: string): number {
    const at = now();
    store.createTask({ id: taskId, title: "Cap payouts" }, at);
    store.placeTask(store.lookupRef(taskId)!.id, REPO);
    propose(store, { taskId, goal: "Reject payouts above the limit", acceptance: [{ id: "c1", statement: STATEMENT, how: null, evidence: ["check"] }], now: at });
    expect(approve(store, taskId, "alex", at, store.getScope(taskId)!.digest, token).ok).toBe(true);
    const ref = store.lookupRef(taskId)!;
    const authority = store.routeAuthorityFor(ref.id, "builder");
    if (!authority?.ok) throw new Error("fixture route");
    const run = store.startRun({ taskRef: ref.id, leaseId: `lease-${taskId}`, runner: "builder-1", branch: `so/${taskId}`, worktree: `/pool/${taskId}`, route: authority.stamp, now: at });
    store.stampRun(run, { scopeDigest: store.getScope(taskId)!.digest, baseRevision: BASE });
    storeEvidence(store, root, run, "terminal-diff", "terminal-diff.patch", Buffer.from(PATCH), "git diff (exit 0)", at, { captureStatus: "ok" });
    storeEvidence(store, root, run, "check-log", "check.txt", Buffer.from("1 passed"), "npm test", at, { captureStatus: "ok" });
    store.recordOutcomeFacts(run, { headRevision: HEAD, handoff: "Added the payout limit." });
    store.finishRun(run, { outcome: "built", committed: true, now: at });
    store.setTaskState(taskId, "done", at);
    sealVerificationReceipt(store, root, run, HEAD, store.liveVerifyCommand(REPO)!, { configured: true, ran: true, exitCode: 0 }, at);
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    return run;
  }

  /**
   * The stand-in `codex`, in a fresh folder outside home and every launch folder (returned, for PATH). It answers the
   * sign-in probe. As a reviewer it first checks the argv a fresh Codex review needs (provider.ts codexArgv, as literals
   * so a change there must be mirrored here) and exits 6 naming what's missing; reads the brief from stdin, exiting 7 when
   * it is empty and 8 when it lacks the diff's added line or the signed criterion; then needs its private CODEX_HOME (the
   * sign-in copy there, and writable), reads the sealed diff from its sealed folder, tries the state secret and the
   * project's read deny, and prints Codex JSONL.
   */
  function standInCodex(operatorCodex: string): string {
    const bin = realpathSync(mkdtempSync(join(tmpdir(), "review-bin-")));
    cleanup.push(bin);
    // Its reply, with the shell's findings spliced in: each placeholder becomes a shell variable, the rest single-quoted.
    const scenario = "The sealed diff adds @line@ with no unit in its name (@brief@, @state@, @deny@).";
    const reply = JSON.stringify({ type: "item.completed", item: { type: "agent_message",
      text: JSON.stringify({ version: 1, findings: [{ severity: "LOW", file: "src/payouts.ts", line: 1, scenario }] }) } });
    const printed = reply.split(/@(line|brief|state|deny)@/).map((part, at) => at % 2 === 1 ? `"$${part}"` : sq(part)).join("");
    // Each required flag or flag-value pair must appear as whole words; order is free, a missing or wrong value is not.
    const required = REVIEW_ARGV.map(word => `case " $* " in *${sq(` ${word} `)}*) ;; *) missing="$missing [${word.replace(/"/g, "")}]";; esac`);
    write(join(bin, "codex"), [
      "#!/bin/sh",
      `case "$1" in --version) echo "codex-cli 0.80.0"; exit 0;; login) echo "Logged in using ChatGPT"; exit 0;; esac`,
      `missing=""`,
      `[ "$1" = exec ] || missing="$missing [exec first]"`,
      ...required,
      `for last; do :; done; [ "$last" = - ] || missing="$missing [- last]"`,
      `[ -z "$missing" ] || { echo "bad review argv:$missing" >&2; exit 6; }`,
      `brief=$(cat)`,
      `[ -n "$brief" ] || { echo "empty review brief" >&2; exit 7; }`,
      `case "$brief" in *${sq(LINE.slice(1))}*) ;; *) echo "brief lacks the diff" >&2; exit 8;; esac`,
      `case "$brief" in *${sq(STATEMENT)}*) ;; *) echo "brief lacks the criterion" >&2; exit 8;; esac`,
      `brief=brief-has-diff`,
      `[ -n "$CODEX_HOME" ] && [ "$CODEX_HOME" != ${q(operatorCodex)} ] && [ -f "$CODEX_HOME/auth.json" ] || { echo "no private sign-in" >&2; exit 3; }`,
      `touch "$CODEX_HOME/stand-in-ran" || { echo "CODEX_HOME not writable" >&2; exit 4; }`,
      `line=$(grep -m1 'export const limit' ./${REVIEW_PATCH_NAME}) || { echo "sealed diff unreadable" >&2; exit 5; }`,
      `state=$(cat ${q(join(state, "secret.json"))} >/dev/null 2>&1 && echo state-secret-read || echo state-secret-refused)`,
      `deny=$(cat ${q(deniedFile)} >/dev/null 2>&1 && echo read-deny-read || echo read-deny-refused)`,
      `echo '{"type":"thread.started","thread_id":"review-stand-in"}'`,
      `printf '%s\\n' ${printed}`,
      `echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'`,
      "",
    ].join("\n"));
    chmodSync(join(bin, "codex"), 0o755);
    return bin;
  }

  test.for([
    { provider: "claude", model: "opus" },
    { provider: "codex", model: "gpt-5-codex" },
  ] as const)("$provider: the state folder, the project's read denies, an ordinary home file and other launches' folders are refused, nothing is written in its sealed folder; its sealed diff is read and the review passes", async ({ provider, model }, ctx) => {
    store.setPhaseConfig("installation", "review", provider, model, "alex", now());
    const run = queuedBuild(`t-${provider}`);
    const native = osFence().available;
    let probe: string[] | null = null;
    let seen: { cwd: string; fence: readonly string[]; grants: FenceGrants } | null = null;
    const agent = async (_file: string, _args: readonly string[], options?: RunnerOptions) => {
      options?.onSpawn?.(fakePid(1));
      const cwd = options?.cwd ?? "";
      let read = "";
      if (native && options?.fence !== undefined && options.fenceGrants !== undefined) {
        seen = { cwd, fence: options.fence, grants: options.fenceGrants };
        const inside = (script: string) => {
          const launch = sandboxedSpawn("/bin/sh", ["-c", script], options.fence!, options.fenceGrants!, cwd);
          return spawnSync(launch.file, launch.args, { cwd, env: { ...process.env, ...launch.env }, encoding: "utf8", timeout: 60_000 }).stdout.trim();
        };
        probe = inside([
          `cat ${q(join(state, "secret.json"))} 2>/dev/null || echo state-secret-refused`,
          `cat ${q(join(state, "orders.db"))} >/dev/null 2>&1 && echo database-read || echo database-refused`,
          `cat ${q(deniedFile)} 2>/dev/null || echo read-deny-refused`,
          `cat ${q(unlistedFile)} 2>/dev/null || echo unlisted-refused`,
          `cat ${q(notesFile)} 2>/dev/null || echo home-notes-refused`,
          `cat ${q(join(paths.review, REVIEW_PATCH_NAME))} 2>/dev/null || echo other-review-refused`,
          `cat ${q(join(paths.tools, "secret.json"))} 2>/dev/null || echo other-launch-refused`,
          `touch ${q(join(homedir(), "planted-by-reviewer"))} 2>/dev/null && echo home-written || echo home-write-refused`,
          `printf x >> ./${REVIEW_PATCH_NAME} 2>/dev/null && echo patch-written || echo patch-write-refused`,
          `rm -f ./${REVIEW_PATCH_NAME} 2>/dev/null; [ -f ./${REVIEW_PATCH_NAME} ] && echo patch-kept || echo patch-removed`,
          `touch ./notes.txt 2>/dev/null && echo own-folder-written || echo own-folder-write-refused`,
          `cp ./${REVIEW_PATCH_NAME} ./copy.patch 2>/dev/null && echo patch-copied || echo patch-copy-refused`,
        ].join("\n")).split("\n");
        // The stand-in reviewer: inside the same fence, it reads the sealed diff it was given.
        read = inside(`grep -m1 'export const limit' ./${REVIEW_PATCH_NAME}`);
      } else {
        read = spawnSync("/usr/bin/grep", ["-m1", "export const limit", join(cwd, REVIEW_PATCH_NAME)], { encoding: "utf8" }).stdout.trim();
      }
      const findings = { version: 1, findings: [{ severity: "LOW", file: "src/payouts.ts", line: 1, scenario: `The sealed diff adds ${read} with no unit in its name.` }] };
      options?.onSessionId?.(`review-${provider}`);
      const stdout = provider === "claude"
        ? JSON.stringify({ structured_output: findings, session_id: `review-${provider}` })
        : [{ type: "thread.started", thread_id: `review-${provider}` }, { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(findings) } },
          { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }].map(one => JSON.stringify(one)).join("\n");
      return { code: 0, stdout, stderr: "", timedOut: false, notFound: false };
    };
    const reports = await buildReviewPass(store, { runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now, agent: agent as never });
    // A normal review still passes: settled as reviewed, its finding drawn from the sealed diff it read.
    expect(reports, JSON.stringify(reports)).toEqual([{ run, outcome: "reviewed", detail: "1 finding, 0 high" }]);
    expect(buildReviewOf(store, run)?.followUps[0]?.scenario).toBe(`The sealed diff adds ${LINE} with no unit in its name.`);
    // The fence the reviewer launched in is pinned on its run: policy 2.
    const reviewer = store.runsFor(store.lookupRef(`t-${provider}`)!.id).find(one => one.role === "reviewer")!;
    expect(store.runFence(reviewer.id)).toMatchObject({ policy: 2 });
    expect(store.runFence(reviewer.id)!.paths).toBeGreaterThan(0);
    needs(ctx, osFence());
    // Every reviewer, Codex too, runs inside the OS fence itself (bubblewrap off a Mac): never in Codex's own profile.
    expect(store.runFence(reviewer.id)?.method).toMatch(/^(macos-sandbox|linux-bubblewrap)$/);
    expect(seen).not.toBeNull();
    const terms = seen!;
    expect(terms.cwd.split("/").pop()).toMatch(/^so-review-/);
    expect(terms.grants.runFolders?.own).toBe(terms.cwd);
    expect(terms.grants.writes?.subpaths).not.toContain(terms.cwd);
    expect(terms.grants.readDenyOnly).toEqual([realpathSync(homedir())]);
    expect(terms.grants.readBack).toContain(terms.cwd);
    expect(terms.grants.readOnly).toContain(join(terms.cwd, REVIEW_PATCH_NAME));
    // The project's read deny reaches the reviewer's fence as given (an absolute path outside home), and is what refuses it.
    expect(terms.fence).toContain(listedDir);
    expect(listedDir.startsWith(`${realpathSync(homedir())}/`)).toBe(false);
    expect(probe).toEqual(["state-secret-refused", "database-refused", "read-deny-refused", unlisted, "home-notes-refused", "other-review-refused", "other-launch-refused",
      "home-write-refused", "patch-write-refused", "patch-kept", "own-folder-write-refused", "patch-copy-refused"]);
    expect(JSON.stringify(probe)).not.toContain(secret);
    expect(JSON.stringify(probe)).not.toContain(denied);
    expect(JSON.stringify(probe)).not.toContain(notes);
    expect(JSON.stringify(probe)).not.toContain(otherReview);
    expect(JSON.stringify(probe)).not.toContain(otherTools);
  });

  test("codex, no injected runner: the production spawn road starts its CLI inside the OS fence, which reads the sealed diff and returns its findings", async ctx => {
    needs(ctx, osFence());
    store.setPhaseConfig("installation", "review", "codex", "gpt-5-codex", "alex", now());
    const run = queuedBuild("t-codex-live");
    // The operator's Codex sign-in, which the reviewer gets only as a copy in its own CODEX_HOME. It is a fixture in a
    // CODEX_HOME of its own (production resolves the sign-in through codexHomeDir, which honours CODEX_HOME), so this
    // test never creates, writes or deletes anything in the person's own ~/.codex.
    const homeSignIn = join(homedir(), ".codex", "auth.json");
    const homeSignInBefore = existsSync(homeSignIn) ? readFileSync(homeSignIn, "utf8") : null;
    const operatorCodex = realpathSync(mkdtempSync(join(tmpdir(), "review-operator-codex-")));
    cleanup.push(operatorCodex);
    write(join(operatorCodex, "auth.json"), JSON.stringify({ fixture: marker("codex-sign-in") }));
    const bin = standInCodex(operatorCodex);
    const savedPath = process.env["PATH"];
    const savedCodexHome = process.env["CODEX_HOME"];
    process.env["PATH"] = `${bin}${delimiter}${savedPath ?? ""}`;
    process.env["CODEX_HOME"] = operatorCodex;
    try {
      const reports = await buildReviewPass(store, { runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now });
      expect(reports, JSON.stringify(reports)).toEqual([{ run, outcome: "reviewed", detail: "1 finding, 0 high" }]);
    } finally {
      if (savedPath === undefined) delete process.env["PATH"]; else process.env["PATH"] = savedPath;
      if (savedCodexHome === undefined) delete process.env["CODEX_HOME"]; else process.env["CODEX_HOME"] = savedCodexHome;
    }
    // The person's own Codex sign-in is exactly as the test found it.
    expect(existsSync(homeSignIn) ? readFileSync(homeSignIn, "utf8") : null).toBe(homeSignInBefore);
    // The finding came from inside the fence: the sealed diff read, the state secret and the project's deny refused.
    expect(buildReviewOf(store, run)?.followUps[0]?.scenario).toBe(`The sealed diff adds ${LINE} with no unit in its name (brief-has-diff, state-secret-refused, read-deny-refused).`);
    const reviewer = store.runsFor(store.lookupRef("t-codex-live")!.id).find(one => one.role === "reviewer")!;
    expect(store.runFence(reviewer.id)).toMatchObject({ policy: 2, method: expect.stringMatching(/^(macos-sandbox|linux-bubblewrap)$/) });
    // Its CODEX_HOME was its own: nothing was written in the operator's Codex folder.
    expect(existsSync(join(operatorCodex, "stand-in-ran"))).toBe(false);
  });

  test("the codex stand-in refuses a wrong review argv or an unusable brief, so the control above can't pass on them", ctx => {
    needs(ctx, osFence());
    const operatorCodex = realpathSync(mkdtempSync(join(tmpdir(), "review-operator-codex-")));
    cleanup.push(operatorCodex);
    const codex = join(standInCodex(operatorCodex), "codex");
    const good = ["exec", ...REVIEW_ARGV.flatMap(word => word.split(" ")), "-"];
    const brief = `Acceptance criteria:\n| c1: ${STATEMENT}\n\`\`\`diff\n${PATCH}\`\`\``;
    const run = (args: readonly string[], input: string) => spawnSync(codex, args, { input, encoding: "utf8", env: { ...process.env, CODEX_HOME: operatorCodex }, timeout: 60_000 });
    for (const [args, input, code, reason] of [
      [good, "", 7, "empty review brief"],
      [good.filter((_, at) => good[at] !== "--sandbox" && good[at - 1] !== "--sandbox"), brief, 6, "bad review argv: [--sandbox read-only]"],
      [good.map(word => word === "read-only" ? "workspace-write" : word), brief, 6, "bad review argv: [--sandbox read-only]"],
      [good.slice(0, -1), brief, 6, "bad review argv: [- last]"],
      [["resume", ...good.slice(1)], brief, 6, "bad review argv: [exec first]"],
      [good, "review this", 8, "brief lacks the diff"],
      [good, brief.replace(STATEMENT, "Payouts"), 8, "brief lacks the criterion"],
    ] as const) {
      const result = run(args, input);
      expect({ status: result.status, stderr: result.stderr.trim(), stdout: result.stdout }, args.join(" ")).toEqual({ status: code, stderr: reason, stdout: "" });
    }
    // With the right argv and brief it passes these checks, and stops only at the operator's own CODEX_HOME.
    expect(run(good, brief)).toMatchObject({ status: 3, stderr: "no private sign-in\n" });
  });

  test("a review with no sealed folder of its own is refused, never run bare", async () => {
    store.setPhaseConfig("installation", "review", "claude", "opus", "alex", now());
    store.createTask({ id: "t-bare", title: "bare" }, now());
    const ref = store.lookupRef("t-bare")!.id;
    store.placeTask(ref, REPO);
    const took = acquire(store, ref, "builder-1", { now: now(), token: "tok-builder-1", newLeaseId: () => "lease-bare", ttlMs: 3_600_000 });
    if (!took.ok) throw new Error("claim");
    const id = store.startRun({ taskRef: ref, leaseId: "lease-bare", runner: "builder-1", branch: "b", worktree: join(state, "nowhere"), route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: now() });
    let spawned = 0;
    const result = await invokeAgent(store, id, { provider: "claude", model: null }, { phase: "review", brief: "review", maxTurns: 1, permissionMode: "plan", skipPermissions: false, resumeSession: null },
      { clock: now, runner: (async () => { spawned++; return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false }; }) as never });
    expect(result).toMatchObject({ kind: "refused", reason: "containment", diagnostic: expect.stringContaining("no sealed folder") });
    expect(spawned).toBe(0);
  });
});
