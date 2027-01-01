import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { suggestAutonomy, type AutonomyDecision } from "./autonomy-suggestions.js";
import { openStore, type Store } from "./store.js";

const actor = "alex", repo = "/repos/shop", now = new Date("2026-12-01T12:34:00Z");
const plan = { kind: "lead-plan", plan: "Nightly checks" } as const;
const ci = { kind: "ci-fix", flow: 17, revision: 3 } as const;
const turbo = { kind: "turbo", scope: "checks" } as const;
const approved = (id: number, overrides: Partial<AutonomyDecision> = {}): AutonomyDecision => ({
  actor, repo, id, action: plan, termsDigest: "a".repeat(64), taskId: "task-" + id, runId: id,
  approver: "person", decision: "approved", edited: false, outcome: "succeeded", ...overrides,
});
const five = [1, 2, 3, 4, 5].map(id => approved(id));
const request = { actor, repo, history: five, now };
let store: Store;
beforeEach(() => {
  store = openStore(":memory:");
  store.saveApprover(actor, "hash-a", now);
  store.upsertProject(repo, "Shop", now);
});
afterEach(() => store.close());
const suggest = (history: AutonomyDecision[]) => suggestAutonomy(store, { ...request, history });

test.each([plan, ci, turbo])("$kind needs five distinct approvals for one exact class and offers only a review", action => {
  const before = store.handle.prepare("SELECT total_changes() AS n").get();
  const rows = five.map(row => ({ ...row, action }));
  expect(suggest(rows.slice(0, 4))).toEqual([]);
  const result = suggest([...rows].reverse());
  expect(result).toEqual(suggest(rows));
  expect(result).toMatchObject([{
    scope: { actor, repo, action: action.kind === "lead-plan" ? { kind: "lead-plan", plan: "nightly checks" } : action, termsDigest: five[0]!.termsDigest },
    absoluteExpiry: "2026-12-08T12:34:00.000Z", dailyMeasuredCapMicrousd: 5_000_000, requiresSignature: true,
    evidence: rows.map(({ id, taskId, runId }) => ({ id, taskId, runId })),
  }]);
  expect(store.handle.prepare("SELECT total_changes() AS n").get()).toEqual(before);
});

test.each([
  { decision: "denied" }, { edited: true }, { outcome: "failed" }, { outcome: "cancelled" }, { outcome: "pending" },
  { approver: "mode" }, { approver: "ai" }, { approver: "automation" }, { taskId: null, runId: null },
  { termsDigest: "b".repeat(64) },
] satisfies Partial<AutonomyDecision>[])("a single interruption %j starts a fresh streak", change => {
  const interrupted = [...five, approved(6, change), ...[7, 8, 9, 10].map(id => approved(id))];
  expect(suggest(interrupted)).toEqual([]);
  expect(suggest([...interrupted, approved(11)])[0]?.evidence.map(row => row.id)).toEqual([7, 8, 9, 10, 11]);
  const retried = [...five, approved(6, change), approved(7, { taskId: "task-6" }), ...[8, 9, 10, 11].map(id => approved(id))];
  expect(suggest(retried)[0]?.evidence.map(row => row.id)).toEqual([7, 8, 9, 10, 11]);
});

test("normalizes class names without merging people, projects, permissions, revisions, tasks or runs", () => {
  const four = five.slice(0, 4);
  for (const difference of [
    { repo: "/repos/else" }, { actor: "sam" }, { action: ci }, { taskId: "task-1" }, { runId: 1 },
    { action: { kind: "lead-plan", plan: "Nightly release" } }, { id: 4 }, { termsDigest: "invalid" },
  ] satisfies Partial<AutonomyDecision>[]) expect(suggest([...four, approved(5, difference)])).toEqual([]);
  expect(suggest([...four, approved(5, { action: { ...plan, plan: "  NIGHTLY   checks " } })])).toHaveLength(1);
  expect(suggest(five.map(row => ({ ...row, taskId: null })))).toHaveLength(1);
  expect(suggest(five.map(row => ({ ...row, runId: null })))).toHaveLength(1);
  expect(suggest(five.map(row => ({ ...row, action: { ...ci, revision: row.id === 5 ? 4 : 3 } })))).toEqual([]);
  expect(suggest(five.map(row => ({ ...row, action: { ...turbo, scope: row.id === 5 ? "read" : "checks" } })))).toEqual([]);
  expect(suggest([...five, approved(6, { taskId: "task-2", outcome: "failed" })])).toEqual([]);
});

test.each([{ protectProject: true }, { protectedPaths: ["src/keys"] }, { notRequester: true }])("honors project rules %j", change => {
  store.setApprovalRules(repo, { protectProject: false, protectedPaths: [], notRequester: false, ...change }, actor, now);
  expect(suggest(five)).toEqual([]);
});

test("forgets access immediately, even with five old approvals", () => {
  store.saveApprover("sam", "hash-b", now);
  store.setAccountProjects(actor, [], "sam", now);
  expect(suggest(five)).toEqual([]);
  store.setAccountProjects(actor, null, "sam", now);
  store.forgetProject(repo);
  expect(suggest(five)).toEqual([]);
});

test.each([
  { days: 0 }, { days: 8 }, { days: 1.5 }, { days: Infinity },
  { dailyCapCents: 0 }, { dailyCapCents: -1 }, { dailyCapCents: 501 }, { dailyCapCents: NaN }, { dailyCapCents: 0.5 },
])("rejects unbounded or invalid limits %j", limits => {
  expect(suggestAutonomy(store, { ...request, ...limits })).toEqual([]);
});

test("a saved dismissal survives reopening, later evidence and a new expiry, only for that scope", () => {
  const dir = mkdtempSync(join(tmpdir(), "suggestions-"));
  const db = join(dir, "state.db");
  try {
    const first = openStore(db);
    try {
      first.saveApprover(actor, "hash-a", now);
      first.upsertProject(repo, "Shop", now);
      const [proposal] = suggestAutonomy(first, { ...request, days: 1, dailyCapCents: 25 });
      expect(proposal).toMatchObject({ dailyMeasuredCapMicrousd: 250_000, absoluteExpiry: "2026-12-02T12:34:00.000Z" });
      first.setServiceCursor(proposal!.dismissalKey, 1, now);
    } finally { first.close(); }
    const reopened = openStore(db);
    try {
      const history = [...five, approved(6), ...five.map(row => approved(6 + row.id, { action: turbo }))];
      const result = suggestAutonomy(reopened, { ...request, history, now: new Date("2026-12-03T00:00:00Z") });
      expect(result).toMatchObject([{ scope: { action: turbo } }]);
    } finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
