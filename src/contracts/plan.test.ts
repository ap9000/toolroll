import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseExecutionPlanDocument, parsePlan } from "../plan.js";
import { TEXT_LIMITS } from "../text-limits.js";
import { toModelSchema } from "./contract.js";
import { assertContract, type SampleVerdict } from "../../test/contract-test.js";
import { PLAN_MODEL_SCHEMA, PLAN_WAITS_ON, planSchema } from "./plan.js";

type Sample = { name: string; payload: unknown; paths?: string[] };
const saved = JSON.parse(readFileSync(new URL("../../test/fixtures/plans/plan-payloads.json", import.meta.url), "utf8")) as { valid: Sample[]; invalid: (Sample & { paths: string[] })[] };

const read = (input: unknown): SampleVerdict => {
  const parsed = parsePlan(JSON.stringify(input));
  return parsed.ok ? { ok: true } : { ok: false, lines: parsed.problems.map(problem => problem.message) };
};

const plan = (payload: Record<string, unknown>) => parsePlan(JSON.stringify(payload));
const document = "## Approach\nDo it.\n## Milestones\n1. Do it.\n## Dependencies\n- None.\n## Risks\n- None.\n## Proof\n- c1 — the checks.";
const c1 = { id: "c1", statement: "It works.", evidence: ["check"] };

