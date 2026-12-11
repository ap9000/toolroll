import { describe, expect, it } from "vitest";
import { assertContract, type SampleVerdict } from "../../test/contract-test.js";
import { handoffResultSchema, handoffSchema, HANDOFF_RESULT_CONCLUSION_MAX_CHARS, parseHandoffArtifact, readHandoffArtifact, readHandoffResult, type HandoffResult } from "./handoff.js";
import { evidenceBaseline, evidenceSamples } from "../../test/evidence-replay.js";
import { handoffFixture } from "../../test/handoff-fixture.js";

const read = (input: unknown): SampleVerdict => {
  const parsed = readHandoffArtifact(input);
  return parsed.ok ? { ok: true } : { ok: false, lines: parsed.issues.map(issue => issue.line) };
};

const current = handoffFixture(7, {
  model: "opus",
  route: { digest: "435a7e21f838c22e6a1537540b1ac85a", phase: "build", provider: "claude", model: "opus", chosen: "recommended" },
  changes: ["src/x.ts: rounded at cent precision"],
  verification: ["npx vitest run src/x.test.ts: pass"],
  followUps: [],
});
const { version: _version, ...fields } = current;
const SELF_CHECK = {
  base: "c".repeat(40),
  main: "c".repeat(40),
  baseState: "merged" as const,
  checkStatus: "passed" as const,
  checkCommand: "npm run check:quick",
  checkExitCode: 0,
  ran: true,
  repairAttempted: false,
  reason: null,
  tests: [{ command: "npx vitest run src/x.test.ts", result: "passed" as const }],
  notes: ["Fixed a missed null check."],
};
const savedHandoffs = evidenceSamples.flatMap(sample => (sample.handoff === null ? [] : [{ name: `${sample.run}/handoff.json`, input: JSON.parse(sample.handoff) as unknown }]));

