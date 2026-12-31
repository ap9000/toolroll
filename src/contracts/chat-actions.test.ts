import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertContract, type SampleVerdict } from "../../test/contract-test.js";
import type { ContractResult } from "./contract.js";
import { CHAT_ACTION_FIELDS, CHAT_ACTION_OPERATIONS, chatActionRequestSchemas, readChatActionRequest, readSharedAction, sharedActionSchema, type ChatActionOperation } from "./chat-actions.js";
import { CHAT_ACTIONS } from "../chat-actions.js";

type Sample = { name: string; payload: Record<string, unknown>; reads?: Record<string, unknown> };
const saved = ["shared-actions.json", "shared-actions-null-optionals.json"].flatMap(file =>
  (JSON.parse(readFileSync(new URL(`../../test/fixtures/chat/${file}`, import.meta.url), "utf8")) as { samples: Sample[] }).samples);

const verdict = <T>(read: ContractResult<T>): SampleVerdict => (read.ok ? { ok: true } : { ok: false, lines: read.issues.map(issue => issue.line) });
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** One request each action takes, as the lead (or a saved proposal) gives it. */
const REQUESTS: Record<ChatActionOperation, Record<string, unknown>> = {
  plugin_install: { repo: "/work/app", url: "https://github.com/acme/skills" },
  skill_import: { repo: "/work/app", content: "---\nname: notes\n---\nWrite notes." },
  skill_enable: { repo: "/work/app", version: "a".repeat(20) },
  skill_disable: { repo: "/work/app", version: "a".repeat(20) },
  skill_restore: { repo: "/work/app", restore: 2 },
  skill_test: { repo: "/work/app", version: "a".repeat(20), sample: "Write release notes", nonce: "00000000-0000-4000-8000-000000000000" },
  knowledge_instructions: { repo: "/work/app" },
  knowledge_save: { repo: "/work/app", title: "Notes", content: "Short.", id: "r1" },
  knowledge_remove: { repo: "/work/app", id: "r1" },
  knowledge_restore: { repo: "/work/app", restore: 1 },
  tool_add: { repo: "/work/app", name: "shop", command: "node", args: ["server.js"], secrets: [], about: "Orders." },
  tool_remove: { repo: "/work/app", name: "shop" },
  flow_create: { repo: "/work/app", name: "Fixes", definition: { steps: [{ kind: "task", title: "Build" }] } },
  flow_starter: { repo: "/work/app", starter: "ci-fix" },
  crew_enable: { sweep:1, reason:"The agents share checkout code.", signals:["shared-files"] },
  sweep_file: { repo: "/work/app", title: "Bug sweep", brief: "Reproduce first.", items: [{ title: "a", item: "one" }, { title: "b", item: "two" }], acceptance: [{ id: "c1", statement: "s", evidence: ["check"] }], maxParallel: 2 },
  sweep_cancel_rest: { sweep: 1 },
  flow_edit: { flow: 3, name: "Fixes" },
  flow_card_add: { flow: 3, title: "Footer year", description: null },
  flow_card_move: { card: 12, zone: "review" },
  flow_card_approve: { card: 12 },
  flow_card_send_back: { card: 12, note: "Shorter, please." },
  flow_card_choose: { card: 12, choice: 1 },
  flow_card_cancel: { card: 12 },
  flow_card_comment: { card: 12, note: "@sam can you look?" },
  flow_card_assign: { card: 12, owner: "sam" },
  flow_card_watch: { card: 12, watching: false },
  flow_script_save: { repo: "/work/app", script: { name: "check", about: "Checks.", body: "true", language: "shell", timeoutMinutes: 5 } },
  flow_trigger_add: { flow: 3, trigger: { kind: "schedule", schedule: "daily 09:00", title: "Morning" } },
  flow_trigger_pause: { trigger: 5 },
  flow_trigger_resume: { trigger: 5 },
  flow_trigger_remove: { trigger: 5 },
  flow_browser: { flow: 3 },
  flow_browser_off: { flow: 3 },
  flow_archive: { flow: 3 },
  finding_send: { task: "t-1", summary: "The total rounds down.", file: "src/total.ts", line: 12 },
  finding_resend: { finding: 4 },
  flow_unattended: { flow: 3, days: 7 },
  task_reopen: { task: "t-1" },
  revision_accept: { task: "t-1" },
  revision_reject: { task: "t-1", revision: 2 },
  flow_unattended_off: { flow: 3 },
  mode_revoke: { repo: "/work/app" },
  provider_resume: { provider: "claude" },
  worker_note: { runner: "worker-1", note: "Back on Monday" },
  lead_identity: { name: "Maya", persona: "Plain and brief." },
  task_archive: { task: "t-1" },
  task_restore: { task: "t-1" },
  task_move_to_roadmap: { task: "t-1" },
  incident_resolve: { incident: 4 },
  memory_decide: { repo: "/work/app", proposal: 2, decision: "accept" },
  lesson_decide: { repo: "/repo", proposal: 3, decision: "accept" },
  subagent_create: { repo: "/work/app", template: "support", name: "Maya" },
  subagent_soul: { subagent: 3, soul: "---\nname: Maya\nrole: support\n---" },
  subagent_state: { subagent: 3, state: "paused" },
  subagent_note: { subagent: 3, note: "Order 1043 is a gift." },
  subagent_ask: { subagent: 3, text: "Draft the reply to Sam about order 1043." },
  subagent_answer: { question: 4, choice: "yes" },
  subagent_tools: { subagent: 3, tool: "shop", change: "grant" },
  subagent_memory: { subagent: 3, memory: 8, change: "forget" },
  subagent_routine: { subagent: 3, change: "add", schedule: "weekdays 09:00", text: "Check the inbox." },
  subagent_undo: { subagent: 3, call: 21 },
  kit_setup: { repo: "/work/app", kit: "support-desk" },
  decision_record: { repo: "/work/app", claim: "Dates are UTC.", why: "Support reads them across zones.", source: "chat" },
  decision_retire: { repo: "/work/app", decision: 9, reason: "Superseded." },
  suggestion_not_now: { repo: "/work/app", suggestion: "small:claude-haiku-5-5:0123456789ab" },
  trial_stop: { repo: "/work/app", trial: 3 },
  code_map_switch: { repo: "/work/app", on: false },
  lead_about_you: { line: "Prefers short replies.", replaces: 0 },
  scope_approve: { task: "fix-footer" },
  result_accept: { task: "fix-footer", run: 41 },
  task_cancel: { task: "fix-footer" },
  task_resume: { task: "fix-footer", run: 40 },
  task_start: { repo: "/work/app", preview: "0123456789abcdef0123456789abcdef" },
  direct_chat_start: { repo: "/work/app", prompt: "Inspect hero CSS", provider: "claude", model: "opus", effort: "high" },
  release_start: { repo: "/work/app", version: "0.9.140", branch: "main", full: false },
  direct_chat_reply: { repo: "/work/app", chat: "0123456789abcdef0123456789abcdef", prompt: "Check mobile layout too" },
  direct_chat_promote: { repo: "/work/app", chat: "0123456789abcdef0123456789abcdef", title: "Fix mobile header", goal: "Resolve sticky overlap at 375px.", planning: "auto" },
  direct_chat_ship: { repo: "/work/app", chat: "0123456789abcdef0123456789abcdef", mode: "ship", title: "Ship mobile header fix" },
  task_handoff: { task: "fix-footer", toAgent: "codex", toModel: "gpt-6-astra", note: "Tests are half written." },
  workflow_orchestrate: {
    repo: "/work/app", title: "Footer refresh", mode: "sequential", goal: "Rebuild the footer and harden its tests.",
    steps: [
      { title: "Build the footer", agent: "claude", role: "build", instructions: "Rebuild the footer." },
      { title: "Review the footer", agent: "codex", role: "review", instructions: "Review it and add tests.", handoffFromPrevious: true },
    ],
  },
  roadmap_update: { item: "rm-1", title: "Tighten webhook TTL", priority: 3 },
  roadmap_promote: { item: "rm-1", repo: "/work/app", planning: "auto" },
};

