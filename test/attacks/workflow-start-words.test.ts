/** Who typed what a preset workflow starts with. Its tasks start under a person's settings only when a person did. */
import { beforeEach, expect, test } from "vitest";
import { withActor } from "../../src/actor.js";
import { advanceFlows, startPresetWorkflow } from "../../src/flow-engine.js";
import { asTokenRequest } from "../../src/remote-run.js";
import type { Store } from "../../src/store.js";
import { asksAPerson } from "../../src/task-source.js";
import { workflowPresetOf } from "../../src/workflow-presets.js";
import { createTestWorld } from "../test-world.js";

const NOW = new Date("2026-10-24T12:00:00.000Z");
const w = createTestWorld({ phases: true, serve: false });
let store: Store, repo: string;
beforeEach(() => { ({ store } = w); repo = w.dir("so-workflow-start-", true); });

const asks = (run: <T>(start: () => T) => T, words: { words?: "own" }) => {
  const made = run(() => startPresetWorkflow(store, { repo, preset: workflowPresetOf("bug-fix")!, title: "Change it all", ...words }, "alex", NOW));
  if (!made.ok) throw new Error(made.message);
  advanceFlows(store, repo, NOW);
  return asksAPerson(store, store.getFlowCard(made.cardId)!.task!);
};

test.each<[string, <T>(start: () => T) => T, { words?: "own" }, boolean]>([
  ["a person who typed it", start => start(), { words: "own" }, false],
  ["nobody is said to have typed it", start => start(), {}, true],
  ["a program with a person's token", asTokenRequest, { words: "own" }, true],
  ["the Lead", start => withActor({ account: "alex", lead: true }, start), { words: "own" }, true],
  ["Grok", start => withActor({ account: "alex", lead: false, grok: true }, start), { words: "own" }, true],
])("attack: a preset workflow's first task, started by %s", (_who, run, words, expected) => {
  expect(asks(run, words)).toBe(expected);
});