describe("the handoff contract", () => {
  it("holds: the JSON Schema round trip loses nothing, saved and current handoffs read, malformed ones are refused by path", () => {
    expect(savedHandoffs).toHaveLength(15);
    assertContract({
      schema: handoffSchema,
      read,
      valid: [
        ...savedHandoffs,
        { name: "current version 1", input: current },
        { name: "schema 1 before routes and lists (M6.10)", input: (({ version: _v, ...old }) => ({ schema: 1, ...old }))(handoffFixture(7)) },
        { name: "schema 1 with a field this version does not know", input: { schema: 1, ...fields, retired: "x" } },
        { name: "no-change, not committed", input: { ...current, outcome: "no-change", committed: false, head: current.base } },
        { name: "with the builder's self-check", input: { ...current, selfCheck: SELF_CHECK } },
        { name: "a self-check that didn't run", input: { ...current, selfCheck: { ...SELF_CHECK, baseState: "not-refreshed", main: null, checkStatus: "not-run", checkCommand: null, checkExitCode: null, ran: false, reason: "no recent read of main", tests: [], notes: [] } } },
      ],
      invalid: [
        { name: "newer version", input: { ...current, version: 2 }, paths: ["version"] },
        { name: "neither version nor schema 1", input: fields, paths: ["version"] },
        { name: "version 1 is strict", input: { ...current, schema: 1 }, paths: ["payload"] },
        { name: "missing conclusion", input: { ...current, conclusion: undefined }, paths: ["conclusion"] },
        { name: "unknown outcome", input: { ...current, outcome: "failed" }, paths: ["outcome"] },
        { name: "unknown route phase", input: { ...current, route: { ...current.route, phase: "deploy" } }, paths: ["route.phase"] },
        { name: "decision ids are integers", input: { schema: 1, ...fields, decisionsIncorporated: ["13"] }, paths: ["decisionsIncorporated[0]"] },
        { name: "self-check base states are closed", input: { ...current, selfCheck: { ...SELF_CHECK, baseState: "fresh" } }, paths: ["selfCheck.baseState"] },
        { name: "self-check checkStatus is closed", input: { ...current, selfCheck: { ...SELF_CHECK, checkStatus: "ok" } }, paths: ["selfCheck.checkStatus"] },
        { name: "self-check test results are closed", input: { ...current, selfCheck: { ...SELF_CHECK, tests: [{ command: "npm test", result: "ok" }] } }, paths: ["selfCheck.tests[0].result"] },
        { name: "freshness names its head", input: { ...current, freshness: { stampedAt: "2026-10-05T00:00:00.000Z" } }, paths: ["freshness.currentAsOf"] },
      ],
    });
  });

  it("refuses bytes that are not JSON by path", () => {
    expect(parseHandoffArtifact("{")).toEqual({ ok: false, issues: [{ path: "payload", kind: "invalid", line: "payload: not JSON" }] });
  });

  it("validates typed HandoffResult contract and round-trips through handoffSchema", () => {
    const validResult: HandoffResult = {
      outcome: "succeeded",
      conclusion: "Fixed cent rounding and verified all unit tests.",
      changes: [{ path: "src/x.ts", summary: "rounded payout amounts at cent precision" }],
      verification: [{ command: "npx vitest run src/x.test.ts", status: "passed", logRef: "check.txt" }],
      decisions: ["Used banker's rounding for half-cent ties."],
      assumptions: ["Inputs are positive integer cents."],
      notDone: [],
      risks: ["Legacy callers passing floats should be migrated."],
      followUps: ["Audit CSV export rounding."],
      artifacts: ["terminal-diff.patch", "check.txt"],
      head: { branch: "standing-orders/t-1", sha: "a".repeat(40) },
      findingReplies: [{ findingId: 7, reply: "fixed", sha: "a".repeat(40), reason: "added cent rounding check" }],
    };
    const readResult = (input: unknown): SampleVerdict => {
      const parsed = readHandoffResult(input);
      return parsed.ok ? { ok: true } : { ok: false, lines: parsed.issues.map(issue => issue.line) };
    };
    assertContract({
      schema: handoffResultSchema,
      read: readResult,
      valid: [
        { name: "full typed HandoffResult with findingReplies", input: validResult },
        { name: "typed HandoffResult with rootCause and checkedSurfaces", input: { ...validResult, rootCause: "Missing cap check in worker.", checkedSurfaces: ["src/worker.ts", "src/http.ts"] } },
        { name: "typed HandoffResult with selfCheck", input: { ...validResult, selfCheck: SELF_CHECK } },
        {
          name: "typed HandoffResult with both selfCheck and harnessProblems",
          input: {
            ...validResult,
            selfCheck: SELF_CHECK,
            harnessProblems: [{ kind: "credential", summary: "GitHub token expired", target: "GITHUB_TOKEN" }],
          },
        },
        { name: "failed HandoffResult without findingReplies", input: { ...validResult, outcome: "failed", findingReplies: undefined } },
      ],
      invalid: [
        { name: "bad outcome", input: { ...validResult, outcome: "built" }, paths: ["outcome"] },
        { name: "conclusion over 2,000 tokens", input: { ...validResult, conclusion: "a".repeat(HANDOFF_RESULT_CONCLUSION_MAX_CHARS + 1) }, paths: ["conclusion"] },
        { name: "bad verification status", input: { ...validResult, verification: [{ command: "npm test", status: "skipped", logRef: "" }] }, paths: ["verification[0].status"] },
        { name: "bad finding reply kind", input: { ...validResult, findingReplies: [{ findingId: 1, reply: "closed" }] }, paths: ["findingReplies[0].reply"] },
        { name: "extra unknown key", input: { ...validResult, closedFindings: [1] }, paths: ["payload"] },
      ],
    });
    expect(readHandoffArtifact({ ...current, result: validResult })).toMatchObject({ ok: true, value: { result: validResult } });
  });
});

describe("the replayed evidence samples", () => {
  it("read as before: every field the saved handoff carried, with `schema: 1` read as `version: 1`", () => {
    for (const sample of evidenceSamples) {
      const { schema, ...before } = evidenceBaseline[sample.run]!.handoff!;
      expect(schema, sample.run).toBe(1);
      expect(parseHandoffArtifact(sample.handoff!), sample.run).toEqual({ ok: true, value: { version: 1, ...before } });
    }
  });
});
