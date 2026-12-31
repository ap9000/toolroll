/**
 * An ACP agent check's record (docs/plans/acp-adapter.md § Layer E): claimed by one watch of its runner, one running
 * per runner, two steps consumed in order and graded, and published — with its attestation — only while everything
 * still holds. Every write is a compare-and-swap: a stale, expired or foreign actor changes nothing.
 */
import { changeCheckoutOnWrite, endedCheckout } from "../test/ended-checkout.js";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runAcpChecks, settleStrandedAcpCheck } from "./acp-check.js";
import { acquire } from "./claim.js";
import { intersectNetworks, type NetworkProfile } from "./egress.js";
import type { InvokeResult, LaunchNetwork } from "./invoke.js";
import { register, renewWatchLeaseAuthed } from "./runner.js";
import { failAbandonedAcpCheck, MAX_WATCH_LEASE_MS, openStore, shortWriterWait, type Store } from "./store.js";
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

test("publishAcpCheck accepts an effort-suffixed requested model only when the exact confirmed base model is offered", () => {
  const id = store.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon-high", by: "alex" }, T0);
  expect(store.claimAcpCheck(RUNNER, WATCH, T0)?.id).toBe(id);
  const [, two] = runs(id);
  expect(store.passAcpCheckStep(id, 2, two, T0)).toBe(true);
  const baseAttestation = { ...attestation, provider: "antigravity" as const, models: ["gemini-4-neon", "gemini-4-carbon"] };
  // Without the confirmed base model (or with a mismatched confirmed model), refuses.
  expect(store.publishAcpCheck(id, baseAttestation, T0)).toBe(false);
  expect(store.publishAcpCheck(id, baseAttestation, T0, "gemini-4-carbon")).toBe(false);
  // With the exact confirmed base model from step 1, publishes cleanly.
  expect(store.publishAcpCheck(id, baseAttestation, T0, "gemini-4-neon")).toBe(true);
  expect(store.acpAttestationFor("antigravity", RUNNER)?.models).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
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

  // Unnamed request preserves repo=null while claimed (untouched) so cross-thread requeue never pins it, then records
  // the claiming watch's project once bound to its task.
  const unnamed = store.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", by: "alex" }, T0);
  expect(store.acpCheck(unnamed)?.repo).toBeNull();
  const claimedUnnamed = store.claimAcpCheck(RUNNER, WATCH, T0);
  expect(claimedUnnamed).toMatchObject({ id: unnamed, repo: null, watch: { repo: REPO, owner: WATCH.owner } });
  expect(store.acpCheck(unnamed)?.repo).toBeNull();
  runs(unnamed);
  expect(store.acpCheck(unnamed)?.repo).toBe(REPO);
});

const windows = process.platform === "win32";
const openLaunch = { policy: { version: 1, mode: "open", hosts: [], loopback: "any" } };

