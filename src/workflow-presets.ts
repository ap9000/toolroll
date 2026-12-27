/**
 * Preset customizable workflows per task type, built from the exact same modular
 * FlowDefinition + skill step primitives. Users pick a preset when starting a task
 * and can add, remove, reorder steps, swap skills, or pick a live per-step model.
 */

import { builtinSkillOf } from "./builtin-skills-catalog.js";
import type { FlowColor, FlowDefinition, FlowStage, FlowStageKind, FlowZone } from "./contracts/flow.js";
import type { SkillUIPrimitive } from "./contracts/skill-primitives.js";

export type WorkflowPresetStepSummary = {
  id: string;
  title: string;
  kind: FlowStageKind;
  symbol: string;
  skillName?: string;
  primitives?: readonly SkillUIPrimitive[];
  summary: string;
};

export type WorkflowPreset = {
  id: string;
  templateId: string;
  name: string;
  tagline: string;
  about: string;
  symbol: string;
  steps: readonly WorkflowPresetStepSummary[];
  definition: FlowDefinition;
};

const zone = (x: number, y: number, color: FlowColor, h = 360): FlowZone => ({ x, y, w: 280, h, color });

function presetStage(
  id: string,
  title: string,
  kind: FlowStageKind,
  place: FlowZone,
  extra: Partial<FlowStage> = {},
): FlowStage {
  return {
    id,
    title,
    kind,
    zone: place,
    instructions: null,
    planning: kind === "task" ? "auto" : null,
    approver: null,
    message: null,
    close: kind === "update" ? true : null,
    script: null,
    sort: null,
    next: null,
    onFail: null,
    ...extra,
  } as FlowStage;
}

function skillStage(
  id: string,
  title: string,
  skillName: string,
  place: FlowZone,
  opts: {
    instructions?: string | null;
    inputs?: Record<string, string>;
    next?: string | null;
    onFail?: string | null;
  } = {},
): FlowStage {
  const builtin = builtinSkillOf(skillName);
  return presetStage(id, title, "skill", place, {
    instructions: opts.instructions ?? null,
    skill: {
      name: skillName,
      version: builtin?.version ?? null,
      ...(opts.inputs && Object.keys(opts.inputs).length > 0 ? { inputs: opts.inputs } : {}),
      outputs: [...(builtin?.metadata.outputs ?? ["artifact"])],
      primitives: [...(builtin?.metadata.uiPrimitives ?? ["question-card"])],
    },
    next: opts.next ?? null,
    onFail: opts.onFail ?? null,
  });
}

const newFeatureDefinition: FlowDefinition = {
  version: 1,
  start: "research",
  stages: [
    presetStage("research", "Research", "report", zone(0, 0, "violet"), {
      instructions:
        "Investigate the codebase, existing patterns, constraints, and edge cases for this feature. Write a concise brief with concrete file paths.\n\nRequest: {{card.title}}\n{{card.description}}",
      next: "grill-me",
    }),
    skillStage("grill-me", "Grill Me", "grill-me", zone(320, 0, "amber"), {
      instructions: "Interrogate requirements one decision at a time and build a crisp Requirements Brief.",
      inputs: { research: "{{stage.research}}" },
      next: "mock-abc",
    }),
    skillStage("mock-abc", "Mock A / B / C", "mock-abc", zone(640, 0, "violet"), {
      instructions: "Design three distinct A/B/C UX options on Canvas Pages from the locked Requirements Brief.",
      inputs: { brief: "{{stage.grill-me.brief}}", research: "{{stage.research}}" },
      next: "build",
      onFail: "grill-me",
    }),
    presetStage("build", "Build", "task", zone(960, 0, "blue"), {
      instructions:
        "Implement {{card.title}} following the locked Requirements Brief and chosen UX option.\n\nRequirements Brief:\n{{stage.grill-me.brief}}\n\nChosen Option:\n{{stage.mock-abc.chosenOption}}\n\nReview feedback (if any): {{note}}",
      planning: "auto",
      next: "review",
    }),
    skillStage("review", "Review", "review-triage", zone(960, 400, "amber"), {
      instructions: "Run a cross-model review of the diff and captures against the locked Requirements Brief.",
      inputs: { brief: "{{stage.grill-me.brief}}" },
      next: "launch",
      onFail: "build",
    }),
    skillStage("launch", "Launch", "launch-gate", zone(640, 400, "green"), {
      instructions: "Verify checks and Mac/iPhone captures, then gate ship on explicit approval.",
      inputs: { brief: "{{stage.grill-me.brief}}", findings: "{{stage.review.findings}}" },
      next: "done",
      onFail: "build",
    }),
    presetStage("done", "Done", "done", zone(320, 400, "green", 220)),
  ],
};

