/**
 * Which tools a reply starts with is presentation: moving one behind find_tools must never change who may use it, what
 * it may do, or whether it can be reached. The table is the whole list as it was while 45 tools were always loaded.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderUnavailable, inFolderScope } from "./folder-gate.js";
import { consoleFolderGate, projectIdentities } from "./project-identity.js";
import type { FolderLookRunner } from "./folder-look.js";
import { canonicalProject } from "./project.js";
import { serverRequest } from "../test/server-request.js";
import { createDecisionServer } from "./serve.js";
import { CHAT_ACTION_PARITY } from "./chat-channel.js";
import { parseContract } from "./contracts/contract.js";
import { LEAD_TOOL_INPUTS } from "./contracts/lead-tools.js";
import { LEAD_TOOL_CALL_DEPTH, parseLeadProviderWrapper, unwrapLeadCall } from "./converse.js";
import { createLeadDispatcher } from "./lead-dispatch.js";
import { leadToolLabel } from "./lead-progress.js";
import { QUICK_READ_TOOLS } from "./lead-route.js";
import { bareLegacy } from "../test/route-fixture.js";
import { deterministicJson } from "./canonical-json.js";
import { seedMap } from "../test/code-map-seed.js";
import { fileTaskProposal } from "./proposal.js";
import { executeLeadTool, findLeadTools, leadViewContextFor, LEAD_CORE_TOOLS, LEAD_TOOL_SCHEMAS } from "./lead-tools.js";
import { callWords } from "./lead-words.js";
import { verifyApproverByPassword, verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";

const NOW = new Date("2026-12-27T09:00:00Z");

/** A read a quick reply may make (saved state, nothing drafted), or anything else. Loaded then, or found by find_tools. */
const BEFORE = {
  loaded: {
    read: "get_acceptance_evidence get_action_status get_actions get_agents get_brief get_capabilities get_check_log get_controls get_decision get_diff get_project_activity get_project_context get_result get_result_images get_task list_decisions list_repos list_tasks queue recap search_project_memory",
    act: "ask_owner commit_to find_tools list_files offer_approval propose_action propose_agents propose_answer propose_cancel propose_dependency_repair propose_hold propose_next propose_reserve propose_review propose_scope propose_start propose_steer propose_task propose_task_action propose_unhold read_code remember search_code show_control",
  },
  found: {
    read: "canvas_list_screens canvas_read_pins get_attachment get_code_map get_findings get_flaky_tests get_flow_insights get_flows get_integrations get_models get_person get_project_knowledge get_project_tools get_skills get_subagents get_sweep get_task_conversation",
    act: "ask_advice list_advice read_advice give_advice get_direct_chat get_direct_chat_diff get_recent_updates get_update_status get_usage_limits handoff_task list_direct_chats list_roadmap manage_direct_chat manage_standing_directions orchestrate_workflow page_attach page_create page_edit page_link page_list page_read page_write propose_direct_chat propose_flow propose_report_followups propose_roadmap_batch propose_roadmap_reorder propose_roadmap_task propose_subagent propose_sweep propose_sweep_cancel propose_update read_github read_web_page refresh_code_map release_commitment report_harness_problem roadmap_add roadmap_schema roadmap_update search_web shared_browser show_card tidy_preview toolroll_view_read toolroll_view_set try_stuck_again",
  },
};
const words = (text: string) => text.split(" ");
const ALL = LEAD_TOOL_SCHEMAS.map(one => one.name);

let store: Store, who: VerifiedApprover, drafts: string[];
beforeEach(() => {
  store = openStore(":memory:");
  const added = addApprover(store, "alex", NOW);
  if (!added.ok) throw new Error("fixture");
  store.upsertProject("/repo/alpha", "alpha", NOW);
  const proved = verifyApproverByPassword(store, "alex", added.token, ["/repo/alpha"]);
  if (!proved.ok) throw new Error(proved.reason);
  who = proved.who;
  drafts = [];
});
afterEach(() => store.close());

const folderMessage = "This project's folder didn't answer. Try again in a moment.";
const generic = "that tool refused — the plane could not answer it right now";

