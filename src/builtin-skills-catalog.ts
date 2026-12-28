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

/** What a skill step hands on follows from what it shows, whatever its file says. */
export const skillOutputs = (primitives: readonly SkillUIPrimitive[]): string[] => primitives.includes("ab-picker") ? ["chosenOption"] : ["brief", "decisions"];

function makeBuiltin(spec: {
  name: string;
  label: string;
  description: string;
  uiPrimitives: SkillUIPrimitive[];
  inputs: string[];
  body: string;
}): BuiltinSkill {
  const skillMd = [
    "---",
    `name: ${spec.name}`,
    `description: ${JSON.stringify(spec.description)}`,
    `ui_primitives: [${spec.uiPrimitives.join(", ")}]`,
    `inputs: [${spec.inputs.join(", ")}]`,
    `outputs: [${skillOutputs(spec.uiPrimitives).join(", ")}]`,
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
      outputs: skillOutputs(spec.uiPrimitives),
    }),
    skillMd,
  };
}

/** Built-in modular workflow skills, version-pinned by content digest. */
export const BUILTIN_SKILLS: readonly BuiltinSkill[] = [
  makeBuiltin({
    name: "grill-me",
    label: "Grill Me",
    description: "Asks what must be decided before work starts, and turns the answers into a brief.",
    uiPrimitives: ["question-card", "live-spec"],
    inputs: ["context", "research"],
    body: `# Grill Me

Find what is still undecided about this work: its scope, its limits, the cases that are easy to miss, and how a person will know it is done.

Ask the question whose answer changes the most first. Give each question two to four concrete choices that fit this project, and suggest the practical one. Leave out anything the card or the research already answers.`,
  }),
  makeBuiltin({
    name: "mock-abc",
    label: "Mock A / B / C",
    description: "Describes three ways to do the work, so a person can choose one.",
    uiPrimitives: ["ab-picker", "live-spec"],
    inputs: ["brief", "research"],
    body: `# Mock A / B / C

Turn the approved brief into three clearly different ways to do the work. Say what a person would see or get with each, what it is good at and what it costs, in terms of this project. Suggest one without hiding what the others do better.`,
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
