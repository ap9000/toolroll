/**
 * An ACP agent check's record (docs/plans/acp-adapter.md § Layer E): claimed by one watch of its runner, one running
 * per runner, two steps consumed in order and graded, and published — with its attestation — only while everything
 * still holds. Every write is a compare-and-swap: a stale, expired or foreign actor changes nothing.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { runAcpChecks } from "./acp-check.js";
import { acquire } from "./claim.js";
import type { LaunchNetwork } from "./invoke.js";
import { register } from "./runner.js";
import { MAX_WATCH_LEASE_MS, openStore, type Store } from "./store.js";
import { WorktreePool } from "./worktree.js";

const T0 = new Date("2026-10-19T12:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const RUNNER = "mac";
const REPO = "/checks";
const WATCH = { repo: REPO, owner: "watch-a" };
let store: Store;

beforeEach(() => {
  store = openStore(":memory:");
  register(store, { name: RUNNER, host: "test", capacity: 9, repos: [REPO], now: T0, newToken: () => "tok" });
  const leased = store.acquireWatchLease(RUNNER, REPO, WATCH.owner, 60 * 60_000, T0);
  if (!leased.ok) throw new Error("watch");
});
afterEach(() => store.close());

const attestation = { provider: "opencode", runner: RUNNER, launch: { file: "/opt/oc", prefix: [], bindings: [{ role: "launcher" as const, path: "/opt/oc", sha256: "a".repeat(64), dev: 1, ino: 2, ctimeMs: 3, size: 4 }] }, agent: { name: "OpenCode", version: "1.18.18" }, cliVersion: "1.18.18", models: ["opencode/big-pickle"], checks: ["session-ok", "session-stop"], recordedBy: "alex" };

/** A task and two finished check runs bound to the request. */
function runs(id: number): [number, number] {
  store.createTask({ id: `check-${id}`, title: "Check OpenCode" }, T0);
  const ref = store.refFor("built-in", `check-${id}`).id;
  store.placeTask(ref, REPO);
  const took = acquire(store, ref, RUNNER, { now: T0, token: "tok", newLeaseId: () => `lease-${id}`, ttlMs: 3_600_000 });
  if (!took.ok) throw new Error(took.reason);
  expect(store.bindAcpCheck(id, { taskRef: ref, launchJson: JSON.stringify(attestation.launch), leaseId: `lease-${id}` }, T0)).toBe(true);
  const start = () => store.startRun({ taskRef: ref, leaseId: `lease-${id}`, runner: RUNNER, branch: "check", worktree: "/w", route: { routeDigest: "legacy", phase: "build", provider: "opencode", model: "opencode/big-pickle", chosen: "legacy" }, now: T0 });
  const one = start();
  expect(store.consumeAcpCheckStep(id, 2, one, T0)).toBe(false); // out of order
  expect(store.consumeAcpCheckStep(id, 1, one, T0)).toBe(true);
  expect(store.consumeAcpCheckStep(id, 1, one, T0)).toBe(false); // once
  store.finishRun(one, { outcome: "refused", reason: "agent-check", now: T0 });
  const two = start();
  expect(store.consumeAcpCheckStep(id, 2, two, T0)).toBe(false); // step 1 not passed yet
  expect(store.passAcpCheckStep(id, 1, two, T0)).toBe(false); // not step 1's run
  expect(store.passAcpCheckStep(id, 1, one, T0)).toBe(true);
  expect(store.consumeAcpCheckStep(id, 2, two, T0)).toBe(true);
  store.finishRun(two, { outcome: "refused", reason: "agent-check", now: T0 });
  return [one, two];
}

test("a check is claimed by one watch, one at a time per runner, and publishes its attestation only when both steps passed", () => {
  const first = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "opencode/big-pickle", by: "alex" }, T0);
  const second = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "opencode/big-pickle", by: "alex" }, T0);
  expect(store.claimAcpCheck(RUNNER, WATCH, T0)?.id).toBe(first);
  expect(store.claimAcpCheck(RUNNER, WATCH, T0)).toBeNull(); // one running per runner
  const [, two] = runs(first);
  expect(store.publishAcpCheck(first, attestation, T0)).toBe(false); // step 2 not passed
  expect(store.passAcpCheckStep(first, 2, two, T0)).toBe(true);
  expect(store.publishAcpCheck(first, { ...attestation, models: ["other/model"] }, T0)).toBe(false); // not the model checked
  expect(store.acpAttestationFor("opencode", RUNNER)).toBeNull();
  expect(store.publishAcpCheck(first, attestation, T0)).toBe(true);
  expect(store.acpCheck(first)).toMatchObject({ state: "passed" });
  expect(store.acpAttestationFor("opencode", RUNNER)).toMatchObject({ agent: { name: "OpenCode", version: "1.18.18" } });
  expect(store.publishAcpCheck(first, attestation, T0)).toBe(false); // once
  // With the first done, the next can run.
  expect(store.claimAcpCheck(RUNNER, WATCH, T0)?.id).toBe(second);
});

