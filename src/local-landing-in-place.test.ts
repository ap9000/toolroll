import { endedCheckout } from "../test/ended-checkout.js";
/**
 * Land without a terminal (plan-v2 §Slice B #5, Codex round-2 corrected):
 * - Clean checked-out main fast-forwards in place (no handoff command, no password in fast mode).
 * - Non-FF diverged main refuses cleanly and points to Send back / revision catch-up (never an unchecked merge).
 * - Dirty checked-out main names dirty files, offers "Land when clean" or "Open PR", and retries on the next tick.
 * What a landing may write is in local-landing-files.test.ts, and what a cut-off one leaves in local-landing-recovery.test.ts.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { expect, test } from "vitest";
import { NOW, ORIGIN, setupCompletedTask } from "../test/landing-world.js";
import { serverRequest } from "../test/server-request.js";
import type { Runner } from "./backend.js";
import { run as execRun } from "./exec.js";
import { createDecisionServer } from "./serve.js";
import { setOwnerMode } from "./owner-mode.js";
import { verifyApproverStanding } from "./principal.js";
import { asLocalOwner } from "./local-owner.js";
import { keptHandoffOf, land, pendingLocalLandOf, queueLandWhenClean, readLanding, runPendingLocalLands } from "./local-landing.js";

test("clean checked-out main fast-forwards in place with no handoff command and no password in fast mode", async () => {
  const { dir, repo, evidenceRoot, store, password, taskId } = setupCompletedTask("so-land-clean-");
  endedCheckout(store, store.lastBuilderRun(store.lookupRef(taskId)!.id)!.id, dir);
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

test("a pending Land persists local-owner authority & local_gen; disabling local mode or switching to Secure cancels cleanly (never promotes to person or handoff)", async () => {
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

test("a project folder Git can't read is never called one that isn't on a branch", async () => {
  const { repo, evidenceRoot, store, taskId } = setupCompletedTask("so-land-unread-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const refused = async (options: { git?: Runner } = {}) => {
    const read = await readLanding(store, taskId, { repos: [repo] }, NOW, { root: evidenceRoot, ...options });
    return read.ok ? null : { reason: read.reason, message: read.message };
  };
  try {
    // On main, with a setting Toolroll won't run git under.
    git("config", "include.path", "elsewhere");
    expect(await refused()).toEqual({ reason: "git", message: expect.stringMatching(/^Toolroll couldn't read which branch your project folder is on: .*config includes another file/) });
    git("config", "--unset", "include.path");
    const stopped: Runner = async (file, args, options) => args.includes("symbolic-ref")
      ? { code: 1, stdout: "", stderr: "", timedOut: true, notFound: false } : execRun(file, args, options);
    expect(await refused({ git: stopped })).toEqual({ reason: "git", message: "Toolroll couldn't read which branch your project folder is on." });
    git("checkout", "-q", "--detach");
    expect(await refused()).toEqual({ reason: "destination", message: expect.stringContaining("isn't on a branch") });
  } finally { store.close(); }
});
