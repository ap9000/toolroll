/**
 * Companion Daemon RPC tests for "Swipe to decide" (`decide.deck`) and Roadmap Inbox triage
 * (`roadmap.move`, `roadmap.archive`, `roadmap.promote.preview`, `roadmap.promote`).
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DecideDeckRead } from "../decide-deck-types.js";
import { fileTaskProposal } from "../proposal.js";
import { createRoadmapItem } from "../roadmap.js";
import { addApprover, approvalOf, propose } from "../scope.js";
import { openStore, type Store } from "../store.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { clearPasskeyLeases } from "./passkey-gate.js";
import { createCompanionReads, type CompanionReadRuntime } from "./reads.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "./store.js";
import { CompanionWorkError, createCompanionWork } from "./work.js";

const NOW = new Date("2026-12-10T16:00:00.000Z");
const DEVICE_ID = "dev_decide_phone_01";
const KEY = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let dir: string;
let store: Store;
let repo: string;
let otherRepo: string;
let alexToken: string;

function makePrincipal(accountName = "alex", deviceId = DEVICE_ID): PairedDevicePrincipal {
  const id = store.workspaceIdentity();
  return {
    kind: "paired-device",
    deviceId,
    accountName,
    workspaceId: id.id,
    recoveryGeneration: id.recoveryGeneration,
    requestFromThisComputer: false,
  };
}

function pairDevice(accountName: string, deviceId: string, role: "approver" | "viewer" = "approver"): PairedDevicePrincipal {
  if (store.accountOf(accountName) === null) {
    const added = addApprover(store, accountName, NOW, { name: "alex", token: alexToken });
    if (!added.ok) throw new Error(`addApprover ${accountName}: ${added.reason}`);
    if (role === "viewer") {
      store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = ?").run(accountName);
    }
  }
  const account = store.accountOf(accountName)!;
  const id = store.workspaceIdentity();
  savePendingDevice(store.handle, {
    deviceId,
    accountName,
    deviceName: "iPhone",
    phoneStaticPub: Buffer.alloc(32, 1),
    deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3),
    recoveryGeneration: id.recoveryGeneration,
    accountGeneration: account.generation,
    createdAt: NOW.toISOString(),
  });
  expect(activatePendingDevice(store, deviceId, NOW)).toBe("activated");
  return makePrincipal(accountName, deviceId);
}

function makeRuntime(): CompanionReadRuntime {
  return {
    store,
    clock: () => NOW,
    evidenceRoot: join(dir, "evidence"),
    visible: (r: string | null) => r === null || r === repo || r === otherRepo,
    familyOf: (id: string) => store.taskFamilyOf(id, null, true),
    runVisible: () => true,
    taskRepoOf: (ref: number) => store.refById(ref)?.repo ?? null,
    workAccess: () => ({ principal: "operator" as const, repos: null, includeUnplaced: true, viewer: null }),
    options: {} as never,
    liveCeiling: () => ({ repos: [repo, otherRepo], roots: [dir] }),
    managedRepos: () => [repo, otherRepo],
  };
}

function seedPlan(taskId: string, title: string, touches: string[] = ["src/app.ts"]): void {
  const filed = fileTaskProposal(store, { id: taskId, title, repo, filedVia: "cli", planning: "skip" }, NOW);
  expect(filed.ok).toBe(true);
  propose(store, {
    taskId,
    goal: `Goal for ${title}`,
    touches,
    acceptance: [{ id: "c1", statement: "Works", how: null, evidence: ["manual-review"] }],
    now: NOW,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-companion-decide-"));
  mkdirSync(join(dir, "app"), { recursive: true });
  mkdirSync(join(dir, "other"), { recursive: true });
  mkdirSync(join(dir, "evidence"), { recursive: true });
  repo = realpathSync(join(dir, "app"));
  otherRepo = realpathSync(join(dir, "other"));
  store = openStore(join(dir, "store.db"));
  for (const phase of ["plan", "build", "review"] as const) {
    store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", NOW);
  }
  store.recordProviderBilling("claude", "subscription", NOW);
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("bootstrap alex");
  alexToken = alex.token;
  loadOrCreateCompanionHostKeys(store.handle, NOW);
});

afterEach(() => {
  clearPasskeyLeases(store);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("companion decide.deck and roadmap triage RPCs", () => {
  test("decide.deck enforces passkey gate when locked, allows roadmap triage, and refuses viewer", async () => {
    const phone = pairDevice("alex", DEVICE_ID);
    store.setApprovalRules(repo, { protectedPaths: ["src/auth/**"], protectProject: false, notRequester: false }, "alex", NOW);
    seedPlan("t-routine", "Update copy", ["src/copy.ts"]);
    seedPlan("t-protected", "Touch auth middleware", ["src/auth/login.ts"]);
    const rm = createRoadmapItem(store, {
      actor: { person: "alex", agent: null },
      createdVia: "console",
      provenance: "person",
      repos: null,
      includeUnscoped: true,
      role: "approver",
      now: NOW,
    }, { title: "Inbox idea", repo });
    expect(rm.ok).toBe(true);

    const reads = createCompanionReads({
      runtime: makeRuntime(),
      readWorkRows: async () => null,
      workspaceLabel: () => "MacBook",
      toolrollVersion: "0.9.160",
    });

    const lockedDeck = await reads.decideDeck!(phone, {}) as DecideDeckRead;
    expect(lockedDeck.canAct).toBe(true);
    const routineLocked = lockedDeck.cards.find(c => c.taskId === "t-routine")!;
    const protectedLocked = lockedDeck.cards.find(c => c.taskId === "t-protected")!;
    const rmCard = lockedDeck.cards.find(c => c.source === "roadmap")!;
    expect(routineLocked.swipeAllowed).toBe(false);
    expect(routineLocked.requiresAuth).toBe("passkey");
    expect(routineLocked.mainChoice?.opensPrompt).toBe("passkey");
    expect(protectedLocked.swipeAllowed).toBe(false);
    expect(protectedLocked.requiresAuth).toBe("passkey");
    expect(rmCard.swipeAllowed).toBe(true);
    expect(rmCard.upChoice?.label).toBe("Turn into task");

    const viewerPhone = pairDevice("viewer", "dev_viewer_01", "viewer");
    const viewerDeck = await reads.decideDeck!(viewerPhone, {}) as DecideDeckRead;
    expect(viewerDeck.canAct).toBe(false);
    expect(viewerDeck.cards.every(c => c.swipeAllowed === false && c.blockCode === "viewer-only")).toBe(true);
  });

  test("roadmap.move, roadmap.archive (with security-finding swipe refusal), and roadmap.promote (unapproved + idempotent)", async () => {
    const phone = pairDevice("alex", DEVICE_ID);
    const viewerPhone = pairDevice("viewer", "dev_viewer_02", "viewer");
    const work = createCompanionWork({ runtime: makeRuntime() });

    const created = createRoadmapItem(store, {
      actor: { person: "alex", agent: null },
      createdVia: "console",
      provenance: "person",
      repos: null,
      includeUnscoped: true,
      role: "approver",
      now: NOW,
    }, { title: "Polish offline banner", body: "Show last sync timestamp cleanly.", repo });
    expect(created.ok).toBe(true);
    const itemId = created.ok ? created.itemId! : "";

    const sec = createRoadmapItem(store, {
      actor: { person: "alex", agent: null },
      createdVia: "console",
      provenance: "person",
      repos: null,
      includeUnscoped: true,
      role: "approver",
      now: NOW,
    }, { title: "Check path traversal guard", repo, schemaId: "security-finding@1", fields: { severity: "high", surface: "companion" } });
    expect(sec.ok).toBe(true);
    const secId = sec.ok ? sec.itemId! : "";

    await expect(work.call(viewerPhone, "roadmap.move", { itemId, columnId: "next_up", idempotencyKey: KEY(1) }))
      .rejects.toThrow(CompanionWorkError);

    await expect(work.call(phone, "roadmap.archive", { itemId: secId, fromSwipe: true, idempotencyKey: KEY(2) }))
      .rejects.toMatchObject({ code: "security_finding" });

    const moved1 = await work.call(phone, "roadmap.move", { itemId, columnId: "next_up", version: 1, idempotencyKey: KEY(3) }) as { ok: boolean; itemVersion: number };
    expect(moved1.ok).toBe(true);
    expect(moved1.itemVersion).toBe(2);
    const movedReplay = await work.call(phone, "roadmap.move", { itemId, columnId: "next_up", version: 1, idempotencyKey: KEY(3) }) as { ok: boolean; itemVersion: number };
    expect(movedReplay.itemVersion).toBe(2);

    const preview = await work.call(phone, "roadmap.promote.preview", { itemId, repo }) as {
      itemVersion: number; proposalDigest: string; repo: string; title: string; goal: string;
      acceptance: Array<{ id: string; statement: string; how: string | null; evidence: string[] }>;
      planning: string; deliverable: string; checks: string | null; allowAdditionalTask: boolean;
    };
    const promoted = await work.call(phone, "roadmap.promote", {
      itemId,
      itemVersion: preview.itemVersion,
      proposalDigest: preview.proposalDigest,
      repo: preview.repo,
      title: preview.title,
      goal: preview.goal,
      acceptance: preview.acceptance,
      planning: preview.planning,
      deliverable: preview.deliverable,
      checks: preview.checks,
      allowAdditionalTask: preview.allowAdditionalTask,
      idempotencyKey: KEY(4),
    }) as { ok: boolean; taskId: string };
    expect(promoted.ok).toBe(true);
    expect(promoted.taskId).toBeTruthy();
    const scope = store.getScope(promoted.taskId);
    expect(scope === null || !approvalOf(scope).approved).toBe(true);

    const promotedReplay = await work.call(phone, "roadmap.promote", {
      itemId,
      itemVersion: preview.itemVersion,
      proposalDigest: preview.proposalDigest,
      repo: preview.repo,
      title: preview.title,
      goal: preview.goal,
      acceptance: preview.acceptance,
      planning: preview.planning,
      deliverable: preview.deliverable,
      checks: preview.checks,
      allowAdditionalTask: preview.allowAdditionalTask,
      idempotencyKey: KEY(4),
    }) as { ok: boolean; taskId: string };
    expect(promotedReplay.taskId).toBe(promoted.taskId);

    const archived = await work.call(phone, "roadmap.archive", { itemId, fromSwipe: true, idempotencyKey: KEY(5) }) as { ok: boolean };
    expect(archived.ok).toBe(true);
  });

  test("B3: companion harness_problem.dismiss clears reports for admitted approvers and refuses viewers/out-of-scope", async () => {
    const { openHarnessProblems, recordHarnessProblems } = await import("../harness-problems.js");
    const approverPhone = pairDevice("alex", DEVICE_ID, "approver");
    const viewerPhone = pairDevice("sam", "dev_viewer_hp", "viewer");
    const scopedRuntime: CompanionReadRuntime = {
      ...makeRuntime(),
      visible: (r: string | null) => r === repo,
      workAccess: () => ({ principal: "operator" as const, repos: [repo], includeUnplaced: false, viewer: null }),
      liveCeiling: () => ({ repos: [repo], roots: [dir] }),
      managedRepos: () => [repo],
    };
    const reads = createCompanionReads({
      runtime: scopedRuntime,
      readWorkRows: async () => null,
      liveWindows: { read: () => null },
      leadChat: null,
    });
    const work = createCompanionWork({
      runtime: scopedRuntime,
      readWorkRows: async () => null,
      liveWindows: { read: () => null },
      leadChat: null,
    });

    recordHarnessProblems(store, {
      problems: [{ kind: "credential", summary: "Token expired on iPhone deck", target: "GITHUB_TOKEN" }],
      source: { project: repo },
      agentRole: "builder",
      now: NOW,
    });
    recordHarnessProblems(store, {
      problems: [{ kind: "tool-failure", summary: "Hidden repo tool failure", target: "mcp:hidden" }],
      source: { project: otherRepo },
      agentRole: "builder",
      now: NOW,
    });
    const visibleItem = openHarnessProblems(store, { project: repo })[0]!;
    const hiddenItem = openHarnessProblems(store, { project: otherRepo })[0]!;

    // Visible in companion decide.deck with attributed quote and dismiss choice
    const deckBefore = (await reads.decideDeck!(approverPhone, {})) as DecideDeckRead;
    const hpCard = deckBefore.cards.find(c => c.id === `harness-problem:${visibleItem.id}`);
    expect(hpCard).toBeDefined();
    expect(hpCard!.title).toBe("An agent reported a problem with a credential");
    expect(hpCard!.agentQuote?.attribution).toBe("Reported by builder:");
    expect(hpCard!.mainChoice?.actKind).toBe("dismiss-harness-problem");

    // Viewer refused
    await expect(work.call(viewerPhone, "harness_problem.dismiss", { id: visibleItem.id, idempotencyKey: KEY(10) }))
      .rejects.toThrow(CompanionWorkError);
    // Out-of-scope project refused
    await expect(work.call(approverPhone, "harness_problem.dismiss", { id: hiddenItem.id, idempotencyKey: KEY(11) }))
      .rejects.toThrow(CompanionWorkError);
    expect(openHarnessProblems(store, { project: otherRepo })).toHaveLength(1);

    // Admitted approver dismisses cleanly + idempotent replay
    const res = await work.call(approverPhone, "harness_problem.dismiss", { id: visibleItem.id, idempotencyKey: KEY(12) }) as { ok: boolean; id: number; resolved: number; replayed: boolean };
    expect(res).toMatchObject({ ok: true, id: visibleItem.id, resolved: 1, replayed: false });
    const replay = await work.call(approverPhone, "harness_problem.dismiss", { id: visibleItem.id, idempotencyKey: KEY(12) }) as { ok: boolean; id: number; resolved: number; replayed: boolean };
    expect(replay).toMatchObject({ ok: true, id: visibleItem.id, resolved: 1, replayed: true });
    expect(openHarnessProblems(store, { project: repo })).toHaveLength(0);
  });
});
