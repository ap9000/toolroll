/** The project, finished task and owner that the in-place landing tests share (src/local-landing-*.test.ts). */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { openStore, type Store } from "../src/store.js";
import { approve, hashPassword, propose } from "../src/scope.js";
import { routeDigestOf, routeFromJson } from "../src/phase-routing.js";
import { setOwnerMode } from "../src/owner-mode.js";
import { acceptAndCompleteAsOperator, assignmentOf } from "../src/assignment.js";
import { verifyApproverStanding } from "../src/principal.js";
import { readLanding, type LandAuthority, type LandingPlan } from "../src/local-landing.js";
import type { Runner } from "../src/backend.js";
import { useOwnEngine } from "./own-engine.js";

export const NOW = new Date("2026-12-04T12:00:00.000Z");
export const ORIGIN = "http://127.0.0.1:4180";
const dirs: string[] = [];

useOwnEngine();

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A project folder standing on a clean `main`, and a finished, accepted task whose commit writes `change`. */
export function setupCompletedTask(prefix: string, change: Record<string, string> = { "feature.txt": "hello world\n" }): {
  dir: string;
  repo: string;
  evidenceRoot: string;
  store: Store;
  password: string;
  taskId: string;
  head: string;
} {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  const repo = join(dir, "app");
  const evidenceRoot = join(dir, "evidence");
  mkdirSync(repo);
  mkdirSync(evidenceRoot);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "app.txt"), "v1\n");
  git("add", "app.txt");
  git("commit", "-q", "-m", "init");
  const base = git("rev-parse", "HEAD");

  // Create a task commit on a feature branch, then switch main checkout back to `main` (checked out!).
  git("checkout", "-q", "-b", "toolroll/t-land-1");
  for (const [file, text] of Object.entries(change)) writeFileSync(join(repo, file), text);
  git("add", ...Object.keys(change));
  git("commit", "-q", "-m", "add feature");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");

  const store = openStore(join(dir, "orders.db"));
  const password = "owner-password-1";
  store.bootstrapApproverIfNone("alex", hashPassword(password), NOW);
  store.upsertProject(repo, "app", NOW);
  setOwnerMode(store, "fast", "alex", NOW);
  for (const phase of ["build", "plan", "review"] as const) {
    store.setPhaseConfig("installation", phase, "claude", "claude-sonnet-4-6", "alex", NOW);
  }
  store.saveRunner({ name: "laptop", host: "here", capacity: 2, repos: [repo], agents: [], registeredAt: NOW.toISOString(), heartbeatAt: NOW.toISOString(), retiredAt: null }, "0".repeat(64));

  const taskId = "t-land-1";
  store.createTask({ id: taskId, title: "Add feature file" }, NOW);
  const ref = store.refFor("built-in", taskId).id;
  store.placeTask(ref, repo, {}, NOW);
  const scope = propose(store, {
    taskId,
    goal: "Add feature.txt",
    acceptance: [{ id: "c1", statement: "feature.txt exists", how: null, evidence: ["manual-review"] }],
    now: NOW,
  });
  const approved = approve(store, taskId, "alex", NOW, scope.digest, password);
  if (!approved.ok) throw new Error(`approve failed: ${JSON.stringify(approved)}`);

  const sealedScope = store.getScope(taskId)!;
  const sealedRoute = routeFromJson(sealedScope.approvedRouteJson ?? null)!;
  const run = store.startRun({
    taskRef: ref,
    leaseId: "lease-1",
    runner: "laptop",
    branch: "toolroll/t-land-1",
    worktree: repo,
    route: { routeDigest: routeDigestOf(sealedRoute), phase: "build", provider: "claude", model: "claude-sonnet-4-6", chosen: "recommended" },
    now: NOW,
  });
  store.stampRun(run, { scopeDigest: scope.digest, baseRevision: base });
  store.recordOutcomeFacts(run, { headRevision: head, handoff: "Added feature.txt" });
  store.finishRun(run, { outcome: "built", committed: true, now: NOW });
  store.setTaskState(taskId, "done", NOW);

  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
  if (!verified.ok) throw new Error("standing failed");
  const assigned = assignmentOf(store, taskId, NOW, { principal: "operator", repos: [repo] }, evidenceRoot);
  if (!assigned?.receipt) throw new Error("missing receipt");
  const done = acceptAndCompleteAsOperator(store, taskId, { runId: run, receiptDigest: assigned.receipt.digest, note: null }, verified.who, NOW, evidenceRoot);
  if (!done.ok) throw new Error(`complete failed: ${done.message}`);

  return { dir, repo, evidenceRoot, store, password, taskId, head };
}

export type World = ReturnType<typeof setupCompletedTask>;
export const gitIn = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

export function ownerOf(world: Pick<World, "store" | "repo">): LandAuthority {
  const verified = verifyApproverStanding(world.store, "alex", world.store.accountOf("alex")!.generation, [world.repo]);
  if (!verified.ok) throw new Error("standing");
  return { kind: "person", who: verified.who };
}

export async function planOf(world: World, git?: Runner): Promise<LandingPlan> {
  const read = await readLanding(world.store, world.taskId, { repos: [world.repo] }, NOW, { root: world.evidenceRoot, ...(git === undefined ? {} : { git }) });
  if (!read.ok || !("plan" in read)) throw new Error(`expected a plan: ${JSON.stringify(read)}`);
  return read.plan;
}
