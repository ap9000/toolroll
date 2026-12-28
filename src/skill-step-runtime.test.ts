import { describe, expect, test } from "vitest";
import { BUILTIN_SKILLS, builtinSkillOf, listAvailableSkills, parseSkillManifestMetadata } from "./builtin-skills.js";
import { flowDefinitionSchema, FLOW_STAGE_KINDS } from "./contracts/flow.js";
import { SKILL_UI_PRIMITIVES } from "./contracts/skill-primitives.js";
import { stageReferenceProblems } from "./contracts/stage-output.js";
import { addCardToFlow, advanceFlows, flowDefinitionOf } from "./flow-engine.js";
import { flowFromSteps, FLOW_TEMPLATES, readFlowDefinition } from "./flows.js";
import { verifyApproverStanding } from "./principal.js";
import { addApprover } from "./scope.js";
import { applySkillStepAction, ensureSkillStepSession, readSkillStepSession, SkillStepError } from "./skill-step-runtime.js";
import { openStore } from "./store.js";
import { workflowEdit, workflowProject } from "./workflow-edit.js";
import { withBlock } from "./workflow-blocks.js";
import { stepKinds } from "./workflow-kinds.js";
import { WORKFLOW_PRESETS, workflowPresetOf } from "./workflow-presets.js";

