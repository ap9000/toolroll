import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import fc from "fast-check";
import { afterAll, beforeAll, inject, test, vi } from "vitest";
import { PROPERTY } from "../test/property.js";
import { approveReleaseWithPasskey, mintScopePasskeyAssertion, RELEASE_NOW } from "../test/release-fixture.js";
import { presented } from "../test/route-fixture.js";
import { acquire, acquireIfReady, currentClaim, finalize, heartbeat, reap, release } from "./claim.js";
import { register } from "./runner.js";
import { effectivePolicy } from "./release-carry.js";
import { addApprover, approve, propose } from "./scope.js";
import {
  finishReleaseOperation, openStore, releaseAuthorityOfTask, releaseOperations, renewReleaseLease, reserveRelease, revokeRelease,
  RunAdmissionRefused, runReleaseOperation, takeReleaseLease, type ReleaseOperation, type ReleaseState, type Store, type TaskState,
} from "./store.js";

// Replay with TOOLROLL_CUSTODY_SEED=<printed number>. Add --mode nightly for more histories.
const seed = Number(inject("custodySeed") || randomInt(0x80000000));
const numRuns = process.env.MODE === "nightly" ? PROPERTY.numRuns : 20;
const at = (ms: number) => new Date(RELEASE_NOW.getTime() + ms);
const taskId = "build";
const repo = "/repo/statechart";
const actor = "approver";
const releaseTask = "release";
const approved = "a".repeat(40);
let store: Store;
let ref: number;
const tokens = new Map<string, string>();

beforeAll(() => {
  assert(Number.isSafeInteger(seed));
  process.stdout.write(`TOOLROLL_CUSTODY_SEED=${seed} (${numRuns} sequences per property)\n`);
  vi.setSystemTime(RELEASE_NOW);
  store = openStore(":memory:");
  store.upsertProject(repo, "project", RELEASE_NOW);
  assert(addApprover(store, actor, RELEASE_NOW).ok);
  for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", actor, RELEASE_NOW);

  // Synthetic commit and tree. The store seals the real grant and verifies the exact-action passkey.
  store.setVerifyCommand({ repo, command: "node scripts/release-check.mjs --full", timeoutMs: 60_000, approvedBy: actor }, RELEASE_NOW);
  const grant = store.liveVerifyCommand(repo)!;
  store.createTask({ id: releaseTask, title: "Release" }, RELEASE_NOW);
  assert(store.placeTask(store.refFor("built-in", releaseTask).id, repo, {}, RELEASE_NOW));
  const scope = propose(store, { taskId: releaseTask, goal: "Verify the release", candidate: approved, now: RELEASE_NOW,
    acceptance: [{ id: "check", statement: "The release check passes", how: null, evidence: ["check"] }],
    releaseTerms: {
      version: 1, repo, packageVersion: "1.0.0", branch: releaseTask, pr: 1, base: "main", approvedSha: approved, approvedTree: "b".repeat(40),
      policy: effectivePolicy(store, repo), grant: { id: grant.id, digest: grant.digest }, access: "sandboxed", expiresAt: at(60_000).toISOString(),
    },
  });
  assert(approveReleaseWithPasskey(store, releaseTask, actor, RELEASE_NOW, scope.digest).ok);
  store.createTask({ id: taskId, title: "Build the report" }, RELEASE_NOW);
  ref = store.refFor("built-in", taskId).id;
  assert(store.placeTask(ref, repo, {}, RELEASE_NOW));
  for (const name of ["first", "second"]) {
    tokens.set(name, register(store, { name, host: "test", repos: [repo], now: RELEASE_NOW }).token);
  }
});

afterAll(() => { store?.close(); vi.useRealTimers(); });

// Keep the real schema, enrolled device and signed release. Roll each synchronous history back
// to that same starting point. Only the sentinel means success. fast-check prints the failing path.
function histories<const A extends string>(actions: readonly A[], example: NoInfer<A>[], check: (steps: A[]) => void) {
  const reset = new Error("roll back");
  const steps = fc.array(fc.constantFrom(...actions), { minLength: 18, maxLength: 32 });
  fc.assert(fc.property(steps, sequence => {
    try {
      store.transact(() => { check(sequence); throw reset; });
    } catch (error) {
      if (error !== reset) throw error;
    }
  }), { seed, numRuns, examples: [[example]], endOnFailure: true });
}