test("Antigravity uses the effective network for local services even with saved project limits", async () => {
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

      // A Windows store retains the project network. Native guards always allow local services.
      const blockedId = fileStore.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", repo: repoA, by: "alex" }, now);
      const initial: Array<LaunchNetwork | undefined> = [];
      await runAcpChecks({
        store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, platform: "darwin",
        invoke: async (_s, _r, _spec, _inv, opts) => { initial.push(opts?.network); return { kind: "refused", reason: "containment", providerVersion: null, diagnostic: "test stop" }; },
      });
      expect(initial).toEqual(windows ? [] : [openLaunch]);
      const blocked = fileStore.acpCheck(blockedId)!;
      expect(blocked.state).toBe("failed");
      if (windows) {
        expect(blocked.result).toContain("my-app");
        expect(blocked.result).toContain("allow local services for this project in Settings → Projects → Network");
      } else expect(blocked.result).toBe("session-ok: the run was refused: test stop");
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
      if (windows) expect(seenNetworks[0]).toMatchObject({ policy: { mode: "allowlist", loopback: "any" } });
      else expect(seenNetworks).toEqual([openLaunch]);
      expect(fileStore.acpCheck(okId)?.repo).toBe(repoA);
    } finally {
      fileStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("intersectNetworks returns the narrowest network allowed by both policies (never widens mode, hosts or loopback)", () => {
  const openAny = { version: 1 as const, mode: "open" as const, hosts: [], loopback: "any" as const };
  const allowAny = { version: 1 as const, mode: "allowlist" as const, hosts: ["*.sub.example.com", "api.a.com"], loopback: "any" as const };
  const allowProxy = { version: 1 as const, mode: "allowlist" as const, hosts: ["api.a.com", "x.sub.example.com", "only-b.com"], loopback: "proxy-only" as const };

  expect(intersectNetworks(openAny, allowAny)).toEqual(allowAny);
  expect(intersectNetworks(allowAny, openAny)).toEqual(allowAny);
  expect(intersectNetworks(allowAny, allowProxy)).toEqual({
    version: 1,
    mode: "allowlist",
    hosts: ["api.a.com", "x.sub.example.com"],
    loopback: "proxy-only",
  });
  expect(intersectNetworks(
    { version: 1, mode: "allowlist", hosts: ["*.example.com"], loopback: "any" },
    { version: 1, mode: "allowlist", hosts: ["*.sub.example.com", "other.org"], loopback: "any" },
  )).toEqual({
    version: 1,
    mode: "allowlist",
    hosts: ["*.sub.example.com"],
    loopback: "any",
  });
});

test("ACP checks stay open across saved network changes, while Windows retains the narrowest policy", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-acp-recheck-net-")));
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

      const passStep1 = (opts?: Parameters<typeof import("./invoke.js").invokeAgent>[4]): InvokeResult => {
        if (opts?.cwd) writeFileSync(join(opts.cwd, "done.txt"), "ok\n");
        opts?.onStreamEvent?.({ acp: { sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "edit", status: "completed" } });
        return {
          kind: "ran",
          outcome: {
            code: 0, stderr: "", timedOut: false, notFound: false, sessionId: "s1", finalMessage: "ok",
            usage: { tokensIn: 1, tokensOut: 1, costUsd: 0 }, initFailed: false,
            acp: {
              agent: { name: "Antigravity", version: "1.5" }, offered: ["gemini-4-neon"],
              isolation: { fileDenied: true, envClear: true }, stop: "end_turn", exit: { how: "eof", leftover: false, timedOut: false }, protocolError: null,
            },
          },
        };
      };

      // Change the saved list between the two steps.
      fileStore.setProjectNetwork(repoA, { mode: "open", hosts: [], loopback: "any" }, "alex", now);
      fileStore.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", repo: repoA, by: "alex" }, now);
      const seenCase1: Array<LaunchNetwork | undefined> = [];
      await runAcpChecks({
        store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, platform: "darwin",
        invoke: async (_s, _r, _spec, _inv, opts) => {
          seenCase1.push(opts?.network);
          if (seenCase1.length === 1) {
            // Tighten project from open → allowlist before step 2 runs.
            fileStore.setProjectNetwork(repoA, { mode: "allowlist", hosts: ["api.example.com"], loopback: "any" }, "alex", now);
            return passStep1(opts);
          }
          return { kind: "refused", reason: "stopped", providerVersion: null, diagnostic: "stop step spy" };
        },
      });
      expect(seenCase1).toHaveLength(2);
      if (windows) {
        expect((seenCase1[0] as { policy: NetworkProfile } | undefined)?.policy).toMatchObject({ mode: "open", loopback: "any" });
        expect((seenCase1[1] as { policy: NetworkProfile } | undefined)?.policy).toMatchObject({ mode: "allowlist", loopback: "any" });
        expect((seenCase1[1] as { policy: NetworkProfile } | undefined)?.policy.hosts).toContain("api.example.com");
      } else expect(seenCase1).toEqual([openLaunch, openLaunch]);

      // Change the saved list during launch setup.
      fileStore.setProjectNetwork(repoA, { mode: "open", hosts: [], loopback: "any" }, "alex", now);
      fileStore.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", repo: repoA, by: "alex" }, now);
      const holds: Array<string | null> = [];
      await runAcpChecks({
        store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, platform: "darwin",
        invoke: async (_s, _r, _spec, _inv, opts) => {
          holds.push(opts?.networkStillHolds === undefined ? "missing" : opts.networkStillHolds());
          fileStore.setProjectNetwork(repoA, { mode: "allowlist", hosts: ["api.example.com"], loopback: "any" }, "alex", now);
          holds.push(opts?.networkStillHolds === undefined ? "missing" : opts.networkStillHolds());
          return { kind: "refused", reason: "stopped", providerVersion: null, diagnostic: "stop step spy" };
        },
      });
      expect(holds[0]).toBeNull();
      if (windows) expect(holds[1]).toMatch(/narrowed while this check was being set up/);
      else expect(holds).toEqual([null, null]);

      // Change the saved loopback setting between steps.
      fileStore.setProjectNetwork(repoA, { mode: "open", hosts: [], loopback: "any" }, "alex", now);
      const id2 = fileStore.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", repo: repoA, by: "alex" }, now);
      const seenCase2: Array<LaunchNetwork | undefined> = [];
      await runAcpChecks({
        store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, platform: "darwin",
        invoke: async (_s, _r, _spec, _inv, opts) => {
          seenCase2.push(opts?.network);
          if (seenCase2.length === 2) return { kind: "refused", reason: "stopped", providerVersion: null, diagnostic: "test stop" };
          fileStore.setProjectNetwork(repoA, { mode: "allowlist", hosts: [], loopback: "proxy-only" }, "alex", now);
          return passStep1(opts);
        },
      });
      expect(fileStore.acpCheck(id2)?.state).toBe("failed");
      if (windows) {
        expect(seenCase2).toHaveLength(1);
        expect(fileStore.acpCheck(id2)?.result).toContain("allow local services for this project in Settings → Projects → Network");
      } else {
        expect(seenCase2).toEqual([openLaunch, openLaunch]);
        expect(fileStore.acpCheck(id2)?.result).toBe("session-stop: the run was refused: test stop");
      }

      // Change the saved list during checkout creation.
      fileStore.setProjectNetwork(repoA, { mode: "open", hosts: [], loopback: "any" }, "alex", now);
      fileStore.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", repo: repoA, by: "alex" }, now);
      const realLease = pool.lease.bind(pool);
      pool.lease = async opts => {
        fileStore.setProjectNetwork(repoA, { mode: "allowlist", hosts: [], loopback: "any" }, "alex", now);
        return realLease(opts);
      };
      const seenCase3: Array<LaunchNetwork | undefined> = [];
      await runAcpChecks({
        store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, platform: "darwin",
        invoke: async (_s, _r, _spec, _inv, opts) => {
          seenCase3.push(opts?.network);
          return { kind: "refused", reason: "stopped", providerVersion: null, diagnostic: "stop step 1 spy" };
        },
      });
      pool.lease = realLease;
      expect(seenCase3).toHaveLength(1);
      if (windows) expect((seenCase3[0] as { policy: NetworkProfile } | undefined)?.policy).toMatchObject({ mode: "allowlist", loopback: "any" });
      else expect(seenCase3).toEqual([openLaunch]);

      // Remove the saved list between steps.
      fileStore.setProjectNetwork(repoA, { mode: "allowlist", hosts: ["keep.example.com"], loopback: "any" }, "alex", now);
      fileStore.requestAcpCheck({ provider: "antigravity", runner: RUNNER, model: "gemini-4-neon", repo: repoA, by: "alex" }, now);
      const seenCase4: Array<LaunchNetwork | undefined> = [];
      await runAcpChecks({
        store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, platform: "darwin",
        invoke: async (_s, _r, _spec, _inv, opts) => {
          seenCase4.push(opts?.network);
          if (seenCase4.length === 1) {
            fileStore.setProjectNetwork(repoA, { mode: "open", hosts: [], loopback: "any" }, "alex", now);
            return passStep1(opts);
          }
          return { kind: "refused", reason: "stopped", providerVersion: null, diagnostic: "stop step 2 spy" };
        },
      });
      expect(seenCase4).toHaveLength(2);
      if (windows) {
        expect((seenCase4[0] as { policy: NetworkProfile } | undefined)?.policy).toMatchObject({ mode: "allowlist", loopback: "any" });
        expect((seenCase4[1] as { policy: NetworkProfile } | undefined)?.policy).toMatchObject({ mode: "allowlist", loopback: "any" });
        expect((seenCase4[1] as { policy: NetworkProfile } | undefined)?.policy.hosts).toContain("keep.example.com");
      } else expect(seenCase4).toEqual([openLaunch, openLaunch]);
    } finally {
      fileStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("env isolation failure verdict includes /usr/bin/env exit code and bounded stderr, or notes canary output on code 0", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-acp-verdict-")));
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
    copyFileSync(join(import.meta.dirname, "..", "test", "fixtures", "fake-acp-agent.mjs"), join(bin, "opencode"));
    chmodSync(join(bin, "opencode"), 0o755);

    const fileStore = openStore(join(dir, "state.db"));
    try {
      const now = new Date();
      register(fileStore, { name: RUNNER, host: "test", capacity: 9, repos: [repoA], now, newToken: () => "tok" });
      expect(fileStore.acquireWatchLease(RUNNER, repoA, "watch-a", 60 * 60_000, now).ok).toBe(true);
      const pool = new WorktreePool(fileStore, { root: join(dir, "worktrees") });
      const env = { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` };

      const runWithIsolation = async (isolation: { fileDenied: boolean; envClear: boolean; envCode?: number; envStderr?: string }): Promise<string | null> => {
        const id = fileStore.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", repo: repoA, by: "alex" }, now);
        await runAcpChecks({
          store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env,
          invoke: async () => ({
            kind: "ran",
            outcome: {
              code: 0, stderr: "", timedOut: false, notFound: false, sessionId: "s1", finalMessage: "ok",
              usage: { tokensIn: 1, tokensOut: 1, costUsd: 0 }, initFailed: false,
              acp: { agent: { name: "Fake", version: "1" }, offered: ["fake/model"], isolation, stop: "end_turn", exit: { how: "eof", leftover: false, timedOut: false }, protocolError: null },
            },
          }),
        });
        return fileStore.acpCheck(id)?.result ?? null;
      };

      const longErr = "x".repeat(600);
      expect(await runWithIsolation({ fileDenied: true, envClear: false, envCode: 71, envStderr: `  ${longErr}  ` }))
        .toBe(`session-ok: a key the launch should shed reached the agent's environment (/usr/bin/env exited 71: ${"x".repeat(500)})`);
      expect(await runWithIsolation({ fileDenied: true, envClear: false, envCode: 1, envStderr: "" }))
        .toBe("session-ok: a key the launch should shed reached the agent's environment (/usr/bin/env exited 1)");
      expect(await runWithIsolation({ fileDenied: true, envClear: false, envCode: 0, envStderr: "" }))
        .toBe("session-ok: a key the launch should shed reached the agent's environment (it printed the canary)");
    } finally {
      fileStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a claimed ACP check that hits SQLITE_BUSY never stays stranded 'running' or blocks later checks on the runner", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-acp-busy-")));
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
    copyFileSync(join(import.meta.dirname, "..", "test", "fixtures", "fake-acp-agent.mjs"), join(bin, "opencode"));
    chmodSync(join(bin, "opencode"), 0o755);

    const dbFile = join(dir, "state.db");
    const fileStore = openStore(dbFile);
    const blocker = openStore(dbFile);
    try {
      const now = new Date();
      register(fileStore, { name: RUNNER, host: "test", capacity: 9, repos: [repoA], now, newToken: () => "tok" });
      expect(fileStore.acquireWatchLease(RUNNER, repoA, "watch-a", 60 * 60_000, now).ok).toBe(true);
      shortWriterWait(fileStore, 50);
      const pool = new WorktreePool(fileStore, { root: join(dir, "worktrees") });
      const env = { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` };

      // Subcase 1: SQLite locks AFTER claimAcpCheck and BEFORE createTask (untouched check).
      const id1 = fileStore.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, now);
      let lockNextNetwork = true;
      const realNet = fileStore.projectNetwork.bind(fileStore);
      fileStore.projectNetwork = (r: string) => {
        if (lockNextNetwork) {
          lockNextNetwork = false;
          blocker.handle.exec("BEGIN IMMEDIATE");
        }
        return realNet(r);
      };
      await expect(runAcpChecks({
        store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env,
        invoke: async () => ({ kind: "refused", reason: "stopped", providerVersion: null, diagnostic: "spy" }),
      })).rejects.toThrow(/database is locked/i);
      fileStore.projectNetwork = realNet;
      blocker.handle.exec("ROLLBACK");

      // Once DB is writable, the next pass clears the stranded untouched check (back to pending, then runs it)
      // instead of leaving it stranded 'running' and blocking later checks.
      const id2 = fileStore.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", repo: repoA, by: "alex" }, now);
      const invokedIds: number[] = [];
      const spyInvoke = async (_s: Store, _r: number, _spec: unknown, _inv: unknown, opts?: Parameters<typeof import("./invoke.js").invokeAgent>[4]): Promise<InvokeResult> => {
        if (opts?.acpCheck?.requestId !== undefined) invokedIds.push(opts.acpCheck.requestId);
        return { kind: "refused", reason: "stopped", providerVersion: null, diagnostic: "spy stop" };
      };
      await runAcpChecks({ store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, invoke: spyInvoke });
      expect(fileStore.acpCheck(id1)?.state).toBe("failed");
      expect(invokedIds).toEqual([id1]);
      await runAcpChecks({ store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, invoke: spyInvoke });
      expect(fileStore.acpCheck(id2)?.state).toBe("failed");
      expect(invokedIds).toEqual([id1, id2]);

      // Subcase 2: SQLite locks AFTER bindAcpCheck (during pool.lease), blocking both check fail write AND failAcpCheck.
      const id3 = fileStore.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", repo: repoA, by: "alex" }, now);
      const id4 = fileStore.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", repo: repoA, by: "alex" }, now);
      const realLease = pool.lease.bind(pool);
      let lockOnce = true;
      pool.lease = async opts => {
        if (lockOnce) {
          lockOnce = false;
          blocker.handle.exec("BEGIN IMMEDIATE");
          return { ok: false, reason: "git", message: "simulated checkout failure" };
        }
        return realLease(opts);
      };
      await expect(runAcpChecks({
        store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, invoke: spyInvoke,
      })).rejects.toThrow(/database is locked/i);
      pool.lease = realLease;
      blocker.handle.exec("ROLLBACK");
      // Next pass closes stranded bound check id3 as 'failed' (settled) and immediately runs id4.
      await runAcpChecks({ store: fileStore, runner: RUNNER, token: "tok", watch: { repo: repoA, owner: "watch-a" }, pool, env, invoke: spyInvoke });
      expect(fileStore.acpCheck(id3)?.state).toBe("failed");
      expect(fileStore.acpCheck(id3)?.settledAt).not.toBeNull();
      expect(fileStore.acpCheck(id4)?.state).toBe("failed");
      expect(invokedIds).toEqual([id1, id2, id4]);
    } finally {
      try { blocker.handle.exec("ROLLBACK"); } catch { /* not open */ }
      blocker.close();
      fileStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale cross-watch recovery never fails a live check revived during a lease lapse or reclaimed by another watch", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-acp-stale-rec-")));
  const repoA = join(dir, "app-a");
  const repoB = join(dir, "app-b");
  const repoC = join(dir, "app-c");
  try {
    for (const r of [repoA, repoB, repoC]) mkdirSync(r, { recursive: true });
    const dbFile = join(dir, "state.db");
    const watchBStore = openStore(dbFile);
    const watchAStore = openStore(dbFile);
    try {
      const t0 = new Date("2026-10-19T12:00:00.000Z");
      const lapsedAt = new Date(t0.getTime() + 61_000);
      register(watchAStore, { name: RUNNER, host: "test", capacity: 9, repos: [repoA, repoB, repoC], now: t0, newToken: () => "tok" });
      expect(watchAStore.acquireWatchLease(RUNNER, repoA, "watch-a", 60_000, t0).ok).toBe(true);
      expect(watchAStore.acquireWatchLease(RUNNER, repoB, "watch-b", 60 * 60_000, t0).ok).toBe(true);
      expect(watchAStore.acquireWatchLease(RUNNER, repoC, "watch-c", 60 * 60_000, t0).ok).toBe(true);
      shortWriterWait(watchBStore, 30);
      const pool = new WorktreePool(watchBStore, { root: join(dir, "worktrees") });

      // Subcase 1: Watch A claims a check and its lease briefly lapses; Watch B reads it as abandoned while Watch A
      // holds SQLite busy, Watch A revives its lease before Watch B's retry commits -> Watch B must not fail it.
      const id1 = watchAStore.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", repo: repoA, by: "alex" }, t0);
      expect(watchAStore.claimAcpCheck(RUNNER, { repo: repoA, owner: "watch-a" }, t0)?.id).toBe(id1);

      let revived = false;
      const realAbandoned = watchBStore.abandonedAcpChecks.bind(watchBStore);
      watchBStore.abandonedAcpChecks = (runner, now) => {
        const list = realAbandoned(runner, now);
        if (!revived && list.some(one => one.id === id1)) {
          revived = true;
          // Watch A revives its lease between Watch B's abandoned read and Watch B's fail write.
          const renewed = renewWatchLeaseAuthed(watchAStore, { runner: RUNNER, token: "tok", repo: repoA, owner: "watch-a", ttlMs: 60_000 }, lapsedAt);
          expect(renewed.ok).toBe(true);
        }
        return list;
      };
      await runAcpChecks({ store: watchBStore, runner: RUNNER, token: "tok", watch: { repo: repoB, owner: "watch-b" }, pool, clock: () => lapsedAt });
      expect(revived).toBe(true);
      expect(watchAStore.acpCheck(id1)).toMatchObject({ state: "running", watch: { repo: repoA, owner: "watch-a" } });
      watchBStore.abandonedAcpChecks = realAbandoned;

      // Clean up id1 so Subcase 2 can claim a fresh check on the same runner.
      watchAStore.failAcpCheck(id1, "cleanup", lapsedAt);
      watchAStore.handle.prepare("UPDATE acp_check_request SET settled_at = ? WHERE id = ?").run(lapsedAt.toISOString(), id1);

      // Subcase 2: Watch A's check appears abandoned, then Watch A releases it to 'pending' and Watch C reclaims it
      // before Watch B's write runs -> Watch B must not fail Watch C's live check.
      const t2 = new Date(lapsedAt.getTime() + 61_000);
      expect(renewWatchLeaseAuthed(watchAStore, { runner: RUNNER, token: "tok", repo: repoB, owner: "watch-b", ttlMs: 60_000 }, t2).ok).toBe(true);
      expect(renewWatchLeaseAuthed(watchAStore, { runner: RUNNER, token: "tok", repo: repoC, owner: "watch-c", ttlMs: 60_000 }, t2).ok).toBe(true);
      const id2 = watchAStore.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, lapsedAt);
      expect(watchAStore.claimAcpCheck(RUNNER, { repo: repoA, owner: "watch-a" }, lapsedAt)?.id).toBe(id2);
      // Watch A's lease lapses at t2.
      let handedOver = false;
      watchBStore.abandonedAcpChecks = (runner, now) => {
        const list = realAbandoned(runner, now);
        if (!handedOver && list.some(one => one.id === id2)) {
          handedOver = true;
          // Watch A settles its untouched check back to 'pending', and Watch C reclaims it with a live lease.
          watchAStore.handle.prepare("UPDATE acp_check_request SET state = 'pending', watch_repo = NULL, watch_owner = NULL WHERE id = ?").run(id2);
          expect(watchAStore.claimAcpCheck(RUNNER, { repo: repoC, owner: "watch-c" }, t2)?.id).toBe(id2);
        }
        return list;
      };
      await runAcpChecks({ store: watchBStore, runner: RUNNER, token: "tok", watch: { repo: repoB, owner: "watch-b" }, pool, clock: () => t2 });
      expect(handedOver).toBe(true);
      expect(watchAStore.acpCheck(id2)).toMatchObject({ state: "running", watch: { repo: repoC, owner: "watch-c" } });

      // Subcase 3: Watch C's check appears abandoned, then Watch C releases it back to 'pending' (unclaimed) before
      // Watch B's write runs -> Watch B must not fail the pending check (and must not kill it via stale recovery).
      const t3 = new Date(t2.getTime() + 61_000);
      expect(renewWatchLeaseAuthed(watchAStore, { runner: RUNNER, token: "tok", repo: repoB, owner: "watch-b", ttlMs: 60_000 }, t3).ok).toBe(true);
      // Use repo-bound check on repoC so Watch B (on repoB) won't claim it after recovery skips it.
      watchAStore.handle.prepare("UPDATE acp_check_request SET repo = ? WHERE id = ?").run(repoC, id2);
      let releasedPending = false;
      watchBStore.abandonedAcpChecks = (runner, now) => {
        const list = realAbandoned(runner, now);
        if (!releasedPending && list.some(one => one.id === id2)) {
          releasedPending = true;
          watchAStore.handle.prepare("UPDATE acp_check_request SET state = 'pending', watch_repo = NULL, watch_owner = NULL WHERE id = ?").run(id2);
        }
        return list;
      };
      await runAcpChecks({ store: watchBStore, runner: RUNNER, token: "tok", watch: { repo: repoB, owner: "watch-b" }, pool, clock: () => t3 });
      expect(releasedPending).toBe(true);
      expect(watchAStore.acpCheck(id2)).toMatchObject({ state: "pending", repo: repoC, watch: null });
    } finally {
      watchAStore.close();
      watchBStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["ended", "unreadable", "changing"])("a stranded check ends with a dead checkout holder, %s", async state => {
  const dir = mkdtempSync(join(tmpdir(), "stranded-"));
  try {
    const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, T0);
    expect(store.claimAcpCheck(RUNNER, WATCH, T0)?.id).toBe(id);
    const [, run] = runs(id);
    store.handle.prepare("UPDATE run SET outcome = NULL, finished_at = NULL WHERE id = ?").run(run);
    const marker = join(endedCheckout(store, run, dir), ".standing-orders-lease");
    if (state === "unreadable") { rmSync(marker); mkdirSync(marker); }
    expect(store.requestRunStop({ runId: run, taskRef: store.getRun(run)!.taskRef, by: "alex", via: "web" }, T0).ok).toBe(true);
    const settle = () => settleStrandedAcpCheck(store, { runner: RUNNER, watch: WATCH, id, reason: "shutdown", clock: () => T0 });
    if (state === "changing") {
      const restore = changeCheckoutOnWrite(store, run, dir);
      try { expect(await settle()).toMatchObject({ ok: false, error: { name: "SaveChanged" } }); }
      finally { restore(); }
      expect(store.getRun(run)?.outcome).toBeNull();
    }
    expect(await settle()).toMatchObject({ ok: true, outcome: "failed" });
    expect(store.getRun(run)?.outcome).toBe("refused");
    expect(store.stopOf(run)?.settledAt).toBe(state === "unreadable" ? null : T0.toISOString());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("releasing an untouched unnamed ACP check without thread-local state preserves repo=null so another project watch can claim it", async () => {
  const otherRepo = "/other-project";
  register(store, { name: RUNNER, host: "test", capacity: 9, repos: [REPO, otherRepo], now: T0, newToken: () => "tok" });
  expect(store.acquireWatchLease(RUNNER, otherRepo, "watch-b", 60 * 60_000, T0).ok).toBe(true);

  const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "fake/model", by: "alex" }, T0);
  expect(store.acpCheck(id)?.repo).toBeNull();
  // Claimed directly on the store (simulating a worker thread claiming it while the control thread has no local Set).
  expect(store.claimAcpCheck(RUNNER, WATCH, T0)?.id).toBe(id);

  // Control thread releases the untouched stranded check during shutdown without any thread-local restoreRepoNull hint.
  const settled = await settleStrandedAcpCheck(store, {
    runner: RUNNER,
    watch: WATCH,
    id,
    reason: "the watch stopped while the check was running",
    allowReleaseToPending: true,
    clock: () => T0,
  });
  expect(settled).toEqual({ ok: true, outcome: "released" });
  expect(store.acpCheck(id)).toMatchObject({ state: "pending", repo: null, watch: null });
  // Even if REPO was removed during shutdown, another project's watch on the runner can still claim the unnamed check.
  expect(store.claimAcpCheck(RUNNER, { repo: otherRepo, owner: "watch-b" }, T0)).toMatchObject({
    id,
    state: "running",
    watch: { repo: otherRepo, owner: "watch-b" },
  });
});

test("A41 failed and expired checks each notify once with recovery, without changing settled checks", () => {
  const failed = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "m", by: "alex", repo: REPO }, T0);
  expect(store.failAcpCheck(failed, "Provider refused the check", T0)).toBe(true);
  expect(store.failAcpCheck(failed, "duplicate", T0)).toBe(false);
  const expired = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "m", by: "alex" }, T0);
  expect(store.expireAcpChecks(at(31))).toBe(1);
  expect(store.expireAcpChecks(at(32))).toBe(0);
  const rows = store.handle.prepare("SELECT dedupe_key, push_class, link, body, provenance_scope, project FROM notification WHERE kind='agent-check-failed' ORDER BY id").all();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ dedupe_key: `acp-check:${failed}`, push_class: "attention", link: "/settings/agents#check-agent", provenance_scope: "project", project: REPO });
  expect(rows[1]).toMatchObject({ dedupe_key: `acp-check:${expired}`, push_class: "attention", link: "/settings/agents#check-agent", provenance_scope: "installation" });
  expect(String(rows[0]!["body"])).toContain("try again");
  expect(store.acpCheck(expired)?.result).toContain("expired");
});

test.each(["failed", "expired"] as const)("A41 %s state rolls back when its notification cannot be saved", state => {
  const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "m", by: "alex" }, T0);
  const wake = store.wakeSeq();
  const notification = vi.spyOn(store, "enqueueNotification").mockImplementation(() => { throw new Error("notification write failed"); });
  try {
    expect(() => state === "failed" ? store.failAcpCheck(id, "failure", T0) : store.expireAcpChecks(at(31))).toThrow("notification write failed");
    expect(store.acpCheck(id)?.state).toBe("pending");
    expect(store.wakeSeq()).toBe(wake);
  } finally { notification.mockRestore(); }
});

test("A41 abandoned running checks notify once atomically, bump wake, and roll back on notification failure", () => {
  const id = store.requestAcpCheck({ provider: "opencode", runner: RUNNER, model: "m", by: "alex", repo: REPO }, T0);
  const claimed = store.claimAcpCheck(RUNNER, WATCH, T0)!;
  expect(claimed.id).toBe(id);

  // Notification write failure rolls back the abandoned-check transition and wake bump.
  const wakeBefore = store.wakeSeq();
  const spy = vi.spyOn(store, "enqueueNotification").mockImplementation(() => { throw new Error("notification write failed"); });
  try {
    expect(() => failAbandonedAcpCheck(store, { id, runner: RUNNER, watch: WATCH, words: "interrupted", now: at(31) })).toThrow("notification write failed");
    expect(store.acpCheck(id)?.state).toBe("running");
    expect(store.wakeSeq()).toBe(wakeBefore);
  } finally { spy.mockRestore(); }

  // Normal settlement transitions once, notifies once with recovery link, bumps wake once, and stays quiet on repeat.
  expect(failAbandonedAcpCheck(store, { id, runner: RUNNER, watch: WATCH, words: "interrupted", now: at(31) })).toBe(true);
  const wakeAfter = store.wakeSeq();
  expect(wakeAfter).toBeGreaterThan(wakeBefore);
  expect(failAbandonedAcpCheck(store, { id, runner: RUNNER, watch: WATCH, words: "interrupted", now: at(32) })).toBe(false);
  expect(store.wakeSeq()).toBe(wakeAfter);
  const rows = store.handle.prepare("SELECT dedupe_key, push_class, link, body, provenance_scope, project FROM notification WHERE kind='agent-check-failed'").all();
  expect(rows).toEqual([
    expect.objectContaining({
      dedupe_key: `acp-check:${id}`,
      push_class: "attention",
      link: "/settings/agents#check-agent",
      provenance_scope: "project",
      project: REPO,
    }),
  ]);
});
