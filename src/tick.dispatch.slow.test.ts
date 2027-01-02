/**
 * The M1 acceptance test, dispatch: one task goes queued → branch → commit,
 * with nobody typing the steps; filling a gap starts every task it blocked.
 *
 * End to end against real git: the store on disk, the claim and its fence,
 * the worktree pool running actual git, the builder's gates and the commit.
 * Only the agent is a stub — it writes a real file into the real worktree it
 * was given and answers in the CLI's output envelope.
 */

import { pinGemini } from "../test/gemini-pin.js";
import { fakePid } from "../test/fake-pid.js";
import { cliApprover } from "../test/cli-world.js";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { GOAL_ASSESSMENT_PENDING } from "./proof.js";
import { setAuthMode } from "./keys.js";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { realpathSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { resetAttestationCache } from "./attest.js";
import { readVerifiedArtifact } from "./evidence.js";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { runOperate, EXIT } from "./operate.js";
import { run as exec } from "./exec.js";
import { agentSaidOf, openStore } from "./store.js";
import { RUN_REASON_WORDS } from "./needs-you.js";
import type { Runner } from "./builder.js";
import { AUTH_TRIAL_MS, authPauseOf, pauseForAuth } from "./provider-auth.js";
import { workIndexPage } from "./work-index.js";
import { OK, T0, AGENT_SAID, registerRunner, concludeDone, proveChangedPath } from "../test/tick-kit.js";
import { termsArgs } from "../test/approval-terms.js";
import { approveReleaseWithPairedDevice, approveReleaseWithPasskey } from "../test/release-fixture.js";
import { releaseCheckPurposeFor, releaseTermsFor } from "./release-carry.js";
import { letApprovalsCarry } from "../test/release-fixture.js";
import { propose } from "./scope.js";
import { describeScope } from "./approval-summary.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { setTaskCheckLevel } from "./check-levels.js";
import { acquireIfReady, release } from "./claim.js";
import { prepareDynamic, startDynamic } from "./workflow-draft.js";

describe("tick, against real git", () => {
  let base: string;
  let repo: string;
  let db: string;
  let pool: string;
  let lines: string[] = [];

  /** Where the stub agent was asked to work, one entry per invocation. */
  let agentRan: string[] = [];

  /** Stands where `claude` would: does real work in the worktree it was given. */
  const agent: Runner = async (_file, args, options) => {
    const cwd = options?.cwd ?? "";
    agentRan.push(cwd);
    await writeFile(join(cwd, "guard.ts"), "export const guarded = true;\n");
    await concludeDone(cwd, args);
    return { ...OK, stdout: AGENT_SAID };
  };

  // "Broken" means the AGENT failed, not the harness: the stream shows the
  // init event (the harness came up), then a nonzero exit. Without the init
  // line this would now honestly classify as provider-init (arc 1).
  const brokenAgent: Runner = async () => ({ ...OK, code: 1, stdout: JSON.stringify({ type: "system", subtype: "init" }), stderr: "the model refused" });

  const git = (args: string[], cwd = repo) => exec("git", args, { cwd });

  const run = (argv: string[], runner: Runner = agent, now: Date = T0, setupRunner?: Runner) => {
    const [command = "", ...rest] = argv;
    lines = [];
    return runOperate(command, rest, line => lines.push(line), {
      databaseFile: db,
      now,
      agentRunner: runner,
      ...(setupRunner === undefined ? {} : { setupRunner }),
    });
  };

  const payload = () => JSON.parse(lines.join("\n"));

  beforeEach(async () => {
    // Real path up front: task placement canonicalizes through realpath, and
    // the tick pass compares its --repo against the placed repo by equality.
    base = realpathSync(await mkdtemp(join(tmpdir(), "standing-orders-tick-")));
    repo = join(base, "repo");
    db = join(base, "queue.db");
    pool = join(base, "pool");
    await mkdir(repo, { recursive: true });
    agentRan = [];

    await git(["init", "-q", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    await writeFile(join(repo, "README.md"), "hello\n");
    await git(["add", "."]);
    await git(["commit", "-qm", "first"]);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** Registers the runner (repo-bound, per the runner gate) and an approver,
   * and returns their tokens. */
  const credentials = async () => {
    const runnerToken = registerRunner(db, "builder-1", repo);
    allowWhereUnfenced(openStore(db)).close();
    const approverToken = await cliApprover(run, payload);
    return { runnerToken, approverToken };
  };

  const queueApproved = async (id: string, approverToken: string, gemini = false) => {
    await run(["task", "add", "the work", "--id", id, "--repo", repo]);
    if (gemini) pinGemini(db, id);
    await run(["task", "scope", id, "--goal", "add a guard on the payout path", "--acceptance", "It is fixed and verified.|manual-review"]);
    await run(["task", "approve", id, "--json"]);
    const digest = payload().scope.digest as string;
    await run([
      "task", "approve", id, "--yes",
      "--digest", digest, ...termsArgs(db, id), "--as", "alex", "--token", approverToken,
    ]);
  };

  const tickArgs = (runnerToken: string) => [
    "tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json",
  ];

  const tick = (runnerToken: string, extra: string[] = [], runner: Runner = agent) =>
    run(
      ["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json", ...extra],
      runner,
    );

  /** Phase 3: a fake gemini on PATH — the attestation probe runs THIS. */
  const fakeGeminiOnPath = (version: string): (() => void) => {
    const bin = join(base, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gemini"), `#!/bin/sh\necho "${version}"\n`);
    chmodSync(join(bin, "gemini"), 0o755);
    const saved = process.env["PATH"];
    process.env["PATH"] = `${bin}${delimiter}${saved ?? ""}`;
    resetAttestationCache();
    return () => {
      process.env["PATH"] = saved ?? "";
      resetAttestationCache();
    };
  };

  const geminiCredentials = async () => {
    const runnerToken = registerRunner(db, "builder-1", repo);
    await run(["approver", "add", "alex", "--json"]);
    const approverToken = payload().token as string;
    await run(["config", "set", "build", "--provider", "gemini", "--model", "gemini-2.5-pro", "--as", "alex", "--token", approverToken, "--json"]);
    await run(["config", "set", "plan", "--provider", "gemini", "--model", "gemini-2.5-pro", "--as", "alex", "--token", approverToken, "--json"]); // v47: every phase names an exact model
    await run(["config", "set", "review", "--provider", "claude", "--model", "sonnet", "--as", "alex", "--token", approverToken, "--json"]);
    return { runnerToken, approverToken };
  };

  /** Speaks the gemini stream dialect and echoes the minted session id. */
  const geminiAgent: Runner = async (_file, args, options) => {
    const cwd = options?.cwd ?? "";
    agentRan.push(cwd);
    const minted = args[args.indexOf("--session-id") + 1] ?? "never-minted";
    await writeFile(join(cwd, "guard.ts"), "export const guarded = true;\n");
    await concludeDone(cwd, args);
    return {
      ...OK,
      stdout: [
        JSON.stringify({ type: "init", session_id: minted, model: "gemini-2.5-pro" }),
        JSON.stringify({ type: "synthetic_message", content: "guarded the path" }),
        JSON.stringify({ type: "result", status: "success", stats: { input_tokens: 120, output_tokens: 30 } }),
      ].join("\n"),
    };
  };

  test("an unattested gemini never claims: two passes, zero runs, zero churn (Phase 3 A3)", async () => {
    const restore = fakeGeminiOnPath("0.58.9");
    try {
      const { runnerToken, approverToken } = await geminiCredentials();
      await queueApproved("t-gem-skip", approverToken, true);

      // A pass whose only event is the skip reports "waiting on a person" —
      // the existing nothing-dispatched exit.
      expect(await tick(runnerToken)).toBe(EXIT.refused);
      expect(payload().dispatched[0]).toMatchObject({ id: "t-gem-skip", outcome: "skipped", reason: "provider-unattested" });

      expect(await tick(runnerToken)).toBe(EXIT.refused);
      expect(payload().dispatched[0]).toMatchObject({ outcome: "skipped", reason: "provider-unattested" });

      // The skip is BEFORE the claim: no run rows, no worktree lease, no
      // strike — the queue idles instead of churning (round-2 finding on
      // the hot loop).
      const store = allowWhereUnfenced(openStore(db));
      expect(store.raw().prepare("SELECT COUNT(*) AS n FROM run").get()?.["n"]).toBe(0);
      expect(store.raw().prepare("SELECT COUNT(*) AS n FROM claim").get()?.["n"]).toBe(0);
      await run(["task", "show", "t-gem-skip", "--json"]);
      expect(payload().task.state).toBe("queued");
      store.close();
    } finally {
      restore();
    }
  });

  test("gemini ON THE MACHINE never hijacks dispatch: only explicit selection routes to it (trust-posture invariant)", async () => {
    // A fake, ATTESTED gemini sits on PATH — present and usable. But the
    // install is configured for claude, so the tick dispatches CLAUDE.
    // Gemini's mere availability is not a selection (Codex gemini verify
    // round 2, finding 1): the trust grant only ever rides an explicit choice.
    const restore = fakeGeminiOnPath("0.57.0");
    try {
      const { runnerToken, approverToken } = await credentials(); // config: claude/sonnet
      await queueApproved("t-not-gemini", approverToken);
      expect(await tick(runnerToken)).toBe(EXIT.ok);
      expect(payload().dispatched[0]).toMatchObject({ id: "t-not-gemini", outcome: "built" });
      const store = allowWhereUnfenced(openStore(db));
      const row = store.raw().prepare("SELECT provider FROM run WHERE task_ref IN (SELECT id FROM task_ref WHERE external_id = 't-not-gemini')").get();
      expect(row).toMatchObject({ provider: "claude" });
      store.close();
    } finally {
      restore();
    }
  });

  test("an attested gemini builds end-to-end: minted identity echoed, tokens recorded, dollars honestly NULL", async () => {
    const restore = fakeGeminiOnPath("0.57.0");
    try {
      const { runnerToken, approverToken } = await geminiCredentials();
      await queueApproved("t-gem-build", approverToken, true);

      expect(await tick(runnerToken, [], geminiAgent)).toBe(EXIT.ok);
      expect(payload().dispatched[0]).toMatchObject({ id: "t-gem-build", outcome: "built" });

      const store = allowWhereUnfenced(openStore(db));
      const row = store.raw().prepare("SELECT provider, provider_version, session_id, tokens_in, tokens_out, cost_usd, outcome FROM run LIMIT 1").get();
      expect(row).toMatchObject({ provider: "gemini", provider_version: "0.57.0", tokens_in: 120, tokens_out: 30, cost_usd: null, outcome: "built" });
      // The minted identity survived the round trip: the row's session is a
      // plane-minted uuid the stub read off its own argv.
      expect(String(row?.["session_id"])).toMatch(/^[0-9a-f-]{36}$/);
      store.close();
    } finally {
      restore();
    }
  });

  test("`task next` changes what the pass actually takes — the dispatch-order proof", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-first", approverToken);
    await queueApproved("t-second", approverToken);

    await run(["task", "next", "t-second"]);
    const code = await tick(runnerToken, ["--max", "1"]);

    expect(code).toBe(EXIT.ok);
    expect(payload().dispatched[0]).toMatchObject({ id: "t-second", outcome: "built" });
    // The promoted task was built; the earlier filing waits its turn.
    await run(["task", "show", "t-first", "--json"]);
    expect(payload().task.state).toBe("queued");
  });

  test("a reserved task is built only by its worker; the shared queue waits behind a private column", async () => {
    const { runnerToken, approverToken } = await credentials();
    const otherToken = registerRunner(db, "builder-2", repo);
    await queueApproved("t-shared", approverToken);
    await queueApproved("t-private", approverToken);
    await run(["task", "assign", "t-private", "--runner", "builder-1"]);

    // builder-2 sees only the shared queue — the reservation is absent.
    const other = await run([
      "tick", "--runner", "builder-2", "--token", otherToken, "--repo", repo, "--pool", pool, "--max", "2", "--json",
    ]);
    expect(other).toBe(EXIT.ok);
    expect(payload().dispatched.map((one: { id: string }) => one.id)).toEqual(["t-shared"]);

    // builder-1 drains its own column.
    const mine = await tick(runnerToken, ["--max", "2"]);
    expect(mine).toBe(EXIT.ok);
    expect(payload().dispatched.map((one: { id: string }) => one.id)).toEqual(["t-private"]);
  });

  test("one task goes queued → branch → commit, unattended", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-1", approverToken);

    const code = await tick(runnerToken);

    if (payload().ok !== true) console.error("TICK SAID:", JSON.stringify(payload(), null, 2));
    expect(payload()).toMatchObject({
      ok: true,
      command: "tick",
      considered: 1,
      dispatched: [{ id: "t-1", outcome: "built", committed: true, branch: "toolroll/t-1" }],
    });
    expect(code).toBe(EXIT.ok);
    expect(agentRan).toHaveLength(1);

    // The commit is real, on the task's branch, containing the agent's work…
    const shown = await git(["show", "--stat", "--oneline", "toolroll/t-1"]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("guard.ts");
    // …and main never moved.
    const main = await git(["log", "--oneline", "main"]);
    expect(main.stdout.trim().split("\n")).toHaveLength(1);

    // The ledger agrees: done, and the lease is not still held.
    await run(["task", "show", "t-1", "--json"]);
    expect(payload().task.state).toBe("done");

    // And the attempt survived as a record, not just as an exit code.
    expect(payload().runs).toHaveLength(1);
    expect(payload().runs[0]).toMatchObject({
      outcome: "built",
      committed: true,
      branch: "toolroll/t-1",
      runner: "builder-1",
    });
    expect(payload().runs[0].finishedAt).not.toBeNull();
  });

  test("a missing verification executable replays approved setup once, verifies, and never duplicates the build", async () => {
    const { runnerToken, approverToken } = await credentials();
    // An explicit reviewer turns review on by default; this case is about setup replay, so review is off.
    await run(["review", "off", "--repo", repo, "--as", "alex", "--token", approverToken]);
    const criterion = "The task records its new dependency declaration.";

    // The setup is intentionally state-sensitive. Before the agent changes
    // the declaration it has nothing to hydrate; after the commit, replaying
    // the SAME approved command makes the requested tool available. All
    // counters live under ignored node_modules so the repair cannot become
    // part of the agent's commit or its sealed changed-path proof.
    await mkdir(join(repo, "scripts"), { recursive: true });
    await writeFile(join(repo, ".gitignore"), "node_modules/\n");
    await writeFile(join(repo, "scripts", "setup.mjs"), [
      'import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";',
      'mkdirSync("node_modules", { recursive: true });',
      'const counter = "node_modules/setup-count";',
      'const count = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;',
      'writeFileSync(counter, String(count + 1));',
      // The check's own program appears only once the dependency is declared (review 2 #5: only a program the plane
      // itself finds missing before the check starts is a launch failure the setup may repair).
      'if (existsSync("dependency.request")) { mkdirSync("node_modules/.bin", { recursive: true }); writeFileSync("node_modules/.bin/check-tool", "#!/bin/sh\\nexec node scripts/verify.mjs\\n", { mode: 0o755 }); }',
      "",
    ].join("\n"));
    await writeFile(join(repo, "scripts", "verify.mjs"), [
      'import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";',
      'mkdirSync("node_modules", { recursive: true });',
      'const counter = "node_modules/verify-count";',
      'const count = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;',
      'writeFileSync(counter, String(count + 1));',
      "",
    ].join("\n"));
    await git(["add", ".gitignore", "scripts/setup.mjs", "scripts/verify.mjs"]);
    await git(["commit", "-qm", "add dependency repair fixture"]);

    await run([
      "setup", "set", "--repo", repo, "--command", "node scripts/setup.mjs",
      "--yes", "--as", "alex", "--token", approverToken, "--json",
    ]);
    const setupDigest = payload().digest as string;
    await run([
      "verify", "set", "--repo", repo, "--command", "node_modules/.bin/check-tool",
      "--self-heal", "--setup-digest", setupDigest,
      "--yes", "--as", "alex", "--token", approverToken, "--json",
    ]);
    await run(["task", "add", "declare the required tool", "--id", "t-heal", "--repo", repo]);
    await run([
      "task", "scope", "t-heal", "--goal", "record the dependency declaration",
      "--acceptance", `${criterion}|changed-path`,
    ]);
    await run(["task", "approve", "t-heal", "--json"]);
    const digest = payload().scope.digest as string;
    await run([
      "task", "approve", "t-heal", "--yes", "--digest", digest, ...termsArgs(db, "t-heal"),
      "--as", "alex", "--token", approverToken,
    ]);

    const healingAgent: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      agentRan.push(cwd);
      await writeFile(join(cwd, "dependency.request"), "tool-ready\n");
      await concludeDone(cwd, args, "completed", "Recorded the dependency declaration.");
      await proveChangedPath(cwd, args, criterion, "dependency.request");
      return { ...OK, stdout: JSON.stringify({ result: "Recorded the dependency declaration." }) };
    };

    const healingExit = await tick(runnerToken, [], healingAgent);
    expect(healingExit, JSON.stringify(payload())).toBe(EXIT.ok);
    expect(payload().dispatched).toMatchObject([{ id: "t-heal", outcome: "built", committed: true }]);
    expect(agentRan).toHaveLength(1);

    const worktree = agentRan[0] as string;
    expect(readFileSync(join(worktree, "node_modules", "setup-count"), "utf8")).toBe("2");
    // The first attempt never started (its program was missing); only the retry ran the check.
    expect(readFileSync(join(worktree, "node_modules", "verify-count"), "utf8")).toBe("1");

    await run(["task", "show", "t-heal", "--json"]);
    expect(payload().task.state).toBe("done");
    // This computer's own check verified it. The proof the agent wrote itself isn't kept, and the goal waits to be judged.
    expect(payload().proofVerdict).toBe("short");
    expect(payload().runs).toHaveLength(1);
    const healed = allowWhereUnfenced(openStore(db));
    try {
      const run = healed.runsFor(healed.refFor("built-in", "t-heal").id)[0]!;
      expect(healed.proofVerdictFor(run.id)).toMatchObject({ machineVerdict: "verified", reasons: [GOAL_ASSESSMENT_PENDING], matrix: [{ id: "c1", assessment: { evidenceState: "pass" }, answered: [{ kind: "changed-path", ref: "dependency.request" }] }] });
      expect(healed.artifactsFor(run.id).some(one => one.kind === "proof")).toBe(false);
    } finally { healed.close(); }

    // The accepted result is terminal. A later scheduler pass is empty and
    // cannot replay either the agent or the dependency repair.
    expect(await tick(runnerToken, [], healingAgent)).toBe(EXIT.refused);
    expect(payload()).toMatchObject({ ok: false, reason: "empty" });
    expect(agentRan).toHaveLength(1);
    expect(readFileSync(join(worktree, "node_modules", "setup-count"), "utf8")).toBe("2");
    expect(readFileSync(join(worktree, "node_modules", "verify-count"), "utf8")).toBe("1");
  });

  test("a stop fence admits nothing — ready work stays queued, no agent spawns (audit IV-1)", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-stop", approverToken);

    lines = [];
    const code = await runOperate(
      "tick",
      ["--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      line => lines.push(line),
      { databaseFile: db, now: T0, agentRunner: agent, shouldStop: () => true },
    );

    // Nothing admitted, nothing spent, nothing dispatched — the pass is a
    // correct "no", and the task waits for the successor.
    expect(payload().dispatched).toEqual([]);
    expect(agentRan).toHaveLength(0);
    expect(code).toBe(EXIT.refused);
    await run(["task", "show", "t-stop", "--json"]);
    expect(payload().task.state).toBe("queued");
  });

  test("an empty queue is exit 3, not an error", async () => {
    const { runnerToken } = await credentials();

    const code = await tick(runnerToken);

    expect(code).toBe(EXIT.refused);
    expect(payload()).toMatchObject({ ok: false, reason: "empty" });
  });

  test("a built task under a publication grant leaves as a pushed branch and a PR", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-1", approverToken);

    // Terms first: without --yes nothing is granted, and status says so.
    // Unconfirmed answers like every other grant preview — ok:false,
    // reason "unconfirmed", exit 3 (round-4 preview normalization; this
    // one alone used to say ok:true).
    const preview = await run(["publish", "grant", "--github", "alex/thing", "--repo", repo, "--json"]);
    expect(preview).toBe(EXIT.refused);
    expect(payload()).toMatchObject({ ok: false, reason: "unconfirmed", granted: false });
    await run(["publish", "status", "--repo", repo, "--json"]);
    expect(payload().grant).toBeNull();

    await run([
      "publish", "grant", "--github", "alex/thing", "--repo", repo,
      "--yes", "--as", "alex", "--token", approverToken, "--json",
    ]);
    expect(payload().granted).toBe(true);

    await tick(runnerToken);
    expect(payload().dispatched[0]).toMatchObject({ id: "t-1", outcome: "built" });

    // The intent was written with the completion — the exact accepted SHA.
    await run(["publish", "status", "--repo", repo, "--json"]);
    expect(payload().pending).toHaveLength(1);
    const head = await git(["rev-parse", "toolroll/t-1"]);
    expect(payload().pending[0]).toMatchObject({
      state: "intended",
      head: "toolroll/t-1",
      headSha: head.stdout.trim(),
      githubRepo: "alex/thing",
    });

    // The pass, against a scripted git and gh: push the SHA, open the PR.
    const calls: { file: string; args: string[] }[] = [];
    const publishExec = async (file: string, args: readonly string[]) => {
      calls.push({ file, args: [...args] });
      if (file === "gh" && args[1] === "list") return { ...OK, stdout: "[]" };
      if (file === "gh" && args[1] === "create") {
        return { ...OK, stdout: "https://github.com/alex/thing/pull/12\n" };
      }
      return { ...OK };
    };
    lines = [];
    const code = await runOperate("publish", ["--repo", repo, "--json"], line => lines.push(line), {
      databaseFile: db,
      publishExec,
    });

    expect(code).toBe(EXIT.ok);
    expect(payload().report).toMatchObject({ pushed: 1, opened: 1 });
    expect(calls[0]).toMatchObject({
      file: "git",
      args: ["push", "origin", `${head.stdout.trim()}:refs/heads/toolroll/t-1`],
    });
    await run(["publish", "status", "--repo", repo, "--json"]);
    expect(payload().pending).toHaveLength(0);
  });

  test("a ready task nobody approved is reported, not built", async () => {
    const { runnerToken } = await credentials();
    await run(["task", "add", "the work", "--id", "t-1"]);

    const code = await tick(runnerToken);

    expect(code).toBe(EXIT.refused);
    expect(payload()).toMatchObject({
      ok: false,
      reason: "nothing-dispatched",
      dispatched: [{ id: "t-1", outcome: "skipped", reason: "unapproved" }],
    });
    expect(agentRan).toHaveLength(0);
  });

  test("an agent that came up and then exited non-zero stops after that one failure (the owner's rule), its words kept and never sent out", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-1", approverToken);

    const code = await tick(runnerToken, [], brokenAgent);

    expect(code).toBe(EXIT.failed);
    expect(payload()).toMatchObject({ ok: false, reason: "build-failed", dispatched: [{ id: "t-1", outcome: "failed", reason: "agent-error — stalled" }] });
    await run(["task", "show", "t-1", "--json"]);
    expect(payload().task.state).toBe("failed");
    expect(payload().runs[0]).toMatchObject({ outcome: "failed", reason: "agent-error" });
    const store = openStore(db);
    try {
      const failed = store.lastBuilderRun(store.lookupRef("t-1")!.id)!;
      expect(agentSaidOf(store, failed.id)).toEqual(["the model refused"]);
      // Everything sent outside Toolroll (chat, push, email, webhooks: the notification rows) is Toolroll's own words.
      const sent = store.handle.prepare("SELECT subject, body FROM notification").all().map(row => `${String(row["subject"])}\n${String(row["body"])}`).join("\n");
      expect(sent).toContain("The agent stopped with an error.");
      expect(sent).not.toContain("the model refused");
    } finally { store.close(); }
  });

  test("redaction that leaves nothing to say doesn't change the class: still the agent's own error", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-quiet", approverToken);
    const keyOnly: Runner = async () => ({ ...OK, code: 1, stdout: JSON.stringify({ type: "system", subtype: "init" }), stderr: `/Users/me/secret\nsk-ant-api03-${"A".repeat(80)}\n` });
    await tick(runnerToken, [], keyOnly);
    expect(payload()).toMatchObject({ dispatched: [{ id: "t-quiet", outcome: "failed", reason: "agent-error — stalled" }] });
  });

  test("stranger round 2: a harness that never came up stays retryable whatever it printed, and its words are kept for Steps, never sent out", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-said", approverToken);
    // The stand-in the stranger test used: no init line, its own words on stderr (after a sandbox note naming a path).
    const refusing: Runner = async () => ({ ...OK, code: 1, stdout: "", stderr: `${repo}/logs/claude.log: Operation not permitted\nclaude stand-in: refusing to run a model\n` });
    expect(await tick(runnerToken, [], refusing)).toBe(EXIT.failed);
    // No init seen: never proof of the agent's own error. Retried as before.
    expect(payload()).toMatchObject({ dispatched: [{ id: "t-said", outcome: "failed", reason: "retryable-infra — retry 1/3" }] });
    const store = openStore(db);
    try {
      const failed = store.handle.prepare("SELECT id, reason, handoff FROM run WHERE outcome = 'failed' ORDER BY id DESC LIMIT 1").get()!;
      expect(failed["reason"]).toBe("retryable-infra");
      // Kept short and safe: the path said as [path], never the folder.
      expect(agentSaidOf(store, Number(failed["id"]))).toEqual(["[path]: Operation not permitted", "claude stand-in: refusing to run a model"]);
      expect(RUN_REASON_WORDS["retryable-infra"]).toBe("a temporary problem on the machine stopped it");
      expect(store.getTask("t-said")?.state).toBe("queued");
      // Nothing the stand-in printed is in what is sent outside Toolroll.
      const sent = store.handle.prepare("SELECT subject, body FROM notification").all().map(row => `${String(row["subject"])}\n${String(row["body"])}`).join("\n");
      expect(sent).not.toMatch(/refusing to run a model|Operation not permitted/);
    } finally { store.close(); }
    // Retried on its own once the backoff lapses.
    agentRan = [];
    await run(tickArgs(runnerToken), agent, new Date(T0.getTime() + 60 * 60_000));
    expect(agentRan).toHaveLength(1);
  });

  test("the agent's own error after it came up stops, and a person's Retry runs it again", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-stop", approverToken);
    await tick(runnerToken, [], brokenAgent);
    const store = openStore(db);
    try {
      expect(store.getTask("t-stop")?.state).toBe("failed");
      expect(store.handle.prepare("SELECT reason FROM hold WHERE task_ref = ?").all(store.lookupRef("t-stop")!.id).map(one => String(one["reason"])))
        .toEqual(["agent-error — the agent stopped with an error; it isn't retried on its own"]);
    } finally { store.close(); }
    // Nothing runs it again on its own, even after any backoff would have lapsed.
    agentRan = [];
    await run(tickArgs(runnerToken), agent, new Date(T0.getTime() + 60 * 60_000));
    expect(agentRan).toEqual([]);
    expect(await run(["task", "requeue", "t-stop", "--as", "alex", "--token", approverToken, "--json"])).toBe(EXIT.ok);
    await run(tickArgs(runnerToken), agent, new Date(T0.getTime() + 61 * 60_000));
    expect(agentRan).toHaveLength(1);
  });

  test("a harness that never comes up and says nothing stays the machine's problem, with nothing kept", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-silent", approverToken);
    const silent: Runner = async () => ({ ...OK, code: 1, stdout: "", stderr: "" });
    expect(await tick(runnerToken, [], silent)).toBe(EXIT.failed);
    expect(payload()).toMatchObject({ dispatched: [{ id: "t-silent", outcome: "failed", reason: "retryable-infra — retry 1/3" }] });
    const store = openStore(db);
    try {
      const failed = store.handle.prepare("SELECT id FROM run WHERE outcome = 'failed' ORDER BY id DESC LIMIT 1").get()!;
      expect(agentSaidOf(store, Number(failed["id"]))).toBeNull();
    } finally { store.close(); }
  });

  // An agent whose sign-in expired: the harness comes up, then the turn fails
  // to authenticate — the 2026-09-29 incident's exact words.
  const signedOutAgent: Runner = async (_file, _args, options) => {
    agentRan.push(options?.cwd ?? "");
    return { ...OK, code: 1, stdout: [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Failed to authenticate: OAuth session expired and could not be refreshed" }),
    ].join("\n") };
  };

  test("an expired sign-in takes no strike and no retry, requeues the task, pauses Claude only, and resumes when a person says so", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-1", approverToken);
    await queueApproved("t-2", approverToken);

    await tick(runnerToken, [], signedOutAgent);
    // One attempt, no strike: the second task is not even tried on a sign-in that is gone.
    expect(agentRan).toHaveLength(1);
    expect(payload().dispatched).toEqual(expect.arrayContaining([
      expect.objectContaining({ outcome: "failed", reason: "auth-expired — requeued, sign-in needed" }),
      expect.objectContaining({ outcome: "skipped", reason: "signed-out", detail: expect.stringContaining("Claude needs you to sign in again") }),
    ]));
    const failedId = (payload().dispatched as { id: string; outcome: string }[]).find(one => one.outcome === "failed")!.id;
    await run(["task", "show", failedId, "--json"]);
    expect(payload().task.state).toBe("queued");
    expect(payload().hold).toBeNull();
    expect(payload().runs[0]).toMatchObject({ outcome: "failed", reason: "auth-expired" });
    expect(payload().dispatch).toMatchObject({ code: "signed-out", summary: "Claude needs you to sign in again" });
    await run(["task", "show", failedId]);
    expect(lines.join("\n")).toContain("dispatch: Claude needs you to sign in again.");
    expect(lines.join("\n")).not.toContain("claude auth login");
    const store = allowWhereUnfenced(openStore(db));
    try {
      expect(store.lookupRef(failedId)?.strikes).toBe(0);
      // The console's task list says the same, not "Ready to run" (the attempted task's scripted
      // runner leaves no process record here, so only the untried one is asserted).
      const untried = failedId === "t-1" ? "t-2" : "t-1";
      // The shared headline (task-status.ts): a sign-in is Needs you; the sentence names it.
      const row = workIndexPage(store, T0, { principal: "operator", repos: null, includeUnplaced: true }).items.find(one => one.activeTaskId === untried)?.status;
      expect(row?.label).toBe("Needs you");
      expect(row?.detail).toContain("Claude needs you to sign in again");
    } finally { store.close(); }

    // status and ready say it plainly, first.
    await run(["status"]);
    expect(lines.join("\n").split("\n")[0]).toBe("Claude needs you to sign in again.");
    expect(lines.join("\n")).toContain("t-1 (Claude needs you to sign in again)");
    await run(["ready"]);
    expect(lines.join("\n").split("\n")[0]).toBe("Claude needs you to sign in again.");
    await run(["ready", "--json"]);
    expect(payload().signIn).toMatchObject([{ provider: "claude" }]);
    expect((payload().tasks as { id: string }[]).map(one => one.id).sort()).toEqual(["t-1", "t-2"]);

    // Another pass spends nothing: no retry while the sign-in is gone.
    await tick(runnerToken);
    expect(agentRan).toHaveLength(1);
    expect(payload().dispatched.every((one: { reason?: string }) => one.reason === "signed-out")).toBe(true);

    // A person resumes it: both tasks build, and one short message says so.
    await run(["providers", "resume", "claude", "--json"]);
    expect(payload()).toMatchObject({ ok: true, provider: "claude", resumed: 1 });
    const built: string[] = [];
    for (let pass = 0; pass < 2; pass++) {
      await tick(runnerToken);
      built.push(...(payload().dispatched as { id: string; outcome: string }[]).filter(one => one.outcome === "built").map(one => one.id));
    }
    expect(built.sort()).toEqual(["t-1", "t-2"]);
    const after = allowWhereUnfenced(openStore(db));
    try {
      expect(after.handle.prepare("SELECT subject FROM notification WHERE kind IN ('auth-expired', 'auth-restored') ORDER BY id").all().map(one => one["subject"]))
        .toEqual(["Claude needs you to sign in again.", "Claude is signed in again, 1 task resumed"]);
    } finally { after.close(); }
  });

  test("a workflow task waits for the budget another run holds without a claim or a strike, then builds", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-1", approverToken);
    await queueApproved("t-2", approverToken);
    const other = registerRunner(db, "builder-2", repo);
    const store = allowWhereUnfenced(openStore(db));
    let held: number;
    try {
      const { provider: agentName, model } = store.phaseConfig("installation", "build")!;
      const job = { kind: "task" as const, agent: agentName, model: model!, prompt: "Add a guard." };
      const draft = { preset: "bug-fix" as const, caps: { steps: 8, parallel: 2, items: 4, rounds: 2, runs: 8, spendMicrousd: 4000000, minutes: 45 },
        steps: [{ id: "check", title: "Check", kind: "parallel" as const, jobs: [job, job] }] };
      const { card } = startDynamic(store, repo, "Guards", "alex", prepareDynamic(store, repo, "Guards", { goal: "Add guards", draft }, "alex"), T0);
      store.claimFlowStep({ card, entry: 1, stage: "check", kind: "draft", script: null, scriptVersion: null }, T0);
      store.finishFlowStep(card, 1, { state: "waiting", result: "Waiting", decisionJson: JSON.stringify({ tasks: ["t-1", "t-2"] }) }, T0);
      for (const id of ["t-1", "t-2"]) {
        store.handle.prepare("UPDATE task_ref SET filed_via='flow:1:1' WHERE external_id=?").run(id);
        store.handle.prepare("INSERT INTO flow_step_task(card,entry,task_id) VALUES (?,1,?)").run(card, id);
      }
      const ref = store.lookupRef("t-2")!.id;
      const claimed = acquireIfReady(store, ref, "builder-2", { now: T0, token: other, newLeaseId: () => "lease-2" });
      const authority = store.routeAuthorityFor(ref, "builder");
      if (!claimed.ok || !authority?.ok) throw Error("fixture");
      held = store.startRun({ taskRef: ref, leaseId: "lease-2", runner: "builder-2", branch: "so/t-2", worktree: join(pool, "t-2"), route: authority.stamp, now: T0 });
      store.stampProviderStart(held, T0);
    } finally { store.close(); }
    for (let pass = 0; pass < 4; pass++) await tick(runnerToken);
    expect(payload().dispatched).toMatchObject([{ id: "t-1", outcome: "skipped", reason: "workflow-budget", detail: "Other runs have reserved the remaining budget." }]);
    expect(agentRan).toEqual([]);
    const after = allowWhereUnfenced(openStore(db));
    try {
      expect(after.lookupRef("t-1")?.strikes).toBe(0);
      expect(after.runsFor(after.lookupRef("t-1")!.id)).toEqual([]);
      after.recordUsage(held, { costUsd: 1 });
      after.finishRun(held, { outcome: "built", now: T0 });
    } finally { after.close(); }
    await tick(runnerToken);
    expect(payload().dispatched).toMatchObject([{ id: "t-1", outcome: "built" }]);
  });

  test("a sign-in pause on one provider never holds another provider's work", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-1", approverToken);
    const store = allowWhereUnfenced(openStore(db));
    try {
      store.createTask({ id: "elsewhere", title: "a codex task" }, T0);
      const ref = store.refFor("built-in", "elsewhere").id;
      pauseForAuth(store, { provider: "codex", authMode: "subscription", runId: 0, taskRef: ref, now: T0 });
      expect(authPauseOf(store, "codex")).not.toBeNull();
    } finally { store.close(); }
    await tick(runnerToken);
    expect(payload().dispatched).toMatchObject([{ id: "t-1", outcome: "built" }]);
  });

  test("an ordinary task on Claude's API key builds while the builder sees Claude Code's subscription login signed out", async () => {
    // This test's own HOME (test/setup-state.ts): Claude Code spends on an API key here.
    expect(setAuthMode("claude", "api-key")).toEqual({ ok: true });
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test-not-real");
    try {
      const { runnerToken, approverToken } = await credentials();
      await queueApproved("t-key", approverToken);
      const store = allowWhereUnfenced(openStore(db));
      try {
        store.recordProviderReadiness("builder-1", [{ provider: "claude", state: "unavailable", reason: "`claude auth status` says not logged in", probe: "login" }], T0);
      } finally { store.close(); }
      await tick(runnerToken);
      expect(payload().dispatched, lines.join("\n")).toMatchObject([{ id: "t-key", outcome: "built" }]);
    } finally {
      setAuthMode("claude", "subscription");
      vi.unstubAllEnvs();
    }
  });

  test.each(["main", "terms"])("only the exact release check claims without Claude (%s)", async kind => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("ordinary", approverToken);
    const store = openStore(db);
    try {
      const ordinary = store.getScope("ordinary")!;
      const owner = ordinary.approvedBy!;
      const candidate = (await git(["rev-parse", "HEAD"])).stdout.trim();
      store.setVerifyCommand({ repo, command: "node --version", timeoutMs: 60_000, approvedBy: owner }, T0);
      const input = { repo, candidate, version: "1.0.0", branch: "release-1.0.0", pr: 5 };
      if (kind !== "main") letApprovalsCarry(store, input.repo);
      const seal = kind === "main" ? releaseCheckPurposeFor(store, { ...input, main: { check: "deploy" } }) : releaseTermsFor(store, { ...input, now: T0 });
      if (!seal.ok) throw new Error(seal.why);
      const taskId = "release-check";
      store.createTask({ id: taskId, title: "Verify release" }, T0);
      const ref = store.refFor("built-in", taskId).id;
      store.placeTask(ref, repo, {}, T0);
      const scope = propose(store, { taskId, goal: "Verify release", candidate, now: T0,
        acceptance: [{ id: "c1", statement: "The release check passes", how: null, evidence: ["check"] }],
        ...("purpose" in seal ? { releaseCheck: seal.purpose } : { releaseTerms: seal.terms }) });
      expect(approveReleaseWithPasskey(store, taskId, owner, T0, scope.digest)).toMatchObject({ ok: true });
      const runner = "builder-1";
      store.recordProviderReadiness(runner, [{ provider: "claude", state: "unavailable", reason: "not logged in", probe: "login" }], T0);
      const readiness = store.readinessLookupFor(repo, runner, T0);
      expect(describeScope(ordinary, readiness).join("\n")).toContain("reported unavailable");
      expect(describeScope(scope, readiness).join("\n")).not.toContain("reported unavailable");
      const claim = (id: number) => acquireIfReady(store, id, runner, { token: runnerToken, provider: "claude", model: "sonnet", now: T0 });
      const other = store.refFor("built-in", "ordinary").id;
      expect(claim(other)).toMatchObject({ ok: false, reason: "provider-unavailable", message: expect.stringContaining("not logged in") });
      const taken = claim(ref);
      if (!taken.ok) throw new Error(taken.reason);
      expect(release(store, taken.claim.leaseId, T0).ok).toBe(true);
      if (kind === "terms") {
        store.stampQuota({ runner, provider: "claude", scope: "sonnet", reason: "usage limit reached" }, T0);
        expect(claim(other)).toMatchObject({ ok: false, reason: "quota" });
        pauseForAuth(store, { provider: "claude", authMode: "subscription", runId: 0, taskRef: other, now: T0 });
        expect(diagnoseTaskDispatch(store, taskId, T0)?.code).toBe("ready");
      }
      await tick(runnerToken);
      expect(payload().dispatched).toContainEqual(expect.objectContaining({ id: "ordinary", reason: kind === "main" ? "provider-unavailable" : "provider-quota", detail: expect.stringMatching(kind === "main" ? /not logged in/ : /quota/) }));
      expect(store.runsFor(ref).map(run => run.role), lines.join("\n")).toEqual(["builder"]);
      expect(claim(other)).toMatchObject({ ok: false, reason: kind === "main" ? "provider-unavailable" : "quota" });
      expect(agentRan).toEqual([]);
    } finally { store.close(); }
  });

  test.skipIf(!macosFenceAvailable() && !linuxFenceAvailable()).each([
    ["passkey on the approved commit", "passkey", false],
    ["passkey on a build's own commit of the approved files", "passkey", true],
    ["paired device on the approved commit", "paired-device", false],
  ] as const)("the deploy check of a release approved by %s starts outside the agent guard", async (_name, method, behind) => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("ordinary", approverToken);
    const store = allowWhereUnfenced(openStore(db));
    try {
      const owner = store.getScope("ordinary")!.approvedBy!;
      store.handle.prepare("DELETE FROM task_scope WHERE task_id = 'ordinary'").run();
      const older = (await git(["rev-parse", "HEAD"])).stdout.trim();
      await writeFile(join(repo, "released.txt"), "released\n");
      await git(["add", "released.txt"]);
      await git(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "released"]);
      const candidate = (await git(["rev-parse", "HEAD"])).stdout.trim();
      store.setProjectCheckAccess(repo, "unsandboxed", owner, T0, { may: "widen" });
      store.setVerifyCommand({ repo, command: `cat '${db}' > /dev/null 2>&1 && echo database-read || echo database-refused`, timeoutMs: 60_000, approvedBy: owner }, T0);
      const seal = releaseCheckPurposeFor(store, { repo, candidate, version: "1.0.0", branch: "release-1.0.0", pr: 5, main: { check: "deploy" } });
      if (!seal.ok) throw new Error(seal.why);
      store.createTask({ id: "release-check", title: "Verify release" }, T0);
      const ref = store.refFor("built-in", "release-check").id;
      store.placeTask(ref, repo, {}, T0);
      expect(setTaskCheckLevel(store, "release-check", "full", owner, T0)).toEqual({ ok: true });
      const scope = propose(store, { taskId: "release-check", goal: "Verify release", candidate, releaseCheck: seal.purpose, now: T0,
        acceptance: [{ id: "c1", statement: "The release check passes", how: null, evidence: ["check"] }] });
      const approved = method === "paired-device"
        ? approveReleaseWithPairedDevice(store, "release-check", owner, T0, scope.digest)
        : approveReleaseWithPasskey(store, "release-check", owner, T0, scope.digest);
      expect(approved).toMatchObject({ ok: true });
      // This computer's main hasn't caught up with the release yet.
      if (behind) await git(["reset", "-q", "--hard", older]);
      await tick(runnerToken);
      const ran = store.runsFor(ref)[0]!;
      expect(ran.headRevision === candidate, lines.join("\n")).toBe(!behind);
      const notes = store.notesForRun(ran.id).map(one => one.note).join("\n");
      const log = store.artifactsFor(ran.id).find(one => one.kind === "check-log");
      expect(log, lines.join("\n")).toBeDefined();
      const read = readVerifiedArtifact(join(dirname(db), "evidence"), log!);
      expect(read.ok ? read.content.toString("utf8") : read.problem).toMatch(/^database-read$/m);
      expect(notes).toContain(
        method === "paired-device"
          ? "This check runs outside the agent guard: a person approved this release from their paired iPhone (login-only passkey)."
          : "This check runs outside the agent guard: a person approved this release with their passkey.",
      );
    } finally { store.close(); }
  });

  test("a sign-in trial whose task is skipped before its claim is given back, so the next pass still has it", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-1", approverToken);
    const trialTime = () => {
      const read = allowWhereUnfenced(openStore(db));
      try { return read.handle.prepare("SELECT last_trial_at FROM provider_auth_pause WHERE provider = 'claude'").get()?.["last_trial_at"]; } finally { read.close(); }
    };
    const store = allowWhereUnfenced(openStore(db));
    try {
      pauseForAuth(store, { provider: "claude", authMode: "subscription", runId: 0, taskRef: store.refFor("built-in", "t-1").id, now: T0 });
      store.recordProviderReadiness("builder-1", [{ provider: "claude", state: "unavailable", reason: "`claude` is not installed on this runner's PATH", probe: "version" }], T0);
    } finally { store.close(); }
    // The trial is due and the task passes the sign-in gate, but it is skipped before it claims.
    const due = new Date(T0.getTime() + AUTH_TRIAL_MS);
    await run(tickArgs(runnerToken), agent, due);
    expect(payload().dispatched).toMatchObject([{ id: "t-1", outcome: "skipped", reason: "provider-unavailable" }]);
    expect(trialTime()).toBeNull();
    // Seconds later the provider is back: the trial runs now, not ten minutes on.
    const back = allowWhereUnfenced(openStore(db));
    try {
      back.recordProviderReadiness("builder-1", [{ provider: "claude", state: "unknown", reason: "installed; no non-spending login check exists", probe: "version" }], due);
    } finally { back.close(); }
    await run(tickArgs(runnerToken), agent, new Date(due.getTime() + 5_000));
    expect(payload().dispatched).toMatchObject([{ id: "t-1", outcome: "built" }]);
  });

  test("a failed setup returns the sign-in trial to another task, even across passes", async () => {
    const { runnerToken, approverToken } = await credentials();
    const store = allowWhereUnfenced(openStore(db));
    try {
      store.setWorktreeSetup({ repo, command: "npm ci", timeoutMs: 60_000, approvedBy: "alex" }, T0);
      await queueApproved("fern", approverToken);
      const fern = store.refFor("built-in", "fern").id;
      const pause = pauseForAuth(store, { provider: "claude", authMode: "subscription", runId: 0, taskRef: fern, now: T0 }).pause;
      const trial = () => store.handle.prepare("SELECT last_trial_at FROM provider_auth_pause WHERE id=?").get(pause.id)?.["last_trial_at"];
      const due = new Date(T0.getTime() + AUTH_TRIAL_MS);
      const setup: Runner = async (_file, _args, options) => {
        expect(options?.beforeSpawn?.()).toBe(true);
        options?.onSpawn?.(fakePid());
        return { ...OK, code: 1, stderr: [
          'npm warn Unknown env config "devdir"', "npm error code E404",
          "npm error Package missing at https://bot:private@registry.invalid/fern?token=hidden " + "x".repeat(300),
          "npm notice New version available", "",
        ].join("\r\n") };
      };
      await run(tickArgs(runnerToken), agent, due, setup);
      const failed = store.runsFor(fern)[0];
      expect(failed).toMatchObject({ outcome: "failed", providerStartedAt: null });
      expect(agentRan).toEqual([]);
      expect(authPauseOf(store, "claude")).toEqual(pause);
      expect(trial()).toBeNull();
      const detail = failed?.handoff;
      expect(detail).toContain("npm error Package missing");
      expect(detail).toContain("[redacted]");
      expect(detail).not.toMatch(/devdir|notice|bot:private|hidden|x{201}/);

      // After the normal setup backoff this task is ready again. It still cannot monopolize the trial.
      const next = new Date(due.getTime() + 150_000);
      await run(tickArgs(runnerToken), agent, next, async () => OK);
      expect(agentRan).toEqual([]);
      await queueApproved("maple", approverToken);
      await run(tickArgs(runnerToken), agent, next, async () => OK);
      expect(payload().dispatched).toContainEqual(expect.objectContaining({ id: "maple", outcome: "built" }));
      expect(agentRan).toHaveLength(1);
      expect(authPauseOf(store, "claude")).toBeNull();
    } finally { store.close(); }
  });

  test("every task the sign-in gate skips says so in the work index, planners and configured providers included", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-built", approverToken);
    // A planner: no approved terms name its provider; configuration does.
    await run(["task", "add", "plan it first", "--id", "t-plan", "--repo", repo]);
    const store = allowWhereUnfenced(openStore(db));
    try {
      store.requestPlan(store.refFor("built-in", "t-plan").id, T0);
      pauseForAuth(store, { provider: "claude", authMode: "subscription", runId: 0, taskRef: store.refFor("built-in", "t-built").id, now: T0 });
    } finally { store.close(); }

    await tick(runnerToken);
    const skipped = (payload().dispatched as { id: string; reason?: string }[]).filter(one => one.reason === "signed-out").map(one => one.id);
    expect(skipped.sort()).toEqual(["t-built", "t-plan"]);
    expect(agentRan).toEqual([]);
    const after = allowWhereUnfenced(openStore(db));
    try {
      const items = workIndexPage(after, T0, { principal: "operator", repos: null, includeUnplaced: true }).items;
      const words = "Claude needs you to sign in again.";
      const held = items.filter(one => skipped.includes(one.activeTaskId ?? ""));
      // One sign-in holds both: one row asks for it and names every task it holds, the other waits with the same reason.
      expect(held.map(one => one.status.label).sort()).toEqual(["Needs you", "Waiting"]);
      for (const one of held) {
        expect(one.status.detail).toContain(words);
        expect(one.status.detail).not.toContain("claude auth login");
      }
      const asks = held.find(one => one.status.label === "Needs you")!;
      expect(asks.blocker?.count).toBe(2);
      expect([...asks.blocker!.tasks].sort()).toEqual(["t-built", "t-plan"]);
    } finally { after.close(); }
    await run(["task", "show", "t-plan", "--json"]);
    expect(payload().dispatch).toMatchObject({ code: "signed-out", summary: "Claude needs you to sign in again" });

    // Resumed: the gate's note no longer holds anything.
    await run(["providers", "resume", "claude", "--json"]);
    const resumed = allowWhereUnfenced(openStore(db));
    try {
      const items = workIndexPage(resumed, T0, { principal: "operator", repos: null, includeUnplaced: true }).items;
      // Waiting for a worker to draft its plan: a wait, worded as what it waits for.
      expect(items.find(one => one.activeTaskId === "t-plan")?.status).toMatchObject({ label: "Waiting", detail: "Waiting to plan." });
    } finally { resumed.close(); }
  });

  test("three straight failures stall the task with an incident, not a fourth attempt", async () => {
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-1", approverToken);

    // Each pass fails once; the backoff between them is waited out by
    // advancing the injected clock past the doubling pauses.
    // A harness that never comes up (the machine's kind of failure, which still retries); an agent's own error stops
    // after one (tested above).
    const neverUp: Runner = async () => ({ ...OK, code: 1, stdout: "", stderr: "" });
    await run(tickArgs(runnerToken), neverUp, T0);
    await run(tickArgs(runnerToken), neverUp, new Date(T0.getTime() + 5 * 60_000));
    const third = await run(tickArgs(runnerToken), neverUp, new Date(T0.getTime() + 15 * 60_000));

    expect(third).toBe(EXIT.failed);
    expect(payload().dispatched).toMatchObject([{ id: "t-1", outcome: "failed", reason: "retryable-infra — stalled" }]);

    await run(["task", "show", "t-1", "--json"]);
    expect(payload().task.state).toBe("failed");
    await run(["incident", "list", "--json"]);
    expect(payload().incidents).toMatchObject([{ kind: "attempts-exhausted", taskId: "t-1" }]);

    // A fourth pass finds nothing to try: the stall holds.
    const fourth = await run(tickArgs(runnerToken), neverUp, new Date(T0.getTime() + 60 * 60_000));
    expect(fourth).toBe(EXIT.refused);
  });

  test("a second pass finds nothing left to do", async () => {
    // The fences holding is what makes running this from cron safe: the same
    // command again must converge, not build the same task twice.
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-1", approverToken);
    await tick(runnerToken);

    const code = await tick(runnerToken);

    expect(code).toBe(EXIT.refused);
    expect(payload()).toMatchObject({ ok: false, reason: "empty" });
    expect(agentRan).toHaveLength(1);
  });

  test("a task somebody else holds never enters the pass at all", async () => {
    // The ready set already excludes a live claim, so the other runner's task
    // is not even considered — losing a race this early is indistinguishable
    // from an empty queue, and both are exit 3.
    const { runnerToken, approverToken } = await credentials();
    await queueApproved("t-1", approverToken);
    const otherToken = registerRunner(db, "builder-2", repo);
    await run(["claim", "t-1", "--runner", "builder-2", "--token", otherToken]);

    const code = await tick(runnerToken);

    expect(code).toBe(EXIT.refused);
    expect(payload()).toMatchObject({ ok: false, reason: "empty" });
    expect(agentRan).toHaveLength(0);
  });
});