describe("the plan contract", () => {
  it("holds: the JSON Schema round trip loses nothing, saved plans parse and malformed ones are refused by path", () => {
    expect(saved.valid.length + saved.invalid.length).toBeGreaterThanOrEqual(15);
    assertContract({
      schema: planSchema,
      read,
      valid: saved.valid.map(one => ({ name: one.name, input: one.payload })),
      invalid: saved.invalid.map(one => ({ name: one.name, input: one.payload, paths: one.paths })),
    });
  });

  it("is what the planner's --json-schema says, with limits from TEXT_LIMITS", () => {
    expect(PLAN_MODEL_SCHEMA).toEqual(toModelSchema(planSchema));
    const properties = PLAN_MODEL_SCHEMA["properties"] as Record<string, Record<string, unknown>>;
    expect(properties["brief"]).toEqual({});
    expect(properties["goal"]?.["maxLength"]).toBe(TEXT_LIMITS.goal);
    expect(properties["plan"]?.["maxLength"]).toBe(TEXT_LIMITS.planDocumentBytes);
    expect(properties["amendment"]).toMatchObject({ anyOf: [{ maxLength: TEXT_LIMITS.planAmendment }, { type: "null" }] });
    expect(properties["waitsOn"]).toMatchObject({ type: "array", maxItems: PLAN_WAITS_ON, items: { type: "string", minLength: 1, maxLength: TEXT_LIMITS.taskRef } });
    expect(PLAN_MODEL_SCHEMA).toMatchObject({ additionalProperties: false, required: ["version", "goal", "acceptance", "plan"] });
  });

  it("accepts a bounded brief but drops unusable wording without sending the plan for repair", () => {
    const body = { version: 1, goal: "Keep my place.", acceptance: [c1], plan: document };
    const row = { title: "t".repeat(32), line: "l".repeat(80) };
    const brief = { title: "t".repeat(60), lead: "l".repeat(120), gains: [row, row, row], keeps: [row],
      checks: [{ id: "c1", name: "n".repeat(48) }], steps: ["s".repeat(40)] };
    expect(planSchema.parse({ ...body, brief }).brief).toEqual(brief);
    expect(plan({ ...body, brief })).toMatchObject({ ok: true, plan: { brief } });
    for (const bad of [{ title: brief.title + "!" }, { lead: brief.lead + "!" }, { gains: [row, row] },
      { gains: Array(6).fill(row) }, { keeps: Array(4).fill(row) }, { keeps: [{ ...row, title: row.title + "!" }] },
      { keeps: [{ ...row, line: row.line + "!" }] }, { checks: [{ id: "other", name: "Check" }] },
      { checks: [{ id: "c1", name: "n".repeat(49) }] }, { steps: ["s".repeat(41)] }, { steps: [] },
      { title: "Read src/index.ts" }, { title: "Build #42" }, { title: "Use getToken" }, { icon: "lock" }]) {
      expect(plan({ ...body, brief: { ...brief, ...bad } })).toEqual(plan(body));
    }
    const secret = ["sk-", "a1B2".repeat(10)].join("");
    const masked = plan({ ...body, brief: { ...brief, lead: secret } });
    expect(masked).toEqual(plan(body));
    for (const title of ["GitHub", "TypeScript", "JavaScript", "VoiceOver", "MacBook", "SameSite"]) {
      expect(plan({ ...body, brief: { ...brief, title } })).toMatchObject({ ok: true, plan: { brief: { title } } });
    }
    expect(JSON.stringify(masked)).not.toContain(secret);
  });

  it("reads an old plan exactly as before: empty text is none, the criteria are scope.ts's", () => {
    const parsed = plan({ goal: "g", outOfScope: "", touches: null, acceptance: [{ ...c1, how: "" }], plan: document, amendment: "" });
    expect(parsed).toEqual({ ok: true, plan: { goal: "g", outOfScope: null, touches: [], acceptance: [{ id: "c1", statement: "It works.", how: null, evidence: ["check"] }], plan: document, amendment: null, waitsOn: [] } });
  });

  it("never sends a plan back for its length or its line breaks: wrapped lines and nested bullets belong to the bullet above", () => {
    const long = "Serve the page. ".repeat(200).trim();
    const read = parseExecutionPlanDocument([
      `## Approach\n${long}`,
      `## Milestones\n1. ${long}\n2. Add the route\n   and its test:\n   - valid input\n   - missing input\n3. Finish.`,
      "## Dependencies\n- None.", "## Risks\n- None.", "## Proof\n- c1 — the checks.",
    ].join("\n"));
    expect(read).toMatchObject({ ok: true, document: { approach: long, milestones: [long, "Add the route and its test: valid input missing input", "Finish."] } });
    expect(parseExecutionPlanDocument(document.replace("1. Do it.", "Do it."))).toMatchObject({ ok: false, problems: [{ reason: "plan-bad-milestones-item" }, { reason: "plan-empty-milestones" }] });
  });

  it("parses optional waitsOn with strict ids, deduping, and a cap of 8", () => {
    const deduped = plan({ version: 1, goal: "g", acceptance: [c1], plan: document, waitsOn: ["parent-a", "parent-b", "parent-a"] });
    expect(deduped).toMatchObject({ ok: true, plan: { waitsOn: ["parent-a", "parent-b"] } });
    const badId = plan({ version: 1, goal: "g", acceptance: [c1], plan: document, waitsOn: ["not a task id"] });
    expect(badId).toMatchObject({ ok: false, problems: [{ reason: "bad-waitsOn[0]" }] });
    const tooMany = plan({ version: 1, goal: "g", acceptance: [c1], plan: document, waitsOn: Array.from({ length: PLAN_WAITS_ON + 1 }, (_, i) => `t-${i}`) });
    expect(tooMany).toMatchObject({ ok: false, problems: [{ reason: "waitsOn-too-many" }] });
  });

  it("keeps the reason codes the planner relies on, and every message names its path", () => {
    const reasons = (payload: Record<string, unknown>) => {
      const parsed = plan(payload);
      return parsed.ok ? [] : parsed.problems.map(problem => [problem.reason, problem.message]);
    };
    expect(reasons({ acceptance: [c1], plan: "" })).toEqual([
      ["missing-goal", "goal: required"],
      ["missing-plan", "plan: must not be empty"],
    ]);
    expect(reasons({ goal: "g", acceptance: [c1], plan: document, amendment: "a".repeat(TEXT_LIMITS.planAmendment + 1) })).toEqual([["amendment-too-long", "amendment: over 1,000 characters"]]);
    expect(reasons({ goal: "g\u001b[2J", acceptance: [c1], plan: "Intro\n" + document })).toEqual([
      ["goal-controls", "goal: carries control characters that could become terminal escapes"],
      ["plan-preamble", "plan: plan must start with ## Approach"],
    ]);
    expect(reasons({ version: 1, goal: "g", acceptance: [c1], plan: document, notes: "x" })).toEqual([["payload-unknown-key", "payload: unknown key 'notes'"]]);
    expect(reasons({ version: 3, goal: "g", acceptance: [c1], plan: document })).toEqual([["newer-version", "version: made by a newer Toolroll (version 3; this one reads up to 1)"]]);
    expect(reasons({ goal: "g", acceptance: [], plan: document })).toEqual([["missing-acceptance", "acceptance: at least 1 item"]]);
    expect(reasons({ goal: "g", acceptance: [c1, c1], plan: document })[0]?.[0]).toBe("acceptance[1]-duplicate-id");
  });

  it("refuses a payload over its byte cap, and anything that is not one JSON object, before the schema", () => {
    expect(parsePlan("x".repeat(TEXT_LIMITS.planPayloadBytes + 1))).toMatchObject({ ok: false, problems: [{ reason: "too-large" }] });
    expect(parsePlan("{")).toMatchObject({ ok: false, problems: [{ reason: "not-json" }] });
    expect(parsePlan("[]")).toMatchObject({ ok: false, problems: [{ reason: "not-an-object" }] });
  });
});