function folderStep(runner: FolderLookRunner, options: {
  recheck?: () => Promise<string | null>;
  integrations?: () => never[];
  remaining?: () => number;
  clock?: () => Date;
} = {}) {
  const clock = options.clock ?? (() => NOW);
  const identities = projectIdentities({ runner }, () => clock().getTime());
  const gate = consoleFolderGate(identities, []);
  const dispatcher = createLeadDispatcher<string>({
    turn: 0, thread: 0, view: leadViewContextFor(store, who), clock, watched: true, progress: () => {},
    recheck: options.recheck ?? (async () => null), deadlineLeft: options.remaining ?? (() => 60_000),
    context: {
      store, who, integrations: options.integrations ?? (() => []), authMode: () => "subscription",
      draft: kind => { drafts.push(kind); throw new FolderUnavailable(who.repos[0]!); },
    },
  });
  let index = 0;
  const read = async (name: string, args: Record<string, unknown> = { repo: "r1" }, step = 1) => {
    const done = await inFolderScope(gate, () => dispatcher.call({ name, args }, { step, index: index++, advertised: new Set(ALL) }));
    return "result" in done ? JSON.parse(done.result) : done.ended;
  };
  return { read, dispatcher, identities };
}

test("the console still answers while two Lead reads share the rest of a step's time", async () => {
  const standing = verifyApproverStanding(store, who.name, who.generation, ["/repo/one", "/repo/two", ...who.repos]);
  if (!standing.ok) throw Error(standing.reason);
  who = standing.who;
  const started = Promise.withResolvers<void>();
  const looks: number[] = [];
  const { read, dispatcher, identities } = folderStep((_, ms) => {
    looks.push(ms);
    started.resolve();
    return { answer: new Promise(() => {}), ended: Promise.resolve() };
  }, { remaining: () => 37 });
  const root = mkdtempSync(join(tmpdir(), "lead-health-"));
  const server = createDecisionServer({ store, identities, evidenceRoot: root, configDir: root, rehearsal: true, terminalHost: null });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const first = read("get_project_knowledge", { repo: "r3" });
    await started.promise;
    expect((await serverRequest(server, "/healthz", { host: "localhost" })).status).toBe(200);
    expect(dispatcher.finished).toHaveLength(0);
    vi.advanceTimersByTime(37);
    expect([await first, await read("get_skills", { repo: "r3" })]).toEqual(Array(2).fill({ ok: false, message: folderMessage }));
    expect(dispatcher.finished).toMatchObject(Array(2).fill({ state: "failed", reason: folderMessage }));
    expect(looks).toEqual([37]);
    expect(identities.answering(who.repos[2]!)).toBe(false);
  } finally {
    vi.useRealTimers();
    await new Promise<void>(done => server.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("all project read contracts survive a closed gate and only the named project gets a second look", async () => {
  store.upsertProject("/repo/beta", "beta", NOW);
  store.upsertProject("/repo/alpha", "alpha", NOW, { remoteUrl: "https://git.example/repo.git" });
  seedMap(store, "/repo/alpha", { "index.ts": { names: ["main"] } }, NOW);
  const standing = verifyApproverStanding(store, who.name, who.generation, ["/repo/beta", "/repo/alpha"]);
  if (!standing.ok) throw Error(standing.reason);
  who = standing.who;
  const looks: string[][] = [];
  const { read } = folderStep(request => {
    if (request.op === "identities") looks.push([...request.paths]);
    return { answer: Promise.resolve({ ok: false }), ended: Promise.resolve() };
  });
  const otherReads = ["page_list", "page_read", "list_roadmap", "list_direct_chats", "get_recent_updates", "list_files", "search_code", "read_code"];
  const extra: Record<string, Record<string, string>> = {
    get_project_context: { query: "refunds" }, get_code_map: { view: "overview" }, canvas_read_pins: { screen: "home" },
    search_project_memory: { query: "refunds" }, page_read: { slug: "refunds" },
    search_code: { text: "refunds" }, read_code: { path: "README.md" },
  };
  const seen = new Set<string>();
  for (const { name, inputSchema } of LEAD_TOOL_SCHEMAS) {
    if (!QUICK_READ_TOOLS.has(name) && !otherReads.includes(name)) continue;
    if (!(inputSchema as Shape).properties?.repo) continue;
    const args = { repo: "r2", ...extra[name] };
    expect(parseContract(LEAD_TOOL_INPUTS[name as keyof typeof LEAD_TOOL_INPUTS] as never, args).ok, name).toBe(true);
    const result = await read(name, args);
    expect(result.message, name).not.toBe(generic);
    if (["get_skills", "get_project_knowledge", "get_project_context", "page_read", "page_list",
      "canvas_list_screens", "canvas_read_pins", "list_files", "search_code", "read_code"].includes(name)) {
      expect(result, name).toEqual({ ok: false, message: folderMessage });
    } else expect(result.ok, name + ": " + result.message).not.toBe(false);
    if (name === "list_tasks") expect(result.tasks).toEqual([]);
    seen.add(name);
  }
  expect(seen).toEqual(new Set([
    ...otherReads, "get_brief", "get_project_activity", "get_project_context", "canvas_list_screens", "canvas_read_pins",
    "get_code_map", "get_findings", "get_project_tools", "get_flows", "get_subagents", "get_flow_insights",
    "get_skills", "get_project_knowledge", "get_flaky_tests", "get_capabilities", "search_project_memory", "list_tasks", "queue",
  ]));
  expect(looks).toEqual([["/repo/alpha"]]);
});

test.each(["revoked", "moved", "forgotten", "expired", "channel ended", "missed again", "answered"] as const)(
  "a blocked read checks standing and the same project again after the wait (%s)", async state => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lead-access-")));
    try {
      const repo = join(base, "ledger");
      mkdirSync(repo);
      store.upsertProject(repo, "Ledger", NOW);
      store.saveApprover("root", "a".repeat(64), NOW);
      expect(store.setAccountProjects("alex", [repo], "root", NOW).ok).toBe(true);
      const proof = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
      if (!proof.ok) throw Error(proof.reason);
      who = proof.who;
      const answer = Promise.withResolvers<unknown>();
      const started = Promise.withResolvers<void>();
      let remaining = 30_000, attempts = 0, looks = 0;
      const { read } = folderStep(() => {
        looks++;
        started.resolve();
        return { answer: answer.promise, ended: answer.promise.then(() => {}) };
      }, {
        remaining: () => remaining,
        recheck: async () => state === "channel ended" ? "revoked" : null,
        integrations: () => {
          attempts++;
          canonicalProject(repo);
          if (state === "missed again") throw new FolderUnavailable(repo);
          return [];
        },
      });
      const pending = read("get_integrations", {});
      await started.promise;
      if (state === "revoked") expect(store.setAccountProjects("alex", [], "root", NOW).ok).toBe(true);
      if (state === "forgotten") store.forgetProject(repo);
      if (state === "expired") remaining = 0;
      const real = state === "moved" ? join(base, "other") : repo;
      answer.resolve({ ok: true, value: { paths: [{ path: repo, real }] } });
      const result = await pending;
      if (state === "answered") expect(result).toMatchObject({ integrations: [] });
      else if (state === "channel ended") expect(result).toBe("revoked");
      else if (state === "expired" || state === "missed again") expect(result).toEqual({ ok: false, message: folderMessage });
      else expect(result).toEqual({ ok: false, message: "Choose an available project from list_repos." });
      if (state === "moved") expect(await read("get_skills")).toEqual(result);
      expect(attempts).toBe(state === "answered" || state === "missed again" ? 2 : 1);
      expect(looks).toBe(1);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test("a draft never replays, and a failed read shares only this step's look", async () => {
  const deadlines: number[] = [];
  const { read } = folderStep((_, ms) => {
    deadlines.push(ms);
    return { answer: Promise.resolve({ ok: false }), ended: Promise.resolve() };
  });
  expect(await read("show_control", { control: "skills", repo: "r1" })).toEqual({ ok: false, message: folderMessage });
  expect(drafts).toEqual(["control"]);
  expect(deadlines).toEqual([]);
  const both = [await read("get_project_knowledge"), await read("get_skills")];
  expect(both).toEqual(Array(2).fill({ ok: false, message: folderMessage }));
  expect(deadlines).toEqual([4_000]);
  await read("get_project_knowledge", { repo: "r1" }, 2);
  expect(deadlines).toEqual([4_000, 4_000]);
});

test("unexpected failures log one bounded diagnostic without arguments, secrets or project text", async () => {
  let at = NOW.getTime();
  const { read, dispatcher } = folderStep(() => { throw Error("unexpected look"); }, {
    clock: () => new Date(at),
    integrations: () => {
      throw new TypeError("Cannot read properties of undefined (reading 'private plan') /repo/alpha\npassword=secret-value " + "x".repeat(2000));
    },
  });
  const lines: string[] = [];
  const capture = vi.spyOn(process.stderr, "write").mockImplementation(chunk => { lines.push(String(chunk)); return true; });
  try {
    const fail = () => read("get_capabilities", { repo: "r1", extra: "argument-canary" });
    for (let n = 0; n < 3; n++) expect(await fail()).toEqual({ ok: false, message: generic });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/get_capabilities.*TypeError.*Cannot read properties of undefined/);
    expect(lines[0]!.trim()).not.toMatch(/[\r\n]/);
    expect(lines[0]!.length).toBeLessThan(500);
    expect(JSON.stringify([lines, dispatcher.finished])).not.toMatch(/alpha|private plan|secret-value|argument-canary|r1/);
    at += 60_000;
    await fail();
    expect(lines).toHaveLength(2);
  } finally {
    capture.mockRestore();
  }
});

test.each(["AKIAABCDEFGHIJKLMNOP", "t_alex_1"])("an image selection binds the exact private task without serializing it to the Lead (%#)", task => {
  store.createTask({ id: task, title: "Payout" }, NOW);
  const taskRef = store.refFor("built-in", task).id;
  store.placeTask(taskRef, "/repo/alpha");
  const run = store.startRun({ taskRef, leaseId: "images", runner: "runner", branch: "so/images", worktree: "/pool/images",
    ...bareLegacy("build", "claude", null), now: NOW });
  store.finishRun(run, { outcome: "built", committed: true, now: NOW });
  const result = executeLeadTool({ store, who, now: NOW, evidenceRoot: "test/fixtures", step: 1, readDecisions: new Map(),
    draft: () => null, mediaDelivery: "documents", selectEvidence: () => [] }, "get_result_images", { task, run });
  expect(result).toMatchObject({ ok: true, body: { task, run } });
  expect(deterministicJson(result)).not.toContain(task);
  expect(JSON.stringify(result)).not.toContain(task);
});

test("only admitted IDs survive the filter, never a lookalike title, account, credential or foreign task", () => {
  const secret = "AKIAABCDEFGHIJKLMNOP";
  const outside = "foreign-unlisted-id";
  store.saveApprover("a", "fixture", NOW);
  const accounts = ["pat-ops", "pat.ops", "pat_ops"];
  for (const account of accounts) store.saveApprover(account, "fixture", NOW);
  const hidden = [...accounts, "b".repeat(32), "ghp_" + "Z".repeat(36), "sk_live_" + "Y".repeat(24),
    "whsec_" + "Z".repeat(24), "AIza" + "z_".repeat(17) + "z", "sk-" + "X_".repeat(16)].map(part => "t_" + part + "_1");
  for (const id of ["build-alpha-a", "build-alex-stage", "task-" + secret, outside, ...hidden]) {
    const repo = id === outside ? "/repo/other" : "/repo/alpha";
    expect(fileTaskProposal(store, { id, title: "build-alpha-a /Users/someone/file alex", repo, filedVia: "cli" }, NOW).ok).toBe(true);
  }
  expect(store.addEdge("build-alpha-a", outside)).toEqual({ ok: true });
  store.handle.prepare("UPDATE task SET title=? WHERE id=?").run("Danger " + secret, "task-" + secret);
  store.recordAction({ taskId: "/Users/someone/file", repo: "/repo/alpha", actor: who.name, runId: null, action: "fixture", outcome: "done", source: "work", at: NOW.toISOString() });
  store.recordAction({ taskId: outside, repo: "/repo/other", actor: who.name, runId: null, action: "fixture", outcome: "done", source: "work", at: NOW.toISOString() });
  const ctx = { store, who, step: 1, now: NOW, readDecisions: new Map(), draft: () => null };
  for (const task of hidden) {
    const result = executeLeadTool(ctx, "get_task", { task });
    expect(result).toMatchObject({ ok: true, body: { root: "[redacted]", currentExecution: "[redacted]" } });
    expect(JSON.stringify(result)).not.toContain(task);
  }
  const list = executeLeadTool(ctx, "list_tasks", { limit: 50 });
  expect(list).toMatchObject({ ok: true, body: { tasks: expect.arrayContaining([
    expect.objectContaining({ task: "build-alpha-a", title: "build-[path]-a [path] [approver]" }),
  ]) } });
  for (const response of [list, executeLeadTool(ctx, "get_recent_updates", {}), executeLeadTool(ctx, "queue", { repo: "r1" }),
    executeLeadTool(ctx, "get_task", { task: "build-alpha-a" }), executeLeadTool(ctx, "get_task", { task: outside })]) {
    const sent = JSON.stringify(response);
    for (const denied of [outside, secret, "alex", "/Users/someone"]) expect(sent).not.toContain(denied);
  }
});

test("a control ignores only an admitted extra project and task agents accept both separators under the same rules", () => {
  const saved: Record<string, unknown>[] = [];
  const ctx = { store, who, step: 1, now: NOW, readDecisions: new Map(), draft: (_: string, row: Record<string, unknown>) => saved.push(row) };
  expect(executeLeadTool(ctx, "show_control", { control: "projects", repo: "r1" }).ok).toBe(true);
  expect(saved[0]).not.toHaveProperty("project");
  expect(executeLeadTool(ctx, "show_control", { control: "projects", repo: "r2" }).ok).toBe(false);
  store.setPhaseConfig("installation", "build", "claude", "sonnet", "ops", NOW);
  const propose = (builder: string) => executeLeadTool(ctx, "propose_task", { repo: "r1", builder, title: "Check invoices", goal: "Check invoices",
    acceptance: [{ id: "c1", statement: "Totals agree", evidence: ["manual-review"] }] });
  expect(propose("claude/sonnet")).toMatchObject({ ok: true });
  expect(propose("claude:sonnet")).toMatchObject({ ok: true });
  expect(saved[1]).toEqual(saved[2]);
  expect(propose("codex/gpt-6-astra")).toMatchObject({ ok: false, message: expect.stringMatching(/claude\/sonnet.*Settings/) });
  expect(saved).toHaveLength(3);
});

test("only the operator can read service state or draft an update review, and proposing leaves the state unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "lead-update-"));
  const db = openStore(join(root, "orders.db"));
  try {
    const saved: Record<string, unknown>[] = [];
    const ctx = { store: db, who, step: 1, now: NOW, readDecisions: new Map(), draft: (_: string, row: Record<string, unknown>) => saved.push(row) };
    for (const name of ["get_update_status", "propose_update", "show_control"] as const) {
      expect(executeLeadTool(ctx, name, name === "show_control" ? { control: "updates" } : {}).ok).toBe(false);
    }
    expect(saved).toHaveLength(0);
    const added = addApprover(db, "alex", NOW);
    if (!added.ok) throw Error("fixture");
    const verified = verifyApproverByPassword(db, "alex", added.token, []);
    if (!verified.ok) throw Error(verified.reason);
    ctx.who = verified.who;
    const read = () => executeLeadTool(ctx, "get_update_status", {});
    const before = read();
    expect(before).toMatchObject({ ok: true, body: { state: "idle", id: null } });
    expect(JSON.stringify(before)).not.toContain(root);
    expect(executeLeadTool(ctx, "propose_update", {}).ok).toBe(true);
    expect(saved).toEqual([{ control: "updates", task: "", taskTitle: "" }]);
    expect(read()).toEqual(before);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("all tools keep their declared access when loaded on demand", () => {
  expect([...ALL].sort()).toEqual(Object.values(BEFORE).flatMap(one => [...words(one.read), ...words(one.act)]).sort());
  expect(ALL).toHaveLength(109);
  expect([...QUICK_READ_TOOLS].sort()).toEqual([...words(BEFORE.loaded.read), ...words(BEFORE.found.read)].sort());
  // Nothing found before is loaded now, so the default set only shrank.
  const loadedBefore = [...words(BEFORE.loaded.read), ...words(BEFORE.loaded.act)];
  expect([...LEAD_CORE_TOOLS].filter(name => !loadedBefore.includes(name))).toEqual([]);
  expect(LEAD_CORE_TOOLS.size).toBe(31);
});

test.each(ALL)("%s is loaded or loads by its name, runs only once loaded, and has words on every surface", async name => {
  const findTools = { searches: 0, found: new Set<string>() };
  const dispatcher = createLeadDispatcher<string>({
    turn: 0, thread: 0, view: leadViewContextFor(store, who), clock: () => NOW, progress: () => undefined, watched: false, recheck: async () => null,
    context: { store, who, findTools, draft: kind => { drafts.push(kind); return null; } },
  });
  const ask = async (advertised: ReadonlySet<string>) => {
    const answered = await dispatcher.call({ name, args: {} }, { step: 1, index: 0, advertised });
    return "result" in answered ? answered.result : answered.ended;
  };
  const reads = dispatcher.reads();
  if (LEAD_CORE_TOOLS.has(name)) expect(findLeadTools(name).map(one => one.name)).not.toContain(name);
  else {
    expect(findLeadTools(name).map(one => one.name)).toEqual([name]);
    expect(await ask(LEAD_CORE_TOOLS)).toContain(`${name} isn't available in this step, so nothing ran.`);
    expect([drafts, dispatcher.reads(), [...findTools.found]]).toEqual([[], reads, [name]]);
  }
  expect(await ask(new Set([...LEAD_CORE_TOOLS, ...findTools.found]))).not.toContain("isn't available in this step");
  expect(leadToolLabel(name)).not.toBe(leadToolLabel("no_such_tool"));
  expect(callWords(name)).not.toEqual(callWords("no_such_tool"));
  expect(CHAT_ACTION_PARITY[name]).toBeDefined();
});

/** One provider answer holding this call, read by the real parser and unwrapped; or the parser's problem. */
function received(provider: "anthropic-api" | "openrouter-api", name: string, input: unknown) {
  const body = provider === "anthropic-api"
    ? { type: "message", stop_reason: "tool_use", content: [{ type: "tool_use", id: "c1", name, input }], usage: { input_tokens: 1, output_tokens: 1 } }
    : { choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(input) } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
  const read = parseLeadProviderWrapper(provider, Buffer.from(JSON.stringify(body)));
  if (!read.ok) return read.problem;
  if (read.answer.calls[0]!.refusal) return "refused";
  const { name: tool, args } = unwrapLeadCall(read.answer.calls[0]!);
  return { tool, args };
}
const PROVIDERS = ["anthropic-api", "openrouter-api"] as const;
const card = (type: string, props: object) => ({ spec: { root: "a", elements: { a: { type, props, children: [] } } } });
const nested = (depth: number): unknown => depth === 0 ? 1 : { a: nested(depth - 1) };

test.each([
  ["show_card", card("Table", { source: "tasks", columns: ["title", "state"] })],
  ["show_card", card("Fields", { source: "tasks", facts: ["total"] })],
  ["propose_flow", { operation: "create", repo: "r1", name: "Triage", steps: [{ title: "Sort", kind: "sort", question: "How urgent?",
    answers: [{ answer: "Now", goesTo: "Done" }, { answer: "Later", goesTo: "Done" }], alsoNote: [{ question: "How angry?", kind: "score", levels: ["calm", "cross"] }] }] }],
] as const)("%s at its deepest reads the same through use_tool as called directly: %j", (tool, args) => {
  expect(parseContract(LEAD_TOOL_INPUTS[tool] as never, args)).toMatchObject({ ok: true });
  for (const provider of PROVIDERS) {
    expect(received(provider, tool, args)).toEqual({ tool, args });
    expect(received(provider, "use_tool", { name: tool, input: args })).toEqual({ tool, args });
  }
});

test("a call's own input keeps one depth limit, wrapped or not", () => {
  for (const provider of PROVIDERS) {
    const input = { body: "t".repeat(8901) };
    for (const tool of ["page_create", "page_write"]) {
      expect(received(provider, tool, input)).toEqual({ tool, args: input });
      expect(received(provider, "use_tool", { name: tool, input })).toEqual({ tool, args: input });
      expect(received(provider, tool, { body: "t".repeat(33000) })).toBe("refused");
    }
    expect(received(provider, "page_edit", input)).toBe("refused");
    expect(received(provider, "use_tool", { name: "list_tasks" })).toBe("refused");
    expect(received(provider, "use_tool", { name: "show_card", input: nested(LEAD_TOOL_CALL_DEPTH) })).toEqual({ tool: "show_card", args: nested(LEAD_TOOL_CALL_DEPTH) });
    expect(received(provider, "show_card", nested(LEAD_TOOL_CALL_DEPTH + 1))).toBe("refused");
    expect(received(provider, "use_tool", { name: "show_card", input: nested(LEAD_TOOL_CALL_DEPTH + 1) })).toBe("refused");
  }
});

type Shape = { $ref?: string; $defs?: Record<string, Shape>; anyOf?: Shape[]; oneOf?: Shape[]; allOf?: Shape[]; type?: string; properties?: Record<string, Shape>; additionalProperties?: Shape | boolean; items?: Shape };
/** The deepest value a schema describes: every object and list it names, filled along its longest path. */
function deepest(shape: Shape, defs: Record<string, Shape>): unknown {
  const levels = (value: unknown): number => typeof value !== "object" || value === null ? 0 : 1 + Math.max(0, ...Object.values(value).map(levels));
  const of = (one: Shape) => deepest(one, defs);
  if (shape.$ref !== undefined) return of(defs[shape.$ref.split("/").at(-1)!]!);
  const found: unknown[] = [...(shape.anyOf ?? []), ...(shape.oneOf ?? []), ...(shape.allOf ?? [])].map(of);
  if (shape.type === "array") found.push([of(shape.items ?? {})]);
  if (shape.type === "object") found.push(Object.fromEntries([
    ...Object.entries(shape.properties ?? {}).map(([name, one]) => [name, of(one)]),
    ...(typeof shape.additionalProperties === "object" ? [["any", of(shape.additionalProperties)]] : []),
  ]));
  return found.sort((a, b) => levels(b) - levels(a))[0] ?? 1;
}

test.each(LEAD_TOOL_SCHEMAS.map(one => [one.name, one.inputSchema as Shape] as const))("%s: the deepest input its schema describes is readable however it is called", (name, schema) => {
  const args = deepest(schema, schema.$defs ?? {});
  for (const provider of PROVIDERS) {
    expect(received(provider, name, args)).toEqual({ tool: name, args });
    if (!LEAD_CORE_TOOLS.has(name)) expect(received(provider, "use_tool", { name, input: args })).toEqual({ tool: name, args });
  }
});

test("a request in a person's words finds each tool that moved, and tidying", () => {
  for (const [asked, name] of [
    ["research", "page_read"], ["specs", "page_list"], ["designs", "canvas_list_screens"],
    ["make a clickable mockup", "page_create"], ["project tracker", "page_list"], ["update dashboard", "page_write"],
    ["track project progress", "page_create"], ["update design preview", "page_write"],
    ["put away old tasks", "tidy_preview"], ["put this at the top of the queue", "propose_next"], ["reserve this for codex", "propose_reserve"],
    ["let it go again", "propose_unhold"], ["cancel this task", "propose_cancel"], ["what is next in the queue", "queue"], ["rewrite the plan", "propose_scope"],
    ["use another model for this", "propose_agents"], ["which model builds this", "get_agents"], ["repair the lockfile", "propose_dependency_repair"],
    ["check the evidence", "get_acceptance_evidence"], ["open a settings page", "get_controls"],
    ["did it work", "get_action_status"], ["how long do tasks take", "get_project_activity"],
    ["catch me up on everything", "get_brief"], ["tighten this plan", "propose_scope"], ["reorder the queue", "propose_next"], ["put a task first in the queue", "propose_next"],
  ] as const) expect(findLeadTools(asked).map(one => one.name), asked).toContain(name);
  // Names alone load exactly those, whatever is already loaded among them; "queue" in a sentence is only a word.
  expect(findLeadTools("queue, propose_next, get_task").map(one => one.name)).toEqual(["queue", "propose_next"]);
  expect(findLeadTools("put this at the top of the queue").length).toBeGreaterThan(1);
});
