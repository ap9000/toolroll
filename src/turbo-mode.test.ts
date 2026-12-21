import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import { memoryFixture, MEMORY_NOW, type MemoryFixture } from "../test/memory-fixture.js";
import { withActor } from "./actor.js";
import {
  applyTurboApproval, evaluateTurboApproval, pauseTurbo, saveTurboCriteria, setTurboMode, TURBO_GATE_PATHS, TURBO_SURFACES,
  turboAuditFeed, turboCriteria, turboMemoryDecisions, turboMode, turboPolicy, undoTurboApproval, type TurboAction, type TurboPolicy,
} from "./turbo-mode.js";

let fixture: MemoryFixture | null = null;
afterEach(() => { fixture?.close(); fixture = null; });
const open = () => { fixture = memoryFixture(); fixture.store.upsertProject(fixture.repo, "Guide", MEMORY_NOW); return fixture; };
const person = { by: "alex", via: "cookie" as const };

function turboOn(f: MemoryFixture, surfaces: readonly string[] = TURBO_SURFACES) {
  expect(saveTurboCriteria(f.store, { ...person, passwordProved: true, criteria: surfaces.map((surface, at) => ({ id: `c${at}`, repo: f.repo, surface, label: `Allow ${surface}` })) }, MEMORY_NOW)).toEqual({ ok: true });
  expect(setTurboMode(f.store, { ...person, mode: "turbo", passwordProved: true }, MEMORY_NOW)).toEqual({ ok: true });
}
const allOn = (repo: string): TurboPolicy => ({ mode: "turbo", criteria: TURBO_SURFACES.map((surface, at) => ({ id: `c${at}`, repo, surface, label: `Allow ${surface}` })) });
const act = (repo: string, extra: Partial<TurboAction> = {}): TurboAction => ({ repo, surface: "roadmap_triage", summary: "Triage roadmap item 12", ...extra });