describe("fill one gap, three tasks start — the M2 sentence, executable", () => {
  let base: string;
  let repo: string;
  let db: string;
  let pool: string;
  let lines: string[] = [];
  let agentRan: string[] = [];

  const agent: Runner = async (_file, args, options) => {
    const cwd = options?.cwd ?? "";
    agentRan.push(cwd);
    await writeFile(join(cwd, "guard.ts"), "export const guarded = true;\n");
    await concludeDone(cwd, args);
    return { ...OK, stdout: AGENT_SAID };
  };

  const git = (args: string[], cwd = repo) => exec("git", args, { cwd });

  const run = (argv: string[]) => {
    const [command = "", ...rest] = argv;
    lines = [];
    return runOperate(command, rest, line => lines.push(line), {
      databaseFile: db,
      now: T0,
      agentRunner: agent,
    });
  };

  const payload = () => JSON.parse(lines.join("\n"));

  beforeEach(async () => {
    base = realpathSync(await mkdtemp(join(tmpdir(), "standing-orders-m2-")));
    repo = join(base, "repo");
    db = join(base, "queue.db");
    pool = join(base, "pool");
    await mkdir(repo, { recursive: true });
    agentRan = [];

    await git(["init", "-q", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    await writeFile(join(repo, "README.md"), "hello\n");
    await git(["add", "."]);
    await git(["commit", "-qm", "first"]);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  test("three blocked tasks dispatch the moment their one gap is supplied", async () => {
    // -- Setup: a runner, an approver, and one capability the machine lacks.
    const runnerToken = registerRunner(db, "builder-1", repo);
    const approverToken = await cliApprover(run, payload);

    // The probe is written once and never edited again: supplying the
    // capability, not redefining it, is what must open the gate.
    await run([
      "cap", "add", "granted", "--kind", "other",
      "--probe", "test -f granted.txt", "--repo", repo,
    ]);

    for (const id of ["t-1", "t-2", "t-3"]) {
      await run(["task", "add", "the work", "--id", id, "--repo", repo]);
      await run(["task", "scope", id, "--goal", "add a guard on the payout path", "--acceptance", "It is fixed and verified.|manual-review"]);
      await run(["task", "approve", id, "--json"]);
      const digest = payload().scope.digest as string;
      await run([
        "task", "approve", id, "--yes",
        "--digest", digest, ...termsArgs(db, id), "--as", "alex", "--token", approverToken,
      ]);
      await run(["task", "require", id, "--cap", "other:granted"]);
    }

    const tick = () =>
      run([
        "tick", "--runner", "builder-1", "--token", runnerToken,
        "--repo", repo, "--pool", pool, "--max", "3", "--json",
      ]);

    // -- Night one: the machine lacks the capability. Nothing runs, nothing
    // is claimed, and every skip names the gap.
    const blocked = await tick();
    expect(blocked).toBe(EXIT.refused);
    expect(payload()).toMatchObject({ ok: false, reason: "nothing-dispatched", considered: 3 });
    expect(payload().dispatched).toEqual([
      { id: "t-1", outcome: "skipped", reason: "capability", detail: "needs other:granted — not verified" },
      { id: "t-2", outcome: "skipped", reason: "capability", detail: "needs other:granted — not verified" },
      { id: "t-3", outcome: "skipped", reason: "capability", detail: "needs other:granted — not verified" },
    ]);
    expect(agentRan).toHaveLength(0);

    // -- The operator fills the gap. The probe is untouched; the world now
    // satisfies it. (In life this is pasting a key; here it is a file.)
    await writeFile(join(repo, "granted.txt"), "supplied\n");

    // -- Night two: tick re-probes at its own checkpoint and all three start.
    const opened = await tick();
    expect(opened).toBe(EXIT.ok);
    const report = payload();
    expect(report.ok).toBe(true);
    expect(report.dispatched).toHaveLength(3);
    for (const entry of report.dispatched) expect(entry.outcome).toBe("built");
    expect(agentRan).toHaveLength(3);

    // Three real branches, three real commits, and main never moved.
    for (const id of ["t-1", "t-2", "t-3"]) {
      const shown = await git(["show", "--stat", "--oneline", `toolroll/${id}`]);
      expect(shown.code).toBe(0);
      expect(shown.stdout).toContain("guard.ts");
    }
    const main = await git(["log", "--oneline", "main"]);
    expect(main.stdout.trim().split("\n")).toHaveLength(1);
  });
});

describe("gaps", () => {
  let base: string;
  let repo: string;
  let db: string;
  let lines: string[] = [];

  const run = (argv: string[]) => {
    const [command = "", ...rest] = argv;
    lines = [];
    return runOperate(command, rest, line => lines.push(line), { databaseFile: db, now: T0 });
  };

  const payload = () => JSON.parse(lines.join("\n"));

  beforeEach(async () => {
    base = realpathSync(await mkdtemp(join(tmpdir(), "standing-orders-gaps-")));
    repo = join(base, "repo");
    db = join(base, "queue.db");
    await mkdir(repo, { recursive: true });
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const approvedTask = async (id: string, approverToken: string, caps: string) => {
    await run(["task", "add", "the work", "--id", id, "--repo", repo]);
    await run(["task", "scope", id, "--goal", "add a guard on the payout path", "--acceptance", "It is fixed and verified.|manual-review"]);
    await run(["task", "approve", id, "--json"]);
    const digest = payload().scope.digest as string;
    await run([
      "task", "approve", id, "--yes",
      "--digest", digest, ...termsArgs(db, id), "--as", "alex", "--token", approverToken,
    ]);
    await run(["task", "require", id, "--cap", caps]);
  };

  test("ranks by what filling would actually free, and counts honestly", async () => {
    const approverToken = await cliApprover(run, payload);
    await run(["cap", "add", "ALPHA", "--repo", repo]);
    await run(["cap", "add", "BETA", "--repo", repo]);

    // Three tasks held by ALPHA alone; one held by ALPHA and BETA together —
    // that one starts only when both fill, so it must not inflate either.
    await approvedTask("t-1", approverToken, "env:ALPHA");
    await approvedTask("t-2", approverToken, "env:ALPHA");
    await approvedTask("t-3", approverToken, "env:ALPHA");
    await approvedTask("t-4", approverToken, "env:ALPHA,env:BETA");

    const code = await run(["gaps", "--repo", repo, "--json"]);

    expect(code).toBe(EXIT.refused);
    const { gaps } = payload();
    expect(gaps[0]).toMatchObject({
      key: "env:ALPHA",
      unblocks: ["t-1", "t-2", "t-3"],
      alsoBlocks: ["t-4"],
    });
    expect(gaps[1]).toMatchObject({ key: "env:BETA", unblocks: [], alsoBlocks: ["t-4"] });
  });

  test("a requirement nobody recorded is a gap the moment a task names it", async () => {
    const approverToken = await cliApprover(run, payload);
    await approvedTask("t-1", approverToken, "mcp:supabase");

    await run(["gaps", "--repo", repo, "--json"]);

    expect(payload().gaps[0]).toMatchObject({
      key: "mcp:supabase",
      state: `unrecorded for ${repo}`,
      unblocks: ["t-1"],
    });
  });

  test("no gaps is exit 0 and says so", async () => {
    const code = await run(["gaps", "--repo", repo, "--json"]);

    expect(code).toBe(EXIT.ok);
    expect(payload().gaps).toEqual([]);
  });
});