// Includes unexpected writes to other tables, even when the visible state happens to be the same.
function unchanged(act: () => void) {
  const changes = store.handle.prepare("SELECT total_changes() AS n");
  const before = changes.get()!.n;
  act();
  assert.equal(changes.get()!.n, before, "unexpected store write");
}

function decision(allowed: boolean, act: () => boolean) {
  if (allowed) assert.equal(act(), true);
  else unchanged(() => assert.equal(act(), false));
}

test("only the approved plan starts a builder and retries leave every finished attempt closed", () => {
  // Each history holds its own rollback transaction around the entire run, including process settlement.
  store.knowThisMachine();
  histories(["edit", "approve", "stale", "dispatch", "dispatch", "done", "failed", "retry", "phase", "hand-back", "cancel"],
    ["dispatch", "approve", "edit", "stale", "dispatch", "approve", "dispatch", "hand-back", "dispatch",
      "failed", "phase", "retry", "dispatch", "done", "dispatch", "retry", "phase", "cancel", "approve", "dispatch"], steps => {
    let state: TaskState = "queued";
    let digest = propose(store, { taskId, goal: "Draft", now: RELEASE_NOW }).digest;
    let previous = "unseen";
    let signed: string | null = null;
    const runs: { id: number; lease: string; outcome: string | null; ended: string | null }[] = [];
    for (const [i, action] of steps.entries()) {
      const now = at(i + 1);
      const last = runs.at(-1);
      if (action === "edit") {
        const prior = presented(store, ref);
        previous = digest;
        digest = propose(store, { taskId, goal: `Change ${i}`, now }).digest;
        assert.notEqual(digest, previous);
        if (signed === previous) {
          // A dispatcher still holds the route it read before the edit.
          unchanged(() => assert.throws(() => store.startRun({
            taskRef: ref, runner: "first", leaseId: last?.lease ?? "stale", branch: taskId, worktree: repo, now, ...prior,
          }), RunAdmissionRefused));
        }
      } else if (action === "approve" || action === "stale") {
        const seen = action === "approve" ? digest : previous;
        const proof = mintScopePasskeyAssertion(store, taskId, actor, now, seen);
        const allowed = seen === digest && state !== "cancelled";
        decision(allowed, () => approve(store, taskId, actor, now, seen, "", {}, undefined, undefined, proof).ok);
        if (allowed) signed = seen;
      } else if (action === "cancel") {
        const allowed = state === "queued";
        decision(allowed, () => store.applyCancellation(taskId, { kind: "operator", text: null }, now, ["queued"]).changed);
        if (allowed) state = "cancelled";
      } else if (action === "dispatch") {
        const runner = "first", lease = `build-${i}`;
        const allowed = state === "queued" && signed === digest;
        decision(allowed, () => acquireIfReady(store, ref, runner, {
          token: tokens.get(runner)!, repo, now, newLeaseId: () => lease,
        }).ok);
        if (allowed) {
          const id = store.startRun({ taskRef: ref, runner, leaseId: lease, branch: taskId, worktree: repo, now, ...presented(store, ref) });
          assert(store.setTaskState(taskId, "running", now).ok);
          runs.push({ id, lease, outcome: null, ended: null });
          state = "running";
        }
      } else if (action === "retry") {
        const allowed = state === "failed" || state === "done";
        decision(allowed, () => store.requeueTask(taskId, actor, now).ok);
        if (allowed) state = "queued";
      } else if (action === "phase") {
        for (const run of runs) {
          const advance = () => store.setRunPhase(run.id, "agent-running", now);
          if (run.ended === null) advance();
          else unchanged(advance);
        }
      } else if (last !== undefined) {
        if (action === "hand-back") {
          const back = () => finalize(store, last.lease, { kind: "hand-back", taskId, runId: last.id, message: "Restart", now });
          if (last.ended === null) {
            assert(back().ok);
            state = "queued";
          } else {
            unchanged(() => assert.throws(back, /open attempt/));
          }
        } else {
          const complete = () => finalize(store, last.lease, { kind: "complete", state: action, now });
          if (last.ended === null) {
            assert(complete().ok);
            store.finishRun(last.id, { outcome: action === "done" ? "built" : "failed", now });
            state = action;
          } else {
            unchanged(() => {
              const result = complete();
              assert.equal(result.ok, last.outcome !== "interrupted");
              if (result.ok) assert(result.duplicate);
            });
          }
        }
        if (last.ended === null) {
          last.ended = now.toISOString();
          last.outcome = action === "hand-back" ? "interrupted" : action === "done" ? "built" : "failed";
        }
      }
      assert.equal(store.getTask(taskId)!.state, state);
      assert.equal(store.getScope(taskId)!.approvedDigest, signed);
      assert.equal(store.scopeSealed(taskId), signed === digest);
      assert.equal(store.handle.prepare("SELECT count(*) AS n FROM run WHERE task_ref = ?").get(ref)!.n, runs.length);
      for (const run of runs) {
        const row = store.getRun(run.id)!;
        assert.equal(store.proveRouteForSpawn(run.id, now).ok, run.ended === null && signed === digest);
        assert.equal(row.finishedAt, run.ended);
        assert.equal(row.outcome, run.outcome === "interrupted" ? "failed" : run.outcome);
      }
    }
  });
});

