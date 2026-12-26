/**
 * The engine API's one contract (solo-workbench plan A0): the JSON fixtures in test/fixtures/engine-api/ (taken from the
 * console's real answers, paths replaced) parse as their schemas exactly, keys and all, so a Rust client checking the
 * same files checks the same shapes. Every response the contract names has a fixture.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { agentsReadSchema, checkEngineResponse, directChatsListSchema, ENGINE_API_VERSION, ENGINE_RESPONSES, engineContractDigest, type EngineResponseName } from "./engine-api.js";
import { PROVIDER_ID_VALUES } from "./provider.js";

const DIR = new URL("../../test/fixtures/engine-api/", import.meta.url);
/** Each fixture file and the response it is. */
const FIXTURES: Record<string, EngineResponseName> = {
  "live-session-window.json": "liveSessionWindow",
  "live-session-window-sub-missing.json": "liveSessionWindow",
  "live-session-window-thread.json": "liveSessionWindow",
  "live-threads.json": "liveThreads",
  "work-rows.json": "workRows",
  "step-cards-just-code.json": "stepCards",
  "step-cards-plan-first.json": "stepCards",
  "step-cards-sent-back.json": "stepCards",
  "step-cards-plan-stopped.json": "stepCards",
  "approval-card.json": "approvalCard",
  "approval-card-problem.json": "approvalCard",
  "result-diff.json": "resultDiff",
  "result-diff-no-result.json": "resultDiff",
  "result-diff-file.json": "resultDiffFile",
  "result-diff-context.json": "resultDiffContext",
  "task-result.json": "taskResult",
  "link-redemption.json": "linkRedemption",
  "refusal.json": "refusal",
  "hello.json": "hello",
  "whats-new.json": "whatsNew",
  "agents.json": "agents",
  "agents-none-signed-in.json": "agents",
  "models.json": "models",
  "lead-chat.json": "leadChat",
  "work-rows-every-kind.json": "workRows",
  "term-state.json": "termState",
  "term-started.json": "termStarted",
  "term-start-refused.json": "termStarted",
  "automations.json": "automations",
  "automations-every-kind.json": "automations",
  "projects.json": "projects",
  "direct-chats-list.json": "directChatsList",
  "direct-chat-steps.json": "directChatSteps",
  "direct-chat-detail.json": "directChatDetail",
  "direct-chat-started.json": "directChatStarted",
  "direct-chat-start-refused.json": "directChatStarted",
  "direct-chat-mutated.json": "directChatMutated",
  "direct-chat-mutate-refused.json": "directChatMutated",
  "direct-chat-ship-preview.json": "directChatShipPreview",
  "direct-chat-shipped.json": "directChatShipped",
  "direct-chat-ship-refused.json": "directChatShipped",
  "direct-chat-attached.json": "directChatAttached",
  "direct-chat-attach-refused.json": "directChatAttached",
  "roadmap-board.json": "roadmapBoard",
  "roadmap-ranked.json": "roadmapRanked",
  "roadmap-reorder-proposal.json": "roadmapReorderProposal",
  "roadmap-batch.json": "roadmapBatch",
  "roadmap-column-page.json": "roadmapColumnPage",
  "roadmap-item-detail.json": "roadmapItemDetail",
  "roadmap-events.json": "roadmapEvents",
  "roadmap-schema.json": "roadmapSchema",
  "roadmap-mutated.json": "roadmapMutated",
  "roadmap-mutated-refused.json": "roadmapMutated",
  "roadmap-promote-preview.json": "roadmapPromotePreview",
  "roadmap-promoted.json": "roadmapPromoted",
  "roadmap-promoted-refused.json": "roadmapPromoted",
  "roadmap-views.json": "roadmapViews",
  "roadmap-filter-preview.json": "roadmapFilterPreview",
  "roadmap-import.json": "roadmapImport",
  "roadmap-split.json": "roadmapSplit",
  "roadmap-split-refused.json": "roadmapSplit",
  "decide-deck.json": "decideDeck",
  "decide-deck-empty.json": "decideDeck",
  "chat-tray.json": "chatTray",
  "chat-thread.json": "chatThread",
};
// Workflows use hand-written client models for opaque steps and dotted-path patches.
const workflowFixture = "workflow-edit.json";
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(name, DIR), "utf8"));