const bugFixDefinition: FlowDefinition = {
  version: 1,
  start: "reproduce",
  stages: [
    presetStage("reproduce", "Reproduce & Diagnose", "report", zone(0, 0, "violet"), {
      instructions:
        "Reproduce the bug, isolate root cause with exact file paths, and outline the minimal regression test.\n\nBug: {{card.title}}\n{{card.description}}",
      next: "fix",
    }),
    presetStage("fix", "Fix", "task", zone(320, 0, "blue"), {
      instructions:
        "Fix {{card.title}} with a focused regression test.\n\nDiagnosis:\n{{stage.reproduce}}\n\nReview feedback (if any): {{note}}",
      planning: "skip",
      next: "review",
    }),
    skillStage("review", "Review", "review-triage", zone(640, 0, "amber"), {
      instructions: "Inspect the fix and regression test for edge cases and side effects.",
      next: "launch",
      onFail: "fix",
    }),
    skillStage("launch", "Launch", "launch-gate", zone(960, 0, "green"), {
      instructions: "Verify checks pass and confirm before shipping the fix.",
      inputs: { findings: "{{stage.review.findings}}" },
      next: "done",
      onFail: "fix",
    }),
    presetStage("done", "Done", "done", zone(960, 380, "green", 220)),
  ],
};

const refactorDefinition: FlowDefinition = {
  version: 1,
  start: "grill-me",
  stages: [
    skillStage("grill-me", "Scope & Risks", "grill-me", zone(0, 0, "amber"), {
      instructions: "Lock invariants, boundaries, and acceptable blast radius before touching code.",
      next: "refactor",
    }),
    presetStage("refactor", "Refactor", "task", zone(320, 0, "blue"), {
      instructions:
        "Refactor {{card.title}} while preserving behavior and invariants.\n\nLocked scope:\n{{stage.grill-me.brief}}\n\nReview feedback (if any): {{note}}",
      planning: "required",
      next: "review",
    }),
    skillStage("review", "Review", "review-triage", zone(640, 0, "amber"), {
      instructions: "Verify zero behavior regressions and clean module boundaries.",
      inputs: { brief: "{{stage.grill-me.brief}}" },
      next: "launch",
      onFail: "refactor",
    }),
    skillStage("launch", "Launch", "launch-gate", zone(960, 0, "green"), {
      instructions: "Verify full checks and approve ship.",
      inputs: { brief: "{{stage.grill-me.brief}}", findings: "{{stage.review.findings}}" },
      next: "done",
      onFail: "refactor",
    }),
    presetStage("done", "Done", "done", zone(960, 380, "green", 220)),
  ],
};