test("an expired check, or one whose watch no longer holds its lease, can't consume, pass or publish — and is recovered", () => {
  const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "opencode/big-pickle", by: "alex" }, T0);
  expect(store.claimAcpCheck(RUNNER, WATCH, T0)).not.toBeNull();
  const [, two] = runs(id);
  // Past its time: nothing more moves, and recovery sees it.
  expect(store.passAcpCheckStep(id, 2, two, at(31))).toBe(false);
  expect(store.publishAcpCheck(id, attestation, at(31))).toBe(false);
  expect(store.abandonedAcpChecks(RUNNER, at(31)).map(one => one.id)).toEqual([id]);
  // Within its time, but the watch lost its lease: the same. (A watch lease lasts at most MAX_WATCH_LEASE_MS, so
  // "within" is inside the lease taken at T0.)
  const within = new Date(T0.getTime() + MAX_WATCH_LEASE_MS / 2);
  expect(store.abandonedAcpChecks(RUNNER, within)).toEqual([]);
  store.handle.prepare("UPDATE watch_lease SET expires_at = ? WHERE runner = ?").run(new Date(T0.getTime() + MAX_WATCH_LEASE_MS / 4).toISOString(), RUNNER);
  expect(store.passAcpCheckStep(id, 2, two, within)).toBe(false);
  expect(store.abandonedAcpChecks(RUNNER, within).map(one => one.id)).toEqual([id]);
  expect(store.failAcpCheck(id, "interrupted", within)).toBe(true);
  expect(store.acpCheck(id)).toMatchObject({ state: "failed", result: "interrupted" });
  expect(store.acpAttestationFor("opencode", RUNNER)).toBeNull();
});

test("a pending check past its time expires untouched, and is never claimed", () => {
  const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "m", by: "alex" }, T0);
  expect(store.claimAcpCheck(RUNNER, WATCH, at(31))).toBeNull();
  expect(store.expireAcpChecks(at(31))).toBe(1);
  expect(store.acpCheck(id)).toMatchObject({ state: "expired" });
});

test("one cleanup attempt at a time per check, and it settles only once no checkout of the check's branch is left", () => {
  const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "m", by: "alex" }, T0);
  expect(store.claimAcpCheck(RUNNER, WATCH, T0)).not.toBeNull();
  runs(id);
  expect(store.failAcpCheck(id, "no", T0)).toBe(true);
  // A second watch's attempt waits while the first holds; the first may renew; a lapsed hold can be taken over.
  expect(store.holdAcpSettle(id, "a", T0, 60_000)).toBe(true);
  expect(store.holdAcpSettle(id, "b", T0, 60_000)).toBe(false);
  expect(store.holdAcpSettle(id, "a", at(0.5), 60_000)).toBe(true);
  expect(store.holdsAcpSettle(id, "b", at(0.5))).toBe(false);
  // A checkout of the check's branch keeps it open, whatever the attempt last saw.
  const ref = store.acpCheck(id)!.taskRef!;
  store.saveWorktree({ path: "/w/late", repo: REPO, branch: `toolroll/agent-check-${id}`, runner: null, taskRef: ref, createdAt: T0.toISOString(), leasedAt: T0.toISOString(), releasedAt: null, verified: true });
  expect(store.settleAcpCheck(id, "a", `toolroll/agent-check-${id}`, at(0.6))).toBe(false);
  store.handle.prepare("DELETE FROM worktree WHERE path = ?").run("/w/late");
  expect(store.settleAcpCheck(id, "b", `toolroll/agent-check-${id}`, at(0.6))).toBe(false); // not b's attempt
  expect(store.settleAcpCheck(id, "a", `toolroll/agent-check-${id}`, at(0.6))).toBe(true);
  expect(store.acpCheck(id)?.settledAt).not.toBeNull();
  // Lapsed: another attempt can take a check over (here a fresh one, unsettled).
  const other = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "m", by: "alex" }, T0);
  expect(store.claimAcpCheck(RUNNER, WATCH, T0)).not.toBeNull();
  expect(store.failAcpCheck(other, "no", T0)).toBe(true);
  expect(store.holdAcpSettle(other, "a", T0, 60_000)).toBe(true);
  expect(store.holdAcpSettle(other, "b", at(2), 60_000)).toBe(true);
});