test("one runner holds the task and only its newest unreleased lease can renew", () => {
  const ttlMs = 10;
  histories(["first", "second", "tick", "expire", "beat", "old-beat", "release", "old-release", "reap"],
    ["first", "second", "tick", "beat", "expire", "second", "old-beat", "old-release", "reap",
      "release", "release", "first", "expire", "beat", "expire", "reap", "beat"], steps => {
    const leases: { id: string; runner: string; expires: number; end: "released" | "reaped" | null }[] = [];
    let time = 0;
    for (const action of steps) {
      const now = at(time);
      const latest = leases.at(-1);
      if (action === "tick" || action === "expire") {
        time += action === "tick" ? 1 : ttlMs;
      } else if (action === "first" || action === "second") {
        const id = `lease-${leases.length + 1}`;
        const free = latest?.end !== null || latest.expires <= time;
        decision(free, () => acquire(store, ref, action, { now, token: tokens.get(action)!, ttlMs, newLeaseId: () => id }).ok);
        if (free) leases.push({ id, runner: action, expires: time + ttlMs, end: null });
      } else if (action === "reap") {
        const expired = leases.filter(l => l.end === null && l.expires <= time);
        assert.deepEqual(reap(store, now).map(l => l.leaseId).sort(), expired.map(l => l.id).sort());
        for (const l of expired) l.end = "reaped";
      } else {
        const target = action.startsWith("old-") ? leases.at(-2) : latest;
        const id = target?.id ?? "unknown";
        // An expired lease may still renew until taken over or reaped.
        const owns = target?.end === null && target === latest;
        if (action.endsWith("beat")) {
          decision(owns, () => heartbeat(store, id, now, ttlMs).ok);
          if (owns) target.expires = time + ttlMs;
        } else if (target?.end === "released") {
          unchanged(() => {
            const again = release(store, id, now);
            assert(again.ok && again.duplicate);
          });
        } else {
          decision(owns, () => release(store, id, now).ok);
          if (owns) target.end = "released";
        }
      }
      const current = leases.at(-1);
      const live = current?.end === null && current.expires > time ? current : null;
      const rows = store.handle.prepare("SELECT lease_id FROM claim WHERE task_ref = ? AND released_at IS NULL AND expires_at > ?").all(ref, at(time).toISOString());
      assert.deepEqual(rows.map(row => row.lease_id), live ? [live.id] : []);
      const owner = currentClaim(store, ref, at(time));
      assert.equal(owner?.leaseId, live?.id);
      if (live) {
        assert.equal(owner!.runner, live.runner);
        assert.equal(owner!.generation, leases.length);
        assert.equal(owner!.expiresAt, at(live.expires).toISOString());
      }
    }
  });
});