/** Values the 0.9.36 preparation branches ignored, defaulted or delegated to their owning reader. */
const COMPATIBLE_REQUESTS: Partial<Record<ChatActionOperation, Record<string, unknown>[]>> = {
  subagent_create: [
    { repo: "/work/app", template: "support", name: null, soul: null },
    { repo: "/work/app", template: null, name: null, soul: "---\nname: Maya\nrole: Support\n---\nHelpful." },
    { repo: "/work/app", template: "support", name: false, soul: 0 },
  ],
  subagent_tools: [
    { subagent: 3, tool: "shop", change: "grant", action: null, use: null, undoWith: null, limitField: null, limitOver: null },
    { subagent: 3, tool: "shop", change: "revoke", action: 0, use: false, undoWith: [], limitField: {}, limitOver: "unused" },
    { subagent: 3, tool: "shop", change: "rule", action: "refund_order", use: "free", undoWith: null, limitField: "amount", limitOver: "100" },
  ],
  tool_add: [
    { repo: "/work/app", catalog: null, about: null, url: null },
    { repo: "/work/app", name: "shop", command: "node", about: null, url: null, args: null, secrets: null },
    { repo: "/work/app", catalog: "github", name: false, command: 3, args: {}, about: [], url: false, secrets: false },
  ],
  subagent_memory: [{ subagent: 3, memory: 8, change: "forget", text: null }],
  subagent_routine: [
    { subagent: 3, change: "remove", routine: 2, schedule: null, text: false },
    { subagent: 3, change: "add", routine: null, schedule: "daily 09:00", text: "Check the inbox." },
  ],
  subagent_answer: [{ question: 4, choice: "yes", text: false }, { question: 4, choice: 0, text: "Refund it." }],
  flow_card_add: [{ flow: 3, title: "Footer year", description: false }],
  flow_card_choose: [{ card: 12, choice: 1, note: null }],
  flow_card_watch: [null, "false", 0, {}, [], false, true].map(watching => ({ card: 12, watching })),
};

