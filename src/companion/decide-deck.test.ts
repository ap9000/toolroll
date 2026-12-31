/**
 * Companion Daemon RPC tests for "Swipe to decide" (`decide.deck`) and Roadmap Inbox triage
 * (`roadmap.move`, `roadmap.archive`, `roadmap.promote.preview`, `roadmap.promote`).
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { makeTurnSpec } from "../../test/claude-chat.js";
import { enrollAndUnlock, simulatedPasskey } from "../../test/webauthn-test-support.js";
import type { DecideDeckRead } from "../decide-deck-types.js";
import { storeEvidence } from "../evidence.js";
import { renderExecutionPlanDocument } from "../plan.js";
import { fileTaskProposal } from "../proposal.js";
import { createRoadmapItem } from "../roadmap.js";
import { addApprover, approvalOf, propose } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { recordStep } from "../turbo.js";
import { canvasProjectId } from "../canvas-reads.js";
import { createCompanionActions } from "./actions.js";
import { canvasIdKey } from "./canvas.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { clearPasskeyLeases, setPasskeyApprovalWindowMinutes } from "./passkey-gate.js";
import { createCompanionReads, type CompanionReadRuntime } from "./reads.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "./store.js";
import { derivePasskeyUserHandle } from "./webauthn.js";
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
    // Only a rule of the project is a reason. A phone that is merely locked gives none.
    expect([routineLocked.passkeyFor, protectedLocked.passkeyFor]).toEqual([undefined, "protected files"]);
    store.setApprovalRules(repo, { protectedPaths: [], protectProject: true, notRequester: false }, "alex", NOW);
    expect(((await reads.decideDeck!(phone, {})) as DecideDeckRead).cards.find(c => c.taskId === "t-routine")!.passkeyFor).toBe("protected project");
    expect(rmCard.swipeAllowed).toBe(true);
    expect(rmCard.upChoice?.label).toBe("Turn into task");

    const viewerPhone = pairDevice("viewer", "dev_viewer_01", "viewer");
    const viewerDeck = await reads.decideDeck!(viewerPhone, {}) as DecideDeckRead;
    expect(viewerDeck.canAct).toBe(false);
    expect(viewerDeck.cards.every(c => c.swipeAllowed === false && c.blockCode === "viewer-only")).toBe(true);
  });

  test("the phone's cards keep to one project by its id, in the list's order, and go on past the first page", async () => {
    const phone = pairDevice("alex", DEVICE_ID), projects = ["one", "two"].map(parent => join(dir, parent, "shop"));
    for (const path of projects) mkdirSync(path, { recursive: true });
    const shops = projects.map(path => realpathSync(path)) as [string, string];
    const runtime = { ...makeRuntime(), visible: (r: string | null) => r === null || shops.includes(r), managedRepos: () => shops };
    const reads = createCompanionReads({ runtime, readWorkRows: async () => null, workspaceLabel: () => "MacBook", toolrollVersion: "0.9.266" });
    const file = (id: string, at: number, into: string) => {
      const now = new Date(NOW.getTime() - at * 1000);
      expect(fileTaskProposal(store, { id, title: `Plan ${id}`, repo: into, filedVia: "cli", planning: "skip" }, now).ok).toBe(true);
      propose(store, { taskId: id, goal: "Do it", touches: ["src/a.ts"], acceptance: [{ id: "c1", statement: "Works", how: null, evidence: ["manual-review"] }], now });
    };
    for (let i = 10; i < 52; i++) file(`t-${i}`, i, shops[0]);
    file("t-other", 5, shops[1]);
    const read = async (params: Record<string, string>) => await reads.decideDeck!(phone, params) as DecideDeckRead;
    const [first, second] = shops.map(path => canvasProjectId(path, canvasIdKey(store))) as [string, string];
    expect((await read({ project: second })).cards.map(one => one.taskId)).toEqual(["t-other"]);
    for (const [order, start] of [["newest", 10], ["oldest", 51]] as const) {
      const page = await read({ project: first, order }), rest = await read({ project: first, order, cursor: page.nextCursor! });
      expect([page.cards.length, rest.cards.length, rest.nextCursor]).toEqual([40, 2, undefined]);
      expect([...page.cards, ...rest.cards].map(one => one.taskId)).toEqual(Array.from({ length: 42 }, (_, i) => `t-${order === "newest" ? start + i : start - i}`));
    }
    await expect(read({ project: "p" + "0".repeat(16) })).rejects.toMatchObject({ code: "not_found" });
    // Access to it ended.
    runtime.visible = r => r === null || r === shops[1];
    await expect(read({ project: first })).rejects.toMatchObject({ code: "not_found" });
  });

  test("a plan card on the phone names its agent, the plan's own risk, and its size from similar finished work", async () => {
    const phone = pairDevice("alex", DEVICE_ID);
    const run = (ref: number, role: "planner" | "builder", minutes: number) => {
      const id = store.startRun({ taskRef: ref, role, leaseId: `${ref}-${role}`, runner: "fixture", branch: "work", worktree: dir, now: new Date(NOW.getTime() - minutes * 60_000),
        route: { routeDigest: "legacy", phase: role === "planner" ? "plan" : "build", provider: "codex", model: "gpt-6", chosen: "legacy" } });
      store.finishRun(id, { outcome: "built", now: NOW });
      return id;
    };
    const sized = (id: string, role: "planner" | "builder", minutes: number) => {
      store.createTask({ id, title: `Task ${id}` }, NOW);
      const ref = store.lookupRef(id)!.id;
      store.placeTask(ref, repo);
      expect(store.applySizing(id, { size: "small", risky: false, source: "person", reason: "Fixture size" }, { followPlanning: false }, NOW)).toMatchObject({ ok: true });
      const made = run(ref, role, minutes);
      propose(store, { taskId: id, goal: "Change it", touches: ["src/a.ts", "src/b.ts"], acceptance: [{ id: "c1", statement: "Works", how: null, evidence: ["check"] }], now: NOW });
      return { ref, made };
    };
    const { ref, made } = sized("t-risky", "planner", 2);
    const document = (risk: string) => Buffer.from(renderExecutionPlanDocument({ approach: "Change it.", milestones: ["Edit"], dependencies: ["None"], risks: ["None found.", risk], proof: ["Run tests"] }));
    storeEvidence(store, join(dir, "evidence"), made, "plan", "plan.md", document("People signed in now have to sign in again."), "planner", NOW);
    store.setPlanState(ref, "drafted");
    const reads = createCompanionReads({ runtime: makeRuntime(), readWorkRows: async () => null, workspaceLabel: () => "MacBook", toolrollVersion: "0.9.266" });
    const card = async () => (await reads.decideDeck!(phone, {}) as DecideDeckRead).cards.find(one => one.taskId === "t-risky")!;
    expect(await card()).toMatchObject({ provider: "codex", risk: "People signed in now have to sign in again.", size: "2 files", terms: "Claude Sonnet builds · No spending limit" });
    propose(store, { taskId: "t-risky", goal: "Change it", touches: ["src/a.ts", "src/b.ts"], acceptance: [{ id: "c1", statement: "Works", how: null, evidence: ["check"] }], budgetMicrousd: 2_000_000, now: NOW });
    expect((await card()).terms).toBe("Claude Sonnet builds · Up to $2.00 per attempt");

    for (const [id, minutes] of [["t-a", 10], ["t-b", 20], ["t-c", 60]] as const) {
      sized(id, "builder", minutes);
      store.setTaskState(id, "done", NOW);
    }
    expect((await card()).size).toBe("2 files, about 20 min");
  });

  test("a chat's next step can be allowed once from its card, only as shown and only while it waits", async () => {
    const phone = pairDevice("alex", DEVICE_ID);
    const { threadId, turnId } = makeTurnSpec({ store, repo, stateRoot: join(dir, "state"), binary: "/fake/claude", prompt: "Review totals" });
    store.handle.prepare("UPDATE direct_chat_thread SET title = 'Review totals' WHERE id = ?").run(threadId);
    const ask = (use: string, command: string) => recordStep(store, { threadId, turnId, repo, person: "alex" }, use, "Bash", { command },
      { clone: repo, cwd: repo, isDirectory: () => true, resolvePath: p => p }, NOW);
    const later = { at: NOW };
    const reads = createCompanionReads({ runtime: { ...makeRuntime(), clock: () => later.at }, readWorkRows: async () => null, workspaceLabel: () => "MacBook", toolrollVersion: "0.9.266" });
    const cards = async () => (await reads.decideDeck!(phone, {}) as DecideDeckRead).cards.filter(one => one.kind === "step");

    const first = ask("one", "npm run export-invoices");
    ask("two", "npm run send-invoices");
    const [locked, ...more] = await cards();
    // The chat takes one answer at a time, so only its first waiting step is a card.
    expect(more).toEqual([]);
    expect(locked).toMatchObject({ id: `turbo:${first.id}`, title: "Allow this step?", summary: "Review totals", href: `/direct-chats/${threadId}`, provider: "claude",
      swipeAllowed: false, blockCode: "needs-review", requiresAuth: "passkey", request: { id: first.id, digest: first.digest, hidden: false },
      mainChoice: { actKind: "allow-step", label: "Allow once", digest: first.digest, opensPrompt: "passkey" },
      otherChoices: [{ actKind: "deny-step", digest: first.digest, swipeAllowed: false, requiresAuth: "none" }] });
    expect(JSON.parse(locked!.request!.detail)).toEqual({ tool: "Bash", input: { command: "npm run export-invoices" } });

    setPasskeyApprovalWindowMinutes(store, 15);
    await enrollAndUnlock(createCompanionActions({ runtime: makeRuntime(), workspaceLabel: () => "MacBook" }), phone, simulatedPasskey(), derivePasskeyUserHandle(phone.workspaceId, "alex"));
    expect(await cards()).toMatchObject([{ swipeAllowed: false, mainChoice: { swipeAllowed: false, requiresAuth: "none", opensPrompt: "none" } }]);
    // A project that asks for a passkey every time still does.
    store.setApprovalRules(repo, { protectedPaths: ["src/auth/**"], protectProject: false, notRequester: false }, "alex", NOW);
    expect(await cards()).toMatchObject([{ swipeAllowed: false, mainChoice: { opensPrompt: "passkey" } }]);
    store.setApprovalRules(repo, { protectedPaths: [], protectProject: false, notRequester: false }, "alex", NOW);

    // What can't be read on a card opens the chat, and an expired step is no card.
    store.handle.prepare("UPDATE turbo_step SET state = 'denied'").run();
    ask("long", `echo ${"long ".repeat(400)}`);
    const [long] = await cards();
    expect(long!.mainChoice).toMatchObject({ opensPrompt: "card", requiresAuth: "none" });
    expect(long!.request).toBeUndefined();
    later.at = new Date(NOW.getTime() + 4 * 3600_000);
    expect(await cards()).toEqual([]);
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
      workspaceLabel: () => "MacBook",
      toolrollVersion: "0.9.166",
    });
    const work = createCompanionWork({
      runtime: scopedRuntime,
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