test("release operations require the approved commit and are fenced across takeovers and retries", () => {
  const taskId = releaseTask;
  const authority = releaseAuthorityOfTask(store, taskId)!.authority.id;
  histories(["take", "other", "renew", "expire", "deploy", "wrong-head", "merge", "start", "old-start",
    "succeeded", "failed", "unknown", "old-finish", "revoke"],
    ["merge", "take", "merge", "wrong-head", "deploy", "expire", "other", "start", "old-finish", "failed",
      "deploy", "start", "unknown", "merge", "succeeded", "merge", "start", "succeeded", "deploy", "merge", "revoke"], steps => {
    let state: ReleaseState = "open";
    let owner: string | null = null;
    let epoch = 0, time = 0, expires = 0;
    const ttl = 100;
    const operations: Pick<ReleaseOperation, "id" | "kind" | "epoch" | "state">[] = [];
    for (const [i, action] of steps.entries()) {
      time += action === "expire" ? ttl : 1;
      const now = at(time);
      const leased = time < expires;
      const op = operations.at(-1);
      const pending = op !== undefined && (op.state === "reserved" || op.state === "running" || op.state === "unknown");
      const active = state !== "merged" && state !== "revoked";
      if (action === "take" || action === "other") {
        const allowed = !leased || owner === action;
        decision(allowed, () => takeReleaseLease(store, authority, action, now, ttl).ok);
        if (allowed) {
          if (!leased) epoch++;
          owner = action;
          expires = time + ttl;
        }
      } else if (action === "renew") {
        decision(leased, () => renewReleaseLease(store, authority, owner ?? "take", epoch, now, ttl));
        if (leased) expires = time + ttl;
      } else if (action === "revoke") {
        const allowed = state === "open" || state === "deploying";
        decision(allowed, () => revokeRelease(store, authority, actor, now).ok);
        if (allowed) state = "revoked";
      } else if (action === "deploy" || action === "wrong-head" || action === "merge") {
        const kind = action === "merge" ? "merge" : "deploy";
        const candidate = action === "wrong-head" ? "0".repeat(40) : approved;
        const id = `operation-${i}`;
        const allowed = active && leased && !pending && candidate === approved && (kind === "deploy" || state === "deploying");
        decision(allowed, () => reserveRelease(store, { authority, kind, taskId, candidate, epoch, operationId: id, now }).ok);
        if (allowed) {
          state = kind === "deploy" ? "deploying" : "merge-reserved";
          operations.push({ id, kind, epoch, state: "reserved" });
        }
      } else if (action === "start" || action === "old-start") {
        const presented = action === "start" ? epoch : epoch - 1;
        const allowed = active && leased && op?.state === "reserved" && op.epoch === epoch && presented === epoch;
        decision(allowed, () => runReleaseOperation(store, op?.id ?? "unknown", presented, now));
        if (allowed) op.state = "running";
      } else if (action !== "expire") {
        // The current epoch can reconcile even a reservation left behind by a previous owner.
        const outcome = action === "old-finish" ? "failed" : action;
        const allowed = pending && action !== "old-finish";
        decision(allowed, () => finishReleaseOperation(store, op?.id ?? "unknown", outcome, {}, now, action === "old-finish" ? epoch - 1 : epoch));
        if (allowed) {
          op.state = outcome;
          if (op.kind === "merge" && outcome !== "unknown") state = outcome === "succeeded" ? "merged" : "deploying";
        }
      }
      const saved = releaseAuthorityOfTask(store, taskId)!.authority;
      assert.equal(saved.state, state);
      assert.equal(saved.leaseOwner, owner);
      assert.equal(saved.leaseEpoch, epoch);
      assert.equal(saved.leaseExpires, owner === null ? null : at(expires).toISOString());
      assert.deepEqual(releaseOperations(store, authority).map(({ id, kind, epoch, state, candidate }) => {
        assert.equal(candidate, approved);
        return { id, kind, epoch, state };
      }), operations);
    }
  });
});
