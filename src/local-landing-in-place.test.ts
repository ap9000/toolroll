/**
 * Land without a terminal (plan-v2 §Slice B #5, Codex round-2 corrected):
 * - Clean checked-out main fast-forwards in place (no handoff command, no password in fast mode).
 * - Non-FF diverged main refuses cleanly and points to Send back / revision catch-up (never an unchecked merge).
 * - Dirty checked-out main names dirty files, offers "Land when clean" or "Open PR", and retries on the next tick.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { crashLanding } from "../test/landing-crash.js";
import { serverRequest } from "../test/server-request.js";
import { createDecisionServer } from "./serve.js";
import { initLocalMode, openStore, type Store } from "./store.js";
import { approve, hashPassword, propose } from "./scope.js";
import { routeDigestOf, routeFromJson } from "./phase-routing.js";
import { setOwnerMode } from "./owner-mode.js";
import { acceptAndCompleteAsOperator, assignmentOf } from "./assignment.js";
import { verifyApproverStanding } from "./principal.js";
import { asLocalOwner } from "./local-owner.js";
import { keptHandoffOf, land, LAND_INTENT, pendingLocalLandOf, queueLandWhenClean, readLanding, reconcileUnfinishedLandings, releaseLeftoverHeadLock, resolveUnresolvedLanding, runPendingLocalLands, unresolvedLandingOf, untrackedInTheWay } from "./local-landing.js";
import { recordActionWhole } from "./action-ledger.js";
import type { Runner } from "./backend.js";
import { run as execRun } from "./exec.js";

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

      // main moves on, then comes back: while it's ahead the card offers the update that works, never a Land that can't.
      const before = execFileSync("git", ["rev-parse", "main"], { cwd: repo, encoding: "utf8" }).trim();
      execFileSync("git", ["commit", "--allow-empty", "-qm", "Someone else's change"], { cwd: repo, encoding: "utf8" });
      const behind = (await serverRequest(server, `/t/${taskId}`, { cookie })).body;
      expect(behind).toContain("Update and check again");
      expect(behind).not.toContain(">Land it<");
      execFileSync("git", ["reset", "-q", "--hard", before], { cwd: repo, encoding: "utf8" });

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

  test.each(["clean", "marked"])("a commit handed over in Secure mode lands after a switch to Fast with a %s file in main", async file => {
    const { repo, evidenceRoot, store, taskId, head } = setupCompletedTask("so-land-switch-");
    try {
      setOwnerMode(store, "secure", "alex", NOW);
      const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
      if (!verified.ok) throw new Error("standing");
      const access = { repos: [repo] }, options = { root: evidenceRoot };
      const land1 = async () => {
        const look = await readLanding(store, taskId, access, NOW, options);
        if (!look.ok || !("plan" in look)) throw new Error("nothing to land");
        return land(store, taskId, { key: look.plan.key }, { kind: "person", who: verified.who }, access, NOW, options);
      };
      expect(await land1()).toMatchObject({ ok: true, mode: "handoff" });
      expect(keptHandoffOf(store, repo, taskId, head)).not.toBeNull();
      if (file === "marked") {
        execFileSync("git", ["update-index", "--assume-unchanged", "app.txt"], { cwd: repo });
        writeFileSync(join(repo, "app.txt"), "local draft\n");
      }
      setOwnerMode(store, "fast", "alex", NOW);
      expect(keptHandoffOf(store, repo, taskId, head)).toBeNull();
      expect(await land1()).toMatchObject({ ok: true, mode: "files" });
      expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe(file === "marked" ? "local draft\n" : "v1\n");
      expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("hello world\n");
    } finally { store.close(); }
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

  test("Finding 4: checkout switched to another branch mid-landing never advances the other branch, rolls back when caught before read-tree, and truthfully journals unresolved if switched during read-tree", async () => {
    // Timing 1: checkout switches right after conditional `update-ref` (before `read-tree`) -> caught by mid-check, rolls back `main` cleanly!
    {
      const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-race-mid-");
      try {
        const mainBefore = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim();
        const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
        if (!verified.ok) throw new Error("standing");
        const preview = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
        if (!preview.ok || !("plan" in preview)) throw new Error("expected plan");
        expect(preview.plan.mode).toBe("files");

        let sawUpdateRef = false;
        let switched = false;
        const racingGit: Runner = async (file, args, opts) => {
          const res = await execRun(file, args, opts);
          if (!switched && !sawUpdateRef && args.includes("update-ref") && args.includes("refs/heads/main")) {
            sawUpdateRef = true;
            switched = true;
            execFileSync("git", ["checkout", "-q", "-b", "side", mainBefore], { cwd: repo });
          }
          return res;
        };
        const result = await land(store, taskId, { key: preview.plan.key }, { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot, git: racingGit });
        expect(switched).toBe(true);
        expect(result.ok).toBe(false);
        // `side` was NEVER advanced, and `refs/heads/main` was rolled back to `mainBefore`!
        expect(execFileSync("git", ["rev-parse", "refs/heads/side"], { cwd: repo, encoding: "utf8" }).trim()).toBe(mainBefore);
        expect(execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim()).toBe(mainBefore);
        expect(unresolvedLandingOf(store, taskId)).toBeNull();
      } finally {
        store.close();
      }
    }

    // Timing 2: a checkout tried right as `read-tree` runs is refused by git itself (Toolroll holds HEAD.lock from the
    // re-check through the file write), so the landing completes on the branch it checked and `side` never exists.
    {
      const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-race-late-");
      try {
        const mainBefore = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim();
        const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
        if (!verified.ok) throw new Error("standing");
        const preview = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
        if (!preview.ok || !("plan" in preview)) throw new Error("expected plan");

        let tried = false;
        let checkoutRefused = false;
        const racingGit: Runner = (file, args, opts) => {
          if (!tried && args.includes("read-tree")) {
            tried = true;
            try { execFileSync("git", ["checkout", "-q", "-b", "side", mainBefore], { cwd: repo, stdio: "pipe" }); } catch { checkoutRefused = true; }
          }
          return execRun(file, args, opts);
        };
        const result = await land(store, taskId, { key: preview.plan.key }, { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot, git: racingGit });
        expect(tried).toBe(true);
        expect(checkoutRefused).toBe(true);
        expect(result).toMatchObject({ ok: true, mode: "files" });
        expect(execFileSync("git", ["symbolic-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()).toBe("refs/heads/main");
        // `checkout -b` may name `side` before failing to switch HEAD: it is never checked out and never advanced.
        const side = (() => { try { return execFileSync("git", ["rev-parse", "--verify", "-q", "refs/heads/side"], { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim(); } catch { return null; } })();
        if (side !== null) expect(side).toBe(mainBefore);
        expect(existsSync(join(repo, ".git", "HEAD.lock"))).toBe(false);
        expect(unresolvedLandingOf(store, taskId)).toBeNull();
      } finally {
        store.close();
      }
    }
  });

  test("Finding 5: pending Land persists local-owner authority & local_gen; disabling local mode or switching to Secure cancels cleanly (never promotes to person or handoff)", async () => {
    // Part A: local-owner queued pending land is cancelled when local mode is turned off / local_gen rotates.
    {
      const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-pending-local-");
      try {
        // Switch store to local mode (single owner alex, local_gen = 1).
        store.handle.prepare("DELETE FROM local_mode").run();
        store.handle.prepare("INSERT INTO local_mode (id, owner, generation, enabled, initialized_at, changed_at) VALUES (1, 'alex', 1, 1, ?, ?)").run(NOW.toISOString(), NOW.toISOString());
        const dirtyPath = join(repo, "wip.txt");
        writeFileSync(dirtyPath, "wip\n");
        const localOwner = { account: "alex", localGeneration: 1, accountGeneration: store.accountOf("alex")!.generation, transport: "browser" as const, act: "land-task" as const, sessionHash: null, request: null };
        const queued = await asLocalOwner(localOwner, () => queueLandWhenClean(store, taskId, {}, { kind: "local" }, { repos: [repo] }, NOW, { root: evidenceRoot }));
        expect(queued.ok).toBe(true);
        const row = pendingLocalLandOf(store, taskId);
        expect(row).toMatchObject({ authorityKind: "local", localGen: 1, accountGen: store.accountOf("alex")!.generation });

        // Clean working tree, then disable local mode -> retry MUST cancel, NEVER promote to person!
        unlinkSync(dirtyPath);
        store.handle.prepare("UPDATE local_mode SET enabled = 0, generation = 2 WHERE id = 1").run();
        const tick = await runPendingLocalLands(store, NOW, { root: evidenceRoot });
        expect(tick).toEqual({ landed: [], waiting: [], cancelled: [taskId] });
        expect(pendingLocalLandOf(store, taskId)).toBeNull();
      } finally {
        store.close();
      }
    }

    // Part B: switching to Secure cancels queued pending land (never produces a handoff and never counts handoff as landed!).
    {
      const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-pending-secure-");
      try {
        const dirtyPath = join(repo, "wip.txt");
        writeFileSync(dirtyPath, "wip\n");
        const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
        if (!verified.ok) throw new Error("standing");
        const queued = await queueLandWhenClean(store, taskId, {}, { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot });
        expect(queued.ok).toBe(true);

        unlinkSync(dirtyPath);
        setOwnerMode(store, "secure", "alex", NOW);
        const tick = await runPendingLocalLands(store, NOW, { root: evidenceRoot });
        expect(tick).toEqual({ landed: [], waiting: [], cancelled: [taskId] });
        expect(pendingLocalLandOf(store, taskId)).toBeNull();
        // Verify no handoff row was created and feature.txt was not landed.
        expect(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE action = 'local land handoff'").get()).toEqual({ n: 0 });
      } finally {
        store.close();
      }
    }
  });

  test.each(["before ref", "after ref", "before files"] as const)("Git stays busy and a queued land survives a crash %s", async point => {
    const { dir, repo, store, taskId, evidenceRoot } = setupCompletedTask("so-busy-");
    const lock = join(repo, ".git", "HEAD.lock"), access = { repos: [repo] }, options = { root: evidenceRoot };
    try {
      const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, access.repos);
      if (!verified.ok) throw Error("standing");
      const authority = { kind: "person" as const, who: verified.who };
      const queued = await queueLandWhenClean(store, taskId, {}, authority, access, NOW, options);
      expect(queued.ok).toBe(true);
      const check = async () => {
        const busy = { ok: false, reason: "busy", message: expect.stringContaining("Git is busy") };
        expect(await resolveUnresolvedLanding(store, taskId, "dismiss", authority, access, NOW, options)).toMatchObject(busy);
        expect(await readLanding(store, taskId, access, NOW, options)).toMatchObject(busy);
        expect(await runPendingLocalLands(store, NOW, options)).toEqual({ waiting: [taskId], landed: [], cancelled: [] });
        expect(pendingLocalLandOf(store, taskId)?.lastError).toContain("Git is busy");
      };
      await crashLanding(dir, taskId, NOW, point, false, async () => {
        await check();
        if (point === "before files") {
          const held = readFileSync(lock, "utf8");
          releaseLeftoverHeadLock(join(repo, ".git"));
          expect(readFileSync(lock, "utf8")).toBe(held);
        }
      });
      if (point === "before files") {
        const held = readFileSync(lock, "utf8");
        expect(await runPendingLocalLands(store, NOW, options)).toMatchObject({ waiting: [taskId] });
        expect(existsSync(lock)).toBe(false);
        writeFileSync(lock, held);
      } else writeFileSync(lock, "ref: refs/heads/main\n");
      const foreign = readFileSync(lock, "utf8");
      await check();
      expect(readFileSync(lock, "utf8")).toBe(foreign);
      unlinkSync(lock);
      const retry = await runPendingLocalLands(store, NOW, options);
      if (point === "before ref") expect(retry.landed).toEqual([taskId]);
      else {
        expect(retry.waiting).toEqual([taskId]);
        expect(unresolvedLandingOf(store, taskId)?.branch).toBe("main");
      }
    } finally { store.close(); }
  });

  test("Finding 6: crash after completed in-place Land recovers cleanly; crash between update-ref and read-tree keeps explicit unresolved state resolved in console with zero terminal commands", async () => {
    // Part A: crash AFTER both update-ref and read-tree finished -> recovers as landed:recovered!
    {
      const { dir, repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-recover-ok-");
      try {
        const path = join(repo, ".git", "HEAD.lock");
        await crashLanding(dir, taskId, NOW, "after files");
        const owner = readFileSync(path, "utf8");
        writeFileSync(path, owner.replace(/^toolroll-land \d+/, "toolroll-land " + process.pid));
        const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
        if (!verified.ok) throw new Error("standing");
        expect(await reconcileUnfinishedLandings(store, repo, { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot })).toBe(true);
        expect(existsSync(path)).toBe(false);
        execFileSync("git", ["checkout", "-q", "main"], { cwd: repo });
        const after = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
        expect(after.ok).toBe(true);
        if (after.ok) expect("landed" in after).toBe(true);
        expect(unresolvedLandingOf(store, taskId)).toBeNull();
      } finally {
        store.close();
      }
    }

    // Part B: crash BETWEEN update-ref and read-tree (main at commit, index/files still at old) -> explicit unresolved state, resolved via console with ZERO terminal commands!
    {
      const { dir, repo, evidenceRoot, store, password, taskId } = setupCompletedTask("so-land-recover-partial-");
      await crashLanding(dir, taskId, NOW, "before files");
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

        // Opening Land reconciles to explicit unresolved state with console resolution buttons and ZERO terminal commands.
        const page = await serverRequest(server, `/t/${taskId}/land`, { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
          method: "POST",
          body: new URLSearchParams({ csrf }).toString(),
        });
        expect(page.status).toBe(409);
        expect(page.body).toContain("Finish landing");
        expect(page.body).toContain("Restore branch");
        expect(page.body).toContain("Clear notice");
        expect(page.body).not.toMatch(/git status|git log|git -C/);
        expect(unresolvedLandingOf(store, taskId)).not.toBeNull();

        // The page carries the exact landing it showed; the form posts it back.
        const intentOf = (name: string) => page.body.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1] ?? "";
        expect(intentOf("intent")).not.toBe("");
        // Without the shown landing, nothing changes.
        const blind = await serverRequest(server, `/t/${taskId}/land`, { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
          method: "POST",
          body: new URLSearchParams({ csrf, resolve: "complete" }).toString(),
        });
        expect(blind.status).toBe(409);
        expect(unresolvedLandingOf(store, taskId)).not.toBeNull();
        // Console resolve=complete finishes updating files in place and settles landed:recovered!
        const completed = await serverRequest(server, `/t/${taskId}/land`, { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
          method: "POST",
          body: new URLSearchParams({ csrf, resolve: "complete", intent: intentOf("intent"), "intent-commit": intentOf("intent-commit"), "intent-old": intentOf("intent-old") }).toString(),
        });
        expect(completed.status).toBe(303);
        expect(unresolvedLandingOf(store, taskId)).toBeNull();
        expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("hello world\n");
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        store.close();
      }
    }

    // Part C: resolveUnresolvedLanding("rollback") restores refs/heads/main back to old cleanly!
    {
      const { dir, repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-recover-rollback-");
      try {
        const current = () => execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim();
        const oldSha = current();
        await crashLanding(dir, taskId, NOW, "after ref");
        const head = current();
        expect(head).not.toBe(oldSha);
        const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
        if (!verified.ok) throw new Error("standing");
        // The first look settles the crashed intent into the unresolved landing the page would show; with no shown
        // landing it changes nothing.
        const first = await resolveUnresolvedLanding(store, taskId, "rollback", { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot }, null);
        expect(first).toMatchObject({ ok: false, reason: "unresolved" });
        const shown = "unresolved" in first ? first.unresolved : undefined;
        if (shown === undefined) throw new Error("expected an unresolved landing");
        // A stale or different page (wrong intent, commit or previous commit) changes nothing.
        for (const stale of [{ ...shown, intentId: shown.intentId + 1 }, { ...shown, commit: oldSha }, { ...shown, old: head }, null]) {
          const refused = await resolveUnresolvedLanding(store, taskId, "rollback", { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot },
            stale === null ? null : { intentId: stale.intentId, commit: stale.commit, old: stale.old });
          expect(refused).toMatchObject({ ok: false, reason: "unresolved" });
          expect(execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim()).toBe(head);
        }
        const rolled = await resolveUnresolvedLanding(store, taskId, "rollback", { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot },
          { intentId: shown.intentId, commit: shown.commit, old: shown.old });
        expect(rolled).toMatchObject({ ok: true, outcome: "rolled-back" });
        expect(execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim()).toBe(oldSha);
        expect(unresolvedLandingOf(store, taskId)).toBeNull();
      } finally {
        store.close();
      }
    }
    void initLocalMode;
  });
});

test("a file Git ignores is never replaced: landing, finishing and restoring name it and write nothing", async () => {
  const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const stop = async (name: string, act: (world: ReturnType<typeof setupCompletedTask> & { who: Parameters<typeof land>[3] }) => Promise<void>) => {
    const world = setupCompletedTask(name);
    try {
      writeFileSync(join(world.repo, ".git/info/exclude"), "feature.txt\n");
      const verified = verifyApproverStanding(world.store, "alex", world.store.accountOf("alex")!.generation, [world.repo]);
      if (!verified.ok) throw new Error("standing");
      await act({ ...world, who: { kind: "person", who: verified.who } });
    } finally { world.store.close(); }
  };
  const look = (world: ReturnType<typeof setupCompletedTask>, run?: Runner) =>
    readLanding(world.store, world.taskId, { repos: [world.repo] }, NOW, { root: world.evidenceRoot, ...(run === undefined ? {} : { git: run }) });

  await stop("so-land-ignored-", async world => {
    const old = git(world.repo, "rev-parse", "main"), ready = await look(world);
    if (!ready.ok || !("plan" in ready)) throw new Error("expected plan");
    writeFileSync(join(world.repo, "feature.txt"), "mine\n");
    expect(await look(world)).toMatchObject({ ok: false, reason: "dirty", dirtyFiles: ["feature.txt"], message: expect.stringContaining("feature.txt") });
    // It appears once the branch has moved: the branch goes back and the file stays.
    rmSync(join(world.repo, "feature.txt"));
    let planted = false;
    const run: Runner = async (file, args, options) => {
      const result = await execRun(file, args, options);
      if (!planted && args.includes("update-ref") && args.includes("refs/heads/main")) { planted = true; writeFileSync(join(world.repo, "feature.txt"), "mine\n"); }
      return result;
    };
    expect(await land(world.store, world.taskId, { key: ready.plan.key }, world.who, { repos: [world.repo] }, NOW, { root: world.evidenceRoot, git: run })).toMatchObject({ ok: false, reason: "dirty" });
    expect(planted).toBe(true);
    expect(readFileSync(join(world.repo, "feature.txt"), "utf8")).toBe("mine\n");
    expect(git(world.repo, "rev-parse", "main")).toBe(old);
  });

  // A landing cut off half way: finishing it writes the added file, restoring it writes back the removed one.
  for (const action of ["complete", "rollback"] as const) await stop(`so-land-ignored-${action}-`, async world => {
    const file = action === "complete" ? "feature.txt" : "app.txt";
    const old = git(world.repo, "rev-parse", "main"), ready = await look(world);
    if (!ready.ok || !("plan" in ready)) throw new Error("expected plan");
    let commit = world.head;
    if (action === "rollback") {
      git(world.repo, "checkout", "-q", "toolroll/t-land-1"); git(world.repo, "rm", "-q", "app.txt"); git(world.repo, "commit", "-qm", "Remove the file");
      commit = git(world.repo, "rev-parse", "HEAD"); git(world.repo, "checkout", "-q", "main");
      writeFileSync(join(world.repo, ".git/info/exclude"), "app.txt\n");
    }
    git(world.repo, "update-ref", "--no-deref", "refs/heads/main", commit, old);
    const { squash } = ready.plan;
    recordActionWhole(world.store.handle, { at: NOW.toISOString(), actor: "operator:alex", repo: world.repo, taskId: world.taskId, runId: ready.plan.runId, action: LAND_INTENT, outcome: "pending", source: "request" },
      { v: 1, kind: "land", key: ready.plan.key, ref: "refs/heads/main", old, commit, mode: "files", candidate: world.head, base: old, tree: squash!.tree, checkedTree: squash!.checkedTree });
    const settle = (shown: Parameters<typeof resolveUnresolvedLanding>[7]) =>
      resolveUnresolvedLanding(world.store, world.taskId, action, world.who, { repos: [world.repo] }, NOW, { root: world.evidenceRoot }, shown);
    const first = await settle(null);
    if (first.ok || !("unresolved" in first) || first.unresolved === undefined) throw new Error(`expected an unresolved landing: ${JSON.stringify(first)}`);
    // The files caught up by hand before the person chose to go back.
    if (action === "rollback") git(world.repo, "read-tree", "-m", "-u", old, commit);
    writeFileSync(join(world.repo, file), "mine\n");
    const refused = await settle({ intentId: first.unresolved.intentId, commit: first.unresolved.commit, old: first.unresolved.old });
    expect(refused).toMatchObject({ ok: false, reason: "unresolved", message: expect.stringContaining(file) });
    expect(readFileSync(join(world.repo, file), "utf8")).toBe("mine\n");
  });
});

test("only untracked files are in the way: a renamed, retyped or replaced tracked file still lands", async () => {
  const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-not-in-the-way-");
  try {
    writeFileSync(join(repo, ".git/info/exclude"), "*.log\n");
    writeFileSync(join(repo, "other.log"), "mine\n");
    const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
    if (!verified.ok) throw new Error("standing");
    const ready = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot });
    if (!ready.ok || !("plan" in ready)) throw new Error(JSON.stringify(ready));
    expect(await land(store, taskId, { key: ready.plan.key }, { kind: "person", who: verified.who }, { repos: [repo] }, NOW, { root: evidenceRoot })).toMatchObject({ ok: true, mode: "files" });
    expect(readFileSync(join(repo, "other.log"), "utf8")).toBe("mine\n");
    // Each shape below, asked of the check itself.
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const run = async (args: readonly string[]) => execRun("git", [...args], { cwd: repo });
    const from = git("rev-parse", "HEAD");
    mkdirSync(join(repo, "folder")); writeFileSync(join(repo, "folder/one.txt"), "1\n"); git("add", "folder"); git("commit", "-qm", "A folder");
    const withFolder = git("rev-parse", "HEAD");
    git("mv", "app.txt", "APP.txt"); git("rm", "-qr", "folder"); writeFileSync(join(repo, "folder"), "a file now\n"); git("add", "folder"); git("commit", "-qm", "Rename and replace");
    const to = git("rev-parse", "HEAD");
    git("checkout", "-q", withFolder);
    expect(await untrackedInTheWay(run, repo, withFolder, to)).toBeNull();
    // An ignored file inside a folder the update turns into a file would go with it.
    writeFileSync(join(repo, "folder/notes.log"), "mine\n");
    expect(await untrackedInTheWay(run, repo, withFolder, to)).toMatchObject({ dirtyFiles: ["folder/notes.log"] });
    // The same when only the folder's letters differ, which many Macs treat as one folder.
    if (existsSync(join(repo, "FOLDER"))) {
      const blob = git("rev-parse", `${to}:folder`), index = { ...process.env, GIT_INDEX_FILE: join(repo, ".git/other-index") };
      const plumb = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: index }).trim();
      plumb("read-tree", from); plumb("update-index", "--add", "--cacheinfo", `100644,${blob},FOLDER`);
      const upper = git("commit-tree", "-p", withFolder, "-m", "Upper case", plumb("write-tree"));
      expect(await untrackedInTheWay(run, repo, withFolder, upper)).toMatchObject({ dirtyFiles: ["FOLDER/notes.log"] });
    }
    // A name that can't be read back exactly is refused, not skipped.
    const odd: typeof run = async args => ({ ...await run(args), ...(args.includes("--diff-filter=A") ? { stdout: "a\uFFFDb\0" } : {}) });
    expect(await untrackedInTheWay(odd, repo, withFolder, to)).toMatchObject({ ok: false, reason: "git" });
    // An ignored file where the update needs a folder.
    rmSync(join(repo, "folder"), { recursive: true }); git("checkout", "-q", "-f", from);
    writeFileSync(join(repo, ".git/info/exclude"), "folder\n"); writeFileSync(join(repo, "folder"), "mine\n");
    expect(await untrackedInTheWay(run, repo, from, withFolder)).toMatchObject({ dirtyFiles: ["folder"] });
  } finally { store.close(); }
});

test("a HEAD.lock Toolroll left after a crash is removed by recovery; a git command's own lock is never touched", async () => {
  const { withHeadLock } = await import("./local-landing.js");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-headlock-")));
  try {
    const path = join(dir, "HEAD.lock");
    await expect(withHeadLock(dir, async () => {
      expect(readFileSync(path, "utf8")).toMatch(new RegExp("^toolroll-land " + process.pid + " [0-9a-f-]{36}\\n$"));
      releaseLeftoverHeadLock(dir);
      expect(existsSync(path)).toBe(true);
      throw Error("failed checkout");
    })).rejects.toThrow("failed checkout");
    expect(existsSync(path)).toBe(false);
    await withHeadLock(dir, async () => {
      rmSync(path);
      writeFileSync(path, "ref: refs/heads/main\n");
    });
    expect(readFileSync(path, "utf8")).toBe("ref: refs/heads/main\n");
    rmSync(path);
    await withHeadLock(dir, async () => { writeFileSync(path, "ref: refs/heads/other\n"); });
    expect(readFileSync(path, "utf8")).toBe("ref: refs/heads/other\n");
    for (const mark of ["toolroll-land " + process.pid + "\n", "toolroll-land invalid\n"]) {
      writeFileSync(join(dir, "HEAD.lock"), mark);
      releaseLeftoverHeadLock(dir);
      expect(readFileSync(join(dir, "HEAD.lock"), "utf8")).toBe(mark);
    }
    writeFileSync(join(dir, "HEAD.lock"), "toolroll-land 2147483647\n");
    releaseLeftoverHeadLock(dir);
    expect(existsSync(join(dir, "HEAD.lock"))).toBe(false);
    writeFileSync(join(dir, "HEAD.lock"), "ref: refs/heads/main\n");
    releaseLeftoverHeadLock(dir);
    expect(existsSync(join(dir, "HEAD.lock"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
