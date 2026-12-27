/**
 * Unified workflow skill lookup merging project skills, global library skills,
 * and version-pinned built-in modular skills.
 */

import {
  BUILTIN_SKILLS,
  builtinSkillOf,
  parseSkillManifestMetadata,
  type BuiltinSkill,
} from "./builtin-skills-catalog.js";
import type { SavedSkill } from "./contracts/project-skills.js";
import type { SkillUIPrimitive } from "./contracts/skill-primitives.js";
import { effectiveSkillsForRepo } from "./project-skills.js";
import type { Store } from "./store.js";

export { BUILTIN_SKILLS, builtinSkillOf, parseSkillManifestMetadata, type BuiltinSkill };

export type AvailableWorkflowSkill = {
  name: string;
  label: string;
  description: string;
  version: string;
  source: "project" | "library" | "builtin";
  uiPrimitives: readonly SkillUIPrimitive[];
  inputs: readonly string[];
  outputs: readonly string[];
};

function titleFromSlug(slug: string): string {
  return slug
    .split("-")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

function skillEntryFromSaved(saved: SavedSkill, source: "project" | "library"): AvailableWorkflowSkill {
  const main = saved.files.find((f) => f.path === "SKILL.md");
  const body = main ? Buffer.from(main.base64, "base64").toString("utf8") : "";
  const parsed = parseSkillManifestMetadata(body);
  const builtin = builtinSkillOf(saved.name);
  return {
    name: saved.name,
    label: builtin?.label ?? titleFromSlug(saved.name),
    description: saved.description,
    version: saved.sha,
    source,
    uiPrimitives: parsed.uiPrimitives.length > 0 ? parsed.uiPrimitives : (builtin?.metadata.uiPrimitives ?? ["question-card"]),
    inputs: parsed.inputs.length > 0 ? parsed.inputs : (builtin?.metadata.inputs ?? []),
    outputs: parsed.outputs.length > 0 ? parsed.outputs : (builtin?.metadata.outputs ?? ["artifact"]),
  };
}

/**
 * List every skill available to a workflow step in `repo`:
 * enabled project/library skills override built-in skills of the same name;
 * built-in modular skills (`grill-me`, `mock-abc`, `review-triage`, `launch-gate`) are always available.
 */
export function listAvailableSkills(store: Store, repo: string): AvailableWorkflowSkill[] {
  const byName = new Map<string, AvailableWorkflowSkill>();
  for (const builtin of BUILTIN_SKILLS) {
    byName.set(builtin.name, {
      name: builtin.name,
      label: builtin.label,
      description: builtin.description,
      version: builtin.version,
      source: "builtin",
      uiPrimitives: builtin.metadata.uiPrimitives,
      inputs: builtin.metadata.inputs,
      outputs: builtin.metadata.outputs,
    });
  }
  try {
    const installed = effectiveSkillsForRepo(store, repo);
    for (const saved of installed.packages) {
      const source: "project" | "library" = saved.source.startsWith("library:") ? "library" : "project";
      byName.set(saved.name, skillEntryFromSaved(saved, source));
    }
  } catch {
    // Store may not have project skills configured yet; built-in skills remain available.
  }
  return [...byName.values()];
}
