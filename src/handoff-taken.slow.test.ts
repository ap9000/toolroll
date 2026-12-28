/**
 * A worker dies after it took a build's handoff: right after the commit, in the builder's self-check, or in the project's
 * check. The next worker hands the attempt back with no strike, and the attempt after it finishes that same commit,
 * whichever way its agent says so, through the same check, review and publication as any other build.
 *
 * The first worker is stopped by never answering it again at that exact point, so everything after it is what a dead
 * worker leaves: real Git, the real lease, settlement and recovery, with only the agent's detached host stood in for.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { build, type Runner } from "./builder.js";
import { acquire } from "./claim.js";
import { disposeBuildOutcome } from "./dispose.js";
import { run } from "./exec.js";
import { adoptStartupRunsForRepo } from "./operate.js";
import { OK, T0, doneFrom, makeFixture, promptOf } from "../test/build-checkout.js";
import { childHosts } from "../test/child-host.js";
import { presented } from "../test/route-fixture.js";

afterEach(() => { vi.restoreAllMocks(); });

const POINTS = ["after the commit", "in the self-check", "in the self-check, on its merge with main", "in the project check"] as const;
type Point = typeof POINTS[number] | "before settling";

/** A build whose worker dies at `point`. `during` acts as the build's own code there. */
async function died(point: Point, during: (sh: (...args: string[]) => string) => void = () => {}) {
  const made = makeFixture("turn", { quickCommand: "quick-check", checkLevel: "full" });
  const { store, taskRef, runId, repo, wt, evidence, sh, moveMain } = made;
  store.setVerifyCommand({ repo, command: "full-check", timeoutMs: 30_000, approvedBy: "alex" }, T0);
  const request = { taskId: "turn", taskRef, worktree: wt, evidenceRoot: evidence, runner: "builder-1", branch: "feat/a", now: T0, clock: () => T0, model: "sonnet" };
  if (point.includes("main")) moveMain("other.ts", "export const other = 3;\n");
  const hosts = childHosts(store, runId, evidence, T0);
  const dead = Promise.withResolvers<never>(), reached = Promise.withResolvers<void>();
  dead.promise.catch(() => {});
  const die = () => { during(sh); reached.resolve(); return dead.promise; };
  const agent: Runner = async (_, args) => {
    writeFileSync(join(wt, "names.ts"), "export const name = 'new';\n");
    writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
    if (point === "before settling") during(sh);
    return { ...OK, stdout: JSON.stringify({ result: "Done", session_id: "saved-session" }) };
  };
  let settling = false;
  const git: Runner = async (file, args, options) => {
    if (point === "before settling" && settling) return die();
    const ran = await run(file, args, options);
    return point === "after the commit" && args.includes("commit") && ran.code === 0 ? die() : ran;
  };
  const verify: Runner = async (_, args) => {
    const quick = args.join(" ").includes("quick-check");
    return point.startsWith(quick ? "in the self-check" : "in the project check") ? die() : OK;
  };
  const first = build(store, { ...request, runId, leaseId: "lease-sc", git, verify, agent: async (file, args, options) => {
    const said = await agent(file, args, options);
    settling = true;
    return said;
  } });
  first.catch(() => {});
  await Promise.race([reached.promise, first.then(ended => { throw Error(`the build ended first: ${JSON.stringify(ended)}`); })]);
  const { args } = hosts.install(runId, "exited", false);

  /** The attempt after recovery, through its own claim: its agent finds the work there and changes nothing. */
  const again = async (status: "completed" | "no-change") => {
    vi.restoreAllMocks();
    const checked: string[] = [];
    const lease = acquire(store, taskRef, "builder-1", { token: "tok-b1", now: T0, ttlMs: 60 * 60_000, newLeaseId: () => "lease-2" });
    if (!lease.ok) throw Error(lease.reason);
    store.saveWorktree({ ...store.getWorktree(wt)!, leasedAt: T0.toISOString(), releasedAt: null, verified: true });
    const next = store.startRun({ taskRef, role: "builder", leaseId: "lease-2", runner: "builder-1", branch: "feat/a", worktree: wt, now: T0, ...presented(store, taskRef, "builder") });
    const result = await build(store, { ...request, runId: next, leaseId: "lease-2",
      verify: async (_, command) => { checked.push(`${command.join(" ").includes("quick-check") ? "quick" : "full"} ${sh("rev-parse", "HEAD")}`); return OK; },
      agent: async (_, argv) => {
        writeFileSync(join(wt, doneFrom(promptOf(argv))), JSON.stringify({ version: 2, status, conclusion: "The name is there." }));
        return { ...OK, stdout: JSON.stringify({ result: "Done", session_id: "next-session" }) };
      } });
    disposeBuildOutcome({ ...request, store, runId: next, leaseId: "lease-2", policy: "tick", origin: "direct", provider: "claude", worktreePath: wt, repo }, result);
    return { result, run: store.getRun(next)!, checked };
  };
  const close = async () => { dead.reject(Error("the dead worker's process is gone")); await first.catch(() => {}); store.close(); };
  return { ...made, args, again, close };
}

