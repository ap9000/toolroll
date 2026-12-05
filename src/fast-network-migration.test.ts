/**
 * Fast-mode project network default and one-time transactional, idempotent migration
 * (plan-v2 §Slice B #6, Codex round-2 corrected).
 */
import { describe, expect, test } from "vitest";
import { openStore } from "./store.js";
import { approve, hashPassword, propose } from "./scope.js";
import { setOwnerMode } from "./owner-mode.js";
import { FAST_PROJECT_NETWORK_DEFAULT, PROJECT_NETWORK_DEFAULT } from "./egress.js";
import { FAST_NETWORK_MIGRATION_ACTION, migrateFastModeNetworks, routeChangeOf } from "./route-change.js";
import { routeDigestOf, routeFromJson } from "./phase-routing.js";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const LATER = (ms: number) => new Date(NOW.getTime() + ms);

describe("Fast-mode project network default and migration (B6)", () => {
  test("new projects default to open + loopback: any in fast mode, and allowlist + proxy-only in secure mode", () => {
    const store = openStore(":memory:");
    try {
      store.bootstrapApproverIfNone("alex", hashPassword("pw-1"), NOW);
      store.upsertProject("/repo/new", "new", NOW);

      setOwnerMode(store, "fast", "alex", NOW);
      expect(store.projectNetwork("/repo/new")).toEqual(FAST_PROJECT_NETWORK_DEFAULT);

      setOwnerMode(store, "secure", "alex", LATER(1_000));
      expect(store.projectNetwork("/repo/new")).toEqual(PROJECT_NETWORK_DEFAULT);
    } finally {
      store.close();
    }
  });

  test("migration is transactional, idempotent, preserves recovery_network_json + ledger, rechecks unapproved & approved-unstarted scopes, and leaves custom networks and running attempts untouched", () => {
    const store = openStore(":memory:");
    try {
      const password = "owner-password-1";
      store.bootstrapApproverIfNone("alex", hashPassword(password), NOW);
      for (const phase of ["build", "plan", "review"] as const) {
        store.setPhaseConfig("installation", phase, "claude", "claude-sonnet-4-6", "alex", NOW);
      }
      // Start in secure mode so initial scopes seal the old restricted default.
      setOwnerMode(store, "secure", "alex", NOW);

      const repoDefault = "/repo/default-net";
      const repoCustom = "/repo/custom-net";
      store.upsertProject(repoDefault, "default-net", NOW);
      store.upsertProject(repoCustom, "custom-net", NOW);
      store.setProjectNetwork(repoDefault, PROJECT_NETWORK_DEFAULT, "alex", NOW);
      store.setProjectNetwork(repoCustom, { mode: "allowlist", hosts: ["api.example.com"], loopback: "proxy-only" }, "alex", NOW);

      // 1. Unapproved idle scope on repoDefault (Codex round-2 finding: must be explicitly re-filed!)
      store.createTask({ id: "t-unapproved", title: "Unapproved task" }, NOW);
      store.placeTask(store.refFor("built-in", "t-unapproved").id, repoDefault, {}, NOW);
      const unapprovedBefore = propose(store, {
        taskId: "t-unapproved",
        goal: "Do unapproved work",
        acceptance: [{ id: "c1", statement: "done", how: null, evidence: ["manual-review"] }],
        now: NOW,
      });
      expect(unapprovedBefore.profile?.network).toMatchObject({ mode: "allowlist", loopback: "proxy-only" });

      // 2. Approved-unstarted idle scope on repoDefault (must be re-scoped with route_change!)
      store.createTask({ id: "t-approved-idle", title: "Approved idle task" }, NOW);
      store.placeTask(store.refFor("built-in", "t-approved-idle").id, repoDefault, {}, NOW);
      const approvedBefore = propose(store, {
        taskId: "t-approved-idle",
        goal: "Do approved idle work",
        acceptance: [{ id: "c1", statement: "done", how: null, evidence: ["manual-review"] }],
        now: NOW,
      });
      expect(approve(store, "t-approved-idle", "alex", NOW, approvedBefore.digest, password).ok).toBe(true);
      expect(store.getScope("t-approved-idle")!.approvedProfile?.network).toMatchObject({ mode: "allowlist", loopback: "proxy-only" });

      // 3. Running attempt on repoDefault (must KEEP its sealed network and NOT be re-filed!)
      store.saveRunner({ name: "laptop", host: "here", capacity: 2, repos: [repoDefault], agents: [], registeredAt: NOW.toISOString(), heartbeatAt: NOW.toISOString(), retiredAt: null }, "0".repeat(64));
      store.createTask({ id: "t-running", title: "Running task" }, NOW);
      const runningRef = store.refFor("built-in", "t-running").id;
      store.placeTask(runningRef, repoDefault, {}, NOW);
      const runningBefore = propose(store, {
        taskId: "t-running",
        goal: "Do running work",
        acceptance: [{ id: "c1", statement: "done", how: null, evidence: ["manual-review"] }],
        now: NOW,
      });
      expect(approve(store, "t-running", "alex", NOW, runningBefore.digest, password).ok).toBe(true);
      const runningRoute = routeFromJson(store.getScope("t-running")!.approvedRouteJson ?? null)!;
      store.startRun({
        taskRef: runningRef,
        leaseId: "lease-running",
        runner: "laptop",
        branch: "toolroll/t-running",
        worktree: "/tmp/wt-running",
        route: { routeDigest: routeDigestOf(runningRoute), phase: "build", provider: "claude", model: "claude-sonnet-4-6", chosen: "recommended" },
        now: NOW,
      });

      // While still in secure mode: migration does nothing!
      expect(migrateFastModeNetworks(store, "system", LATER(1_000))).toEqual({
        ran: false,
        migrated: [],
        rescopedApproved: 0,
        rescopedUnapproved: 0,
      });

      // Switch to fast mode and run migration!
      setOwnerMode(store, "fast", "alex", LATER(2_000));
      const report = migrateFastModeNetworks(store, "alex", LATER(3_000));
      expect(report).toEqual({
        ran: true,
        migrated: [repoDefault],
        rescopedApproved: 1,
        rescopedUnapproved: 1,
      });

      // repoDefault migrated to open + any, with recovery_network_json preserved and ledger row written
      expect(store.projectNetwork(repoDefault)).toEqual(FAST_PROJECT_NETWORK_DEFAULT);
      const rawRow = store.handle.prepare("SELECT network_json, recovery_network_json FROM project_network WHERE repo = ?").get(repoDefault);
      expect(JSON.parse(String(rawRow!["recovery_network_json"]))).toEqual(PROJECT_NETWORK_DEFAULT);
      const ledgerRow = store.handle.prepare("SELECT * FROM action_ledger WHERE repo = ? AND action = 'policy changed' ORDER BY id DESC LIMIT 1").get(repoDefault);
      expect(ledgerRow).toBeDefined();

      // repoCustom was NOT migrated and kept its custom allowlist
      expect(store.projectNetwork(repoCustom)).toEqual({ mode: "allowlist", hosts: ["api.example.com"], loopback: "proxy-only" });
      const customRaw = store.handle.prepare("SELECT recovery_network_json FROM project_network WHERE repo = ?").get(repoCustom);
      expect(customRaw!["recovery_network_json"]).toBeNull();

      // Unapproved idle scope was re-filed onto open + any!
      const unapprovedAfter = store.getScope("t-unapproved")!;
      expect(unapprovedAfter.profile?.network).toMatchObject({ mode: "open", loopback: "any" });
      expect(unapprovedAfter.approvedDigest).toBeNull();

      // Approved-unstarted idle scope was re-scoped onto open + any with route_change note!
      const approvedAfter = store.getScope("t-approved-idle")!;
      expect(approvedAfter.profile?.network).toMatchObject({ mode: "open", loopback: "any" });
      expect(approvedAfter.approvedDigest).not.toBe(approvedAfter.digest);
      expect(routeChangeOf(store, "t-approved-idle")).toMatch(/reach any host/i);

      // Running attempt kept its sealed allowlist + proxy-only network untouched!
      const runningAfter = store.getScope("t-running")!;
      expect(runningAfter.digest).toBe(runningBefore.digest);
      expect(runningAfter.approvedDigest).toBe(runningBefore.digest);
      expect(runningAfter.approvedProfile?.network).toMatchObject({ mode: "allowlist", loopback: "proxy-only" });

      // Idempotent: calling migration a second time does nothing!
      const second = migrateFastModeNetworks(store, "alex", LATER(4_000));
      expect(second).toEqual({ ran: false, migrated: [], rescopedApproved: 0, rescopedUnapproved: 0 });
      const markerCount = Number(store.handle.prepare("SELECT count(*) AS n FROM action_ledger WHERE action = ?").get(FAST_NETWORK_MIGRATION_ACTION)!["n"]);
      expect(markerCount).toBe(1);
    } finally {
      store.close();
    }
  });
});