describe("the chat action contracts", () => {
  it("every action has one schema, and its fields are the schema's", () => {
    expect([...CHAT_ACTION_OPERATIONS].sort()).toEqual(Object.keys(CHAT_ACTIONS).sort());
    for (const operation of CHAT_ACTION_OPERATIONS) expect(CHAT_ACTION_FIELDS[operation]).toEqual(Object.keys(chatActionRequestSchemas[operation].shape));
    // The lead reads these in get_actions, in this order.
    expect(CHAT_ACTION_FIELDS.tool_add).toEqual(["repo", "catalog", "name", "command", "args", "url", "secrets", "about"]);
    expect(CHAT_ACTION_FIELDS.subagent_tools).toEqual(["subagent", "tool", "change", "action", "use", "limitField", "limitOver", "undoWith"]);
  });

  it.each(CHAT_ACTION_OPERATIONS)("%s holds: round trip, a request it takes, and fields of another action refused by path", operation => {
    const extra = operation === "task_cancel" ? "run" : "restore";
    assertContract({
      schema: chatActionRequestSchemas[operation],
      read: input => verdict(readChatActionRequest(operation, input)),
      valid: [{ name: "its request", input: REQUESTS[operation] }, ...(COMPATIBLE_REQUESTS[operation] ?? []).map(input => ({ name: "0.9.36 request", input }))],
      invalid: [
        ...(CHAT_ACTION_FIELDS[operation].includes(extra) ? [] : [{ name: "another action's field", input: { ...REQUESTS[operation], [extra]: 1 }, paths: ["payload"] }]),
        ...(operation === "lesson_decide" ? [
          { name: "no decision", input: { repo: "/repo" }, paths: ["payload"] },
          { name: "pause and adopt", input: { ...REQUESTS.lesson_decide, on: false }, paths: ["payload"] },
          { name: "adopt a single case", input: { ...REQUESTS.lesson_decide, task: "one" }, paths: ["payload"] },
        ] : []),
        { name: "not an object", input: [], paths: ["payload"] },
      ],
    });
  });

  it("names the field and what is wrong with it", () => {
    const lines = (operation: ChatActionOperation, input: unknown) => {
      const read = readChatActionRequest(operation, input);
      return read.ok ? [] : read.issues.map(issue => issue.line);
    };
    expect(lines("flow_card_move", { zone: "review" })).toEqual(["card: required"]);
    expect(lines("flow_card_move", { card: "12", zone: "review" })).toEqual(["card: must be a number (got a string)"]);
    expect(lines("result_accept", { task: "fix-footer", run: 0 })).toEqual(["run: at least 1"]);
    expect(lines("subagent_state", { subagent: 3, state: "asleep" })).toEqual(['state: must be one of "active", "paused", "removed"']);
    expect(lines("skill_enable", { repo: "/work/app", version: "abc", restore: 1 })).toEqual(["payload: unknown key 'restore'"]);
    expect(lines("flow_card_move", { cards: 12, zone: "review" })).toEqual(["card: required", "payload: unknown key 'cards' (did you mean card?)"]);
  });
});

