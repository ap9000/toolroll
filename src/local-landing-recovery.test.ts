/** What a landing leaves when it is cut off or Git is busy, and how it is settled: from the queue, the console and the terminal. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { crashLanding } from "../test/landing-crash.js";
import { NOW, ORIGIN, gitIn, ownerOf, planOf, setupCompletedTask } from "../test/landing-world.js";
import { serverRequest } from "../test/server-request.js";
import { createDecisionServer } from "./serve.js";
import { initLocalMode } from "./store.js";
import { verifyApproverStanding } from "./principal.js";
import { land, needsLandingReview, pendingLocalLandOf, queueLandWhenClean, readLanding, reconcileUnfinishedLandings, releaseLeftoverHeadLock, resolveUnresolvedLanding, runPendingLocalLands, unresolvedLandingOf, withHeadLock } from "./local-landing.js";
import { EXIT, runOperate } from "./operate.js";
import type { Runner } from "./backend.js";
import { run as execRun } from "./exec.js";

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

test("a crash after completed in-place Land recovers cleanly; crash between update-ref and read-tree keeps explicit unresolved state resolved in console with zero terminal commands", async () => {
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

test("a HEAD.lock Toolroll left after a crash is removed by recovery; a git command's own lock is never touched", async () => {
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

/** Another git command holding `names` in .git, from right after main moves until `free`. */
function busyAfterRef(repo: string, ...names: string[]): { git: Runner; free: () => void } {
  const locks = names.map(name => join(repo, ".git", name));
  let taken = false;
  return {
    free: () => { for (const lock of locks) unlinkSync(lock); },
    git: async (file, args, options) => {
      const result = await execRun(file, args, options);
      if (!taken && args.includes("update-ref") && args.includes("refs/heads/main")) {
        taken = true;
        for (const lock of locks) writeFileSync(lock, "ref: refs/heads/main\n", { flag: "wx" });
      }
      return result;
    },
  };
}

test("Git busy for a moment after the branch moved: the branch goes back, and the next yes or the queue lands", async () => {
  const world = setupCompletedTask("so-land-busy-moment-");
  const { repo, store, taskId, evidenceRoot } = world, access = { repos: [repo] }, options = { root: evidenceRoot };
  try {
    const owner = ownerOf(world), plan = await planOf(world), old = gitIn(repo, "rev-parse", "main");
    const settledBack = () => {
      expect(gitIn(repo, "rev-parse", "main")).toBe(old);
      expect(needsLandingReview(store, repo, taskId)).toBe(false);
      expect(gitIn(repo, "status", "--porcelain")).toBe("");
    };
    const direct = busyAfterRef(repo, "HEAD.lock");
    expect(await land(store, taskId, { key: plan.key }, owner, access, NOW, { ...options, git: direct.git })).toMatchObject({ ok: false, reason: "busy" });
    direct.free();
    settledBack();
    // Refused before the branch moved at all.
    const lock = join(repo, ".git", "refs/heads/main.lock");
    const refused: Runner = async (file, args, opts) => {
      if (!args.includes("update-ref") || !args.includes("refs/heads/main")) return execRun(file, args, opts);
      writeFileSync(lock, "", { flag: "wx" });
      try { return await execRun(file, args, opts); } finally { rmSync(lock); }
    };
    const { key } = await planOf(world);
    expect(await land(store, taskId, { key }, owner, access, NOW, { ...options, git: refused })).toMatchObject({ ok: false, reason: "busy" });
    settledBack();
    expect((await planOf(world)).key).toBe(key);
    writeFileSync(join(repo, "wip.txt"), "wip\n");
    expect(await queueLandWhenClean(store, taskId, {}, owner, access, NOW, options)).toMatchObject({ ok: true });
    unlinkSync(join(repo, "wip.txt"));
    const queued = busyAfterRef(repo, "HEAD.lock");
    expect(await runPendingLocalLands(store, NOW, { ...options, git: queued.git })).toEqual({ landed: [], waiting: [taskId], cancelled: [] });
    queued.free();
    settledBack();
    expect(await runPendingLocalLands(store, NOW, options)).toEqual({ landed: [taskId], waiting: [], cancelled: [] });
    expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("hello world\n");
  } finally { store.close(); }
});