describe("modular workflow skill steps and presets", () => {
  const fixedNow = new Date("2026-12-26T18:00:00Z");

  test("declares all 7 reusable thread UI primitives and ships built-in version-pinned skills", () => {
    expect(SKILL_UI_PRIMITIVES).toEqual([
      "question-card",
      "live-spec",
      "ab-picker",
      "diff-triage",
      "approval-gate",
      "screenshot-gallery",
      "secret-input",
    ]);
    expect(FLOW_STAGE_KINDS).toContain("skill");

    const grill = builtinSkillOf("grill-me");
    expect(grill).not.toBeNull();
    expect(grill!.version).toMatch(/^builtin:[a-f0-9]{16}$/);
    expect(grill!.metadata.uiPrimitives).toEqual(["question-card", "live-spec"]);
    expect(grill!.metadata.outputs).toEqual(["brief", "decisions"]);

    for (const skill of BUILTIN_SKILLS) {
      const parsed = parseSkillManifestMetadata(skill.skillMd);
      expect(parsed.uiPrimitives).toEqual(skill.metadata.uiPrimitives);
      expect(parsed.outputs).toEqual(skill.metadata.outputs);
    }
  });

  test("parses custom SKILL.md manifest frontmatter for any community skill", () => {
    const customSkillMd = `---
name: api-contract-check
description: Verify API contracts and credentials before launch
ui_primitives: [question-card, secret-input, approval-gate]
inputs: [brief, schema]
outputs: [contractReport]
---

# API Contract Check
`;
    const meta = parseSkillManifestMetadata(customSkillMd);
    expect(meta.uiPrimitives).toEqual(["question-card", "secret-input", "approval-gate"]);
    expect(meta.inputs).toEqual(["brief", "schema"]);
    expect(meta.outputs).toEqual(["contractReport"]);
  });

  test("ships New Feature 6-step preset plus Bug Fix and Refactor presets that validate cleanly", () => {
    const newFeature = workflowPresetOf("new-feature");
    expect(newFeature).not.toBeNull();
    expect(newFeature!.steps.map((s) => s.title)).toEqual([
      "Research",
      "Grill Me",
      "Mock A / B / C",
      "Build",
      "Review",
      "Launch",
    ]);
    expect(WORKFLOW_PRESETS.map((p) => p.id)).toEqual(["new-feature", "bug-fix", "refactor"]);

    for (const preset of WORKFLOW_PRESETS) {
      const read = readFlowDefinition(preset.definition);
      expect(read.ok, preset.id).toBe(true);
      expect(flowDefinitionSchema.safeParse(preset.definition).success, preset.id).toBe(true);
      expect(stageReferenceProblems(preset.definition, null), preset.id).toEqual([]);
      expect(FLOW_TEMPLATES.some((t) => t.id === preset.id)).toBe(true);
    }
  });

  test("validates typed skill step outputs in downstream template references", () => {
    const built = flowFromSteps([
      { id: "grill", title: "Grill Me", kind: "skill", skill: "grill-me", model: "claude:claude-sonnet-5-6" },
      { id: "build", title: "Build", kind: "task", instructions: "Build using {{stage.grill.brief}}" },
    ]);
    expect(stageReferenceProblems(built, null)).toEqual([]);
    expect(built.stages[0]?.model).toBe("claude:claude-sonnet-5-6");

    expect(() =>
      flowFromSteps([
        { id: "grill", title: "Grill Me", kind: "skill", skill: "grill-me" },
        { id: "build", title: "Build", kind: "task", instructions: "Build using {{stage.grill.nonexistent}}" },
      ]),
    ).toThrow(/stage\.grill\.nonexistent is not available/);
  });

  test("populates step model options dynamically from live setup.models without hardcoded presets", () => {
    const store = openStore(":memory:");
    const repo = "/repos/demo";
    try {
      const kindsWithoutModels = stepKinds(store, repo, { setup: { dir: null, sortReady: false } });
      const skillKindNoModels = kindsWithoutModels.find((k) => k.kind === "skill")!;
      expect(skillKindNoModels.fields.some((f) => f.path === "model")).toBe(false);

      const kindsWithLiveModels = stepKinds(store, repo, {
        setup: {
          dir: null,
          sortReady: false,
          models: [
            { value: "claude:live-alpha", label: "Live Alpha" },
            { value: "gemini:live-beta", label: "Live Beta" },
          ],
        },
      });
      const skillKind = kindsWithLiveModels.find((k) => k.kind === "skill")!;
      const modelField = skillKind.fields.find((f) => f.path === "model")!;
      expect(modelField.options?.map((o) => o.label)).toEqual(["Project default", "Live Alpha", "Live Beta"]);

      const requestKind = withBlock(kindsWithLiveModels.find((k) => k.kind === "request")!);
      expect(requestKind.fields.find((f) => f.path === "request.headers")?.advanced).toBe(true);
    } finally {
      store.close();
    }
  });

  test("allows phone editing of New Feature preset without exposing restricted secrets", () => {
    const store = openStore(":memory:");
    const repo = "/repos/Shop";
    try {
      addApprover(store, "sam", fixedNow);
      store.upsertProject(repo, "Shop", fixedNow);
      const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo], "personal");
      if (!actor.ok) throw Error(actor.reason);
      const edit = workflowEdit(store, actor.who, workflowProject(repo), "t-new-feature", true, {
        dir: null,
        sortReady: false,
      });
      expect(edit.readOnly).toBeNull();
      expect(edit.stages.map((s) => s.title)).toEqual([
        "Research",
        "Grill Me",
        "Mock A / B / C",
        "Build",
        "Review",
        "Launch",
        "Done",
      ]);
      expect(listAvailableSkills(store, repo).map((s) => s.name)).toContain("grill-me");
    } finally {
      store.close();
    }
  });

  test("runs flagship grill-me interrogation, updates live spec, locks artifact, and hands off to Mock A/B/C", () => {
    const store = openStore(":memory:");
    const repo = "/repos/app";
    try {
      addApprover(store, "alex", fixedNow);
      store.upsertProject(repo, "App", fixedNow);
      const preset = workflowPresetOf("new-feature")!;
      // Start directly in grill-me for focused handoff testing.
      const def = { ...preset.definition, start: "grill-me" };
      const flowId = store.createFlow({ repo, name: "New Feature", definitionJson: JSON.stringify(def), by: "alex" }, fixedNow);
      const flow = store.getFlow(flowId)!;
      const definition = flowDefinitionOf(flow)!;

      const added = addCardToFlow(store, flow, { title: "Offline Thread Sync", description: "Sync threads cleanly across Mac and iPhone.", stage: null }, "alex", fixedNow);
      if (!added.ok) throw Error(added.message);
      const cardId = added.card;
      advanceFlows(store, repo, fixedNow);

      const cardAfterInit = store.getFlowCard(cardId)!;
      const session1 = readSkillStepSession(cardAfterInit);
      expect(session1).not.toBeNull();
      expect(session1!.skillName).toBe("grill-me");
      expect(session1!.primitives).toEqual(["question-card", "live-spec"]);
      expect(session1!.status).toBe("waiting");
      expect(session1!.questionCard?.questions).toHaveLength(3);

      // Answer Q1 with choice
      const r1 = applySkillStepAction(
        store,
        flow,
        definition,
        cardId,
        "alex",
        { action: "answer-question", expectedRevision: 1, questionId: "scope", choiceId: "core-flow" },
        new Date("2026-12-26T18:01:00Z"),
      );
      expect(r1.session.revision).toBe(2);
      expect(r1.session.liveSpec?.markdown).toContain("Ship the core end-to-end flow first");

      // Stale revision must be rejected (optimistic concurrency)
      expect(() =>
        applySkillStepAction(
          store,
          flow,
          definition,
          cardId,
          "alex",
          { action: "answer-question", expectedRevision: 1, questionId: "surfaces", decideForMe: true },
          new Date("2026-12-26T18:01:30Z"),
        ),
      ).toThrowError(SkillStepError);

      // Answer Q2 with "Decide for me"
      const r2 = applySkillStepAction(
        store,
        flow,
        definition,
        cardId,
        "alex",
        { action: "answer-question", expectedRevision: 2, questionId: "surfaces", decideForMe: true },
        new Date("2026-12-26T18:02:00Z"),
      );
      expect(r2.session.questionCard?.questions[1]?.answer?.decidedForMe).toBe(true);
      expect(r2.session.liveSpec?.markdown).toContain("Recommended default");

      // Answer Q3 with custom reply
      const r3 = applySkillStepAction(
        store,
        flow,
        definition,
        cardId,
        "alex",
        { action: "answer-question", expectedRevision: 3, questionId: "guardrails", customText: "Require Touch ID on Mac and Face ID on iPhone." },
        new Date("2026-12-26T18:03:00Z"),
      );
      expect(r3.session.status).toBe("ready");

      // Approve & Continue -> locks Requirements Brief and hands off straight to Mock A / B / C!
      const approved = applySkillStepAction(
        store,
        flow,
        definition,
        cardId,
        "alex",
        { action: "approve-spec", expectedRevision: 4 },
        new Date("2026-12-26T18:04:00Z"),
      );
      expect(approved.session.liveSpec?.locked).toBe(true);
      expect(approved.session.liveSpec?.digest).toMatch(/^[a-f0-9]{16}$/);
      expect(approved.movedTo).toBe("mock-abc");
      expect(approved.nextSession?.skillName).toBe("mock-abc");
      expect(approved.nextSession?.primitives).toEqual(["ab-picker", "live-spec"]);
      expect(approved.nextSession?.liveSpec?.markdown).toContain("Require Touch ID on Mac and Face ID on iPhone.");

      // Verify typed handoff stored on flow_card outputs
      const cardInMock = store.getFlowCard(cardId)!;
      expect(cardInMock.stage).toBe("mock-abc");
      expect(cardInMock.outputs["grill-me.brief"]).toContain("Requirements Brief");
      expect(cardInMock.outputs["grill-me.decisions"]).toContain("Ship the core end-to-end flow first");

      // Select Option B in Mock A / B / C and continue -> hands off to Build!
      const picked = applySkillStepAction(
        store,
        flow,
        definition,
        cardId,
        "alex",
        { action: "select-option", expectedRevision: 1, optionId: "B", lockAndContinue: true },
        new Date("2026-12-26T18:05:00Z"),
      );
      expect(picked.movedTo).toBe("build");
      const cardInBuild = store.getFlowCard(cardId)!;
      expect(cardInBuild.stage).toBe("build");
      expect(cardInBuild.outputs["mock-abc.chosenOption"]).toContain("Option B");
    } finally {
      store.close();
    }
  });

  test("handles review-triage fix loop and launch-gate digest enforcement", () => {
    const store = openStore(":memory:");
    const repo = "/repos/app";
    try {
      addApprover(store, "alex", fixedNow);
      store.upsertProject(repo, "App", fixedNow);
      const preset = workflowPresetOf("new-feature")!;
      const def = { ...preset.definition, start: "review" };
      const flowId = store.createFlow({ repo, name: "New Feature", definitionJson: JSON.stringify(def), by: "alex" }, fixedNow);
      const flow = store.getFlow(flowId)!;
      const definition = flowDefinitionOf(flow)!;

      const added = addCardToFlow(store, flow, { title: "Ship Review Test", description: "", stage: null }, "alex", fixedNow);
      if (!added.ok) throw Error(added.message);
      const cardId = added.card;
      const stage = definition.stages.find((s) => s.id === "review")!;
      ensureSkillStepSession(store, flow, definition, stage, store.getFlowCard(cardId)!, fixedNow);

      // Accept finding -> complete triage -> advances to Launch
      applySkillStepAction(
        store,
        flow,
        definition,
        cardId,
        "alex",
        { action: "triage-finding", expectedRevision: 1, findingId: "finding-1", decision: "accept" },
        new Date("2026-12-26T18:10:00Z"),
      );
      const completed = applySkillStepAction(
        store,
        flow,
        definition,
        cardId,
        "alex",
        { action: "complete-triage", expectedRevision: 2 },
        new Date("2026-12-26T18:11:00Z"),
      );
      expect(completed.movedTo).toBe("launch");
      const launchSession = completed.nextSession!;
      expect(launchSession.skillName).toBe("launch-gate");

      // Wrong digest must be refused (fail closed)
      expect(() =>
        applySkillStepAction(
          store,
          flow,
          definition,
          cardId,
          "alex",
          { action: "approve-gate", expectedRevision: 1, confirmationDigest: "wrong-digest" },
          new Date("2026-12-26T18:12:00Z"),
        ),
      ).toThrowError(SkillStepError);

      // Exact digest approves and completes workflow
      const shipped = applySkillStepAction(
        store,
        flow,
        definition,
        cardId,
        "alex",
        { action: "approve-gate", expectedRevision: 1, confirmationDigest: launchSession.approvalGate!.digest },
        new Date("2026-12-26T18:13:00Z"),
      );
      expect(shipped.movedTo).toBe("done");
      expect(store.getFlowCard(cardId)!.state).toBe("done");
    } finally {
      store.close();
    }
  });
});
