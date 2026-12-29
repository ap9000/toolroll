/**
 * Ready-made workflows a person can start a request on. Each is an ordinary workflow: its result waits at an ordinary
 * approval step, and its steps can be changed like any other's.
 */

import { reachableWithout } from "./flow-reach.js";
import { builtinSkillOf } from "./builtin-skills-catalog.js";
import { KIND_COLORS, type FlowColor, type FlowDefinition, type FlowStage, type FlowStageKind, type FlowZone } from "./contracts/flow.js";
import type { SkillUIPrimitive } from "./contracts/skill-primitives.js";

type WorkflowPresetStepSummary = {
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
    skillStage("grill-me", "Grill Me", "grill-me", zone(320, 0, "violet"), {
      instructions: "Ask what must be decided before this is built.",
      inputs: { research: "{{stage.research}}" },
      next: "mock-abc",
    }),
    skillStage("mock-abc", "Mock A / B / C", "mock-abc", zone(640, 0, "violet"), {
      instructions: "Describe three distinct ways to do this from the approved brief.",
      inputs: { brief: "{{stage.grill-me.brief}}", research: "{{stage.research}}" },
      next: "build",
    }),
    presetStage("build", "Build", "task", zone(960, 0, "blue"), {
      instructions:
        "Implement {{card.title}} following the approved brief and the option a person chose.\n\nBrief:\n{{stage.grill-me.brief}}\n\nChosen option:\n{{stage.mock-abc.chosenOption}}\n\nReview feedback (if any): {{note}}",
      planning: "auto",
      next: "review",
    }),
    presetStage("review", "Review", "approval", zone(960, 400, KIND_COLORS.approval), {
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
    presetStage("review", "Review", "approval", zone(640, 0, KIND_COLORS.approval), {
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
    skillStage("grill-me", "Scope & Risks", "grill-me", zone(0, 0, "violet"), {
      instructions: "Ask what must stay the same, what may change, and how far the change may reach.",
      next: "refactor",
    }),
    presetStage("refactor", "Refactor", "task", zone(320, 0, "blue"), {
      instructions:
        "Refactor {{card.title}} while preserving behavior and invariants.\n\nApproved scope:\n{{stage.grill-me.brief}}\n\nReview feedback (if any): {{note}}",
      planning: "required",
      next: "review",
    }),
    presetStage("review", "Review", "approval", zone(640, 0, KIND_COLORS.approval), {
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
    tagline: "Research it, answer a few questions, choose an option, build it, and review the result.",
    about: "Claude researches the request, asks what it needs to know and offers options. An agent builds what you chose, and you review the result.",
    symbol: "sparkles",
    steps: [
      { id: "research", title: "Research", kind: "report", symbol: "magnifyingglass", summary: "Investigate codebase and constraints" },
      { id: "grill-me", title: "Grill Me", kind: "skill", symbol: "bubble.left.and.text.bubble.right", skillName: "grill-me", primitives: ["question-card", "live-spec"], summary: "Answer questions and approve the brief" },
      { id: "mock-abc", title: "Mock A / B / C", kind: "skill", symbol: "square.grid.3x1.below.line.grid.1x2", skillName: "mock-abc", primitives: ["ab-picker", "live-spec"], summary: "Choose one of three options" },
      { id: "build", title: "Build", kind: "task", symbol: "hammer", summary: "Build what you chose" },
      { id: "review", title: "Review", kind: "approval", symbol: "checkmark.seal", summary: "Read the result, then approve it or send it back" },
    ],
    definition: newFeatureDefinition,
  },
  {
    id: "bug-fix",
    templateId: "t-bug-fix",
    name: "Bug Fix",
    tagline: "Find the cause, fix it, and review the result.",
    about: "An agent finds the cause, fixes it with a test, and you review the result.",
    symbol: "ladybug",
    steps: [
      { id: "reproduce", title: "Reproduce & Diagnose", kind: "report", symbol: "magnifyingglass", summary: "Isolate root cause and regression test" },
      { id: "fix", title: "Fix", kind: "task", symbol: "hammer", summary: "Apply minimal fix and regression test" },
      { id: "review", title: "Review", kind: "approval", symbol: "checkmark.seal", summary: "Read the result, then approve it or send it back" },
    ],
    definition: bugFixDefinition,
  },
  {
    id: "refactor",
    templateId: "t-refactor",
    name: "Refactor",
    tagline: "Agree what must not change, refactor, and review the result.",
    about: "Claude asks what must stay the same, an agent refactors, and you review the result.",
    symbol: "arrow.triangle.2.circlepath",
    steps: [
      { id: "grill-me", title: "Scope & Risks", kind: "skill", symbol: "bubble.left.and.text.bubble.right", skillName: "grill-me", primitives: ["question-card", "live-spec"], summary: "Agree what must not change" },
      { id: "refactor", title: "Refactor", kind: "task", symbol: "hammer", summary: "Restructure code cleanly" },
      { id: "review", title: "Review", kind: "approval", symbol: "checkmark.seal", summary: "Read the result, then approve it or send it back" },
    ],
    definition: refactorDefinition,
  },
];

export function workflowPresetOf(id: string): WorkflowPreset | null {
  return WORKFLOW_PRESETS.find((preset) => preset.id === id || preset.templateId === id) ?? null;
}

export function approvalWarning({ stages, start }: FlowDefinition) {
  const human = (stage: FlowStage) => stage.kind === "approval" && !stage.subagent && !stage.limit?.to;
  const reached = reachableWithout(stages, start, () => false);
  if (!stages.some(stage => reached.has(stage.id) && human(stage))) return "No approval step";
  const before = reachableWithout(stages, start, human);
  const actions = ["check", "pull-request", "update", "notify", "request", "email", "tool", "send"];
  if (stages.some(stage => before.has(stage.id) && (stage.kind === "done" || stage.options?.some(option => option.to === "end"))))
    return "Some paths skip approval";
  if (stages.some(stage => before.has(stage.id) && actions.includes(stage.kind))) return "Some actions run before approval";
  return null;
}

/** The presets as offered in a project: `workflow` is the saved one a start would use (by its name), with its own steps. */
export function workflowPresetSummaries(saved: readonly { id: number; name: string; definition: FlowDefinition | null }[] = []) {
  return WORKFLOW_PRESETS.map(({ id, templateId, name, tagline, about, symbol, steps }) => {
    const own = saved.find(one => one.name === name);
    // A saved workflow of that name runs as it was changed, so only its own steps are described.
    const warning = own?.definition && approvalWarning(own.definition);
    const words = warning ? { tagline: warning, about: warning === "No approval step"
      ? "Runs your saved workflow of this name. It has no approval step." : warning + "." } : { tagline, about };
    return {
      id, templateId, name, ...words, symbol, workflow: own === undefined ? null : String(own.id),
      steps: own === undefined || own.definition === null ? steps : own.definition.stages.filter(one => one.kind !== "done")
        .map(stage => ({ ...(steps.find(one => one.id === stage.id && one.kind === stage.kind) ?? { symbol: "circle", summary: "" }), id: stage.id, title: stage.title, kind: stage.kind })),
    };
  });
}