describe("Turbo Mode policy", () => {
  test("a fresh install is Manual with no criteria, and nothing auto-approves", () => {
    const f = open();
    expect(turboMode(f.store)).toBe("manual");
    expect(turboCriteria(f.store)).toEqual([]);
    for (const surface of TURBO_SURFACES) {
      const result = applyTurboApproval(f.store, act(f.repo, { surface }), MEMORY_NOW);
      expect(result.allowed).toBe(false);
      expect(result.hardStop).toBe("manual");
    }
    expect(turboAuditFeed(f.store)).toEqual([]);
  });

  test("criteria saved while Manual still approve nothing until Turbo is on", () => {
    const f = open();
    saveTurboCriteria(f.store, { ...person, passwordProved: true, criteria: [{ repo: f.repo, surface: "roadmap_triage", label: "Triage" }] }, MEMORY_NOW);
    expect(applyTurboApproval(f.store, act(f.repo), MEMORY_NOW)).toMatchObject({ allowed: false, hardStop: "manual" });
  });

  test("turning Turbo on needs the password; pausing is one step and returns to Manual", () => {
    const f = open();
    expect(setTurboMode(f.store, { ...person, mode: "turbo", passwordProved: false }, MEMORY_NOW).ok).toBe(false);
    expect(turboMode(f.store)).toBe("manual");
    turboOn(f);
    expect(turboMode(f.store)).toBe("turbo");
    expect(pauseTurbo(f.store, person, MEMORY_NOW)).toEqual({ ok: true });
    expect(turboMode(f.store)).toBe("manual");
    expect(applyTurboApproval(f.store, act(f.repo), MEMORY_NOW).allowed).toBe(false);
  });

  test("each allowed surface auto-approves only for the project its criterion names", () => {
    const f = open();
    for (const surface of TURBO_SURFACES) {
      const verdict = evaluateTurboApproval(allOn(f.repo), act(f.repo, { surface }));
      expect(verdict).toEqual({ allowed: true, reason: `Matched "Allow ${surface}".`, matchedCriterion: `Allow ${surface}` });
      expect(evaluateTurboApproval(allOn("/some/other/repo"), act(f.repo, { surface })).allowed).toBe(false);
    }
    expect(evaluateTurboApproval(allOn(f.repo), act(f.repo, { surface: "deploy_everything" }))).toMatchObject({ allowed: false, hardStop: "surface-not-enabled" });
    const onlyDocs: TurboPolicy = { mode: "turbo", criteria: [{ id: "d", repo: f.repo, surface: "page_doc_update", label: "Docs" }] };
    expect(evaluateTurboApproval(onlyDocs, act(f.repo, { surface: "low_risk_pr_merge" }))).toMatchObject({ allowed: false, hardStop: "surface-not-enabled" });
  });

  test("the evaluator is deterministic", () => {
    const f = open();
    const a = evaluateTurboApproval(allOn(f.repo), act(f.repo));
    const b = evaluateTurboApproval(allOn(f.repo), act(f.repo));
    expect(a).toEqual(b);
  });

  test("the gate list the evaluator uses matches scripts/gate-files.json", () => {
    const list = JSON.parse(readFileSync("scripts/gate-files.json", "utf8")) as { gates: { path: string }[] };
    expect([...TURBO_GATE_PATHS].sort()).toEqual(list.gates.map(one => one.path).sort());
  });

  const hardStops: [string, Partial<TurboAction>, string][] = [
    ["a Gate-change trailer", { commitMessages: ["Speed up CI\n\nGate-change: scripts/ci-shards.mjs — split differently"] }, "gate-change"],
    ["a gate file", { paths: ["scripts/gate-changes.mjs"] }, "gate-file"],
    ["the gate list", { paths: ["scripts/gate-files.json"] }, "gate-file"],
    ["a workflow", { paths: [".github/workflows/ci.yml"] }, "gate-file"],
    ["a wire ceiling", { paths: ["test/perf/wire-ceilings.json"] }, "gate-file"],
    ["the speed budget", { paths: ["scripts/speed-budget.mjs"] }, "gate-file"],
    ["knip", { paths: ["knip.jsonc"] }, "gate-file"],
    ["AGENTS.md", { paths: ["AGENTS.md"] }, "protected-path"],
    ["a nested AGENTS.md", { paths: ["packages/x/AGENTS.md"] }, "protected-path"],
    ["the password gate", { paths: ["src/approval-password.ts"] }, "protected-path"],
    ["password policy", { paths: ["src/server/password-policy.test.ts"] }, "gate-file"],
    ["auth code", { paths: ["src/provider-auth.ts"] }, "protected-path"],
    ["Turbo Mode itself", { paths: ["src/turbo-mode.ts"] }, "protected-path"],
    ["a path climbing out", { paths: ["../secrets"] }, "protected-path"],
    ["a force-push", { forcePush: true }, "force-push"],
    ["a direct push to main", { directPush: true, targetBranch: "main" }, "protected-branch-push"],
    ["a direct push to master", { directPush: true, targetBranch: "refs/heads/master" }, "protected-branch-push"],
    ["a spend-limit breach", { spendLimitBreached: true }, "spend-limit"],
  ];
  test.each(hardStops)("%s never auto-approves, even with Turbo on and every criterion enabled", (_name, extra, hardStop) => {
    const f = open();
    turboOn(f);
    for (const surface of TURBO_SURFACES) {
      const result = applyTurboApproval(f.store, act(f.repo, { surface, ...extra }), MEMORY_NOW);
      expect(result.allowed).toBe(false);
      expect(result.hardStop).toBe(hardStop);
    }
    expect(turboAuditFeed(f.store)).toEqual([]);
  });

  test("agents, API tokens and bearer callers never write the mode or criteria", () => {
    const f = open();
    const criteria = [{ repo: f.repo, surface: "roadmap_triage", label: "Triage" }];
    expect(saveTurboCriteria(f.store, { by: "alex", via: "bearer", passwordProved: true, criteria }, MEMORY_NOW).ok).toBe(false);
    expect(setTurboMode(f.store, { by: "alex", via: "agent", mode: "turbo", passwordProved: true }, MEMORY_NOW).ok).toBe(false);
    withActor({ account: "alex", lead: true }, () => {
      expect(saveTurboCriteria(f.store, { ...person, passwordProved: true, criteria }, MEMORY_NOW).ok).toBe(false);
      expect(setTurboMode(f.store, { ...person, mode: "turbo", passwordProved: true }, MEMORY_NOW).ok).toBe(false);
    });
    withActor({ account: "alex", lead: false, grok: true }, () => {
      expect(setTurboMode(f.store, { ...person, mode: "turbo", passwordProved: true }, MEMORY_NOW).ok).toBe(false);
    });
    expect(saveTurboCriteria(f.store, { ...person, passwordProved: false, criteria }, MEMORY_NOW).ok).toBe(false);
    expect(saveTurboCriteria(f.store, { ...person, passwordProved: true, criteria: [{ repo: f.repo, surface: "nope", label: "x" }] }, MEMORY_NOW).ok).toBe(false);
    expect(turboCriteria(f.store)).toEqual([]);
    expect(turboMode(f.store)).toBe("manual");
  });

  test("auto-approvals land in the audit feed and project memory; undo and pause are recorded too", () => {
    const f = open();
    turboOn(f);
    const approved = applyTurboApproval(f.store, act(f.repo, { surface: "page_doc_update", summary: "Update the guide page" }), MEMORY_NOW);
    expect(approved.allowed).toBe(true);
    let feed = turboAuditFeed(f.store);
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ summary: "Update the guide page", criterion: "Allow page_doc_update", surface: "page_doc_update", undone: false, repo: f.repo });
    expect(feed[0]!.memoryDecision).not.toBeNull();
    expect(turboMemoryDecisions(f.store, f.repo, "alex").map(d => d.claim)).toContain("Turbo Mode auto-approved: Update the guide page");
    expect(turboMemoryDecisions(f.store, f.repo, "alex")[0]!.why).toContain("Allow page_doc_update");

    expect(undoTurboApproval(f.store, { by: "alex", via: "bearer", approval: feed[0]!.id }, MEMORY_NOW).ok).toBe(false);
    expect(undoTurboApproval(f.store, { ...person, approval: feed[0]!.id }, MEMORY_NOW)).toEqual({ ok: true });
    feed = turboAuditFeed(f.store);
    expect(feed[0]!.undone).toBe(true);
    expect(undoTurboApproval(f.store, { ...person, approval: feed[0]!.id }, MEMORY_NOW).ok).toBe(false);
    // Undo pauses Turbo, so the same kind of action waits for the person again.
    expect(turboPolicy(f.store).mode).toBe("manual");
    const claims = turboMemoryDecisions(f.store, f.repo, "alex").map(d => d.claim);
    expect(claims).toContain("Undid Turbo Mode auto-approval: Update the guide page");
  });
});