/** Built-in customizable task workflow presets. */
export const WORKFLOW_PRESETS: readonly WorkflowPreset[] = [
  {
    id: "new-feature",
    templateId: "t-new-feature",
    name: "New Feature",
    tagline: "Research, interrogate requirements, compare A/B/C mocks, build, review, and launch.",
    about: "Six modular steps from research through Grill Me, Mock A / B / C, Build, Review, and Launch.",
    symbol: "sparkles",
    steps: [
      { id: "research", title: "Research", kind: "report", symbol: "magnifyingglass", summary: "Investigate codebase and constraints" },
      { id: "grill-me", title: "Grill Me", kind: "skill", symbol: "bubble.left.and.text.bubble.right", skillName: "grill-me", primitives: ["question-card", "live-spec"], summary: "Interrogate requirements and lock a brief" },
      { id: "mock-abc", title: "Mock A / B / C", kind: "skill", symbol: "square.grid.3x1.below.line.grid.1x2", skillName: "mock-abc", primitives: ["ab-picker", "live-spec"], summary: "Compare A/B/C UX options on Canvas" },
      { id: "build", title: "Build", kind: "task", symbol: "hammer", summary: "Implement against the locked brief and option" },
      { id: "review", title: "Review", kind: "skill", symbol: "checklist", skillName: "review-triage", primitives: ["diff-triage", "screenshot-gallery"], summary: "Cross-model findings triage" },
      { id: "launch", title: "Launch", kind: "skill", symbol: "checkmark.seal", skillName: "launch-gate", primitives: ["screenshot-gallery", "approval-gate"], summary: "Verification and approval gate" },
    ],
    definition: newFeatureDefinition,
  },
  {
    id: "bug-fix",
    templateId: "t-bug-fix",
    name: "Bug Fix",
    tagline: "Reproduce root cause, apply a targeted fix, triage review findings, and ship.",
    about: "Four modular steps: Reproduce & Diagnose, Fix, Review, and Launch.",
    symbol: "ladybug",
    steps: [
      { id: "reproduce", title: "Reproduce & Diagnose", kind: "report", symbol: "magnifyingglass", summary: "Isolate root cause and regression test" },
      { id: "fix", title: "Fix", kind: "task", symbol: "hammer", summary: "Apply minimal fix and regression test" },
      { id: "review", title: "Review", kind: "skill", symbol: "checklist", skillName: "review-triage", primitives: ["diff-triage", "screenshot-gallery"], summary: "Check edge cases and side effects" },
      { id: "launch", title: "Launch", kind: "skill", symbol: "checkmark.seal", skillName: "launch-gate", primitives: ["screenshot-gallery", "approval-gate"], summary: "Verify checks and approve ship" },
    ],
    definition: bugFixDefinition,
  },
  {
    id: "refactor",
    templateId: "t-refactor",
    name: "Refactor",
    tagline: "Lock invariants first with Grill Me, refactor cleanly, verify parity, and ship.",
    about: "Four modular steps: Scope & Risks (Grill Me), Refactor, Review, and Launch.",
    symbol: "arrow.triangle.2.circlepath",
    steps: [
      { id: "grill-me", title: "Scope & Risks", kind: "skill", symbol: "bubble.left.and.text.bubble.right", skillName: "grill-me", primitives: ["question-card", "live-spec"], summary: "Lock invariants and blast radius" },
      { id: "refactor", title: "Refactor", kind: "task", symbol: "hammer", summary: "Restructure code cleanly" },
      { id: "review", title: "Review", kind: "skill", symbol: "checklist", skillName: "review-triage", primitives: ["diff-triage", "screenshot-gallery"], summary: "Verify zero behavior regressions" },
      { id: "launch", title: "Launch", kind: "skill", symbol: "checkmark.seal", skillName: "launch-gate", primitives: ["screenshot-gallery", "approval-gate"], summary: "Verification and approval gate" },
    ],
    definition: refactorDefinition,
  },
];

export function workflowPresetOf(id: string): WorkflowPreset | null {
  return WORKFLOW_PRESETS.find((preset) => preset.id === id || preset.templateId === id) ?? null;
}

export function workflowPresetSummaries() {
  return WORKFLOW_PRESETS.map(({ id, templateId, name, tagline, about, symbol, steps }) => ({
    id,
    templateId,
    name,
    tagline,
    about,
    symbol,
    steps,
  }));
}
