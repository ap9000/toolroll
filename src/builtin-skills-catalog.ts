/**
 * Pure, dependency-free built-in modular workflow skills catalog.
 *
 * Kept separate from `store` / `project-skills` so `workflow-presets.ts` and `flows.ts`
 * can reference built-in skills without circular module initialization.
 */

import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import {
  SKILL_UI_PRIMITIVES,
  skillManifestMetadataSchema,
  type SkillManifestMetadata,
  type SkillUIPrimitive,
} from "./contracts/skill-primitives.js";

export type BuiltinSkill = {
  name: string;
  label: string;
  description: string;
  version: string;
  source: "builtin";
  metadata: SkillManifestMetadata;
  skillMd: string;
};

function makeBuiltin(spec: {
  name: string;
  label: string;
  description: string;
  uiPrimitives: SkillUIPrimitive[];
  inputs: string[];
  outputs: string[];
  body: string;
}): BuiltinSkill {
  const skillMd = [
    "---",
    `name: ${spec.name}`,
    `description: ${JSON.stringify(spec.description)}`,
    `ui_primitives: [${spec.uiPrimitives.join(", ")}]`,
    `inputs: [${spec.inputs.join(", ")}]`,
    `outputs: [${spec.outputs.join(", ")}]`,
    "---",
    "",
    spec.body.trim(),
    "",
  ].join("\n");
  const digest = createHash("sha256").update(skillMd, "utf8").digest("hex").slice(0, 16);
  return {
    name: spec.name,
    label: spec.label,
    description: spec.description,
    version: `builtin:${digest}`,
    source: "builtin",
    metadata: skillManifestMetadataSchema.parse({
      uiPrimitives: spec.uiPrimitives,
      inputs: spec.inputs,
      outputs: spec.outputs,
    }),
    skillMd,
  };
}

/** Built-in modular workflow skills, version-pinned by content digest. */
export const BUILTIN_SKILLS: readonly BuiltinSkill[] = [
  makeBuiltin({
    name: "grill-me",
    label: "Grill Me",
    description: "Interrogate requirements with sharp choices, fill a live Requirements Brief, and lock it before design or build.",
    uiPrimitives: ["question-card", "live-spec"],
    inputs: ["context", "research"],
    outputs: ["brief", "decisions"],
    body: `# Grill Me

Interview the user one focused decision at a time inside the thread until scope, constraints, edge cases, and success criteria are unambiguous.

## How it runs
1. Ask crisp, high-leverage questions with 2–4 concrete tappable choices, mark the pragmatic recommended default, and offer "Decide for me".
2. Update the live Requirements Brief section by section as each answer lands.
3. Never ask for secrets or passwords in prose.
4. When the user taps **Approve & Continue**, lock the Requirements Brief with its digest and hand off \`brief\` and \`decisions\` to the next step.`,
  }),
  makeBuiltin({
    name: "mock-abc",
    label: "Mock A / B / C",
    description: "Present three concrete UX/design options on Toolroll Canvas Pages so the user can compare and lock one for Build.",
    uiPrimitives: ["ab-picker", "live-spec"],
    inputs: ["brief", "research"],
    outputs: ["chosenOption", "canvasPage"],
    body: `# Mock A / B / C

Turn the locked Requirements Brief into three distinct, realistic interface directions (Option A, Option B, Option C) backed by a Toolroll Canvas Page.

## How it runs
1. Highlight concrete tradeoffs, layout hierarchy, and platform ergonomics for Mac and iPhone.
2. Mark one pragmatic recommended direction without hiding the alternatives.
3. When the user picks an option and continues, lock \`chosenOption\` and \`canvasPage\` for Build.`,
  }),
  makeBuiltin({
    name: "review-triage",
    label: "Review",
    description: "Cross-model diff and screenshot findings triage with Accept, Fix, or Dismiss per item.",
    uiPrimitives: ["diff-triage", "screenshot-gallery"],
    inputs: ["brief", "diff"],
    outputs: ["findings", "verdict"],
    body: `# Review

Run an independent cross-model inspection of the diff, tests, and Mac/iPhone captures against the locked Requirements Brief.

## How it runs
1. Surface concrete findings with file, line, severity, and plain-English impact.
2. Let the user Accept, mark Fix (sending back to Build with exact notes), or Dismiss each finding.
3. Hand off \`findings\` and \`verdict\` to Launch or loop back to Build when fixes are requested.`,
  }),
  makeBuiltin({
    name: "launch-gate",
    label: "Launch",
    description: "Final verification gallery and Touch ID / Face ID / passkey approval gate before shipping.",
    uiPrimitives: ["screenshot-gallery", "approval-gate"],
    inputs: ["brief", "findings"],
    outputs: ["approvalDigest"],
    body: `# Launch

Present the final verification checklist, Mac and iPhone captures, and exact ship scope behind an explicit approval gate.

## How it runs
1. Show every check truthfully — never hide a failing or unverified check.
2. Require explicit human approval (Touch ID / Face ID / passkey or password confirmation) bound to the exact digest.
3. Record \`approvalDigest\` once approved and complete the workflow.`,
  }),
];

/** Look up a built-in skill by slug. */
export function builtinSkillOf(name: string): BuiltinSkill | null {
  return BUILTIN_SKILLS.find((skill) => skill.name === name) ?? null;
}

/**
 * Parse optional `ui_primitives`, `inputs`, and `outputs` metadata from a `SKILL.md` document.
 * Unknown primitives or invalid keys are ignored gracefully on read so older skills still load.
 */
export function parseSkillManifestMetadata(skillMd: string): SkillManifestMetadata {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skillMd);
  if (!match) return { uiPrimitives: [], inputs: [], outputs: [] };
  try {
    const doc = parseDocument(match[1]!);
    const raw = doc.toJSON();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { uiPrimitives: [], inputs: [], outputs: [] };
    }
    const obj = raw as Record<string, unknown>;
    const rawPrimitives = Array.isArray(obj["ui_primitives"])
      ? obj["ui_primitives"]
      : Array.isArray(obj["uiPrimitives"])
        ? obj["uiPrimitives"]
        : [];
    const uiPrimitives = rawPrimitives.filter(
      (item): item is SkillUIPrimitive =>
        typeof item === "string" && (SKILL_UI_PRIMITIVES as readonly string[]).includes(item),
    );
    const stringList = (value: unknown) =>
      Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(item))
        : [];
    return skillManifestMetadataSchema.parse({
      uiPrimitives: [...new Set(uiPrimitives)],
      inputs: [...new Set(stringList(obj["inputs"]))],
      outputs: [...new Set(stringList(obj["outputs"]))],
    });
  } catch {
    return { uiPrimitives: [], inputs: [], outputs: [] };
  }
}
