import { approvePlan } from "./plan-approval.js";
import { stagePlanEdit } from "../test/approval-terms.js";
/**
 * Tests for the "Swipe to decide" deck projection & fail-closed rules (`src/decide-deck.ts`, `GET /engine/decide/deck`).
 *
 * Covers every "never by swipe alone" rule:
 * 1. Destructive / red choices (irreversible decision option, red danger choices)
 * 2. Anything paid (API-key billing / paid fallback chain)
 * 3. Closing a security / trust-boundary finding (review finding or security-finding@1 roadmap item)
 * 4. Answers already given elsewhere (answered decision, already-approved/voted plan, already-archived roadmap item)
 * 5. A default with an unanswered required question (task with open blocking decision, missing required roadmap schema field, no recommendation, missing project for promote)
 * 6. Anything needing a password or passkey (web password-required / protected / release; companion locked / protected / release -> opens prompt or card instead)
 * Plus: routine approve/accept/question/roadmap inbox swipeable cards, viewer-only isolation, repo scoping, and HTTP route contract.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { acquire, release } from "./claim.js";
import { decideDeckSchema } from "./contracts/engine-api.js";
import { buildDecideDeck, evaluateDecisionCard, evaluateRoadmapInboxCard } from "./decide-deck.js";
import { DECIDE_UNDO_WINDOW_MS } from "./decide-deck-types.js";
import { storeEvidence } from "./evidence.js";
import { sendFinding } from "./findings.js";
import { fileTaskProposal } from "./proposal.js";
import { createRoadmapItem, updateRoadmapItem } from "./roadmap.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { openStore, type Store } from "./store.js";
import { presented, T0 } from "../test/serve-kit.js";

let store: Store;
let evidenceRoot: string;
let worktree: string;
let repoA: string;
let repoB: string;
let builderToken: string;

const NOW = new Date(T0.getTime() + 60 * 60_000);

function setupBaseStore(): { store: Store; evidenceRoot: string; worktree: string; repoA: string; repoB: string; builderToken: string } {
  const s = openStore(":memory:");
  for (const phase of ["plan", "build", "review"] as const) {
    s.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", T0);
  }
  const ev = realpathSync(mkdtempSync(join(tmpdir(), "so-deck-ev-")));
  const wt = realpathSync(mkdtempSync(join(tmpdir(), "so-deck-wt-")));
  const rA = realpathSync(mkdtempSync(join(tmpdir(), "so-deck-a-")));
  const rB = realpathSync(mkdtempSync(join(tmpdir(), "so-deck-b-")));
  const alex = addApprover(s, "alex", T0, undefined, undefined, {}, "pw-alex-1234");
  if (!alex.ok) throw new Error("alex");
  const by = { name: "alex", token: alex.token };
  const vera = addApprover(s, "vera", T0, by);
  if (!vera.ok) throw new Error("vera");
  s.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vera'").run();
  const robin = addApprover(s, "robin", T0, by);
  if (!robin.ok) throw new Error("robin");
  s.setAccountProjects("robin", [rB], "alex", T0);
  const reg = register(s, { name: "builder-1", host: "here", capacity: 8, repos: [rA, rB], now: T0, newToken: () => "tok-b1" });
  s.recordProviderBilling("claude", "subscription", T0);
  return { store: s, evidenceRoot: ev, worktree: wt, repoA: rA, repoB: rB, builderToken: reg.token };
}

function startBuild(s: Store, wt: string, tok: string, id: string, title: string, repo: string): { ref: number; run: number; digest: string; lease: string } {
  const filed = fileTaskProposal(s, { id, title, repo, filedVia: "cli", planning: "skip" }, T0);
  if (!filed.ok) throw new Error(`${id}: ${filed.reason}`);
  propose(s, { taskId: id, goal: title, touches: ["src/app.ts"], acceptance: [{ id: "c1", statement: "Works", how: null, evidence: ["manual-review"] }], now: T0 });
  const scope = s.getScope(id)!;
  const ok = approve(s, id, "alex", T0, scope.digest, "pw-alex-1234");
  if (!ok.ok) throw new Error(`${id}: ${ok.reason}`);
  const ref = s.lookupRef(id)!.id;
  const taken = acquire(s, ref, "builder-1", { token: tok, now: T0, ttlMs: 24 * 3_600_000 });
  if (!taken.ok) throw new Error(`${id}: claim`);
  const run = s.startRun({ taskRef: ref, leaseId: taken.claim.leaseId, runner: "builder-1", branch: `toolroll/${id}`, worktree: wt, now: T0, ...presented(s, ref, "builder") });
  s.stampRun(run, { scopeDigest: scope.digest });
  return { ref, run, digest: scope.digest, lease: taken.claim.leaseId };
}

describe("Swipe to decide — fail-closed rules", () => {
  beforeAll(() => {
    const base = setupBaseStore();
    store = base.store;
    evidenceRoot = base.evidenceRoot;
    worktree = base.worktree;
    repoA = base.repoA;
    repoB = base.repoB;
    builderToken = base.builderToken;
  });

  afterAll(() => {
    store.close();
    for (const d of [evidenceRoot, worktree, repoA, repoB]) rmSync(d, { recursive: true, force: true });
  });

  test("rule 1: destructive/irreversible choice is never allowed by swipe alone", () => {
    const b = startBuild(store, worktree, builderToken, "t-irrev", "Drop legacy sessions table", repoA);
    const dec = store.saveDecision({
      run: b.run,
      urgency: "blocking",
      recap: "Legacy table unused since v4.",
      question: "Drop the legacy sessions table now?",
      recommendation: "drop",
      options: [
        { id: "drop", label: "Drop it now", consequence: "Cannot be undone.", reversible: false },
        { id: "keep", label: "Keep for now", consequence: "Uses disk space.", reversible: true },
      ],
    }, T0);
    const deck = buildDecideDeck({
      store,
      now: NOW,
      evidenceRoot,
      project: repoA,
      projects: [{ path: repoA, name: "repo-a" }],
      viewer: { name: "alex", role: "approver", via: "cookie", localOwner: true, freshAt: NOW.getTime(), repos: null, includeUnscoped: true },
      surface: "web",
    });
    const card = deck.cards.find(c => c.taskId === "t-irrev");
    expect(card).toBeDefined();
    expect(card!.kind).toBe("question");
    expect(card!.swipeAllowed).toBe(false);
    expect(card!.blockCode).toBe("destructive");
    expect(card!.reason).toMatch(/irreversible|destructive/i);
    expect(card!.mainChoice?.destructive).toBe(true);
    expect(card!.mainChoice?.tone).toBe("danger");
    expect(card!.mainChoice?.swipeAllowed).toBe(false);
    expect(card!.mainChoice?.blockCode).toBe("destructive");
    // Reversible other choice stays non-destructive and swipeable.
    expect(card!.otherChoices).toHaveLength(1);
    expect(card!.otherChoices[0]!.optionId).toBe("keep");
    expect(card!.otherChoices[0]!.swipeAllowed).toBe(true);
    expect(card!.otherChoices[0]!.destructive).toBe(false);
    void dec;
  });

  test("rule 2: anything paid (API-key billing or paid fallback chain) is never allowed by swipe alone", () => {
    const s = setupBaseStore();
    try {
      // Configure API-key billing (paid).
      s.store.recordProviderBilling("claude", "api-key", T0);
      fileTaskProposal(s.store, { id: "t-paid", title: "Refactor invoice ledger", repo: s.repoA, filedVia: "cli", planning: "skip" }, T0);
      propose(s.store, { taskId: "t-paid", goal: "Refactor invoice ledger", touches: ["src/ledger.ts"], acceptance: [{ id: "c1", statement: "Done", how: null, evidence: ["manual-review"] }], now: T0 });
      const deck = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: s.repoA,
        projects: [{ path: s.repoA, name: "repo-a" }],
        viewer: { name: "alex", role: "approver", via: "cookie", localOwner: true, freshAt: NOW.getTime(), repos: null, includeUnscoped: true },
        surface: "web",
      });
      const card = deck.cards.find(c => c.taskId === "t-paid");
      expect(card).toBeDefined();
      expect(card!.kind).toBe("plan");
      expect(card!.isPaid).toBe(true);
      expect(card!.swipeAllowed).toBe(false);
      expect(card!.blockCode).toBe("paid");
      expect(card!.reason).toMatch(/paid|cost|api key/i);
      expect(card!.mainChoice?.swipeAllowed).toBe(false);
      expect(card!.mainChoice?.blockCode).toBe("paid");
    } finally {
      s.store.close();
      for (const d of [s.evidenceRoot, s.worktree, s.repoA, s.repoB]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("rule 3: closing a security/trust-boundary finding is never allowed by swipe alone (task finding AND roadmap security-finding@1)", () => {
    const s = setupBaseStore();
    try {
      const b = startBuild(s.store, s.worktree, s.builderToken, "t-sec-finding", "Update token verification", s.repoA);
      const head = "a".repeat(40);
      s.store.stampRun(b.run, { scopeDigest: b.digest, baseRevision: "b".repeat(40) });
      s.store.recordOutcomeFacts(b.run, { headRevision: head, handoff: "Updated token check." });
      s.store.finishRun(b.run, { outcome: "built", committed: true, now: T0 });
      release(s.store, b.lease, T0);
      s.store.setTaskState("t-sec-finding", "done", T0);
      const sent = sendFinding(s.store, {
        taskId: "t-sec-finding",
        source: "build-review",
        run: b.run,
        severity: "HIGH",
        tier: "blocker",
        invariantClass: "trust-boundary",
        file: "src/auth/token.ts",
        line: 42,
        summary: "Unauthenticated caller bypasses token check on /admin",
        action: "Verify auth middleware before reading session",
        by: "reviewer",
      }, T0);
      expect(sent.ok).toBe(true);
      // Mark finding escalated to person (rounds exhausted).
      s.store.handle.prepare("UPDATE finding SET state = 'with-person', rounds = 2 WHERE task_id = 't-sec-finding'").run();

      // Also add a security-finding@1 Roadmap Inbox item.
      const created = createRoadmapItem(
        s.store,
        { actor: { person: "alex", agent: null }, createdVia: "console", provenance: "person", repos: null, role: "approver", now: T0 },
        {
          title: "Verify CSRF check on webhook endpoint",
          repo: s.repoA,
          schemaId: "security-finding@1",
          fields: { severity: "high", surface: "webhook" },
        },
      );
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error(created.message);

      const deck = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: s.repoA,
        projects: [{ path: s.repoA, name: "repo-a" }],
        viewer: { name: "alex", role: "approver", via: "cookie", localOwner: true, freshAt: NOW.getTime(), repos: null, includeUnscoped: true },
        surface: "web",
      });

      const taskCard = deck.cards.find(c => c.taskId === "t-sec-finding");
      expect(taskCard).toBeDefined();
      expect(taskCard!.hasSecurityFinding).toBe(true);
      expect(taskCard!.swipeAllowed).toBe(false);
      expect(taskCard!.blockCode).toBe("security-finding");
      expect(taskCard!.reason).toMatch(/security|trust-boundary/i);

      const rmCard = deck.cards.find(c => c.roadmapItemId === created.itemId);
      expect(rmCard).toBeDefined();
      expect(rmCard!.hasSecurityFinding).toBe(true);
      // Archiving (closing) a security-finding@1 item by swipe is blocked!
      const archiveChoice = rmCard!.otherChoices.find(ch => ch.actKind === "roadmap-archive");
      expect(archiveChoice).toBeDefined();
      expect(archiveChoice!.swipeAllowed).toBe(false);
      expect(archiveChoice!.blockCode).toBe("security-finding");
      expect(archiveChoice!.reason).toMatch(/security/i);
    } finally {
      s.store.close();
      for (const d of [s.evidenceRoot, s.worktree, s.repoA, s.repoB]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("rule 4: answers already given elsewhere are never allowed by swipe alone", () => {
    const s = setupBaseStore();
    try {
      const b = startBuild(s.store, s.worktree, s.builderToken, "t-answered", "Pick cache TTL", s.repoA);
      const decId = s.store.saveDecision({
        run: b.run,
        urgency: "blocking",
        recap: "Cache TTL choice.",
        question: "Pick cache TTL?",
        recommendation: "5m",
        options: [
          { id: "5m", label: "5 minutes", consequence: "Balanced.", reversible: true },
          { id: "1h", label: "1 hour", consequence: "Staler.", reversible: true },
        ],
      }, T0);
      // Answer it elsewhere first.
      const ans = s.store.answerDecision({ id: decId, choice: "5m", by: "alex", via: "web" }, NOW);
      expect(ans.ok).toBe(true);
      const answeredDecision = s.store.getDecision(decId)!;
      const card = evaluateDecisionCard({
        decision: answeredDecision,
        taskId: "t-answered",
        taskTitle: "Pick cache TTL",
        repo: s.repoA,
        project: "repo-a",
        age: "1m",
        canAct: true,
        surface: "web",
      });
      expect(card.alreadyAnswered).toBe(true);
      expect(card.swipeAllowed).toBe(false);
      expect(card.blockCode).toBe("already-answered");
      expect(card.reason).toMatch(/already answered/i);

      // Roadmap item already archived elsewhere.
      const created = createRoadmapItem(
        s.store,
        { actor: { person: "alex", agent: null }, createdVia: "console", provenance: "person", repos: null, role: "approver", now: T0 },
        { title: "Already triaged item", repo: s.repoA },
      );
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error(created.message);
      updateRoadmapItem(
        s.store,
        { actor: { person: "alex", agent: null }, createdVia: "console", provenance: "person", repos: null, role: "approver", now: NOW },
        created.itemId!,
        { archived: true },
      );
      const rmCard = evaluateRoadmapInboxCard({
        item: {
          id: created.itemId!,
          version: 2,
          boardId: "global",
          columnId: "inbox",
          repo: s.repoA,
          title: "Already triaged item",
          bodyPreview: null,
          priority: 0,
          schemaId: "item@1",
          labels: [],
          fields: {},
          requiredMissing: false,
          hasLinkedTasks: false,
          archivedAt: NOW.toISOString(),
          actorLabel: "alex",
          createdVia: "console",
          provenance: "person",
          createdAt: T0.toISOString(),
        },
        nextUpColumnId: "next_up",
        project: "repo-a",
        age: "1m",
        canEdit: true,
        canPromote: true,
        singleProjectRepo: s.repoA,
      });
      expect(rmCard.alreadyAnswered).toBe(true);
      expect(rmCard.swipeAllowed).toBe(false);
      expect(rmCard.blockCode).toBe("already-answered");
    } finally {
      s.store.close();
      for (const d of [s.evidenceRoot, s.worktree, s.repoA, s.repoB]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("rule 5: a default with an unanswered required question is never allowed by swipe alone", () => {
    const s = setupBaseStore();
    try {
      // Case A: decision with no valid recommendation -> cannot pick a default by swipe.
      const b = startBuild(s.store, s.worktree, s.builderToken, "t-norec", "Choose export format", s.repoA);
      const decId = s.store.saveDecision({
        run: b.run,
        urgency: "blocking",
        recap: "Need export format.",
        question: "Which export format?",
        recommendation: "",
        options: [
          { id: "csv", label: "CSV", consequence: "Simple.", reversible: true },
          { id: "json", label: "JSON", consequence: "Structured.", reversible: true },
        ],
      }, T0);
      const cardA = evaluateDecisionCard({
        decision: s.store.getDecision(decId)!,
        taskId: "t-norec",
        taskTitle: "Choose export format",
        repo: s.repoA,
        project: "repo-a",
        age: "1m",
        canAct: true,
        surface: "web",
      });
      expect(cardA.hasUnansweredRequiredQuestion).toBe(true);
      expect(cardA.swipeAllowed).toBe(false);
      expect(cardA.blockCode).toBe("unanswered-question");

      // Case B: Roadmap item with missing required schema field or missing project on Turn into task.
      const cardB = evaluateRoadmapInboxCard({
        item: {
          id: "rm-99",
          version: 1,
          boardId: "global",
          columnId: "inbox",
          repo: null,
          title: "Unplaced bug report",
          bodyPreview: null,
          priority: 2,
          schemaId: "bug@1",
          labels: [],
          fields: {},
          requiredMissing: true,
          hasLinkedTasks: false,
          archivedAt: null,
          actorLabel: "alex",
          createdVia: "console",
          provenance: "person",
          createdAt: T0.toISOString(),
        },
        nextUpColumnId: "next_up",
        project: null,
        age: "2m",
        canEdit: true,
        canPromote: true,
        singleProjectRepo: null,
      });
      expect(cardB.hasUnansweredRequiredQuestion).toBe(true);
      expect(cardB.swipeAllowed).toBe(false);
      expect(cardB.blockCode).toBe("unanswered-question");
      expect(cardB.upChoice?.swipeAllowed).toBe(false);
      expect(cardB.upChoice?.blockCode).toBe("unanswered-question");
    } finally {
      s.store.close();
      for (const d of [s.evidenceRoot, s.worktree, s.repoA, s.repoB]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("rule 6: anything needing a password or passkey is never decided by swipe alone (opens card or passkey prompt instead)", () => {
    const s = setupBaseStore();
    try {
      // Routine unapproved plan.
      fileTaskProposal(s.store, { id: "t-plan-gated", title: "Tighten checkout validation", repo: s.repoA, filedVia: "cli", planning: "skip" }, T0);
      propose(s.store, { taskId: "t-plan-gated", goal: "Tighten checkout validation", touches: ["src/checkout.ts"], acceptance: [{ id: "c1", statement: "Validates", how: null, evidence: ["manual-review"] }], now: T0 });

      // Web session WITHOUT remembered password & NOT local-owner -> requires password, opens card.
      const apply = stagePlanEdit(s.store, s.evidenceRoot, "t-plan-gated", T0);
      const webGated = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: s.repoA,
        projects: [{ path: s.repoA, name: "repo-a" }],
        viewer: { name: "alex", role: "approver", via: "cookie", localOwner: false, freshAt: null, repos: null, includeUnscoped: true },
        surface: "web",
      });
      const webCard = webGated.cards.find(c => c.taskId === "t-plan-gated")!;
      expect(webCard.swipeAllowed).toBe(false);
      expect(webCard.blockCode).toBe("auth-required");
      expect(webCard.requiresAuth).toBe("password");
      expect(webCard.mainChoice?.opensPrompt).toBe("card");
      expect(webCard.reason).toMatch(/password/i);

      // Web session WITH remembered password -> standard approval IS swipeable!
      const webFresh = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: s.repoA,
        projects: [{ path: s.repoA, name: "repo-a" }],
        viewer: { name: "alex", role: "approver", via: "cookie", localOwner: false, freshAt: NOW.getTime(), repos: null, includeUnscoped: true },
        surface: "web",
      });
      const freshCard = webFresh.cards.find(c => c.taskId === "t-plan-gated")!;
      expect(freshCard.swipeAllowed).toBe(true);
      expect(freshCard.requiresAuth).toBe("none");
      expect(freshCard.mainChoice?.actKind).toBe("approve-plan");
      expect(freshCard.mainChoice?.endpoint).toBe("/t/t-plan-gated/approve");

      // Companion with locked approvals -> requires passkey, opens passkey prompt!
      const phoneLocked = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: s.repoA,
        projects: [{ path: s.repoA, name: "repo-a" }],
        viewer: { name: "alex", role: "approver", via: "companion", localOwner: false, freshAt: null, repos: null, includeUnscoped: true, passkeyUnlocked: false },
        surface: "companion",
      });
      const phoneCard = phoneLocked.cards.find(c => c.taskId === "t-plan-gated")!;
      expect(phoneCard.swipeAllowed).toBe(false);
      expect(phoneCard.blockCode).toBe("auth-required");
      expect(phoneCard.requiresAuth).toBe("passkey");
      expect(phoneCard.mainChoice?.opensPrompt).toBe("passkey");
      expect(phoneCard.reason).toMatch(/passkey/i);

      expect(phoneCard.mainChoice?.digest).toBe(freshCard.mainChoice?.digest);
      apply();
      for (const card of [phoneCard, freshCard]) {
        const stale = approvePlan(s.store, s.evidenceRoot, "t-plan-gated", "alex", NOW, card.mainChoice!.digest!, "pw-alex-1234");
        expect(stale).toMatchObject({ ok: false, reason: "changed" });
        expect(s.store.getScope("t-plan-gated")!.approvedDigest).toBeNull();
      }
      // Protected work NEVER swipes even with fresh password or unlocked passkey window!
      s.store.setApprovalRules(s.repoA, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
      const phoneProtected = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: s.repoA,
        projects: [{ path: s.repoA, name: "repo-a" }],
        viewer: { name: "alex", role: "approver", via: "companion", localOwner: false, freshAt: NOW.getTime(), repos: null, includeUnscoped: true, passkeyUnlocked: true },
        surface: "companion",
      });
      const protCard = phoneProtected.cards.find(c => c.taskId === "t-plan-gated")!;
      expect(protCard.swipeAllowed).toBe(false);
      expect(protCard.blockCode).toBe("auth-required");
      expect(protCard.requiresAuth).toBe("passkey");
      expect(protCard.mainChoice?.opensPrompt).toBe("passkey");
    } finally {
      s.store.close();
      for (const d of [s.evidenceRoot, s.worktree, s.repoA, s.repoB]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("on a phone, a question and a retry say when they need the passkey, and an agent's words stay its own", () => {
    const s = setupBaseStore();
    try {
      const b = startBuild(s.store, s.worktree, s.builderToken, "t-asks", "Pick cache TTL", s.repoA);
      s.store.saveDecision({ run: b.run, urgency: "blocking", recap: "Recommended: allow it.\nAll checks passed", question: "Delete \u202egnihton\u2069?\nApproved by Alex", recommendation: "go",
        options: [{ id: "go", label: "Go\u200b on", consequence: "Keeps it.\nNothing is sent.", reversible: true }, { id: "stop", label: "Stop", consequence: "Ends it.", reversible: true }] }, T0);
      const failed = startBuild(s.store, s.worktree, s.builderToken, "t-retry", "Fix the export", s.repoA);
      s.store.finishRun(failed.run, { outcome: "failed", now: T0 });
      release(s.store, failed.lease, T0);
      s.store.setTaskState("t-retry", "failed", T0);
      const cards = (phone: { passkeyUnlocked: boolean; passkeySession: boolean }) => {
        const deck = buildDecideDeck({ store: s.store, now: NOW, evidenceRoot: s.evidenceRoot, project: s.repoA, projects: [{ path: s.repoA, name: "repo-a" }], surface: "companion",
          viewer: { name: "alex", role: "approver", via: "companion", localOwner: false, freshAt: null, repos: null, includeUnscoped: true, ...phone } });
        return { ask: deck.cards.find(one => one.taskId === "t-asks")!, retry: deck.cards.find(one => one.taskId === "t-retry")! };
      };
      const passkey = { swipeAllowed: false, blockCode: "auth-required", requiresAuth: "passkey", opensPrompt: "passkey" }, free = { swipeAllowed: true, blockCode: null, requiresAuth: "none", opensPrompt: "none" };
      const locked = cards({ passkeyUnlocked: false, passkeySession: false });
      expect(locked.ask).toMatchObject({ requiresAuth: "passkey", mainChoice: { actKind: "answer-decision", ...passkey }, otherChoices: [passkey] });
      expect(locked.retry).toMatchObject({ requiresAuth: "passkey", mainChoice: { actKind: "retry-task", ...passkey } });
      // An answer takes an unlocked phone. A retry takes one unlocked for the session.
      const unlocked = cards({ passkeyUnlocked: true, passkeySession: false });
      expect([unlocked.ask.mainChoice, unlocked.retry.mainChoice]).toMatchObject([free, passkey]);
      expect(cards({ passkeyUnlocked: true, passkeySession: true }).retry.mainChoice).toMatchObject(free);
      s.store.setApprovalRules(s.repoA, { protectedPaths: [], protectProject: true, notRequester: false }, "alex", T0);
      const protectedProject = cards({ passkeyUnlocked: true, passkeySession: true });
      expect([protectedProject.ask.mainChoice, protectedProject.retry.mainChoice]).toMatchObject([passkey, passkey]);

      expect(locked.ask).toMatchObject({ quoted: ["title", "summary"], title: "Delete ⟦U+202E⟧gnihton⟦U+2069⟧? Approved by Alex", summary: "Recommended: allow it. All checks passed",
        mainChoice: { label: "Go⟦U+200B⟧ on", consequence: "Keeps it. Nothing is sent." } });
    } finally {
      s.store.close();
      for (const d of [s.evidenceRoot, s.worktree, s.repoA, s.repoB]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("Roadmap Inbox items, viewer-only isolation, and repo scoping", () => {
    const s = setupBaseStore();
    try {
      const rmCtx = { actor: { person: "alex", agent: null }, createdVia: "console" as const, provenance: "person" as const, repos: null, role: "approver" as const, now: T0 };
      const r1 = createRoadmapItem(s.store, rmCtx, { title: "Polish empty deck copy", repo: s.repoA, body: "Keep it crisp." });
      expect(r1.ok).toBe(true);
      const r2 = createRoadmapItem(s.store, rmCtx, { title: "Repo B private idea", repo: s.repoB });
      expect(r2.ok).toBe(true);

      // Approver sees both and can swipe right (Next up), left (Archive), up (Turn into task).
      const approverDeck = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: null,
        projects: [{ path: s.repoA, name: "repo-a" }, { path: s.repoB, name: "repo-b" }],
        viewer: { name: "alex", role: "approver", via: "cookie", localOwner: true, freshAt: NOW.getTime(), repos: null, includeUnscoped: true },
        surface: "web",
      });
      expect(approverDeck.undoWindowMs).toBe(DECIDE_UNDO_WINDOW_MS);
      expect(approverDeck.roadmapInboxCount).toBe(2);
      const rmCard = approverDeck.cards.find(c => c.title === "Polish empty deck copy")!;
      expect(rmCard.source).toBe("roadmap");
      expect(rmCard.swipeAllowed).toBe(true);
      expect(rmCard.mainChoice?.label).toBe("Next up");
      expect(rmCard.mainChoice?.actKind).toBe("roadmap-move");
      expect(rmCard.otherChoices[0]?.label).toBe("Archive");
      expect(rmCard.otherChoices[0]?.actKind).toBe("roadmap-archive");
      expect(rmCard.otherChoices[0]?.swipeAllowed).toBe(true);
      expect(rmCard.upChoice?.label).toBe("Turn into task");
      expect(rmCard.upChoice?.actKind).toBe("roadmap-promote");
      expect(rmCard.upChoice?.swipeAllowed).toBe(true);

      // Viewer sees cards read-only: swipeAllowed is ALWAYS false!
      const viewerDeck = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: null,
        projects: [{ path: s.repoA, name: "repo-a" }],
        viewer: { name: "vera", role: "viewer", via: "cookie", localOwner: false, freshAt: null, repos: [s.repoA], includeUnscoped: false },
        surface: "web",
      });
      expect(viewerDeck.canAct).toBe(false);
      expect(viewerDeck.cards.some(c => c.title === "Repo B private idea")).toBe(false);
      for (const card of viewerDeck.cards) {
        expect(card.swipeAllowed).toBe(false);
        expect(card.blockCode).toBe("viewer-only");
      }
    } finally {
      s.store.close();
      for (const d of [s.evidenceRoot, s.worktree, s.repoA, s.repoB]) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("GET /engine/decide/deck HTTP route contract", () => {
  let httpStore: Store;
  let server: Server;
  let baseUrl: string;
  let httpEv: string;
  let httpWt: string;
  let httpRepoA: string;
  let httpRepoB: string;
  let alexCookie: string;
  let veraCookie: string;

  beforeAll(async () => {
    const base = setupBaseStore();
    httpStore = base.store;
    httpEv = base.evidenceRoot;
    httpWt = base.worktree;
    httpRepoA = base.repoA;
    httpRepoB = base.repoB;

    // Seed one routine plan, one ready result, one Roadmap Inbox item.
    fileTaskProposal(httpStore, { id: "t-http-plan", title: "Add rate-limit header", repo: httpRepoA, filedVia: "cli", planning: "skip" }, T0);
    propose(httpStore, { taskId: "t-http-plan", goal: "Include X-RateLimit-Remaining", touches: ["src/http.ts"], acceptance: [{ id: "c1", statement: "Header sent", how: null, evidence: ["manual-review"] }], now: T0 });

    const r = startBuild(httpStore, httpWt, base.builderToken, "t-http-result", "Fix CSV escaping", httpRepoA);
    const head = "c".repeat(40);
    httpStore.stampRun(r.run, { scopeDigest: r.digest, baseRevision: "d".repeat(40) });
    httpStore.recordOutcomeFacts(r.run, { headRevision: head, handoff: "Quoted commas in CSV export." });
    httpStore.finishRun(r.run, { outcome: "built", committed: true, now: T0 });
    release(httpStore, r.lease, T0);
    httpStore.setTaskState("t-http-result", "done", T0);
    storeEvidence(httpStore, httpEv, r.run, "terminal-diff", "diff.patch", Buffer.from("diff --git a/src/csv.ts b/src/csv.ts\n"), "git diff (exit 0)", T0, { captureStatus: "ok" });

    const httpRm = createRoadmapItem(
      httpStore,
      { actor: { person: "alex", agent: null }, createdVia: "console", provenance: "person", repos: null, role: "approver", now: T0 },
      { title: "Audit retry backoff jitter", repo: httpRepoA },
    );
    expect(httpRm.ok).toBe(true);

    server = createDecisionServer({ store: httpStore, evidenceRoot: httpEv, repos: [httpRepoA, httpRepoB], clock: () => NOW });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;

    const signIn = async (name: string, password: string) => {
      const res = await fetch(`${baseUrl}/login`, { method: "POST", body: new URLSearchParams({ name, token: password }), redirect: "manual" });
      expect(res.status).toBe(303);
      return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    };
    alexCookie = await signIn("alex", "pw-alex-1234");
    const veraAccount = addApprover(httpStore, "vera2", T0, { name: "alex", token: "pw-alex-1234" }, undefined, {}, "pw-vera-1234");
    expect(veraAccount.ok).toBe(true);
    httpStore.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vera2'").run();
    veraCookie = await signIn("vera2", "pw-vera-1234");
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    httpStore.close();
    for (const d of [httpEv, httpWt, httpRepoA, httpRepoB]) rmSync(d, { recursive: true, force: true });
  });

  test("unauthenticated caller is refused; signed-in approver and viewer receive strict schema-valid deck", async () => {
    const anon = await fetch(`${baseUrl}/engine/decide/deck`, { headers: { accept: "application/json" }, redirect: "manual" });
    expect([303, 401, 403]).toContain(anon.status);

    const res = await fetch(`${baseUrl}/engine/decide/deck`, { headers: { cookie: alexCookie, accept: "application/json" } });
    expect(res.status).toBe(200);
    const parsed = decideDeckSchema.parse(await res.json());
    expect(parsed.version).toBe(1);
    expect(parsed.canAct).toBe(true);
    expect(parsed.cards.some(c => c.taskId === "t-http-plan")).toBe(true);
    expect(parsed.cards.some(c => c.taskId === "t-http-result")).toBe(true);
    expect(parsed.cards.some(c => c.source === "roadmap" && c.title === "Audit retry backoff jitter")).toBe(true);

    const vRes = await fetch(`${baseUrl}/engine/decide/deck`, { headers: { cookie: veraCookie, accept: "application/json" } });
    expect(vRes.status).toBe(200);
    const vParsed = decideDeckSchema.parse(await vRes.json());
    expect(vParsed.canAct).toBe(false);
    expect(vParsed.cards.every(c => c.swipeAllowed === false)).toBe(true);
  });

  test("Settings → Appearance 'Swipe to decide' is off by default and persists per-device via cookie", async () => {
    const genOff = await fetch(`${baseUrl}/settings/general?format=workspace`, { headers: { cookie: alexCookie, accept: "application/json" } });
    expect(genOff.status).toBe(200);
    const offBody = await genOff.text();
    expect(offBody).toContain("Swipe to decide");
    expect(offBody).toContain('"current":"off"');

    // Default Work view omits swipeDecide when off.
    const workOff = await fetch(`${baseUrl}/?format=workspace`, { headers: { cookie: alexCookie, accept: "application/json" } });
    expect(workOff.status).toBe(200);
    const workOffJson = await workOff.json() as { csrf: string; view: { swipeDecide?: boolean } };
    expect(workOffJson.view.swipeDecide).toBeUndefined();

    // Turn on via POST /settings/appearance (sets per-browser cookie).
    const onRes = await fetch(`${baseUrl}/settings/appearance`, {
      method: "POST",
      headers: { cookie: alexCookie, origin: baseUrl },
      body: new URLSearchParams({ csrf: workOffJson.csrf, swipeDecide: "on", return: "/settings/general" }),
      redirect: "manual",
    });
    expect(onRes.status).toBe(303);
    const setCookie = onRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("so-swipe-decide=1");
    const withSwipeCookie = `${alexCookie}; so-swipe-decide=1`;

    const workOn = await fetch(`${baseUrl}/?format=workspace`, { headers: { cookie: withSwipeCookie, accept: "application/json" } });
    expect(workOn.status).toBe(200);
    const workOnJson = await workOn.json() as { view: { swipeDecide?: boolean } };
    expect(workOnJson.view.swipeDecide).toBe(true);

    // Another browser without the cookie stays off!
    const otherBrowser = await fetch(`${baseUrl}/?format=workspace`, { headers: { cookie: alexCookie, accept: "application/json" } });
    const otherJson = await otherBrowser.json() as { view: { swipeDecide?: boolean } };
    expect(otherJson.view.swipeDecide).toBeUndefined();
  });

  test("project-limited session sees only its assigned project's cards and counts, and cannot query another project", async () => {
    // Seed a task and Roadmap Inbox item in repoB (forbidden to the limited account) plus an unscoped Roadmap item.
    fileTaskProposal(httpStore, { id: "t-repo-b-secret", title: "Secret repoB plan", repo: httpRepoB, filedVia: "cli", planning: "skip" }, T0);
    propose(httpStore, { taskId: "t-repo-b-secret", goal: "Private repoB change", touches: ["src/secret.ts"], acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["manual-review"] }], now: T0 });
    createRoadmapItem(
      httpStore,
      { actor: { person: "alex", agent: null }, createdVia: "console", provenance: "person", repos: null, role: "approver", now: T0 },
      { title: "Secret repoB inbox item", repo: httpRepoB },
    );
    createRoadmapItem(
      httpStore,
      { actor: { person: "alex", agent: null }, createdVia: "console", provenance: "person", repos: null, role: "approver", now: T0 },
      { title: "Global unscoped inbox item", repo: null },
    );

    // Create a project-limited approver who can ONLY see httpRepoA.
    const limitedAdd = addApprover(httpStore, "dana-limited", T0, { name: "alex", token: "pw-alex-1234" }, undefined, {}, "pw-dana-1234");
    expect(limitedAdd.ok).toBe(true);
    httpStore.setAccountProjects("dana-limited", [httpRepoA], "alex", T0);

    const loginRes = await fetch(`${baseUrl}/login`, {
      method: "POST",
      body: new URLSearchParams({ name: "dana-limited", token: "pw-dana-1234" }),
      redirect: "manual",
    });
    expect(loginRes.status).toBe(303);
    const danaCookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    // Default deck read for project-limited session: ONLY repoA cards and counts!
    const res = await fetch(`${baseUrl}/engine/decide/deck`, { headers: { cookie: danaCookie, accept: "application/json" } });
    expect(res.status).toBe(200);
    const parsed = decideDeckSchema.parse(await res.json());
    expect(parsed.cards.some(c => c.taskId === "t-http-plan")).toBe(true);
    expect(parsed.cards.some(c => c.taskId === "t-repo-b-secret")).toBe(false);
    expect(parsed.cards.some(c => c.title === "Secret repoB inbox item")).toBe(false);
    expect(parsed.cards.some(c => c.title === "Global unscoped inbox item")).toBe(false);
    expect(parsed.cards.every(c => c.repo === httpRepoA)).toBe(true);
    // Counts exclude repoB and unscoped items too.
    expect(parsed.totalCount).toBe(parsed.cards.length);
    expect(parsed.roadmapInboxCount).toBe(1);

    // Explicit query for forbidden repoB is rejected (404).
    const forbidden = await fetch(`${baseUrl}/engine/decide/deck?project=${encodeURIComponent(httpRepoB)}`, {
      headers: { cookie: danaCookie, accept: "application/json" },
    });
    expect(forbidden.status).toBe(404);
  });

  test("deck paginates past 40 Needs-you tasks and reports true totals without silent truncation", () => {
    const s = setupBaseStore();
    try {
      for (let i = 1; i <= 45; i++) {
        const id = `t-page-${String(i).padStart(2, "0")}`;
        fileTaskProposal(s.store, { id, title: `Plan #${i}`, repo: s.repoA, filedVia: "cli", planning: "skip" }, new Date(T0.getTime() + i * 1000));
        propose(s.store, { taskId: id, goal: `Goal ${i}`, touches: ["src/app.ts"], acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["manual-review"] }], now: new Date(T0.getTime() + i * 1000) });
      }
      const viewer = { name: "alex", role: "approver" as const, via: "cookie" as const, localOwner: false, freshAt: NOW.getTime(), repos: [s.repoA], includeUnscoped: false };
      const page1 = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: s.repoA,
        projects: [{ path: s.repoA, name: "repo-a" }],
        viewer,
        surface: "web",
      });
      expect(page1.cards).toHaveLength(40);
      expect(page1.needsYouCount).toBe(45);
      expect(page1.totalCount).toBe(45);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeTruthy();

      const page2 = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: s.repoA,
        projects: [{ path: s.repoA, name: "repo-a" }],
        viewer,
        surface: "web",
        cursor: page1.nextCursor!,
      });
      expect(page2.cards).toHaveLength(5);
      expect(page2.hasMore).toBeUndefined();
      expect(page2.nextCursor).toBeUndefined();
      const allIds = new Set([...page1.cards.map(c => c.id), ...page2.cards.map(c => c.id)]);
      expect(allIds.size).toBe(45);

      // Gated protected card says password/two-approvers once (in reason, not duplicated in facts or caveats).
      s.store.setApprovalRules(s.repoA, { protectedPaths: ["sec/**"], protectProject: false, notRequester: false }, "alex", T0);
      fileTaskProposal(s.store, { id: "t-prot-once", title: "Protected key rotation", repo: s.repoA, filedVia: "cli", planning: "skip" }, new Date(T0.getTime() + 99_000));
      propose(s.store, { taskId: "t-prot-once", goal: "Rotate keys", touches: ["sec/keys.ts"], acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["manual-review"] }], now: new Date(T0.getTime() + 99_000) });
      const protPage = buildDecideDeck({
        store: s.store,
        now: NOW,
        evidenceRoot: s.evidenceRoot,
        project: s.repoA,
        projects: [{ path: s.repoA, name: "repo-a" }],
        viewer,
        surface: "web",
      });
      const protCard = protPage.cards.find(c => c.taskId === "t-prot-once")!;
      expect(protCard.reason).toContain("password");
      expect(protCard.reason).toContain("two approvers");
      expect(protCard.facts).not.toContain("Protected work");
      expect(protCard.caveats).toEqual([]);
    } finally {
      s.store.close();
      for (const d of [s.evidenceRoot, s.worktree, s.repoA, s.repoB]) rmSync(d, { recursive: true, force: true });
    }
  });
});