test("a check request bound to a project is claimed only by that project's watch; an unnamed one records the claiming watch's project", () => {
  const otherRepo = "/other-project";
  register(store, { name: RUNNER, host: "test", capacity: 9, repos: [REPO, otherRepo], now: T0, newToken: () => "tok" });
  expect(store.acquireWatchLease(RUNNER, otherRepo, "watch-b", 60 * 60_000, T0).ok).toBe(true);

  const bound = store.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", repo: otherRepo, by: "alex" }, T0);
  expect(store.acpCheck(bound)?.repo).toBe(otherRepo);
  // Wrong project's watch does not claim it.
  expect(store.claimAcpCheck(RUNNER, WATCH, T0)).toBeNull();
  // Bound project's watch claims it.
  const claimedBound = store.claimAcpCheck(RUNNER, { repo: otherRepo, owner: "watch-b" }, T0);
  expect(claimedBound).toMatchObject({ id: bound, repo: otherRepo, watch: { repo: otherRepo, owner: "watch-b" } });
  store.failAcpCheck(bound, "done", T0);

  // Unnamed request records the project of the watch that claimed it.
  const unnamed = store.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", by: "alex" }, T0);
  expect(store.acpCheck(unnamed)?.repo).toBeNull();
  const claimedUnnamed = store.claimAcpCheck(RUNNER, WATCH, T0);
  expect(claimedUnnamed).toMatchObject({ id: unnamed, repo: REPO, watch: { repo: REPO, owner: WATCH.owner } });
  expect(store.acpCheck(unnamed)?.repo).toBe(REPO);
});

test("antigravity check on darwin uses the project's network: loopback='any' reaches invokeAgent, loopback='proxy-only' fails clearly", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-acp-net-")));
  const repoA = join(dir, "my-app");
  const bin = join(dir, "bin");
  try {
    mkdirSync(repoA, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repoA, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repoA, "README.md"), "hi\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    copyFileSync(join(import.meta.dirname, "..", "test", "fixtures", "fake-acp-agent.mjs"), join(bin, "agy"));
    chmodSync(join(bin, "agy"), 0o755);

    const fileStore = openStore(join(dir, "state.db"));
    try {
      const now = new Date();
      register(fileStore, { name: RUNNER, host: "test", capacity: 9, repos: [repoA], now, newToken: () => "tok" });
      expect(fileStore.acquireWatchLease(RUNNER, repoA, "watch-a", 60 * 60_000, now).ok).toBe(true);
      const pool = new WorktreePool(fileStore, { root: join(dir, "worktrees") });
      const env = { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` };

      // 1. Default network (loopback: "proxy-only") refuses cleanly on darwin with project name and Settings path, no terminal command.
      const blockedId = fileStore.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", repo: repoA, by: "alex" }, now);
      let invoked = false;
      await runAcpChecks({
        store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, platform: "darwin",
        invoke: async () => { invoked = true; return { kind: "refused", reason: "containment", providerVersion: null, diagnostic: "unexpected" }; },
      });
      expect(invoked).toBe(false);
      const blocked = fileStore.acpCheck(blockedId)!;
      expect(blocked.state).toBe("failed");
      expect(blocked.result).toContain("my-app");
      expect(blocked.result).toContain("allow local services for this project in Settings → Projects → Network");
      expect(blocked.result).not.toMatch(/`toolroll|\btoolroll\s+/);

      // 2. Project with loopback: "any" reaches invokeAgent with that exact network policy.
      fileStore.setProjectNetwork(repoA, { mode: "allowlist", hosts: [], loopback: "any" }, "alex", now);
      const okId = fileStore.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", repo: repoA, by: "alex" }, now);
      const seenNetworks: Array<LaunchNetwork | undefined> = [];
      await runAcpChecks({
        store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, platform: "darwin",
        invoke: async (_s, _r, _spec, _inv, opts) => {
          seenNetworks.push(opts?.network);
          return { kind: "refused" as const, reason: "stopped" as const, providerVersion: null, diagnostic: "stopped by test spy" };
        },
      });
      expect(seenNetworks.length).toBe(1);
      expect(seenNetworks[0]).toMatchObject({ policy: { mode: "allowlist", loopback: "any" } });
      expect(fileStore.acpCheck(okId)?.repo).toBe(repoA);
    } finally {
      fileStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
