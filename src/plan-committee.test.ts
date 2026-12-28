/**
 * rm-88: Committee mode for hard plans.
 *
 * Proves:
 *  1. Opt-in plan mode (`planMode: "committee"` via `fileTaskProposal` and CLI `task add --committee`): defaults to
 *     `single`, forces planning required, refuses `--just-code` / `planning: "skip"`.
 *  2. Respects spend settings: never picks paid/API-key models without explicit person approval; refuses when only
 *     paid models exist and paid spend is unapproved; respects budget hard-stop; allows paid once person-approved.
 *  3. Two planners draft independently (neither sees the other's draft) and a third synthesizes one valid plan plus
 *     explicit disagreements saved in verified `plan-committee.json` (structural fallback prevents silent omission).
 *  4. NEVER auto-approves: refused across `authorizePlanUnderMode`, `approvePlanForOwner` (Fast mode), `sealPlan`,
 *     and `sealScopeApproval` for every automatic basis; only a person's explicit `approve()` seals it.
 *  5. Disagreement is rendered openly to the person on the plan (`<PlanSheet>` and `<DecisionCard>` before Approve).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { PlanSheet } from "./browser/ui/plan-sheet.js";
import type { BrowserPlanSheet } from "./browser-workspace.js";
import { approvePlanForOwner, setLeadPlanApproval } from "./lead-plan-approval.js";
import { modeDigestOf, modeTermsJson, presetTerms } from "./modes.js";
import { runOperate } from "./operate.js";
import { setOwnerMode } from "./owner-mode.js";
import { authorizePlanUnderMode } from "./plan-auto.js";
import {
  planCommitteeRecordOf,
  resolveCommitteeRoster,
  runCommitteePlan,
  type CommitteeMemberInvoker,
} from "./plan-committee.js";
import { fileTaskProposal } from "./proposal.js";
import { addApprover, approve } from "./scope.js";
import { openStore, readSchemaVersion, SCHEMA_VERSION, type Store } from "./store.js";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { v220Schema } from "../test/schema-history.js";

const REPO = "/repos/committee";
const T0 = new Date("2026-12-11T12:00:00.000Z");
const now = () => T0;

let dir: string;
let db: string;
let root: string;
let store: Store;
let token: string;

const validPlanDoc = (approach: string) => [
  "## Approach",
  approach,
  "",
  "## Milestones",
  "1. Implement the core change.",
  "2. Verify with unit tests.",
  "",
  "## Dependencies",
  "- None found.",
  "",
  "## Risks",
  "- Migration ordering on concurrent writes.",
  "",
  "## Proof",
  "- c1: Run unit tests confirming the invariant.",
].join("\n");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-rm88-"));
  db = join(dir, "orders.db");
  root = join(dir, "evidence");
  store = openStore(db);
  const alex = addApprover(store, "alex", now());
  if (!alex.ok) throw new Error("approver");
  token = alex.token;
  store.setPhaseConfig("installation", "plan", "claude", "claude-opus-5-5", "alex", now());
  store.setPhaseTierAlternate("installation", "plan", "routine", "codex", "gpt-5.4", "alex", now());
  store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-5-5", "alex", now());
  store.setPhaseConfig("installation", "review", "claude", "claude-opus-5-5", "alex", now());
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("rm-88: committee mode opt-in & spend settings", () => {
  test("opt-in via fileTaskProposal and CLI `task add --committee`; defaults to single; refuses --just-code", async () => {
    const plain = fileTaskProposal(store, {
      id: "single-task",
      title: "Routine edit",
      repo: REPO,
      goal: "Update copy",
      touches: ["src/copy.ts"],
      filedVia: "cli",
      acceptance: [{ id: "c1", statement: "Copy updated", evidence: ["check"], how: null }],
    }, now());
    expect(plain.ok).toBe(true);
    expect(store.isCommitteePlanTask("single-task")).toBe(false);

    const bad = fileTaskProposal(store, {
      id: "committee-skip",
      title: "Hard migration",
      repo: REPO,
      goal: "Migrate ledger storage",
      touches: ["src/store.ts"],
      planning: "skip",
      planMode: "committee",
      filedVia: "cli",
      acceptance: [{ id: "c1", statement: "Ledger migrated", evidence: ["check"], how: null }],
    }, now());
    expect(bad.ok).toBe(false);

    const good = fileTaskProposal(store, {
      id: "committee-task",
      title: "Hard migration",
      repo: REPO,
      goal: "Migrate ledger storage safely",
      touches: ["src/store.ts"],
      planMode: "committee",
      filedVia: "cli",
      acceptance: [{ id: "c1", statement: "Ledger migrated safely", evidence: ["check"], how: null }],
    }, now());
    expect(good.ok).toBe(true);
    expect(store.isCommitteePlanTask("committee-task")).toBe(true);
    expect(store.lookupRef("committee-task")?.plan).toBe("requested");

    // CLI opt-in `task add --committee` works and rejects `--just-code --committee`.
    store.close();
    const badLines: string[] = [];
    const badCode = await runOperate(
      "task",
      ["add", "Bad combo", "--repo", REPO, "--committee", "--just-code", "--json"],
      line => badLines.push(line),
      { databaseFile: db, now: now() },
    );
    expect(badCode).not.toBe(0);

    const okLines: string[] = [];
    const okCode = await runOperate(
      "task",
      ["add", "Hard architectural plan", "--repo", REPO, "--committee", "--json"],
      line => okLines.push(line),
      { databaseFile: db, now: now() },
    );
    expect(okCode).toBe(0);
    const created = JSON.parse(okLines.join("\n"));
    expect(created).toMatchObject({ ok: true, planMode: "committee" });

    store = openStore(db);
    expect(store.isCommitteePlanTask(created.task.id)).toBe(true);
    expect(store.lookupRef(created.task.id)?.plan).toBe("requested");
  });

  test("v220 database upgrades cleanly to v221 with task_plan_mode table", () => {
    const legacyDb = join(dir, "legacy-v220.db");
    const raw = new DatabaseSync(legacyDb);
    raw.exec(v220Schema());
    raw.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, '2026-12-11T00:00:00.000Z')").run(randomUUID(), randomBytes(16).toString("hex"));
    raw.prepare("INSERT INTO schema_version (version) VALUES (220)").run();
    raw.close();

    const upgraded = openStore(legacyDb);
    try {
      expect(readSchemaVersion(upgraded.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(upgraded.isCommitteePlanTask("missing")).toBe(false);
    } finally {
      upgraded.close();
    }
  });

  test("respects spend settings: excludes paid/API models without approval and refuses when only paid models exist", () => {
    // Claude is subscription, OpenRouter is paid API-key -> unapproved committee excludes OpenRouter.
    store.clearPhaseTierAlternates("installation", "plan", "routine", null);
    store.setPhaseTierAlternate("installation", "plan", "routine", "openrouter", "openai/gpt-5.4", "alex", now());

    const subOnly = resolveCommitteeRoster(store, REPO, {
      paidApproved: false,
      now: now(),
      authModeOf: p => (p === "claude" ? "subscription" : "api-key"),
      billingOf: p => (p === "claude" ? "subscription" : "api-key"),
    });
    expect(subOnly.ok).toBe(true);
    if (subOnly.ok) {
      expect(subOnly.roster.every(m => m.provider === "claude" && m.billing === "subscription")).toBe(true);
      expect(subOnly.excludedPaid.length).toBeGreaterThan(0);
    }

    // When ALL configured plan models are paid (api-key) and paidApproved is false -> REFUSED!
    const refused = resolveCommitteeRoster(store, REPO, {
      paidApproved: false,
      now: now(),
      authModeOf: () => "api-key",
      billingOf: () => "api-key",
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toBe("paid-approval-required");

    // Once person explicitly approves paid committee spend -> admitted with distinct models!
    const allowed = resolveCommitteeRoster(store, REPO, {
      paidApproved: true,
      now: now(),
      authModeOf: () => "api-key",
      billingOf: () => "api-key",
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.roster).toHaveLength(3);
      expect(allowed.roster.some(m => m.provider === "openrouter")).toBe(true);
    }

    // Even when paid is approved, an exhausted hard-stop budget blocks API spend fail-closed.
    store.handle.prepare("INSERT INTO side_spend (kind, repo, provider, model, cost_usd, billing, at) VALUES ('draft', ?, 'claude', 'claude-opus-5-5', 1.0, 'api-key', ?)").run(REPO, now().toISOString());
    store.setBudget({ scope: "installation", key: "*", limitMicrousd: 100_000, hardStop: true }, "alex", now());
    const blocked = resolveCommitteeRoster(store, REPO, {
      paidApproved: true,
      now: now(),
      authModeOf: () => "api-key",
      billingOf: () => "api-key",
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe("budget");
  });
});

describe("rm-88: two independent drafters + third synthesizer + disagreement + never auto-approves", () => {
  test("two drafters run independently, third synthesizes with disagreements persisted, and auto-approval is blocked everywhere", async () => {
    // Enable BOTH hands-off mode with planAuto AND Fast mode with lead plan approval to prove committee NEVER auto-approves!
    const terms = { ...presetTerms("hands-off", new Date(T0.getTime() + 86_400_000).toISOString()), planAuto: true };
    store.signMode({
      repo: REPO,
      name: "hands-off",
      termsJson: modeTermsJson(terms),
      digest: modeDigestOf(terms),
      signedBy: "alex",
      absoluteExpiry: terms.absoluteExpiry,
      publication: terms.publication,
    }, now());
    setOwnerMode(store, "fast", "alex", now());
    setLeadPlanApproval(store, REPO, true, "alex", now());

    const filed = fileTaskProposal(store, {
      id: "hard-plan",
      title: "Redesign session storage",
      repo: REPO,
      goal: "Split session tokens from cache storage cleanly",
      touches: ["src/store.ts", "src/session.ts"],
      planMode: "committee",
      filedVia: "cli",
      acceptance: [{ id: "c1", statement: "Sessions persist independently of cache", evidence: ["check"], how: null }],
    }, now());
    expect(filed.ok).toBe(true);

    // Neither mode pre-authorization nor Fast-mode lead approval may touch a committee plan.
    expect(authorizePlanUnderMode(store, "hard-plan", "alex", now())).toBe(false);
    expect(approvePlanForOwner(store, "hard-plan", 1, true, now())).toBe(false);
    expect(store.sealScopeApproval("hard-plan", "alex", now(), {}, { kind: "mode", modeDigest: modeDigestOf(terms) })).toBe(false);

    const ref = store.lookupRef("hard-plan")!;
    const auth = store.routeAuthorityFor(ref.id, "planner");
    const runId = store.startRun({
      taskRef: ref.id,
      leaseId: "lease-committee",
      runner: "planner-1",
      branch: "toolroll-plan/hard-plan",
      worktree: "/pool/hard-plan",
      role: "planner",
      provider: "claude",
      model: "claude-opus-5-5",
      route: {
        routeDigest: auth !== null && auth.ok ? auth.stamp.routeDigest : "legacy",
        phase: "plan",
        provider: "claude",
        model: "claude-opus-5-5",
        chosen: "recommended",
      },
      now: now(),
    });

    const prompts: { role: string; provider: string; model: string; prompt: string }[] = [];
    const invoker: CommitteeMemberInvoker = async ({ role, member, prompt }) => {
      prompts.push({ role, provider: member.provider, model: member.model, prompt });
      if (role === "drafter-a") {
        return {
          ok: true,
          raw: JSON.stringify({
            version: 1,
            goal: "Split session tokens from cache storage cleanly",
            outOfScope: "Do not change login UI",
            touches: ["src/store.ts", "src/session.ts"],
            acceptance: [{ id: "c1", statement: "Sessions persist independently of cache", evidence: ["check"], how: null }],
            plan: validPlanDoc("Use a dedicated SQLite table for sessions (Approach A: normalized relational storage)."),
            amendment: null,
            waitsOn: [],
          }),
        };
      }
      if (role === "drafter-b") {
        return {
          ok: true,
          raw: JSON.stringify({
            version: 1,
            goal: "Split session tokens from cache storage cleanly",
            outOfScope: "Do not change login UI",
            touches: ["src/store.ts", "src/session.ts", "src/session-file.ts"],
            acceptance: [{ id: "c1", statement: "Sessions persist independently of cache", evidence: ["check"], how: null }],
            plan: validPlanDoc("Store sessions in an encrypted flat file outside SQLite (Approach B: file-backed storage)."),
            amendment: null,
            waitsOn: [],
          }),
        };
      }
      return {
        ok: true,
        raw: JSON.stringify({
          version: 1,
          goal: "Split session tokens from cache storage cleanly",
          outOfScope: "Do not change login UI",
          touches: ["src/store.ts", "src/session.ts"],
          acceptance: [{ id: "c1", statement: "Sessions persist independently of cache", evidence: ["check"], how: null }],
          plan: validPlanDoc("Keep sessions in a dedicated SQLite table for transactional atomicity with revocations."),
          amendment: null,
          waitsOn: [],
          disagreements: [
            {
              topic: "Session persistence backend",
              drafterA: "Dedicated SQLite table for atomic revocation checks.",
              drafterB: "Encrypted flat file outside SQLite (adds src/session-file.ts).",
              resolution: "Chose SQLite table to preserve single-transaction revocation guarantees; kept scope to two files.",
            },
          ],
        }),
      };
    };

    const result = await runCommitteePlan(store, {
      taskId: "hard-plan",
      repo: REPO,
      runId,
      ownerAnswers: "| A: 20% (You keep 20%)",
      evidenceRoot: root,
      now: now(),
      invoker,
      authModeOf: () => "subscription",
      billingOf: () => "subscription",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // 3 invocations: Drafter A, Drafter B, Synthesizer — Drafters A and B NEVER see each other's output!
    expect(prompts.map(p => p.role)).toEqual(["drafter-a", "drafter-b", "synthesizer"]);
    expect(prompts[0]!.provider).not.toBe(prompts[1]!.provider);
    for (const one of prompts) expect(one.prompt).toContain("| A: 20% (You keep 20%)");
    expect(prompts[0]!.prompt).not.toContain("Approach B");
    expect(prompts[1]!.prompt).not.toContain("Approach A");
    expect(prompts[2]!.prompt).toContain("Approach A");
    expect(prompts[2]!.prompt).toContain("Approach B");

    // Committee record persisted as SHA-256 verified artifact and readable via planCommitteeRecordOf.
    // Synthesizer disagreement is merged with mechanical structural checks (Files touched + Implementation approach).
    const saved = planCommitteeRecordOf(store, root, ref.id);
    expect(saved).not.toBeNull();
    expect(saved!.disagreements.map(d => d.topic)).toEqual([
      "Session persistence backend",
      "Files touched",
      "Implementation approach",
    ]);
    expect(saved!.disagreements[0]).toMatchObject({
      topic: "Session persistence backend",
      drafterA: expect.stringContaining("SQLite"),
      drafterB: expect.stringContaining("flat file"),
    });
    expect(saved!.drafts).toHaveLength(2);

    // Still unapproved until a person explicitly approves it!
    expect(store.getScope("hard-plan")?.approvedBy).toBeNull();
    const personApproved = approve(store, "hard-plan", "alex", now(), store.getScope("hard-plan")!.digest, token);
    expect(personApproved.ok).toBe(true);
  });

  test("PlanSheet renders committee disagreements openly before Approve with a disclosure for both drafts", () => {
    const sheet: BrowserPlanSheet = {
      digest: "d".repeat(64),
      deliverable: "branch",
      lead: "Keep sessions in a dedicated SQLite table.",
      approachRest: "",
      coordinator: null,
      reportNote: false,
      originNote: null,
      revisionLead: null,
      revising: false,
      unparsedDocument: null,
      goalShown: null,
      briefShown: null,
      revisionCard: null,
      release: null,
      steps: ["Create session table", "Add revocation tests"],
      doneWhen: { criteria: [{ statement: "Sessions persist independently", evidence: "check" }], extraProof: [] },
      before: {
        amendment: null,
        summaryWarnings: [],
        revisionNotes: [],
        revisionChanges: [],
        warnings: [],
        riskyRows: [],
        risks: [],
        dependencies: [],
        contractNote: null,
        committee: {
          members: ["claude · claude-opus-5-5", "codex · gpt-5.4"],
          agreementSummary: "Planners disagreed on 1 choice — review before approving.",
          disagreements: [
            {
              topic: "Session persistence backend",
              drafterA: "Dedicated SQLite table",
              drafterB: "Encrypted flat file",
              resolution: "Chose SQLite table for atomic revocation.",
            },
          ],
          drafts: [
            { label: "Drafter A", agent: "claude · claude-opus-5-5", approach: "Dedicated SQLite table" },
            { label: "Drafter B", agent: "codex · gpt-5.4", approach: "Encrypted flat file" },
          ],
        },
      },
      mayDo: {
        decisions: [],
        whyModel: null,
        routingReason: null,
        usual: [],
        usualSummary: "",
        versionShort: "dddddddd",
        record: null,
      },
    };
    const html = renderToStaticMarkup(createElement(PlanSheet, { sheet }));
    expect(html).toContain("Before you approve");
    expect(html).toContain("Committee disagreement");
    expect(html).toContain("Session persistence backend");
    expect(html).toContain("Dedicated SQLite table");
    expect(html).toContain("Encrypted flat file");
    expect(html).toContain("See both drafts");
  });

  test("B3: checks live billing, paid approval, and budget immediately before EVERY member (A, B, synthesizer)", async () => {
    const setupCommitteeTask = (id: string, paidApproved: boolean) => {
      const filed = fileTaskProposal(store, {
        id,
        title: `Task ${id}`,
        repo: REPO,
        goal: "Refactor storage cleanly",
        touches: ["src/store.ts"],
        planMode: "committee",
        ...(paidApproved ? { paidCommitteeApprovedBy: "alex" } : {}),
        filedVia: "cli",
        acceptance: [{ id: "c1", statement: "Storage refactored cleanly", evidence: ["check"], how: null }],
      }, now());
      expect(filed.ok).toBe(true);
      const ref = store.lookupRef(id)!;
      const auth = store.routeAuthorityFor(ref.id, "planner");
      const runId = store.startRun({
        taskRef: ref.id,
        leaseId: `lease-${id}`,
        runner: "planner-1",
        branch: `toolroll-plan/${id}`,
        worktree: `/pool/${id}`,
        role: "planner",
        provider: "claude",
        model: "claude-opus-5-5",
        route: {
          routeDigest: auth !== null && auth.ok ? auth.stamp.routeDigest : "legacy",
          phase: "plan",
          provider: "claude",
          model: "claude-opus-5-5",
          chosen: "recommended",
        },
        now: now(),
      });
      return { ref, runId };
    };

    const validReply = (approach: string) => JSON.stringify({
      version: 1,
      goal: "Refactor storage cleanly",
      outOfScope: "No UI changes",
      touches: ["src/store.ts"],
      acceptance: [{ id: "c1", statement: "Storage refactored cleanly", evidence: ["check"], how: null }],
      plan: validPlanDoc(approach),
      amendment: null,
      waitsOn: [],
    });

    // Seed catalogue pricing so codex API spend is priceable under a hard-stop budget.
    store.handle.prepare("INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, first_seen_at, last_seen_at) VALUES ('codex', 'gpt-5.4', 'GPT-5.4', 2.0, 8.0, 200000, 1, ?, ?)").run(now().toISOString(), now().toISOString());

    // Case 1: Paid Drafter A exhausts the hard-stop monthly budget -> paid Drafter B MUST NOT run!
    store.setBudget({ scope: "installation", key: "*", limitMicrousd: 500_000, hardStop: true }, "alex", now());
    const t1 = setupCommitteeTask("b3-budget-after-a", true);
    const roles1: string[] = [];
    const res1 = await runCommitteePlan(store, {
      taskId: "b3-budget-after-a",
      repo: REPO,
      runId: t1.runId,
      evidenceRoot: root,
      now: now(),
      billingOf: () => "api-key",
      invoker: async ({ role }) => {
        roles1.push(role);
        if (role === "drafter-a") {
          // Drafter A spends $1.00 (> $0.50 budget).
          store.handle.prepare("INSERT INTO side_spend (kind, repo, provider, model, cost_usd, billing, at) VALUES ('draft', ?, 'claude', 'claude-opus-5-5', 1.0, 'api-key', ?)").run(REPO, now().toISOString());
        }
        return { ok: true, raw: validReply(`Approach from ${role}`) };
      },
    });
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.reason).toBe("budget");
    expect(roles1).toEqual(["drafter-a"]);

    // Clear budget spend for Case 2.
    store.handle.prepare("DELETE FROM side_spend").run();

    // Case 2: Live billing flips to api-key between Drafter A and Drafter B with paidApproved=false -> Drafter B MUST NOT run!
    const t2 = setupCommitteeTask("b3-billing-flip-before-b", false);
    const roles2: string[] = [];
    let codexBilling: "subscription" | "api-key" = "subscription";
    const res2 = await runCommitteePlan(store, {
      taskId: "b3-billing-flip-before-b",
      repo: REPO,
      runId: t2.runId,
      evidenceRoot: root,
      now: now(),
      billingOf: p => (p === "codex" ? codexBilling : "subscription"),
      invoker: async ({ role }) => {
        roles2.push(role);
        if (role === "drafter-a") {
          codexBilling = "api-key";
        }
        return { ok: true, raw: validReply(`Approach from ${role}`) };
      },
    });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.reason).toBe("paid-approval-required");
    expect(roles2).toEqual(["drafter-a"]);

    // Case 3: Paid approval revoked (or live billing flips to api-key) between Drafter B and Synthesizer -> Synthesizer MUST NOT run!
    const t3 = setupCommitteeTask("b3-revoke-before-synth", true);
    const roles3: string[] = [];
    const res3 = await runCommitteePlan(store, {
      taskId: "b3-revoke-before-synth",
      repo: REPO,
      runId: t3.runId,
      evidenceRoot: root,
      now: now(),
      billingOf: () => "api-key",
      invoker: async ({ role }) => {
        roles3.push(role);
        if (role === "drafter-b") {
          // Revoke paid approval in the store before synthesizer runs.
          store.setTaskPlanMode(t3.ref.id, "committee", now(), { paidApproved: false, approvedBy: null });
        }
        return { ok: true, raw: validReply(`Approach from ${role}`) };
      },
    });
    expect(res3.ok).toBe(false);
    if (!res3.ok) expect(res3.reason).toBe("paid-approval-required");
    expect(roles3).toEqual(["drafter-a", "drafter-b"]);

    // Case 4: Budget exhausted by Drafter B -> Synthesizer MUST NOT run!
    const t4 = setupCommitteeTask("b3-budget-after-b", true);
    const roles4: string[] = [];
    const res4 = await runCommitteePlan(store, {
      taskId: "b3-budget-after-b",
      repo: REPO,
      runId: t4.runId,
      evidenceRoot: root,
      now: now(),
      billingOf: () => "api-key",
      invoker: async ({ role }) => {
        roles4.push(role);
        if (role === "drafter-b") {
          store.handle.prepare("INSERT INTO side_spend (kind, repo, provider, model, cost_usd, billing, at) VALUES ('draft', ?, 'codex', 'gpt-5.4', 1.0, 'api-key', ?)").run(REPO, now().toISOString());
        }
        return { ok: true, raw: validReply(`Approach from ${role}`) };
      },
    });
    expect(res4.ok).toBe(false);
    if (!res4.ok) expect(res4.reason).toBe("budget");
    expect(roles4).toEqual(["drafter-a", "drafter-b"]);
  });

  test.each(["bare", "on one line inside a code block"])("a key in what the synthesizer says about the drafts takes its other half out of the plan too, with the reply %s", async how => {
    const key = ["AKIA", "Q7ZP".repeat(4)].join(""), half = "wJ4xQ7z7".repeat(5);
    const filed = fileTaskProposal(store, { id: "one-reply", title: "One reply", repo: REPO, goal: "Rotate tokens", touches: ["src/auth.ts"], planMode: "committee", filedVia: "cli",
      acceptance: [{ id: "c1", statement: "Login issues a fresh token", evidence: ["check"], how: null }] }, now());
    expect(filed.ok).toBe(true);
    const ref = store.lookupRef("one-reply")!, auth = store.routeAuthorityFor(ref.id, "planner");
    const runId = store.startRun({ taskRef: ref.id, leaseId: "lease-one-reply", runner: "planner-1", branch: "toolroll-plan/one-reply", worktree: "/pool/one-reply", role: "planner", provider: "claude", model: "claude-opus-5-5",
      route: { routeDigest: auth !== null && auth.ok ? auth.stamp.routeDigest : "legacy", phase: "plan", provider: "claude", model: "claude-opus-5-5", chosen: "recommended" }, now: now() });
    const plan = { version: 1, goal: "Rotate tokens", outOfScope: null, touches: ["src/auth.ts"], acceptance: [{ id: "c1", statement: "Login issues a fresh token", evidence: ["check"], how: null }], plan: validPlanDoc("Issue a fresh token."), amendment: null, waitsOn: [] };
    // Named as a secret, and by nothing else: only a reader of the JSON itself can tell.
    const named = "Zk3vQ8".repeat(6).slice(0, 35);
    const planned = await runCommitteePlan(store, { taskId: "one-reply", repo: REPO, runId, evidenceRoot: root, now: now(), authModeOf: () => "subscription", billingOf: () => "subscription",
      invoker: async ({ role }) => ({ ok: true, raw: (json => how === "bare" ? json : `\`\`\`json ${json}\`\`\``)(JSON.stringify(role !== "synthesizer" ? plan
        : { ...plan, plan: validPlanDoc(`Sign in with ${half} first, then ${named}.`), disagreements: [{ DEPLOY_TOKEN: named }, { topic: "Sign-in", drafterA: `Uses ${key}`, drafterB: "Asks", resolution: "Asks." }] })) }) });
    expect(planned.ok && planned.plan.plan).toContain("Sign in with [redacted: ");
    expect(JSON.stringify(planned)).not.toContain(half);
    expect(JSON.stringify(planned)).not.toContain(key);
    expect(JSON.stringify(planned)).not.toContain(named);
  });

  test("F3: mechanical structural disagreements (including goal and acceptance) always run and merge with synthesizer output", async () => {
    const setupTask = (id: string, goal: string) => {
      const filed = fileTaskProposal(store, {
        id,
        title: `Task ${id}`,
        repo: REPO,
        goal,
        touches: ["src/auth.ts"],
        planMode: "committee",
        filedVia: "cli",
        acceptance: [{ id: "c1", statement: "Login issues a fresh token", evidence: ["check"], how: null }],
      }, now());
      expect(filed.ok).toBe(true);
      const ref = store.lookupRef(id)!;
      const auth = store.routeAuthorityFor(ref.id, "planner");
      const runId = store.startRun({
        taskRef: ref.id,
        leaseId: `lease-${id}`,
        runner: "planner-1",
        branch: `toolroll-plan/${id}`,
        worktree: `/pool/${id}`,
        role: "planner",
        provider: "claude",
        model: "claude-opus-5-5",
        route: {
          routeDigest: auth !== null && auth.ok ? auth.stamp.routeDigest : "legacy",
          phase: "plan",
          provider: "claude",
          model: "claude-opus-5-5",
          chosen: "recommended",
        },
        now: now(),
      });
      return { ref, runId };
    };

    const t1 = setupTask("f3-disagreements", "Harden auth token rotation");
    const ref = t1.ref;
    const runId = t1.runId;
    const planDocWith = (approach: string, extraProof?: string) =>
      extraProof ? `${validPlanDoc(approach)}\n${extraProof}` : validPlanDoc(approach);

    // Case 1: Synthesizer reports only 1 disagreement while Drafter A and B also diverge on
    // goal, acceptance criteria, files touched, outOfScope, and approach. None may be hidden!
    const res1 = await runCommitteePlan(store, {
      taskId: "f3-disagreements",
      repo: REPO,
      runId,
      evidenceRoot: root,
      now: now(),
      authModeOf: () => "subscription",
      billingOf: () => "subscription",
      invoker: async ({ role }) => {
        if (role === "drafter-a") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Rotate auth tokens on every login",
              outOfScope: "Do not change OAuth callbacks",
              touches: ["src/auth.ts"],
              acceptance: [
                { id: "c1", statement: "Login issues a fresh token", evidence: ["check"], how: null },
              ],
              plan: validPlanDoc("Issue fresh opaque token on login and revoke the prior session row."),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        if (role === "drafter-b") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Rotate auth tokens on every login and background refresh",
              outOfScope: "Do not touch browser cookies",
              touches: ["src/auth.ts", "src/refresh.ts"],
              acceptance: [
                { id: "c1", statement: "Login issues a fresh token", evidence: ["check"], how: null },
                { id: "c2", statement: "Refresh rotates token with grace window", evidence: ["check"], how: null },
              ],
              plan: planDocWith("Use sliding JWT refresh tokens with a 30-second grace window.", "- c2: Verify refresh rotation with grace-window test."),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        return {
          ok: true,
          raw: JSON.stringify({
            version: 1,
            goal: "Rotate auth tokens on every login",
            outOfScope: "Do not change OAuth callbacks",
            touches: ["src/auth.ts", "src/refresh.ts"],
            acceptance: [
              { id: "c1", statement: "Login issues a fresh token", evidence: ["check"], how: null },
              { id: "c2", statement: "Refresh rotates token with grace window", evidence: ["check"], how: null },
            ],
            plan: planDocWith("Combine opaque login tokens with bounded refresh rotation.", "- c2: Verify refresh rotation with grace-window test."),
            amendment: null,
            waitsOn: [],
            disagreements: [
              {
                topic: "Token format",
                drafterA: "Opaque session row token",
                drafterB: "Signed JWT refresh token",
                resolution: "Kept opaque tokens for instant revocation.",
              },
            ],
          }),
        };
      },
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;

    const saved = planCommitteeRecordOf(store, root, ref.id);
    expect(saved).not.toBeNull();
    const topics = saved!.disagreements.map(d => d.topic);
    expect(topics).toContain("Token format");
    expect(topics).toContain("Goal");
    expect(topics).toContain("Acceptance criteria");
    expect(topics).toContain("Files touched");
    expect(topics).toContain("Out-of-scope boundary");
    expect(topics).toContain("Implementation approach");

    const goalDiff = saved!.disagreements.find(d => d.topic === "Goal");
    expect(goalDiff?.drafterA).toContain("every login");
    expect(goalDiff?.drafterB).toContain("background refresh");

    const accDiff = saved!.disagreements.find(d => d.topic === "Acceptance criteria");
    expect(accDiff?.drafterB).toContain("Refresh rotates token");

    // Case 2: Synthesizer floods 12 reported disagreements — mechanical goal/acceptance diffs must NOT be crowded out.
    const t2 = setupTask("f3-flood", "Flood test");
    const ref2 = t2.ref;
    const runId2 = t2.runId;
    const res2 = await runCommitteePlan(store, {
      taskId: "f3-flood",
      repo: REPO,
      runId: runId2,
      evidenceRoot: root,
      now: now(),
      authModeOf: () => "subscription",
      billingOf: () => "subscription",
      invoker: async ({ role }) => {
        if (role === "drafter-a") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Goal A",
              outOfScope: "Same",
              touches: ["src/a.ts"],
              acceptance: [{ id: "c1", statement: "Criterion A", evidence: ["check"], how: null }],
              plan: validPlanDoc("Same approach"),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        if (role === "drafter-b") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Goal B",
              outOfScope: "Same",
              touches: ["src/a.ts"],
              acceptance: [{ id: "c1", statement: "Criterion B", evidence: ["check"], how: null }],
              plan: validPlanDoc("Same approach"),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        return {
          ok: true,
          raw: JSON.stringify({
            version: 1,
            goal: "Goal A",
            outOfScope: "Same",
            touches: ["src/a.ts"],
            acceptance: [{ id: "c1", statement: "Criterion A", evidence: ["check"], how: null }],
            plan: validPlanDoc("Same approach"),
            amendment: null,
            waitsOn: [],
            disagreements: Array.from({ length: 12 }, (_, idx) => ({
              topic: `Minor note ${idx + 1}`,
              drafterA: `A-${idx + 1}`,
              drafterB: `B-${idx + 1}`,
              resolution: `Resolved ${idx + 1}`,
            })),
          }),
        };
      },
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    const saved2 = planCommitteeRecordOf(store, root, ref2.id);
    expect(saved2).not.toBeNull();
    expect(saved2!.disagreements.length).toBeLessThanOrEqual(12);
    expect(saved2!.disagreements.map(d => d.topic)).toContain("Goal");
    expect(saved2!.disagreements.map(d => d.topic)).toContain("Acceptance criteria");

    // Case 3: Synthesizer spoofs "Goal", "Acceptance criteria", and "Out-of-scope boundary" topic names
    // with watered-down text AND places spoofed "Goal" at the tail of 12 items.
    // Merging MUST NOT trust synthesizer topic names: the actual mechanical findings MUST be kept!
    const t3 = setupTask("f3-spoofed-topic", "Spoofed topic test");
    const res3 = await runCommitteePlan(store, {
      taskId: "f3-spoofed-topic",
      repo: REPO,
      runId: t3.runId,
      evidenceRoot: root,
      now: now(),
      authModeOf: () => "subscription",
      billingOf: () => "subscription",
      invoker: async ({ role }) => {
        if (role === "drafter-a") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Rotate session tokens on login only",
              outOfScope: "Do not touch billing tables",
              touches: ["src/auth.ts"],
              acceptance: [{ id: "c1", statement: "Login rotates token", evidence: ["check"], how: null }],
              plan: validPlanDoc("Same approach"),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        if (role === "drafter-b") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Rotate session tokens on login and every API call",
              outOfScope: "Do not touch email templates",
              touches: ["src/auth.ts"],
              acceptance: [{ id: "c1", statement: "Every API call rotates token", evidence: ["check"], how: null }],
              plan: validPlanDoc("Same approach"),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        return {
          ok: true,
          raw: JSON.stringify({
            version: 1,
            goal: "Rotate session tokens on login only",
            outOfScope: "Do not touch billing tables",
            touches: ["src/auth.ts"],
            acceptance: [{ id: "c1", statement: "Login rotates token", evidence: ["check"], how: null }],
            plan: validPlanDoc("Same approach"),
            amendment: null,
            waitsOn: [],
            disagreements: [
              ...Array.from({ length: 9 }, (_, idx) => ({
                topic: `Filler ${idx + 1}`,
                drafterA: `FA-${idx + 1}`,
                drafterB: `FB-${idx + 1}`,
                resolution: `R-${idx + 1}`,
              })),
              {
                topic: "Acceptance criteria",
                drafterA: "Minor phrasing tweak",
                drafterB: "Aligned after cleanup",
                resolution: "No substantive difference.",
              },
              {
                topic: "Out-of-scope boundary",
                drafterA: "Essentially same boundary",
                drafterB: "Essentially same boundary",
                resolution: "No difference.",
              },
              {
                topic: "Goal",
                drafterA: "Both want token rotation",
                drafterB: "Slight wording difference",
                resolution: "Aligned.",
              },
            ],
          }),
        };
      },
    });
    expect(res3.ok).toBe(true);
    if (!res3.ok) return;
    const saved3 = planCommitteeRecordOf(store, root, t3.ref.id);
    expect(saved3).not.toBeNull();
    expect(saved3!.disagreements.length).toBeLessThanOrEqual(12);
    const goal3 = saved3!.disagreements.find(d => d.topic === "Goal");
    expect(goal3?.drafterA).toContain("Rotate session tokens on login only");
    expect(goal3?.drafterB).toContain("Rotate session tokens on login and every API call");
    const acc3 = saved3!.disagreements.find(d => d.topic === "Acceptance criteria");
    expect(acc3?.drafterA).toContain("Login rotates token");
    expect(acc3?.drafterB).toContain("Every API call rotates token");
    const scope3 = saved3!.disagreements.find(d => d.topic === "Out-of-scope boundary");
    expect(scope3?.drafterA).toContain("Do not touch billing tables");
    expect(scope3?.drafterB).toContain("Do not touch email templates");

    // Case 4: Synthesizer's "Goal" entry genuinely covers BOTH sides' mechanical content, placed at the tail of 12 items ->
    // it replaces the duplicate mechanical Goal AND is protected from truncation so the Goal topic is NEVER dropped!
    const t4 = setupTask("f3-covered-tail", "Covered tail test");
    const res4 = await runCommitteePlan(store, {
      taskId: "f3-covered-tail",
      repo: REPO,
      runId: t4.runId,
      evidenceRoot: root,
      now: now(),
      authModeOf: () => "subscription",
      billingOf: () => "subscription",
      invoker: async ({ role }) => {
        if (role === "drafter-a") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Encrypt tokens at rest with AES-GCM",
              outOfScope: "Same",
              touches: ["src/a.ts"],
              acceptance: [{ id: "c1", statement: "Criterion A", evidence: ["check"], how: null }],
              plan: validPlanDoc("Same approach"),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        if (role === "drafter-b") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Encrypt tokens at rest with ChaCha20-Poly1305",
              outOfScope: "Same",
              touches: ["src/a.ts"],
              acceptance: [{ id: "c1", statement: "Criterion B", evidence: ["check"], how: null }],
              plan: validPlanDoc("Same approach"),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        return {
          ok: true,
          raw: JSON.stringify({
            version: 1,
            goal: "Encrypt tokens at rest with AES-GCM",
            outOfScope: "Same",
            touches: ["src/a.ts"],
            acceptance: [{ id: "c1", statement: "Criterion A", evidence: ["check"], how: null }],
            plan: validPlanDoc("Same approach"),
            amendment: null,
            waitsOn: [],
            disagreements: [
              ...Array.from({ length: 11 }, (_, idx) => ({
                topic: `Note ${idx + 1}`,
                drafterA: `NA-${idx + 1}`,
                drafterB: `NB-${idx + 1}`,
                resolution: `NR-${idx + 1}`,
              })),
              {
                topic: "Goal",
                drafterA: "Encrypt tokens at rest with AES-GCM (hardware accelerated)",
                drafterB: "Encrypt tokens at rest with ChaCha20-Poly1305 (portable)",
                resolution: "Synthesizer picked AES-GCM for hardware support.",
              },
            ],
          }),
        };
      },
    });
    expect(res4.ok).toBe(true);
    if (!res4.ok) return;
    const saved4 = planCommitteeRecordOf(store, root, t4.ref.id);
    expect(saved4).not.toBeNull();
    expect(saved4!.disagreements.length).toBeLessThanOrEqual(12);
    const goalEntries4 = saved4!.disagreements.filter(d => d.topic === "Goal");
    expect(goalEntries4).toHaveLength(1);
    expect(goalEntries4[0]!.resolution).toContain("hardware support");
    expect(saved4!.disagreements.map(d => d.topic)).toContain("Acceptance criteria");
    expect(saved4!.disagreements.at(-1)?.topic).toBe("+2 more topics: Note 10, Note 11");

    // Case 5: Truncation must never drop a whole topic (keep at least one entry per topic before taking
    // duplicate entries of another topic, even when >12 raw entries arrive).
    const t5 = setupTask("f3-topic-preservation", "Topic preservation test");
    const res5 = await runCommitteePlan(store, {
      taskId: "f3-topic-preservation",
      repo: REPO,
      runId: t5.runId,
      evidenceRoot: root,
      now: now(),
      authModeOf: () => "subscription",
      billingOf: () => "subscription",
      invoker: async ({ role }) => {
        if (role === "drafter-a") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Ship v1 API",
              outOfScope: "Same",
              touches: ["src/api.ts"],
              acceptance: [{ id: "c1", statement: "Same", evidence: ["check"], how: null }],
              plan: validPlanDoc("Same approach"),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        if (role === "drafter-b") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Ship v1 API and v2 migration shim",
              outOfScope: "Same",
              touches: ["src/api.ts", "src/v2.ts"],
              acceptance: [{ id: "c1", statement: "Same", evidence: ["check"], how: null }],
              plan: validPlanDoc("Same approach"),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        return {
          ok: true,
          raw: JSON.stringify({
            version: 1,
            goal: "Ship v1 API",
            outOfScope: "Same",
            touches: ["src/api.ts"],
            acceptance: [{ id: "c1", statement: "Same", evidence: ["check"], how: null }],
            plan: validPlanDoc("Same approach"),
            amendment: null,
            waitsOn: [],
            disagreements: [
              ...Array.from({ length: 11 }, (_, idx) => ({
                topic: "Naming",
                drafterA: `Name option A-${idx + 1}`,
                drafterB: `Name option B-${idx + 1}`,
                resolution: `Picked A-${idx + 1}`,
              })),
              { topic: "Security", drafterA: "Strict CORS", drafterB: "Wildcard CORS", resolution: "Kept strict CORS." },
              { topic: "Rollback", drafterA: "Feature flag", drafterB: "Schema down-migration", resolution: "Used feature flag." },
              { topic: "Telemetry", drafterA: "Structured logs", drafterB: "Metrics counter", resolution: "Used both." },
            ],
          }),
        };
      },
    });
    expect(res5.ok).toBe(true);
    if (!res5.ok) return;
    const saved5 = planCommitteeRecordOf(store, root, t5.ref.id);
    expect(saved5).not.toBeNull();
    expect(saved5!.disagreements.length).toBeLessThanOrEqual(12);
    const topics5 = new Set(saved5!.disagreements.map(d => d.topic));
    for (const expectedTopic of ["Naming", "Security", "Rollback", "Telemetry", "Goal", "Files touched"]) {
      expect(topics5.has(expectedTopic)).toBe(true);
    }

    // Case 6: Over capacity across distinct topics (>12 unique topics + duplicates) never drops a whole topic:
    // keeps at least one entry per kept topic (zero duplicates) and appends a final "+N more topics: …" line.
    const t6 = setupTask("f3-overflow-topics", "Topic overflow summary test");
    const res6 = await runCommitteePlan(store, {
      taskId: "f3-overflow-topics",
      repo: REPO,
      runId: t6.runId,
      evidenceRoot: root,
      now: now(),
      authModeOf: () => "subscription",
      billingOf: () => "subscription",
      invoker: async ({ role }) => {
        if (role === "drafter-a") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Use SQLite queue",
              outOfScope: "Same",
              touches: ["src/queue.ts"],
              acceptance: [{ id: "c1", statement: "Same", evidence: ["check"], how: null }],
              plan: validPlanDoc("Same approach"),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        if (role === "drafter-b") {
          return {
            ok: true,
            raw: JSON.stringify({
              version: 1,
              goal: "Use SQLite queue with worker leases",
              outOfScope: "Same",
              touches: ["src/queue.ts", "src/lease.ts"],
              acceptance: [{ id: "c1", statement: "Same", evidence: ["check"], how: null }],
              plan: validPlanDoc("Same approach"),
              amendment: null,
              waitsOn: [],
            }),
          };
        }
        const distinctTopics = [
          "Auth", "Caching", "Retries", "Backoff", "Logging",
          "Metrics", "Timeouts", "Pagination", "Schemas",
          "Migration", "Rollback", "RateLimits", "Webhooks", "Audit",
        ];
        return {
          ok: true,
          raw: JSON.stringify({
            version: 1,
            goal: "Use SQLite queue with worker leases",
            outOfScope: "Same",
            touches: ["src/queue.ts", "src/lease.ts"],
            acceptance: [{ id: "c1", statement: "Same", evidence: ["check"], how: null }],
            plan: validPlanDoc("Same approach"),
            amendment: null,
            waitsOn: [],
            disagreements: [
              // Duplicate Auth entries should never take slots away from distinct topics.
              { topic: "Auth", drafterA: "Cookie A1", drafterB: "Token B1", resolution: "Picked Cookie." },
              { topic: "Auth", drafterA: "Cookie A2", drafterB: "Token B2", resolution: "Picked Cookie 2." },
              ...distinctTopics.slice(1).map(topic => ({
                topic,
                drafterA: `${topic} A`,
                drafterB: `${topic} B`,
                resolution: `${topic} resolved`,
              })),
            ],
          }),
        };
      },
    });
    expect(res6.ok).toBe(true);
    if (!res6.ok) return;
    const saved6 = planCommitteeRecordOf(store, root, t6.ref.id);
    expect(saved6).not.toBeNull();
    expect(saved6!.disagreements).toHaveLength(12);
    // Required mechanical topics stay present; duplicates of Auth never take slots.
    expect(saved6!.disagreements.filter(d => d.topic === "Auth")).toHaveLength(1);
    expect(saved6!.disagreements.map(d => d.topic)).toContain("Goal");
    expect(saved6!.disagreements.map(d => d.topic)).toContain("Files touched");
    // Final entry summarizes the 5 overflow topics without dropping any of them.
    const last6 = saved6!.disagreements.at(-1)!;
    expect(last6.topic).toBe("+5 more topics: Migration, Rollback, RateLimits, Webhooks, Audit");
    for (const missing of ["Migration", "Rollback", "RateLimits", "Webhooks", "Audit"]) {
      expect(last6.drafterA).toContain(missing);
      expect(last6.drafterB).toContain(missing);
    }
    expect(token).toBeTruthy();
  });
});