describe("a saved proposal's action", () => {
  it("holds: round trip, saved and current proposals read, malformed ones refused by path", () => {
    const current = { version: 1, ...saved[0]!.payload };
    assertContract({
      schema: sharedActionSchema,
      read: input => verdict(readSharedAction(input)),
      valid: [...saved.map(one => ({ name: one.name, input: one.payload })), { name: "version 1", input: current }],
      invalid: [
        { name: "newer version", input: { ...current, version: 2 }, paths: ["version"] },
        { name: "version 1 is strict", input: { ...current, label: "Save reference" }, paths: ["payload"] },
        { name: "not an action", input: { ...current, operation: "deploy" }, paths: ["operation"] },
        { name: "terms are lines", input: { ...current, terms: [1] }, paths: ["terms[0]"] },
        { name: "no stamp", input: { ...current, stamp: undefined }, paths: ["stamp"] },
        { name: "its request by its action's schema", input: { ...current, request: { repo: "/work/app", titel: "x", content: "y" } }, paths: ["request.title", "request"] },
        { name: "a versioned request field of the wrong kind", input: { ...saved[3]!.payload, version: 1, request: { card: "12", choice: 2 } }, paths: ["request.card"] },
      ],
    });
  });

  it("reads every saved proposal as before: the same fields, and the same request bytes, so its stamp still matches", () => {
    expect(saved).toHaveLength(16);
    for (const one of saved) {
      const read = readSharedAction(one.payload);
      if (!read.ok) throw Error(`${one.name}: ${read.issues.map(issue => issue.line).join("; ")}`);
      expect(read.value, one.name).toEqual(one.reads ?? { version: 1, ...one.payload });
      // The stamp is a hash over the request as saved: key order and values are kept exactly. (A card saved before D5
      // named its subagent a teammate: it reads in today's words, and its stamp no longer matches, so it asks again.)
      expect(JSON.stringify(read.value.request), one.name).toBe(JSON.stringify((one.reads ?? one.payload)["request"]));
      expect(sha(read.value.state), one.name).toBe(sha(one.payload["state"]));
    }
  });

  it("reads unversioned requests without adding field checks the old reader never made", () => {
    for (const request of [{ card: "12", choice: 2 }, { card: 12, choice: 2, ignored: null }, {}]) {
      const payload = { ...saved[3]!.payload, request };
      expect(readSharedAction(payload)).toEqual({ ok: true, value: { version: 1, ...payload } });
      expect(readSharedAction({ ...payload, version: 0 })).toEqual({ ok: true, value: { version: 1, ...payload } });
    }
  });
});
