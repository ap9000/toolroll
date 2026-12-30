import { expect, test } from "vitest";
import { compileWorkflowDraft, presetDraft } from "./workflow-draft.js";
import { flowDigest } from "./flows.js";
import { dynamicTool } from "./lead-tools.js";

const target = { id: "claude", model: "sonnet", models: ["sonnet", "opus"], name: "Claude" };
const compile = (input: unknown) => compileWorkflowDraft(input, [target]);
const base = presetDraft("bug-fix", target);
const first = base.steps[0]!;
function errors(input: unknown) {
  const result = compile(input);
  if (result.ok) throw Error("Unexpected valid draft");
  return result.errors.map(e => e.path);
}

test("draft errors locate unsafe settings, unreachable work and bad routing together", () => {
  expect(errors({ ...base, steps: [{ ...first, script: "run", repo: "other", secrets: ["A"], crew: { order: true } }] }))
    .toEqual(expect.arrayContaining(["steps[0].repo", "steps[0].secrets", "steps[0].script", "steps[0].crew.order"]));
  expect(errors({ ...base, steps: [{ ...first, goesTo: "accept", agent: "missing", prompt: "API_KEY=secret" },
    { ...base.steps[1], model: "unknown", title: "Hidden\u202e" }] }))
    .toEqual(expect.arrayContaining(["steps[0].agent", "steps[0].prompt", "steps[1].model", "steps[1].title", "steps[1]"]));
  expect(errors({ ...base, steps: [{ ...first, goesTo: "missing" }, { ...first, goesTo: first.id }] }))
    .toEqual(expect.arrayContaining(["steps[0].goesTo", "steps[1].id", "steps[1].goesTo"]));
  expect(errors({ ...base, steps: [{ ...first, crew: { waitMinutes: 3 } }] })).toContain("steps[0].crew.post");
  expect(errors({ ...base, steps: [{ id: "repeat", title: "Again?", kind: "repeat", from: "unknown", until: "Pass" }] })).toContain("steps[0].from");
  expect(dynamicTool().inputSchema).toHaveProperty("properties.draft");
});

test("each preset compiles and approval covers model, crew and all seven positive limits", () => {
  const digest = (draft: unknown) => {
    const result = compile(draft);
    if (!result.ok) throw Error(JSON.stringify(result.errors));
    return [result.digest, flowDigest(result.definition)];
  };
  const original = digest(base);
  for (const key of Object.keys(base.caps) as (keyof typeof base.caps)[]) {
    expect(errors({ ...base, caps: { ...base.caps, [key]: 0 } })).toContain("caps." + key);
    const updated = digest({ ...base, caps: { ...base.caps, [key]: base.caps[key] + 1 } });
    updated.forEach((value, i) => expect(value).not.toBe(original[i]));
  }
  for (const preset of ["new-feature", "refactor"] as const) expect(digest(presetDraft(preset, target))).not.toEqual(original);
  for (const edit of [{ model: "opus" }, { prompt: "Recheck shipping." }, { crew: { post: true } }])
    expect(digest({ ...base, steps: [{ ...first, ...edit }, base.steps[1]] })).not.toEqual(original);
});
