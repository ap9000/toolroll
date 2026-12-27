/**
 * P2.5 must-refuse rules, against the real store: a sealed route is exact, so a change of configuration seals nothing and
 * dispatches nothing; Toolroll proposes the new exact route itself with one line; an Approve whose line doesn't describe
 * the proposed route digest refuses.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { addApprover, approve, approvalOf, propose } from "./scope.js";
import { diagnoseTaskDispatch, scopeApprovedForDispatch, taskReadinessBlocker } from "./dispatch.js";
import { holdStaleApproval } from "./dispose.js";
import { legOf, routeFromJson } from "./phase-routing.js";
import { acquire } from "./claim.js";
import { eligibleModelChangeTasks, networkChangeWords, proposeNetworkChanges, proposeNewRoute, rerouteReplyWords, rerouteWaitingTasks, routeChangeOf, routeChangeWords, routeLegacyPlans } from "./route-change.js";
import { register } from "./runner.js";
import { planCardText } from "./chat-decide.js";

const REPO = "/repos/shop";
const NOW = new Date("2026-11-06T12:00:00.000Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);
let dir: string, store: Store, password: string, ref: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-route-"));
  store = openStore(join(dir, "orders.db"));
  const owner = addApprover(store, "owner", NOW);
  if (!owner.ok) throw new Error("owner");
  password = owner.token;
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "owner", NOW);
  register(store, { name: "worker", host: "fixture", capacity: 2, repos: [REPO], now: NOW, newToken: () => "tok" });
  store.createTask({ id: "t", title: "t" }, NOW);
  ref = store.refFor("built-in", "t").id;
  store.placeTask(ref, REPO, {}, NOW);
  const scope = propose(store, { taskId: "t", goal: "Fix it.", touches: ["a.ts"], acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["check"] }], now: NOW });
  const yes = approve(store, "t", "owner", NOW, scope.digest, password);
  if (!yes.ok) throw new Error(yes.reason);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const changeRoute = () => store.setPhaseConfig("installation", "build", "claude", "opus", "owner", later(1));
const stale = () => holdStaleApproval(store, { taskRef: ref, taskId: "t", message: "routing moved" }, later(2));

describe("the new route", () => {
  test("an effort-only change leaves the approval intact until re-routing requests fresh approval", () => {
    const before = store.getScope("t")!;
    store.setPhaseConfig("installation", "build", "claude", "sonnet", "owner", later(1), "max");
    expect(store.getScope("t")!.approvedRouteJson).toBe(before.approvedRouteJson);
    expect(approvalOf(store.getScope("t")).approved).toBe(true);
    const changedSlots = [{ phase: "build", tier: "routine" }] as const;
    expect(eligibleModelChangeTasks(store, "installation", later(2), { changedSlots })).toMatchObject([{ taskId: "t", changedPhases: ["build"] }]);
    expect(rerouteWaitingTasks(store, "installation", later(3), { changedSlots }).moved).toHaveLength(1);
    const next = store.getScope("t")!;
    expect(approvalOf(next).approved).toBe(false);
    expect(next.profile?.effort).toBe("max");
    expect(next.digest).not.toBe(before.digest);
    expect(routeChangeOf(store, "t")).toContain("automatic to max");
  });

  test("a configuration change alone rewrites nothing: the sealed bytes stand", () => {
    const before = store.getScope("t")!.approvedRouteJson;
    changeRoute();
    expect(store.getScope("t")!.approvedRouteJson).toBe(before);
    expect(scopeApprovedForDispatch(store, ref, later(2))).toBe(true);
  });

  test("Toolroll proposes the exact route itself: nothing is sealed, nothing dispatches, one line and one Approve", () => {
    const sealed = store.getScope("t")!.approvedRouteJson;
    changeRoute();
    stale();
    const scope = store.getScope("t")!;
    expect(scope.approvedRouteJson).toBe(sealed);
    expect(approvalOf(scope).approved).toBe(false);
    expect(scopeApprovedForDispatch(store, ref, later(3))).toBe(false);
    expect(legOf(routeFromJson(scope.proposedRouteJson!)!, "build").model).toBe("opus");
    expect(routeChangeOf(store, "t")).toBe("The builder changes from Claude sonnet to Claude opus. Approve to continue.");
    expect(taskReadinessBlocker(store, ref, later(3))).toMatchObject({ code: "hold" });
    expect(planCardText(store, "t", scope)).toContain("The builder changes from");
    const yes = approve(store, "t", "owner", later(4), scope.digest, password);
    expect(yes.ok).toBe(true);
    expect(legOf(routeFromJson(store.getScope("t")!.approvedRouteJson!)!, "build").model).toBe("opus");
    expect(taskReadinessBlocker(store, ref, later(5))).toBeNull();
    expect(scopeApprovedForDispatch(store, ref, later(5))).toBe(true);
    expect(routeChangeOf(store, "t")).toBeNull();
  });

  test("the need says what changed", () => {
    changeRoute();
    stale();
    store.releaseOwnedHold("backoff", `stale:${ref}`);
    expect(diagnoseTaskDispatch(store, "t", later(3))).toMatchObject({ code: "needs-approval", detail: expect.stringContaining("The builder changes from") });
  });

  test("the billing change rides the line", () => {
    const route = routeFromJson(store.getScope("t")!.approvedRouteJson!)!;
    expect(routeChangeWords({ route, profile: null, authMode: "api-key" }, { route: { ...route, legs: route.legs.map(one => one.phase === "build" ? { ...one, model: "opus" } : one) } as never, authMode: "subscription" })).toContain("(API key → subscription)");
  });
});

describe("must refuse", () => {
  test("an Approve whose line doesn't describe the proposed route digest", () => {
    changeRoute();
    stale();
    const scope = store.getScope("t")!;
    store.handle.prepare("UPDATE route_change SET to_route_digest = 'other'").run();
    expect(routeChangeOf(store, "t")).toBeNull();
    expect(approve(store, "t", "owner", later(3), scope.digest, password)).toMatchObject({ ok: false, reason: "changed" });
    expect(approvalOf(store.getScope("t")).approved).toBe(false);
  });

  test("a stale digest: the route moved again after the line was shown", () => {
    changeRoute();
    stale();
    const shown = store.getScope("t")!.digest;
    store.setPhaseConfig("installation", "build", "claude", "haiku", "owner", later(3));
    proposeNewRoute(store, ref, "t", later(4));
    expect(approve(store, "t", "owner", later(5), shown, password)).toMatchObject({ ok: false, reason: "changed" });
  });

  test("a line from before an edit says nothing about the edited plan", () => {
    changeRoute();
    stale();
    propose(store, { taskId: "t", goal: "Fix something else.", touches: ["a.ts"], acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["check"] }], now: later(3) });
    expect(routeChangeOf(store, "t")).toBeNull();
  });

  test("nothing changed: nothing is proposed", () => {
    expect(proposeNewRoute(store, ref, "t", later(1))).toBeNull();
    expect(approvalOf(store.getScope("t")).approved).toBe(true);
  });

  test("a release plan keeps its own road", () => {
    store.handle.prepare("UPDATE task_scope SET candidate = ? WHERE task_id = 't'").run("a".repeat(40));
    expect(proposeNewRoute(store, ref, "t", later(1))).toBeNull();
  });
});

describe("legacy rows", () => {
  test("an unapproved row with no route is routed and waits for the same Approve; a standing old approval is left alone", () => {
    store.createTask({ id: "old", title: "old" }, NOW);
    const oldRef = store.refFor("built-in", "old").id;
    store.placeTask(oldRef, REPO, {}, NOW);
    propose(store, { taskId: "old", goal: "Old.", touches: ["b.ts"], acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["check"] }], now: NOW });
    store.handle.prepare("UPDATE task_scope SET route_era = NULL, proposed_route_json = NULL WHERE task_id = 'old'").run();
    store.handle.prepare("UPDATE task_scope SET route_era = NULL WHERE task_id = 't'").run();
    expect(routeLegacyPlans(store, later(1))).toBe(1);
    expect(routeFromJson(store.getScope("old")!.proposedRouteJson ?? null)).not.toBeNull();
    expect(routeChangeOf(store, "old")).toContain("The builder is Claude sonnet");
    expect(approvalOf(store.getScope("t")).approved).toBe(true);
  });
});

describe("a project network change", () => {
  const localOn = (at: Date) => store.setProjectNetwork(REPO, { mode: "allowlist", hosts: [], loopback: "any" }, "owner", at);

  test("an idle approved task needs approval again only where the project network still applies", () => {
    store.handle.prepare("UPDATE task SET state = 'failed' WHERE id = 't'").run();
    const before = store.getScope("t")!;
    localOn(later(1));
    expect(approvalOf(store.getScope("t")).approved).toBe(true);
    if (process.platform !== "win32") {
      const unchanged = (at: Date) => {
        expect(proposeNetworkChanges(store, REPO, at)).toBe(0);
        expect(store.getScope("t")).toEqual(before);
        expect(before.approvedProfile?.network).toEqual({ version: 1, mode: "open", hosts: [], loopback: "any" });
        expect(scopeApprovedForDispatch(store, ref, at)).toBe(true);
        expect(routeChangeOf(store, "t")).toBeNull();
      };
      unchanged(later(2));
      store.setProjectNetwork(REPO, { mode: "allowlist", hosts: [], loopback: "proxy-only" }, "owner", later(5));
      unchanged(later(6));
    } else {
      expect(proposeNetworkChanges(store, REPO, later(2))).toBe(1);
      const scope = store.getScope("t")!;
      expect(scope.goal).toBe("Fix it.");
      expect(scope.profile?.network?.loopback).toBe("any");
      expect(scope.approvedProfile?.network?.loopback).toBe("proxy-only");
      expect(approvalOf(scope).approved).toBe(false);
      expect(scopeApprovedForDispatch(store, ref, later(3))).toBe(false);
      expect(routeChangeOf(store, "t")).toBe("Builds may now reach this Mac's local services. Approve to continue.");
      // The one Approve seals exactly the proposed network.
      const yes = approve(store, "t", "owner", later(4), scope.digest, password);
      expect(yes.ok).toBe(true);
      expect(store.getScope("t")!.approvedProfile?.network?.loopback).toBe("any");
      // Turning it off again proposes the narrower network the same way.
      store.setProjectNetwork(REPO, { mode: "allowlist", hosts: [], loopback: "proxy-only" }, "owner", later(5));
      expect(proposeNetworkChanges(store, REPO, later(6))).toBe(1);
      expect(routeChangeOf(store, "t")).toBe("Builds no longer reach this Mac's local services. Approve to continue.");
    }
  });

  test("a running task, another project's task, and an unchanged network are left alone", () => {
    store.handle.prepare("UPDATE task SET state = 'running' WHERE id = 't'").run();
    localOn(later(1));
    expect(proposeNetworkChanges(store, REPO, later(2))).toBe(0);
    expect(approvalOf(store.getScope("t")).approved).toBe(true);
    store.handle.prepare("UPDATE task SET state = 'queued' WHERE id = 't'").run();
    expect(proposeNetworkChanges(store, "/repos/other", later(3))).toBe(0);
    expect(approvalOf(store.getScope("t")).approved).toBe(true);
    store.setProjectNetwork(REPO, { mode: "allowlist", hosts: [], loopback: "proxy-only" }, "owner", later(4));
    expect(proposeNetworkChanges(store, REPO, later(5))).toBe(0);
    expect(approvalOf(store.getScope("t")).approved).toBe(true);
  });

  test("the words name each change to what builds may reach", () => {
    const base = { version: 1 as const, mode: "allowlist" as const, hosts: ["api.openai.com"], loopback: "proxy-only" as const };
    expect(networkChangeWords(base, { ...base, hosts: ["api.openai.com", "api.stripe.com"] })).toEqual(["builds may now also reach api.stripe.com"]);
    expect(networkChangeWords(base, { ...base, hosts: [] })).toEqual(["builds no longer reach api.openai.com"]);
    expect(networkChangeWords(base, { ...base, mode: "open", hosts: [] })).toEqual(["builds may now reach any host"]);
    expect(networkChangeWords({ ...base, mode: "open", hosts: [] }, base)).toEqual(["builds now reach only their allowed hosts"]);
    expect(networkChangeWords(base, base)).toEqual([]);
    expect(networkChangeWords(undefined, base)).toEqual([]);
  });
});

describe("waiting tasks follow model changes", () => {
  const addTask = (id: string, repo = REPO, opts: { approve?: boolean; pinBuild?: [string, string]; pinPlan?: [string, string]; overrideBuild?: [import("./provider.js").ProviderId, string]; drafted?: boolean } = {}) => {
    store.createTask({ id, title: `Task ${id}` }, NOW);
    const taskRef = store.refFor("built-in", id).id;
    store.placeTask(taskRef, repo, {}, NOW);
    if (opts.pinBuild) store.handle.prepare("UPDATE task_ref SET agent_provider = ?, agent_model = ? WHERE id = ?").run(opts.pinBuild[0], opts.pinBuild[1], taskRef);
    if (opts.pinPlan) store.handle.prepare("UPDATE task_ref SET plan_provider = ?, plan_model = ? WHERE id = ?").run(opts.pinPlan[0], opts.pinPlan[1], taskRef);
    if (opts.overrideBuild) {
      store.editTaskRoute(taskRef, { by: "owner", authenticate: () => ({ ok: true }), override: { phase: "build", provider: opts.overrideBuild[0], model: opts.overrideBuild[1] } }, NOW);
    }
    const scope = propose(store, { taskId: id, goal: `Goal for ${id}`, touches: ["a.ts"], acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["check"] }], now: NOW });
    if (opts.drafted) store.handle.prepare("UPDATE task_ref SET plan = 'drafted' WHERE id = ?").run(taskRef);
    if (opts.approve) {
      const yes = approve(store, id, "owner", NOW, scope.digest, password);
      if (!yes.ok) throw new Error(`approve ${id}: ${yes.reason}`);
    }
    return taskRef;
  };

  test("eligible waiting tasks move (unapproved and approved-unclaimed); running, finished, claimed, archived and release tasks keep their sealed route", () => {
    const unapproved = addTask("t-unapproved", REPO, { approve: false });
    const approvedClaimed = addTask("t-claimed", REPO, { approve: true });
    const running = addTask("t-running", REPO, { approve: true });
    const finished = addTask("t-done", REPO, { approve: true });
    const failed = addTask("t-failed", REPO, { approve: true });
    const archived = addTask("t-archived", REPO, { approve: true });
    const release = addTask("t-release", REPO, { approve: false });

    // Claim t-claimed with a live lease (simulating an approved-and-claimed task).
    const took = acquire(store, approvedClaimed, "worker", { now: later(1), token: "tok", newLeaseId: () => "lease-claimed", ttlMs: 60_000 });
    if (!took.ok) throw new Error(took.reason);
    store.handle.prepare("UPDATE task SET state = 'running' WHERE id = 't-running'").run();
    store.handle.prepare("UPDATE task SET state = 'done' WHERE id = 't-done'").run();
    store.handle.prepare("UPDATE task SET state = 'failed' WHERE id = 't-failed'").run();
    store.handle.prepare("INSERT INTO task_archive (task_ref, by, by_kind, reason, at) VALUES (?, 'owner', 'person', 'archived', ?)").run(archived, NOW.toISOString());
    store.handle.prepare("UPDATE task_scope SET candidate = ? WHERE task_id = 't-release'").run("a".repeat(40));

    // Change build model from sonnet to opus.
    store.setPhaseConfig("installation", "build", "claude", "opus", "owner", later(2));
    const eligible = eligibleModelChangeTasks(store, "installation", later(3), { changedSlots: [{ phase: "build", tier: "routine" }] });
    expect(eligible.map(one => one.taskId).sort()).toEqual(["t", "t-unapproved"]);

    const res = rerouteWaitingTasks(store, "installation", later(3), { changedSlots: [{ phase: "build", tier: "routine" }] });
    expect(res.moved.map(one => one.taskId).sort()).toEqual(["t", "t-unapproved"]);
    expect(rerouteReplyWords(res)).toBe("2 waiting tasks moved to Claude opus; they need your approval again.");

    // Moved tasks are on opus and unapproved (waiting for approval again).
    for (const id of ["t", "t-unapproved"]) {
      const sc = store.getScope(id)!;
      expect(legOf(routeFromJson(sc.proposedRouteJson!)!, "build").model).toBe("opus");
      expect(approvalOf(sc).approved).toBe(false);
    }
    // Ineligible tasks kept sonnet intact.
    for (const [id, shouldBeApproved] of [["t-claimed", true], ["t-running", true], ["t-done", true], ["t-failed", true], ["t-archived", true], ["t-release", false]] as const) {
      const sc = store.getScope(id)!;
      expect(legOf(routeFromJson(sc.approvedRouteJson ?? sc.proposedRouteJson!)!, "build").model, id).toBe("sonnet");
      expect(approvalOf(sc).approved, id).toBe(shouldBeApproved);
    }
    // Re-routed tasks no longer appear as eligible to move again.
    expect(eligibleModelChangeTasks(store, "installation", later(4))).toEqual([]);
    expect(unapproved).toBeGreaterThan(0);
    expect(running).toBeGreaterThan(0);
    expect(finished).toBeGreaterThan(0);
    expect(failed).toBeGreaterThan(0);
    expect(release).toBeGreaterThan(0);
  });

  test("explicit task pins and route overrides are kept", () => {
    addTask("t-pinned", REPO, { approve: true, pinBuild: ["claude", "sonnet"] });
    addTask("t-overridden", REPO, { approve: true, overrideBuild: ["claude", "sonnet"] });
    store.setPhaseConfig("installation", "build", "claude", "opus", "owner", later(2));

    const res = rerouteWaitingTasks(store, "installation", later(3), { changedSlots: [{ phase: "build", tier: "routine" }] });
    // Only default `t` moved; pinned and overridden tasks stayed on sonnet and kept their approvals.
    expect(res.moved.map(one => one.taskId)).toEqual(["t"]);
    for (const id of ["t-pinned", "t-overridden"]) {
      const sc = store.getScope(id)!;
      expect(legOf(routeFromJson(sc.approvedRouteJson!)!, "build").model, id).toBe("sonnet");
      expect(approvalOf(sc).approved, id).toBe(true);
    }
  });

  test("an inherited installation model change propagates to inheriting projects, not projects with their own override", () => {
    const OTHER = "/repos/other";
    store.setPhaseConfig(OTHER, "build", "claude", "haiku", "owner", NOW);
    addTask("t-other", OTHER, { approve: true });

    store.setPhaseConfig("installation", "build", "claude", "opus", "owner", later(2));
    const res = rerouteWaitingTasks(store, "installation", later(3), { changedSlots: [{ phase: "build", tier: "routine" }] });
    // `t` (in REPO, inheriting installation) moved to opus; `t-other` (in OTHER, with its own build=haiku) stayed on haiku.
    expect(res.moved.map(one => one.taskId)).toEqual(["t"]);
    expect(legOf(routeFromJson(store.getScope("t")!.proposedRouteJson!)!, "build").model).toBe("opus");
    expect(legOf(routeFromJson(store.getScope("t-other")!.approvedRouteJson!)!, "build").model).toBe("haiku");
    expect(approvalOf(store.getScope("t-other")).approved).toBe(true);
  });

  test("a planner change re-plans a completed plan draft; a builder-only change keeps the drafted plan", () => {
    const draftedRef = addTask("t-drafted", REPO, { approve: false, drafted: true });
    const genBefore = store.refForId(draftedRef)!.planningGeneration;

    // Builder-only change keeps the drafted plan intact.
    store.setPhaseConfig("installation", "build", "claude", "opus", "owner", later(2));
    const buildRes = rerouteWaitingTasks(store, "installation", later(3), { changedSlots: [{ phase: "build", tier: "routine" }] });
    expect(buildRes.replanned).toBe(0);
    expect(store.refForId(draftedRef)!.plan).toBe("drafted");
    expect(store.refForId(draftedRef)!.planningGeneration).toBe(genBefore);

    // Planner change restarts planning (plan='requested', generation bumped).
    store.setPhaseConfig("installation", "plan", "claude", "opus", "owner", later(4));
    const planRes = rerouteWaitingTasks(store, "installation", later(5), { changedSlots: [{ phase: "plan", tier: "routine" }] });
    expect(planRes.moved.map(one => one.taskId)).toContain("t-drafted");
    expect(planRes.replanned).toBe(1);
    expect(rerouteReplyWords(planRes)).toContain("completed plan draft will be re-planned");
    expect(store.refForId(draftedRef)!.plan).toBe("requested");
    expect(store.refForId(draftedRef)!.planningGeneration).toBe(genBefore + 1);
  });

  test("a concurrent claim during re-route is safe: proposeNewRoute rechecks inside its transaction and leaves the claimed task sealed", () => {
    store.setPhaseConfig("installation", "build", "claude", "opus", "owner", later(2));
    // Selected as eligible before claim...
    const selected = eligibleModelChangeTasks(store, "installation", later(3), { changedSlots: [{ phase: "build", tier: "routine" }] });
    expect(selected.map(one => one.taskId)).toEqual(["t"]);

    // ...then a runner claims `t` before proposeNewRoute executes.
    const took = acquire(store, ref, "worker", { now: later(4), token: "tok", newLeaseId: () => "lease-race", ttlMs: 60_000 });
    if (!took.ok) throw new Error(took.reason);

    const moved = proposeNewRoute(store, ref, "t", later(5), { states: ["queued"], onlyUnclaimed: true, changedPhases: new Set(["build", "repair"]) });
    expect(moved).toBeNull();
    expect(approvalOf(store.getScope("t")).approved).toBe(true);
    expect(legOf(routeFromJson(store.getScope("t")!.approvedRouteJson!)!, "build").model).toBe("sonnet");
  });
});
