/**
 * Fresh base, end to end against real git: a task whose branch has no commits
 * of its own starts its next attempt from current main; one with commits is
 * never moved, and `task show` says how far behind main it is. Only the agent
 * is a stub.
 */

import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOperate } from "./operate.js";
import { run as exec } from "./exec.js";
import { openStore } from "./store.js";
import type { Runner } from "./builder.js";
import { OK, T0, AGENT_SAID, registerRunner, concludeDone } from "../test/tick-kit.js";
import { termsArgs } from "../test/approval-terms.js";

describe("fresh base, against real git", () => {
  let base: string;
  let repo: string;
  let db: string;
  let pool: string;
  let lines: string[] = [];
  let agentHeads: string[] = [];

  const git = async (args: string[], cwd = repo) => (await exec("git", args, { cwd })).stdout.trim();
  const agent: Runner = async (_file, args, options) => {
    const cwd = options?.cwd ?? "";
    agentHeads.push(await git(["rev-parse", "HEAD"], cwd));
    await writeFile(join(cwd, "guard.ts"), "export const guarded = true;\n");
    await concludeDone(cwd, args);
    return { ...OK, stdout: AGENT_SAID };
  };
  const brokenAgent: Runner = async (_file, _args, options) => {
    agentHeads.push(await git(["rev-parse", "HEAD"], options?.cwd ?? ""));
    // A failure that retries on its own (the harness never came up); an agent's own error after it came up stops instead.
    return { ...OK, code: 1, stdout: "", stderr: "the model refused" };
  };
  const run = (argv: string[], runner: Runner = agent, now: Date = T0, gitRunner?: Runner) => {
    const [command = "", ...rest] = argv;
    lines = [];
    return runOperate(command, rest, line => lines.push(line), {
      databaseFile: db,
      now,
      agentRunner: runner,
      ...(gitRunner === undefined ? {} : { gitRunner }),
    });
  };
  const payload = () => JSON.parse(lines.join("\n"));
  const commitOnMain = async (name: string) => {
    await writeFile(join(repo, name), `${name}\n`);
    await git(["add", name]);
    await git(["commit", "-qm", name]);
    return git(["rev-parse", "main"]);
  };

  beforeEach(async () => {
    base = realpathSync(await mkdtemp(join(tmpdir(), "standing-orders-fresh-tick-")));
    repo = join(base, "repo");
    db = join(base, "queue.db");
    pool = join(base, "pool");
    agentHeads = [];
    await mkdir(repo, { recursive: true });
    await git(["init", "-q", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    await commitOnMain("README.md");
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  let approverToken = "";
  const queueApproved = async (id: string) => {
    const runnerToken = registerRunner(db, "builder-1", repo);
    await run(["approver", "add", "alex", "--json"]);
    approverToken = payload().token as string;
    for (const phase of ["build", "plan", "review"]) {
      await run(["config", "set", phase, "--provider", "claude", "--model", "sonnet", "--as", "alex", "--token", approverToken, "--json"]);
    }
    await run(["task", "add", "the work", "--id", id, "--repo", repo]);
    await run(["task", "scope", id, "--goal", "add a guard on the payout path", "--acceptance", "It is fixed and verified.|manual-review"]);
    await run(["task", "approve", id, "--json"]);
    await run(["task", "approve", id, "--yes", "--digest", payload().scope.digest as string, ...termsArgs(db, id), "--as", "alex", "--token", approverToken]);
    return runnerToken;
  };
  const tick = (runnerToken: string, runner: Runner, now: Date, gitRunner?: Runner) =>
    run(["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"], runner, now, gitRunner);

  test("c1: a task with no commits of its own starts its next attempt from current main", async () => {
    const runnerToken = await queueApproved("t-1");
    const old = await git(["rev-parse", "main"]);
    await tick(runnerToken, brokenAgent, T0);
    expect(payload().dispatched).toMatchObject([{ id: "t-1", outcome: "failed" }]);

    // Main moves while the task waits for its retry.
    await commitOnMain("release-0.9.61.md");
    const main = await commitOnMain("release-notes.md");

    await tick(runnerToken, agent, new Date(T0.getTime() + 5 * 60_000));
    expect(payload().dispatched).toMatchObject([{ id: "t-1", outcome: "built", committed: true }]);
    expect(agentHeads).toEqual([old, main]);
    // The task's commit sits directly on current main and carries only the task's own change.
    expect(await git(["rev-parse", "toolroll/t-1^"])).toBe(main);
    expect(await git(["diff", "--name-only", main, "toolroll/t-1"])).toBe("guard.ts");

    const store = openStore(db);
    try {
      const ref = store.refFor("built-in", "t-1").id;
      const [built] = store.runsFor(ref);
      expect(built).toMatchObject({ outcome: "built", baseRevision: main });
      expect(store.firstBuilderBase(ref, "toolroll/t-1")).toBe(main);
      expect(store.notesForRun(built!.id).map(one => one.note).join("\n")).toContain(`Started from current main (${main.slice(0, 8)})`);
    } finally { store.close(); }

    await run(["task", "show", "t-1", "--json"]);
    expect(payload().base).toMatchObject({ base: main, main: "main", behind: 0 });
    await run(["task", "show", "t-1"]);
    expect(lines.join("\n")).toContain(`base: ${main.slice(0, 8)} · Up to date with main`);
  });

  test("c2/c3: a task with its own commits is never moved, and task show names its base and how far behind main it is", async () => {
    const runnerToken = await queueApproved("t-2");
    const old = await git(["rev-parse", "main"]);
    await tick(runnerToken, agent, T0);
    expect(payload().dispatched).toMatchObject([{ id: "t-2", outcome: "built" }]);
    const head = await git(["rev-parse", "toolroll/t-2"]);
    await commitOnMain("release-0.9.61.md");
    await commitOnMain("release-notes.md");

    await run(["task", "show", "t-2", "--json"]);
    expect(payload().base).toMatchObject({ base: old, branch: "toolroll/t-2", main: "main", behind: 2, words: `Base ${old.slice(0, 8)} · Behind main by 2 commits` });
    await run(["task", "show", "t-2"]);
    expect(lines.join("\n")).toContain(`base: ${old.slice(0, 8)} · Behind main by 2 commits`);
    expect(await git(["rev-parse", "toolroll/t-2"])).toBe(head);
  });

  test("remote main ahead: the next new checkout starts at the trusted remote SHA while local main stays put; skipped remote start reports why and idle tick makes no remote read", async () => {
    const TRUSTED = "https://trusted.example/repo.git";
    const origin = join(base, "origin.git");
    const publisher = join(base, "publisher");
    await git(["init", "-q", "--bare", "-b", "main", origin], base);
    await git(["push", "-q", origin, "main"]);
    await git(["clone", "-q", origin, publisher], base);
    await git(["config", "user.email", "test@example.com"], publisher);
    await git(["config", "user.name", "Test"], publisher);

    const localMain = await git(["rev-parse", "main"]);
    // Advance the recorded remote's main while the project's local main stays put.
    await writeFile(join(publisher, "release-0.9.145.md"), "0.9.145\n");
    await git(["add", "release-0.9.145.md"], publisher);
    await git(["commit", "-qm", "release 0.9.145"], publisher);
    await git(["push", "-q", "origin", "main"], publisher);
    const remoteSha = await git(["rev-parse", "HEAD"], publisher);
    expect(remoteSha).not.toBe(localMain);

    let lsRemoteCalls = 0;
    const mappedGit: Runner = (file, args, options) => {
      if (args.includes("ls-remote")) lsRemoteCalls++;
      return exec(
        file,
        args.includes(TRUSTED)
          ? args.map(arg => (arg === TRUSTED ? origin : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg))
          : args,
        options,
      );
    };

    const runnerToken = await queueApproved("t-remote");
    const store = openStore(db);
    try {
      store.upsertProject(repo, "repo", T0, { remoteUrl: TRUSTED });
    } finally { store.close(); }

    await tick(runnerToken, agent, T0, mappedGit);
    expect(payload().dispatched).toMatchObject([{ id: "t-remote", outcome: "built", committed: true }]);
    expect(payload().remoteStartSkipped).toBeUndefined();
    expect(agentHeads).toEqual([remoteSha]);
    expect(await git(["rev-parse", "toolroll/t-remote^"])).toBe(remoteSha);
    // The project's local main was never rewritten.
    expect(await git(["rev-parse", "main"])).toBe(localMain);
    expect(lsRemoteCalls).toBe(1);

    // An idle tick makes no remote read at all.
    lsRemoteCalls = 0;
    await tick(runnerToken, agent, new Date(T0.getTime() + 60_000), mappedGit);
    expect(lsRemoteCalls).toBe(0);

    // Finding #121 regression: when the primary checkout is on a feature branch with its own commits and tick runs
    // without --base, new checkouts still start at the trusted remote main (leaving local main and the feature branch untouched).
    await git(["checkout", "-qb", "feature/wip"]);
    await writeFile(join(repo, "feature.md"), "wip\n");
    await git(["add", "feature.md"]);
    await git(["commit", "-qm", "feature work"]);
    const featureSha = await git(["rev-parse", "feature/wip"]);
    await run(["task", "add", "t-on-feature", "--id", "t-on-feature", "--repo", repo]);
    await run(["task", "scope", "t-on-feature", "--goal", "start from trusted main on feature checkout", "--acceptance", "Verified.|manual-review"]);
    await run(["task", "approve", "t-on-feature", "--json"]);
    await run(["task", "approve", "t-on-feature", "--yes", "--digest", payload().scope.digest as string, ...termsArgs(db, "t-on-feature"), "--as", "alex", "--token", approverToken]);
    agentHeads = [];
    await tick(runnerToken, agent, new Date(T0.getTime() + 90_000), mappedGit);
    expect(payload().dispatched).toMatchObject([{ id: "t-on-feature", outcome: "built", committed: true }]);
    expect(payload().remoteStartSkipped).toBeUndefined();
    expect(agentHeads).toEqual([remoteSha]);
    expect(await git(["rev-parse", "toolroll/t-on-feature^"])).toBe(remoteSha);
    expect(await git(["rev-parse", "main"])).toBe(localMain);
    expect(await git(["rev-parse", "feature/wip"])).toBe(featureSha);
    expect(await git(["symbolic-ref", "--short", "HEAD"])).toBe("feature/wip");

    // When local main diverges from remote main, tick falls back to the checked-out base and says why in both text and JSON.
    await git(["checkout", "-q", "main"]);
    const divergedLocal = await commitOnMain("local-only.md");
    for (const id of ["t-skip-text", "t-skip-json", "t-feature-fallback"]) {
      await run(["task", "add", id, "--id", id, "--repo", repo]);
      await run(["task", "scope", id, "--goal", "check fallback", "--acceptance", "Verified.|manual-review"]);
      await run(["task", "approve", id, "--json"]);
      await run(["task", "approve", id, "--yes", "--digest", payload().scope.digest as string, ...termsArgs(db, id), "--as", "alex", "--token", approverToken]);
    }
    agentHeads = [];
    await run(["tick", "--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool], agent, new Date(T0.getTime() + 120_000), mappedGit);
    expect(lines.join("\n")).toContain("new checkouts start from local main: local main and remote main have diverged");
    expect(agentHeads).toEqual([divergedLocal]);

    agentHeads = [];
    await tick(runnerToken, agent, new Date(T0.getTime() + 180_000), mappedGit);
    expect(payload().remoteStartSkipped).toEqual({ branch: "main", why: "local main and remote main have diverged" });
    expect(agentHeads).toEqual([divergedLocal]);

    // On a feature branch when local main has diverged, fallback names and starts from the feature branch.
    await git(["checkout", "-q", "feature/wip"]);
    agentHeads = [];
    await tick(runnerToken, agent, new Date(T0.getTime() + 240_000), mappedGit);
    expect(payload().remoteStartSkipped).toEqual({ branch: "feature/wip", why: "local main and remote main have diverged" });
    expect(agentHeads).toEqual([featureSha]);
  });
});
