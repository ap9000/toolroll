import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { quickVerifyKey, setProjectCheckLevel } from "../src/check-levels.js";
import { acquire } from "../src/claim.js";
import { readVerifiedArtifact } from "../src/evidence.js";
import { register } from "../src/runner.js";
import { addApprover, approve, propose } from "../src/scope.js";
import { openStore } from "../src/store.js";
import { worktreePath } from "../src/worktree.js";
import { allowWhereUnfenced } from "./unfenced-test-support.js";

export const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
export const T0 = new Date("2026-12-11T05:00:00.000Z");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function gitIn(dir: string) {
  return (...args: string[]): string =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    }).trim();
}

export function makeFixture(taskId: string, opts: { leaseLater?: boolean; planner?: boolean; quickCommand?: string; checkLevel?: "quick" | "full" | "off"; onDisk?: boolean; prepared?: boolean } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-self-check-")));
  dirs.push(dir);
  const repo = join(dir, "repo");
  const poolRoot = join(dir, "pool");
  const wt = opts.leaseLater ? worktreePath(poolRoot, repo, "feat/a") : join(dir, "wt");
  const evidence = join(dir, "evidence");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const repoSh = gitIn(repo);
  repoSh("config", "user.name", "Test");
  repoSh("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "names.ts"), "export const name = \"old\";\n");
  writeFileSync(join(repo, "names.test.ts"), "// names test\n");
  repoSh("add", "-A");
  repoSh("commit", "-q", "-m", "init");
  if (!opts.leaseLater) repoSh("worktree", "add", "-q", "-b", "feat/a", wt, "main");
  const sh = gitIn(wt);
  let candidate: string | undefined;
  if (opts.prepared) {
    repoSh("checkout", "-q", "-b", "prepared");
    writeFileSync(join(repo, "names.ts"), "export const name = \"new\";\n");
    repoSh("commit", "-q", "-a", "-m", "prepared");
    candidate = repoSh("rev-parse", "HEAD");
    repoSh("checkout", "-q", "main");
  }

  const store = allowWhereUnfenced(openStore(opts.onDisk ? join(dir, "orders.db") : ":memory:"));
  for (const phase of ["build", "plan", "review"] as const) {
    store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  }
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error("approver bootstrap failed");
  store.createTask({ id: taskId, title: "Update names module" }, T0);
  const taskRef = store.refFor("built-in", taskId).id;
  register(store, { name: "builder-1", host: "h", capacity: 4, repos: [repo], now: T0, newToken: () => "tok-b1" });
  store.placeTask(taskRef, repo);
  if (!opts.leaseLater) store.saveWorktree({
    path: wt,
    repo,
    branch: "feat/a",
    runner: "builder-1",
    taskRef,
    createdAt: T0.toISOString(),
    leasedAt: T0.toISOString(),
    releasedAt: null,
    verified: true,
  });
  propose(store, {
    taskId,
    goal: "Update names module cleanly",
    acceptance: [{ id: "c1", statement: "names.ts exports the new name", how: null, evidence: ["check"] }],
    ...(candidate === undefined ? {} : { candidate }),
    now: T0,
  });
  approve(store, taskId, "alex", T0, store.getScope(taskId)!.digest, added.token);
  if (opts.quickCommand !== undefined) {
    store.setVerifyCommand({ repo: quickVerifyKey(repo), command: opts.quickCommand, timeoutMs: 30_000, approvedBy: "alex" }, T0);
  }
  if (opts.checkLevel !== undefined) {
    setProjectCheckLevel(store, repo, opts.checkLevel, "alex", T0);
  }
  acquire(store, taskRef, "builder-1", { token: "tok-b1", now: T0, ttlMs: 60 * 60_000, newLeaseId: () => "lease-sc" });
  const role = opts.planner ? "planner" : "builder";
  const authority = store.routeAuthorityFor(taskRef, role);
  const runId = store.startRun({
    taskRef,
    role,
    leaseId: "lease-sc",
    runner: "builder-1",
    branch: "feat/a",
    worktree: wt,
    now: T0,
    ...(authority !== null && authority.ok ? { route: authority.stamp } : {}),
  });

  const moveMain = (file: string, body: string): string => {
    const blob = execFileSync("git", ["-C", wt, "hash-object", "-w", "--stdin"], { input: body, encoding: "utf8" }).trim();
    const existing = sh("ls-tree", "main")
      .split("\n")
      .filter(line => !line.endsWith(`\t${file}`))
      .join("\n");
    const treeInput = existing === "" ? `100644 blob ${blob}\t${file}\n` : `${existing}\n100644 blob ${blob}\t${file}\n`;
    const tree = execFileSync("git", ["-C", wt, "mktree"], { input: treeInput, encoding: "utf8" }).trim();
    const commit = sh("commit-tree", tree, "-p", sh("rev-parse", "main"), "-m", `main updates ${file}`);
    sh("update-ref", "refs/heads/main", commit);
    return commit;
  };

  const handoffOf = (id: number) => {
    const artifact = store.artifactsFor(id).find(one => one.kind === "handoff")!;
    const read = readVerifiedArtifact(evidence, artifact);
    if (!read.ok) throw new Error(read.problem);
    return JSON.parse(read.content.toString("utf8")) as Record<string, unknown> & { selfCheck?: Record<string, unknown> };
  };

  return { store, taskRef, runId, repo, repoSh, poolRoot, wt, evidence, sh, moveMain, handoffOf };
}

export const promptOf = (args: readonly string[]): string => args[args.indexOf("-p") + 1] ?? "";
/** Another of the attempt's files, named by a repair turn or by the nonce its handoff shares: what an older brief spelled out. */
export const attemptFile = (prompt: string, kind: "PARK" | "PROOF" | "PROPOSAL"): string | undefined =>
  new RegExp(`STANDING-ORDERS-${kind}-[0-9a-f]{16}\\.json`).exec(prompt)?.[0] ?? /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(prompt)?.[0].replace("-DONE-", `-${kind}-`);
export const doneFrom = (prompt: string): string => /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(prompt)![0];