/** Two workers start at once, as after a restart that overlaps: one of them recovers it. */
async function recover(store: Parameters<typeof adoptStartupRunsForRepo>[0], args: Parameters<typeof adoptStartupRunsForRepo>[1]) {
  const both = await Promise.all(["one", "two"].map(incarnation => adoptStartupRunsForRepo(store, { ...args, incarnation })));
  await Promise.all(both.flatMap(one => one.tasks));
}

describe("a worker dies after taking the build's handoff", () => {
  test.each(POINTS.flatMap(point => (["completed", "no-change"] as const).map(status => [point, status] as const)))("%s, then the agent says %s", async (point, status) => {
    const { store, taskRef, runId, args, sh, again, close } = await died(point);
    try {
      const head = sh("rev-parse", "HEAD"), commits = sh("rev-list", "--count", "HEAD");
      await recover(store, args);
      expect(store.getRun(runId)).toMatchObject({ outcome: "failed", reason: "interrupted" });
      expect(store.getTask("turn")?.state).toBe("queued");
      expect(store.refForId(taskRef)).toMatchObject({ strikes: 0 });
      expect(store.handle.prepare("SELECT count(*) AS n FROM claim WHERE released_at IS NULL").get()).toEqual({ n: 0 });

      const { result, run: next, checked } = await again(status);
      expect(result).toMatchObject({ ok: true, committed: true });
      // "built", never "no-change": only a built result is reviewed and published (dispose.ts).
      expect(next).toMatchObject({ outcome: "built", headRevision: head });
      expect(checked).toEqual([`quick ${head}`, `full ${head}`]);
      expect(store.runCheckFor(next.id)).toMatchObject({ status: "passed" });
      expect([sh("rev-parse", "HEAD"), sh("rev-list", "--count", "HEAD")]).toEqual([head, commits]);
      expect(store.refForId(taskRef)).toMatchObject({ strikes: 0 });
    } finally { await close(); }
  });

  test("the attempt stays held while its check still runs", async () => {
    const { store, runId, wt, args, close } = await died("in the project check");
    const check = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: wt, stdio: "ignore", detached: true });
    store.recordRunProcess(runId, check.pid!, T0, true);
    try {
      const held: string[] = [];
      await recover(store, { ...args, progress: line => {
        if (!line.includes("remains held")) return;
        held.push(`${store.getRun(runId)?.outcome}`);
        check.kill("SIGKILL");
      } });
      expect(held).toEqual(["null"]);
      expect(store.getRun(runId)).toMatchObject({ reason: "interrupted" });
    } finally { check.kill("SIGKILL"); await close(); }
  });

  // Toolroll refuses protected files as it commits. A commit the build's own code made never met that rule.
  const own = (sh: (...args: string[]) => string) => { sh("commit", "-q", "--allow-empty", "-m", "made by the build"); };
  test.each(["in the self-check", "in the project check"] as const)("a commit the check added %s isn't taken for Toolroll's", async point => {
    for (const status of ["completed", "no-change"] as const) {
      const { store, args, again, close } = await died(point, own);
      try {
        await recover(store, args);
        const { run: next } = await again(status);
        expect(next.outcome).toBe(status === "completed" ? "failed" : "no-change");
        expect(store.publicationForRun(next.id)).toBeNull();
      } finally { await close(); }
    }
  });

  test("a commit the agent made is still refused when the worker died before reading its handoff", async () => {
    const { store, runId, args, close } = await died("before settling", sh => { sh("add", "names.ts"); own(sh); });
    try {
      await recover(store, args);
      expect(store.getRun(runId)).toMatchObject({ outcome: "failed" });
      expect(store.getRun(runId)?.handoff).toMatch(/moved|commit/);
      expect(store.getRun(runId)?.headRevision).toBeNull();
    } finally { await close(); }
  });
});
