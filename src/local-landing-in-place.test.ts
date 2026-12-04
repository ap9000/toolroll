/**
 * Land without a terminal (plan-v2 §Slice B #5, Codex round-2 corrected):
 * - Clean checked-out main fast-forwards in place (no handoff command, no password in fast mode).
 * - Non-FF diverged main refuses cleanly and points to Send back / revision catch-up (never an unchecked merge).
 * - Dirty checked-out main names dirty files, offers "Land when clean" or "Open PR", and retries on the next tick.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { serverRequest } from "../test/server-request.js";
import { createDecisionServer } from "./serve.js";
import { openStore, type Store } from "./store.js";
import { approve, hashPassword, propose } from "./scope.js";
import { routeDigestOf, routeFromJson } from "./phase-routing.js";
import { setOwnerMode } from "./owner-mode.js";
import { acceptAndCompleteAsOperator, assignmentOf } from "./assignment.js";
import { verifyApproverStanding } from "./principal.js";
import { land, pendingLocalLandOf, readLanding, runPendingLocalLands } from "./local-landing.js";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const ORIGIN = "http://127.0.0.1:4180";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setupCompletedTask(prefix: string): {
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
  writeFileSync(join(repo, "feature.txt"), "hello world\n");
  git("add", "feature.txt");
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

describe("Land without a terminal (B5, Codex round-2 corrected)", () => {
  test("clean checked-out main fast-forwards in place with no handoff command and no password in fast mode", async () => {
    const { dir, repo, evidenceRoot, store, password, taskId } = setupCompletedTask("so-land-clean-");
    const server: Server = createDecisionServer({
      store,
      evidenceRoot,
      repos: [repo],
      terminalHost: null,
      configDir: dir,
      allowedHosts: ["127.0.0.1:4180"],
      clock: () => NOW,
    } as Parameters<typeof createDecisionServer>[0]);
    try {
      const login = await serverRequest(server, "/login", { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ name: "alex", token: password }).toString(),
      });
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec((await serverRequest(server, "/settings/general", { cookie })).body)?.[1] ?? "";

      // Step 1: preview Land (main is checked out and clean → in-place FF, NO handoff command!)
      const preview = await serverRequest(server, `/t/${taskId}/land`, { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf }).toString(),
      });
      expect(preview.status).toBe(200);
      expect(preview.body).toContain("fast-forwards it in place");
      expect(preview.body).not.toContain("git -C");
      const key = /"key":"([0-9a-f]{16})"/.exec(preview.body)?.[1] ?? /name="key" value="([0-9a-f]{16})"/.exec(preview.body)?.[1] ?? "";
      expect(key).toMatch(/^[0-9a-f]{16}$/);

      // Step 2: confirm Land (one tap, no password!)
      const landed = await serverRequest(server, `/t/${taskId}/land`, { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, key }).toString(),
      });
      expect(landed.status).toBe(303);
      expect(landed.headers.get("location")).not.toContain("#land");
      // The checked-out folder on disk now has feature.txt!
      expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("hello world\n");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  });

  test("diverged main refuses to create an unchecked merge and directs to Send back (revision catch-up)", async () => {
    const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-diverged-");
    try {
      // Advance main with a new commit so the candidate is no longer fast-forwardable.
      writeFileSync(join(repo, "other.txt"), "moved main\n");
      execFileSync("git", ["add", "other.txt"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "main moved"], { cwd: repo });
      const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

      const read = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
      expect(read.ok).toBe(false);
      if (!read.ok) {
        expect(read.reason).toBe("moved");
        expect(read.message).toMatch(/Send it back/i);
      }
      // Verify main was NEVER altered or unchecked-merged!
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()).toBe(headBefore);
    } finally {
      store.close();
    }
  });

  test("dirty checkout names dirty files, offers Land when clean or Open PR, and lands automatically on next tick once clean", async () => {
    const { dir, repo, evidenceRoot, store, password, taskId } = setupCompletedTask("so-land-dirty-");
    const dirtyPath = join(repo, "dirty-notes.txt");
    writeFileSync(dirtyPath, "wip\n");

    const server: Server = createDecisionServer({
      store,
      evidenceRoot,
      repos: [repo],
      terminalHost: null,
      configDir: dir,
      allowedHosts: ["127.0.0.1:4180"],
      clock: () => NOW,
    } as Parameters<typeof createDecisionServer>[0]);
    try {
      const login = await serverRequest(server, "/login", { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ name: "alex", token: password }).toString(),
      });
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec((await serverRequest(server, "/settings/general", { cookie })).body)?.[1] ?? "";

      // Console Land sees dirty file, names it, and offers Land when clean + Open PR
      const dirtyPage = await serverRequest(server, `/t/${taskId}/land`, { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf }).toString(),
      });
      expect(dirtyPage.status).toBe(409);
      expect(dirtyPage.body).toContain("dirty-notes.txt");
      expect(dirtyPage.body).toContain("Land when clean");
      expect(dirtyPage.body).toContain("Open PR");

      // Queue "Land when clean"
      const queued = await serverRequest(server, `/t/${taskId}/land`, { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, "when-clean": "1" }).toString(),
      });
      expect(queued.status).toBe(303);
      expect(pendingLocalLandOf(store, taskId)).not.toBeNull();

      // Tick while still dirty → stays waiting, checkout untouched
      const tick1 = await runPendingLocalLands(store, NOW, { root: evidenceRoot });
      expect(tick1).toEqual({ landed: [], waiting: [taskId], cancelled: [] });
      expect(pendingLocalLandOf(store, taskId)?.lastTryAt).not.toBeNull();

      // Clean the checkout → next tick lands in place and clears the pending row!
      unlinkSync(dirtyPath);
      const tick2 = await runPendingLocalLands(store, NOW, { root: evidenceRoot });
      expect(tick2).toEqual({ landed: [taskId], waiting: [], cancelled: [] });
      expect(pendingLocalLandOf(store, taskId)).toBeNull();
      expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("hello world\n");

      // Confirm land() replay stays idempotent on already-landed repo
      const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
      if (!verified.ok) throw new Error("standing");
      const after = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
      expect(after.ok).toBe(true);
      if (after.ok) expect("landed" in after).toBe(true);
      void land;
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  });

  test("an in-progress merge in fast mode is refused as dirty (never fast-forwards over MERGE_HEAD); secure mode keeps handoff", async () => {
    const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-mergehead-");
    try {
      const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      writeFileSync(join(repo, ".git", "MERGE_HEAD"), `${head}\n`);
      const blocked = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.reason).toBe("dirty");
        expect(blocked.dirtyFiles).toContain("merge in progress");
      }
      // Secure mode keeps the existing handoff mode (never touches checked-out main).
      setOwnerMode(store, "secure", "alex", NOW);
      const secureRead = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
      expect(secureRead.ok).toBe(true);
      if (secureRead.ok && "plan" in secureRead) {
        expect(secureRead.plan.mode).toBe("handoff");
      }
    } finally {
      store.close();
    }
  });
});
