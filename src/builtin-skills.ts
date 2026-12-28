/**
 * Unified workflow skill lookup merging project skills, global library skills,
 * and version-pinned built-in modular skills.
 */

import {
  BUILTIN_SKILLS,
  builtinSkillOf,
  parseSkillManifestMetadata,
  skillOutputs,
} from "./builtin-skills-catalog.js";
import type { SavedSkill } from "./contracts/project-skills.js";
import type { SkillUIPrimitive } from "./contracts/skill-primitives.js";
import { effectiveSkillsForRepo } from "./project-skills.js";
import type { Store } from "./store.js";

export type AvailableWorkflowSkill = {
  name: string;
  label: string;
  description: string;
  version: string;
  source: "project" | "library" | "builtin";
  uiPrimitives: readonly SkillUIPrimitive[];
  inputs: readonly string[];
  outputs: readonly string[];
  /** The skill's own text, for Claude to follow when it writes the step. */
  skillMd: string;
};

function titleFromSlug(slug: string): string {
  return slug
    .split("-")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

/** A saved skill that can run as a step: its file says which of a step's cards it shows. Any other skill can't. */
function skillEntryFromSaved(saved: SavedSkill, source: "project" | "library"): AvailableWorkflowSkill | null {
  const main = saved.files.find((f) => f.path === "SKILL.md");
  const skillMd = main ? Buffer.from(main.base64, "base64").toString("utf8") : "";
  const parsed = parseSkillManifestMetadata(skillMd);
  if (parsed.uiPrimitives.length === 0) return null;
  return {
    name: saved.name,
    label: builtinSkillOf(saved.name)?.label ?? titleFromSlug(saved.name),
    description: saved.description,
    version: saved.sha,
    source,
    uiPrimitives: parsed.uiPrimitives,
    inputs: parsed.inputs,
    outputs: skillOutputs(parsed.uiPrimitives),
    skillMd,
  };
}

const builtinSkills = (): AvailableWorkflowSkill[] => BUILTIN_SKILLS.map(({ name, label, description, version, metadata, skillMd }) =>
  ({ name, label, description, version, source: "builtin", uiPrimitives: metadata.uiPrimitives, inputs: metadata.inputs, outputs: metadata.outputs, skillMd }));

/** The skill a step saved: a built-in one stays built in, also where a project has its own skill of that name. */
export function workflowSkill(store: Store, repo: string, name: string, version: string | null): AvailableWorkflowSkill | null {
  const from = version?.startsWith("builtin:") === true ? builtinSkills() : listAvailableSkills(store, repo);
  return from.find(one => one.name === name) ?? null;
}

/** The skills a step can run in `repo`: the built-in ones, and a project's or the library's own, which win over a built-in of the same name. */
export function listAvailableSkills(store: Store, repo: string): AvailableWorkflowSkill[] {
  const byName = new Map(builtinSkills().map(one => [one.name, one]));
  try {
    const installed = effectiveSkillsForRepo(store, repo);
    for (const saved of installed.packages) {
      const source: "project" | "library" = saved.source.startsWith("library:") ? "library" : "project";
      const entry = skillEntryFromSaved(saved, source);
      if (entry !== null) byName.set(saved.name, entry);
    }
  } catch {
    // Store may not have project skills configured yet; built-in skills remain available.
  }
  return [...byName.values()];
}