describe("the engine API's fixtures", () => {
  test("every file is named, and every response has one", () => {
    expect(readdirSync(DIR).filter(one => one.endsWith(".json")).sort()).toEqual([...Object.keys(FIXTURES), workflowFixture].sort());
    expect([...new Set(Object.values(FIXTURES))].sort()).toEqual(Object.keys(ENGINE_RESPONSES).sort());
  });

  test("the workflow editor fixture is the phone reply for the Coding workflow", async () => {
    const { workflowEdit, workflowProject } = await import("../workflow-edit.js");
    const { openStore } = await import("../store.js");
    const { addApprover } = await import("../scope.js");
    const { verifyApproverStanding } = await import("../principal.js");
    const store = openStore(":memory:"), now = new Date("2026-11-11T12:00:00Z"), repo = "/repos/Shop";
    try {
      addApprover(store, "sam", now);
      store.upsertProject(repo, "Shop", now);
      const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo], "personal");
      if (!actor.ok) throw Error(actor.reason);
      expect(fixture(workflowFixture)).toEqual(workflowEdit(store, actor.who, workflowProject(repo), "t-coding", true, { dir: null, sortReady: false }));
    } finally { store.close(); }
  });

  test.each(Object.entries(FIXTURES))("%s parses as %s, nothing dropped", (name, response) => {
    const input = fixture(name);
    const parsed = (ENGINE_RESPONSES[response].schema as z.ZodType).safeParse(input);
    expect(parsed.success, JSON.stringify(parsed.error?.issues.slice(0, 3))).toBe(true);
    // Strip mode would drop a key the schema doesn't name: the fixture and the schema agree on every key.
    expect(parsed.data).toEqual(input);
  });

  test("another version, a missing field or a wrong type is a disagreement (reported, by path, never by value)", () => {
    const steps = fixture("step-cards-just-code.json") as Record<string, unknown>;
    const lines: string[] = [];
    const report = (route: string, issues: readonly { path: string; kind: string }[]) => { lines.push(`${route} ${issues.map(one => `${one.path} ${one.kind}`).join(",")}`); };
    for (const bad of [{ ...steps, version: ENGINE_API_VERSION + 1 }, { ...steps, cards: [{ key: "plan" }] }, { ...steps, liveRun: "1" }]) {
      expect(checkEngineResponse("stepCards", bad, report)).toBe(bad);
    }
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).not.toContain("Fix t-done");
    const updates = fixture("whats-new.json") as Record<string, unknown>;
    for (const field of ["before", "earlier"]) {
      expect(ENGINE_RESPONSES.whatsNew.schema.safeParse({ ...updates, [field]: "2026-12-23" }).success).toBe(false);
    }
    const redemption = fixture("link-redemption.json") as Record<string, unknown>;
    expect(ENGINE_RESPONSES.linkRedemption.schema.safeParse({ ...redemption, key: "short" }).success).toBe(false);
  });
});

test("the Rust and Swift client models were generated from this contract (node scripts/gen-client-models.mjs regenerates them)", () => {
  const digest = engineContractDigest();
  expect(digest).toMatch(/^[0-9a-f]{64}$/);
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  expect(read("tui/crates/toolroll-api/src/contract-digest.txt").trim()).toBe(digest);
  expect(read("tui/crates/toolroll-api/src/models.rs")).toContain(`"${digest}"`);
  expect(read("swift/ToolrollShared/Sources/ToolrollShared/EngineAPIModels.swift")).toContain(`engineContractDigest = "${digest}"`);
});

describe("agent ids cross the contract exactly: every agent Toolroll knows, as its own string", () => {
  const listed = fixture("direct-chats-list.json") as { threads: Record<string, unknown>[]; models: Record<string, unknown>[] };
  const withProvider = (provider: string) => ({ ...listed, threads: listed.threads.map(t => ({ ...t, provider })), models: listed.models.map(m => ({ ...m, provider })) });

  test("the id set is the builders' ids, Pi among them", () => {
    expect(PROVIDER_ID_VALUES).toContain("pi");
  });
  test.each(PROVIDER_ID_VALUES.map(id => [id]))("%s round-trips unchanged", id => {
    const parsed = directChatsListSchema.parse(withProvider(id));
    expect(JSON.parse(JSON.stringify(parsed))).toEqual(withProvider(id));
  });
  test("an id outside the set is refused, never relabelled", () => {
    expect(directChatsListSchema.safeParse(withProvider("other")).success).toBe(false);
    expect(directChatsListSchema.safeParse(withProvider("Claude")).success).toBe(false);
  });
  test("an agents read without the uses (an older console) still parses; with them, they are kept", () => {
    const agents = fixture("agents.json") as { agents: Record<string, unknown>[] };
    expect(agentsReadSchema.parse(agents)).toEqual(agents);
    const use = { supported: true, ready: false, mark: "check it first", reason: "Check OpenCode once before it builds tasks. Pick one of its models.", fix: "toolroll agents check opencode --model <model>" };
    const extended = { ...agents, agents: agents.agents.map(one => ({ ...one, chat: { ...use, supported: false, mark: "not yet" }, build: { ...use, roles: ["build", "repair"] } })) };
    expect(agentsReadSchema.parse(extended)).toEqual(extended);
  });
});