test("the branch moved but Git said no and can't say where it is: the landing stays open, and any task's look says so", async () => {
  const world = setupCompletedTask("so-land-unread-");
  const { dir, repo, store, taskId, evidenceRoot } = world, access = { repos: [repo] }, options = { root: evidenceRoot };
  try {
    const owner = ownerOf(world), plan = await planOf(world);
    let moved = false;
    const unread: Runner = async (file, args, opts) => {
      if (moved && args.includes("rev-parse") && args.includes("refs/heads/main^{commit}")) return { ...await execRun(file, args, opts), code: 128, stdout: "" };
      const result = await execRun(file, args, opts);
      if (!args.includes("update-ref") || !args.includes("refs/heads/main")) return result;
      moved = true;
      return { ...result, code: 128 };
    };
    expect(await land(store, taskId, { key: plan.key }, owner, access, NOW, { ...options, git: unread })).toMatchObject({ ok: false, reason: "busy" });
    expect(moved).toBe(true);
    expect(needsLandingReview(store, repo, taskId)).toBe(true);
    store.createTask({ id: "other-task", title: "Another task" }, NOW);
    store.placeTask(store.refFor("built-in", "other-task").id, repo, {}, NOW);
    const lines: string[] = [];
    expect(await runOperate("task", ["land", "other-task"], line => lines.push(line), { databaseFile: join(dir, "orders.db"), now: NOW })).toBe(EXIT.refused);
    expect(lines.join("\n")).toContain("An earlier landing in this project hasn’t finished");
    expect(await reconcileUnfinishedLandings(store, repo, owner, access, NOW, options)).toBe(true);
    expect(unresolvedLandingOf(store, taskId)).toMatchObject({ old: plan.old, commit: gitIn(repo, "rev-parse", "main") });
  } finally { store.close(); }
});

test("Git busy through the rollback too: nothing is lost, the terminal says where to finish, and the next look recovers it", async () => {
  const world = setupCompletedTask("so-land-busy-held-");
  const { dir, repo, store, taskId, evidenceRoot } = world, access = { repos: [repo] }, options = { root: evidenceRoot };
  try {
    const owner = ownerOf(world), plan = await planOf(world), old = gitIn(repo, "rev-parse", "main");
    const held = busyAfterRef(repo, "HEAD.lock", "refs/heads/main.lock");
    expect(await land(store, taskId, { key: plan.key }, owner, access, NOW, { ...options, git: held.git })).toMatchObject({ ok: false, reason: "busy" });
    expect(needsLandingReview(store, repo, taskId)).toBe(true);
    held.free();
    const lines: string[] = [];
    expect(await runOperate("task", ["land", taskId], line => lines.push(line), { databaseFile: join(dir, "orders.db"), now: NOW })).toBe(EXIT.refused);
    expect(lines.join("\n")).toContain("open the task in Toolroll and choose Land to finish or undo it");
    expect(await reconcileUnfinishedLandings(store, repo, owner, access, NOW, options)).toBe(true);
    const shown = unresolvedLandingOf(store, taskId)!;
    expect(shown).toMatchObject({ old, commit: gitIn(repo, "rev-parse", "main") });

    // Its branch is open in another folder now: going back would leave that folder on files the branch no longer has.
    const other = join(dir, "other");
    gitIn(repo, "branch", "side", old);
    gitIn(repo, "symbolic-ref", "HEAD", "refs/heads/side");
    gitIn(repo, "worktree", "add", "-q", other, "main");
    const resolve = () => resolveUnresolvedLanding(store, taskId, "rollback", owner, access, NOW, options, shown);
    expect(await resolve()).toMatchObject({ ok: false, reason: "occupied" });
    expect(gitIn(repo, "rev-parse", "main")).toBe(shown.commit);
    expect(gitIn(other, "status", "--porcelain")).toBe("");
    gitIn(repo, "worktree", "remove", other);
    expect(await resolve()).toMatchObject({ ok: true, outcome: "rolled-back" });
    expect(gitIn(repo, "rev-parse", "main")).toBe(old);
    expect(unresolvedLandingOf(store, taskId)).toBeNull();
  } finally { store.close(); }
});
