import { issueImported, keepAgentWords } from "./task-source.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spendRows } from "./spend-report.js";
import { openStore, type Store } from "./store.js";
import { fileTaskProposal } from "./proposal.js";
import { prepareSharedAction } from "./chat-actions.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { executeLeadTool, findLeadTools, type LeadToolContext } from "./lead-tools.js";
import { confirmLeadProposal, executeLocalInstantProposal, isSafeInstantLocalProposal } from "./lead-doors.js";
import { composeLeadRequest, parseLeadImagesField } from "./converse.js";
import { REPORT_VERSION } from "./scout-report.js";
import type { ViewRunner } from "./view-tools.js";

const T0 = new Date("2026-11-24T12:00:00.000Z");
const REPO = "/tmp/demo-portfolio";

describe("Lead instant solo actions and Direct Chat tools", () => {
  let store: Store;
  let who: VerifiedApprover;
  const fakeView: ViewRunner = () => ({ ok: true, body: {} });

  beforeEach(() => {
    store = openStore(":memory:");
    store.saveApprover("alex", "h".repeat(64), T0);
    const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [REPO]);
    if (!verified.ok) throw new Error(verified.reason);
    who = verified.who;
  });
  afterEach(() => store.close());

  function draftInTurn(kind: Parameters<Store["draftLeadProposal"]>[0]["kind"], payload: Record<string, unknown>): number {
    const sessionId = store.mintLeadSession({
      approver: who.name,
      approverGeneration: who.generation,
      credentialKey: "sub:claude",
      ceilingMicrousd: 0,
      ceilingDigest: who.ceilingDigest,
      termsDigest: "t".repeat(64),
    }, T0);
    const thread = store.openLeadThread(who.name, who.ceilingDigest, T0).thread;
    const turn = store.openLeadTurn({
      approver: who.name,
      session: sessionId,
      thread: thread.id,
      credentialKey: "sub:claude",
      reservedMicrousd: 0,
      dailyTurns: 100,
      weeklyCeilingMicrousd: 0,
      deadlineMs: 60_000,
      provider: "claude",
    }, T0);
    if (!turn.ok) throw new Error(turn.reason);
    if (!store.startLeadTurn(turn.id, T0).ok) throw Error("fixture");
    store.appendLeadMessage({ thread: thread.id, turn: turn.id, role: "operator", text: "Hold t-hero", activity: "" }, T0);
    return store.draftLeadProposal({
      thread: thread.id,
      turn: turn.id,
      ceilingDigest: who.ceilingDigest,
      kind,
      payload,
    }, T0);
  }

  test("safe reversible solo actions classify correctly and protected/code-approval actions never auto-apply", () => {
    expect(isSafeInstantLocalProposal("hold", { task: "t-1", reason: "waiting" })).toBe(true);
    expect(isSafeInstantLocalProposal("steer", { task: "t-1", note: "check mobile" })).toBe(true);
    expect(isSafeInstantLocalProposal("review", { task: "t-1", operation: "revise", note: "fix hero" })).toBe(true);
    expect(isSafeInstantLocalProposal("review", { operation: "revise", approveNow: true })).toBe(false);
    expect(isSafeInstantLocalProposal("task_action", { task: "t-1", operation: "stop" })).toBe(true);
    expect(isSafeInstantLocalProposal("task_action", { task: "t-1", operation: "resume" })).toBe(false);
    expect(isSafeInstantLocalProposal("task", { repo: REPO, title: "x", goal: "y" })).toBe(false);
    expect(isSafeInstantLocalProposal("cancel", { task: "t-1", reason: "drop" })).toBe(false);
    expect(isSafeInstantLocalProposal("answer", { decision: 1, option: "a" })).toBe(false);
    const aboutAction = prepareSharedAction(store, who, "lead_about_you", { line: "keep copy terse" }, undefined, T0);
    expect(isSafeInstantLocalProposal("action", { ...aboutAction })).toBe(false);
    for (const operation of ["flow_trigger_pause", "flow_browser_off", "flow_unattended_off"])
      expect(isSafeInstantLocalProposal("action", { ...aboutAction, operation, request: operation === "flow_trigger_pause" ? { trigger: 1 } : { flow: 1 } })).toBe(false);
    expect(isSafeInstantLocalProposal("action", { ...aboutAction, operation: "scope_approve", protected: true })).toBe(false);
    expect(isSafeInstantLocalProposal("action", { ...aboutAction, operation: "tool_add", protected: true, password: true })).toBe(false);
  });

  test("executeLocalInstantProposal applies hold immediately and marks the proposal confirmed", () => {
    const filed = fileTaskProposal(store, { id: "t-hero", title: "Polish hero", repo: REPO, filedVia: "cli" }, T0);
    if (!filed.ok) throw new Error(filed.reason);
    const ref = store.lookupRef("t-hero")!;
    const proposalId = draftInTurn("hold", { task: "t-hero", repoId: "r1", reason: "Wait for copy", sawHold: null });

    const outcome = executeLocalInstantProposal(store, who, proposalId, T0, { authority: "full" }, { words: "Hold t-hero", read: false, local: true });
    expect(outcome.ok).toBe(true);
    expect(store.getLeadProposal(proposalId)).toMatchObject({ state: "confirmed", resolvedBy: "lead for alex" });
    expect(store.activeHolds(ref.id, T0).some(h => h.reason === "Wait for copy")).toBe(true);
  });

  test("guidance stays with the turn that asked for it", () => {
    if (!fileTaskProposal(store, { id: "t-1", title: "Polish hero", repo: REPO, filedVia: "cli" }, T0).ok) throw Error("fixture");
    const proposalId = draftInTurn("steer", { task: "t-1", note: "Start with the tests." });
    expect(executeLocalInstantProposal(store, who, proposalId, T0, { authority: "full" })).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(store.listSteerNotes(store.lookupRef("t-1")!.id).map(note => note.author)).toEqual([]);
  });

  test("executeLocalInstantProposal refuses protected or non-instant proposals and keeps them drafting", () => {
    const proposalId = draftInTurn("task", { repo: REPO, repoId: "r1", title: "New task", goal: "Do work", planning: "auto", acceptance: [{ id: "c1", statement: "Done", evidence: ["check"] }] });
    const outcome = executeLocalInstantProposal(store, who, proposalId, T0, { authority: "full" });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toBe("needs-confirm");
    expect(store.getLeadProposal(proposalId)?.state).toBe("drafting");
    const review = draftInTurn("review", { operation: "revise", approveNow: true });
    expect(executeLocalInstantProposal(store, who, review, T0, { authority: "full" })).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(store.getLeadProposal(review)?.state).toBe("drafting");
  });

  test("list_direct_chats, get_direct_chat, and manage_direct_chat work over admitted Direct Chats", () => {
    store.handle.prepare(
      `INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, effort, usage_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "dc-1", "alex", who.generation, "Portfolio review", REPO, "/tmp/clone-1", "toolroll/chat-1", "abc123",
      "claude", "opus", "high", JSON.stringify({ inputTokens: 1200, outputTokens: 400, contextTokens: 1600, contextWindow: 200000 }),
      T0.toISOString(), T0.toISOString(),
    );
    store.handle.prepare(
      `INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, assistant_text, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "turn-1", "dc-1", 1, "What is missing on my site?", "/tmp/l.log", "/tmp/e.log",
      "completed", "You need real case studies instead of placeholders.", T0.toISOString(), T0.toISOString(),
    );

    const baseCtx: LeadToolContext = { store, who, now: T0, step: 1, readDecisions: new Map(), draft: () => null };
    const listed = executeLeadTool(baseCtx, "list_direct_chats", {});
    expect(listed.ok).toBe(true);
    const listBody = (listed as { ok: true; body: { chats: { chat: string; title: string; provider: string; model: string; effort: string | null }[]; total: number } }).body;
    expect(listBody.total).toBe(1);
    expect(listBody.chats[0]).toMatchObject({ chat: "dc-1", title: "Portfolio review", provider: "claude", model: "opus", effort: "high" });

    const detail = executeLeadTool(baseCtx, "get_direct_chat", { chat: "dc-1" });
    expect(detail.ok).toBe(true);
    expect((detail as { ok: true; body: { turns: { assistantText: string }[] } }).body.turns[0]!.assistantText).toContain("real case studies");

    // Without local view permission, manage_direct_chat refuses.
    const refused = executeLeadTool(baseCtx, "manage_direct_chat", { chat: "dc-1", operation: "rename", title: "Renamed" });
    expect(refused.ok).toBe(false);

    // With local view permission, rename, set_model, and archive apply immediately.
    const localCtx: LeadToolContext = { ...baseCtx, view: fakeView };
    expect(executeLeadTool(localCtx, "manage_direct_chat", { chat: "dc-1", operation: "rename", title: "Homepage audit" }).ok).toBe(true);
    expect(executeLeadTool(localCtx, "manage_direct_chat", { chat: "dc-1", operation: "set_model", provider: "codex", model: "gpt-6-astra", effort: "xhigh" }).ok).toBe(true);
    expect(executeLeadTool(localCtx, "manage_direct_chat", { chat: "dc-1", operation: "archive" }).ok).toBe(true);

    const after = store.handle.prepare("SELECT title, provider, model_id, effort, archived_at FROM direct_chat_thread WHERE id = ?").get("dc-1") as Record<string, unknown>;
    expect(after["title"]).toBe("Homepage audit");
    expect(after["provider"]).toBe("codex");
    expect(after["model_id"]).toBe("gpt-6-astra");
    expect(after["effort"]).toBe("xhigh");
    expect(after["archived_at"]).not.toBeNull();

    // Unarchive, then add a running turn: archive, set_model, and unwired stop must all refuse without corrupting DB state.
    expect(executeLeadTool(localCtx, "manage_direct_chat", { chat: "dc-1", operation: "unarchive" }).ok).toBe(true);
    store.handle.prepare(
      `INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, assistant_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("turn-2", "dc-1", 2, "Keep going", "/tmp/l2.log", "/tmp/e2.log", "running", "", T0.toISOString());

    const archRunning = executeLeadTool(localCtx, "manage_direct_chat", { chat: "dc-1", operation: "archive" });
    expect(archRunning.ok).toBe(false);
    const modelRunning = executeLeadTool(localCtx, "manage_direct_chat", { chat: "dc-1", operation: "set_model", provider: "claude", model: "opus" });
    expect(modelRunning.ok).toBe(false);
    const stopUnwired = executeLeadTool(localCtx, "manage_direct_chat", { chat: "dc-1", operation: "stop" });
    expect(stopUnwired.ok).toBe(false);

    // Running turn and unarchived thread must remain untouched when stop is unwired.
    const turnRow = store.handle.prepare("SELECT status FROM direct_chat_turn WHERE id = ?").get("turn-2") as Record<string, unknown>;
    expect(turnRow["status"]).toBe("running");
    const threadRow = store.handle.prepare("SELECT archived_at FROM direct_chat_thread WHERE id = ?").get("dc-1") as Record<string, unknown>;
    expect(threadRow["archived_at"]).toBeNull();
  });

  test("the lead never changes a paid chat's agent or model: not into OpenRouter, not out of it, not between its models", () => {
    const insert = store.handle.prepare(
      `INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, effort, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
    );
    insert.run("dc-sub", "alex", who.generation, "On a plan", REPO, "/tmp/clone-s", "toolroll/chat-s", "abc123", "codex", "gpt-6-astra", T0.toISOString(), T0.toISOString());
    insert.run("dc-or", "alex", who.generation, "On OpenRouter", REPO, "/tmp/clone-o", "toolroll/chat-o", "abc123", "openrouter", "deepseek/deepseek-v4", T0.toISOString(), T0.toISOString());
    const ctx: LeadToolContext = { store, who, now: T0, step: 1, readDecisions: new Map(), draft: () => null, view: fakeView };
    const row = (id: string) => store.handle.prepare("SELECT provider, model_id FROM direct_chat_thread WHERE id = ?").get(id);
    const setModel = (chat: string, args: Record<string, string>) => executeLeadTool(ctx, "manage_direct_chat", { chat, operation: "set_model", ...args });
    for (const [chat, args] of [
      ["dc-sub", { provider: "openrouter", model: "anthropic/claude-sonnet-5" }],
      ["dc-or", { provider: "claude", model: "opus" }],
      ["dc-or", { model: "anthropic/claude-opus-5" }],
      ["dc-or", { provider: "openrouter", model: "anthropic/claude-opus-5" }],
    ] as const) {
      const refused = setModel(chat, args);
      expect(refused.ok, JSON.stringify(args)).toBe(false);
      // Naming OpenRouter is already outside the tool's provider list; everything else reaches the paid-chat refusal.
      if (!refused.ok) expect(refused.message).toMatch("provider" in args && args.provider === "openrouter" ? /only you can change it|provider: must be one of/ : /only you can change it/);
    }
    expect(row("dc-sub")).toEqual({ provider: "codex", model_id: "gpt-6-astra" });
    expect(row("dc-or")).toEqual({ provider: "openrouter", model_id: "deepseek/deepseek-v4" });
    // A plan chat's model still changes as before.
    expect(setModel("dc-sub", { model: "gpt-6-sol" }).ok).toBe(true);
  });

  test("get_usage_limits is discoverable and returns live subscription windows and budgets", () => {
    expect(findLeadTools("how much claude quota remaining").map(one => one.name)).toContain("get_usage_limits");
    const baseCtx: LeadToolContext = { store, who, now: T0, step: 1, readDecisions: new Map(), draft: () => null };
    const res = executeLeadTool(baseCtx, "get_usage_limits", {});
    expect(res.ok).toBe(true);
    if (res.ok) {
      const body = res.body as { summary: string | null; windows: unknown[]; budgets: unknown[] };
      expect(Array.isArray(body.windows)).toBe(true);
      expect(Array.isArray(body.budgets)).toBe(true);
    }
  });

  test("parseLeadImagesField validates PNG magic bytes and composeLeadRequest sends multimodal blocks", () => {
    const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const images = parseLeadImagesField(JSON.stringify([{ filename: "bubble.png", mediaType: "image/png", dataBase64: png1x1 }]));
    expect(images).toHaveLength(1);
    expect(images[0]!.mediaType).toBe("image/png");

    // Spoofed magic bytes (plain text claiming to be PNG) must be rejected.
    expect(parseLeadImagesField(JSON.stringify([{ filename: "fake.png", mediaType: "image/png", dataBase64: Buffer.from("not a png").toString("base64") }]))).toEqual([]);

    // Unsupported MIME type must be rejected.
    expect(parseLeadImagesField(JSON.stringify([{ filename: "x.svg", mediaType: "image/svg+xml", dataBase64: Buffer.from("<svg/>").toString("base64") }]))).toEqual([]);

    const anthropicReq = JSON.parse(composeLeadRequest({
      provider: "anthropic-api",
      model: "claude-sonnet-5",
      key: "sk-test",
      system: "sys",
      dataDocument: "{}",
      history: [{ role: "operator", text: "what color is this?", images }],
      tools: [],
    }).body) as { messages: { content: unknown }[] };
    const anthropicBlocks = anthropicReq.messages[0]!.content as { type: string; text?: string; source?: { media_type: string; data: string } }[];
    expect(anthropicBlocks[0]).toMatchObject({ type: "image", source: { media_type: "image/png", data: png1x1 } });
    expect(anthropicBlocks[1]).toMatchObject({ type: "text", text: "what color is this?" });
    expect(anthropicBlocks[2]).toMatchObject({ type: "text", text: expect.stringContaining("DATA:\n{}") });

    const orReq = JSON.parse(composeLeadRequest({
      provider: "openrouter-api",
      model: "openai/gpt-5.2",
      key: "sk-test",
      system: "sys",
      dataDocument: "{}",
      history: [{ role: "operator", text: "check screenshot", images }],
      tools: [],
    }).body) as { messages: { content: unknown }[] };
    const orBlocks = orReq.messages[1]!.content as { type: string; image_url?: { url: string } }[];
    expect(orBlocks[0]).toMatchObject({ type: "image_url", image_url: { url: `data:image/png;base64,${png1x1}` } });
  });

  test("get_recent_updates aggregates ready tasks and updated Direct Chats for continuity", () => {
    expect(findLeadTools("catch me up since I was away").map(one => one.name)).toContain("get_recent_updates");
    const filed = fileTaskProposal(store, { id: "t-ready", title: "Review homepage", repo: REPO, filedVia: "cli" }, T0);
    if (!filed.ok) throw new Error(filed.reason);
    const ref = store.lookupRef("t-ready")!;
    store.handle.prepare(
      `INSERT INTO run (task_ref, lease_id, runner, role, provider, model, branch, worktree, started_at, finished_at, outcome)
       VALUES (?, 'lease-1', 'local', 'builder', 'codex', 'gpt-6-sol', 'tr/t-ready', '/tmp/wt-ready', ?, ?, 'built')`,
    ).run(ref.id, T0.toISOString(), T0.toISOString());
    store.handle.prepare(
      `INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, effort, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("dc-away", "alex", who.generation, "Portfolio audit", REPO, "/tmp/clone-2", "toolroll/chat-2", "def456", "claude", "opus", "high", T0.toISOString(), T0.toISOString());
    store.handle.prepare(
      `INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, assistant_text, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("turn-away", "dc-away", 1, "Audit site", "/tmp/l2.log", "/tmp/e2.log", "completed", "Found 3 missing case studies.", T0.toISOString(), T0.toISOString());

    const baseCtx: LeadToolContext = { store, who, now: new Date(T0.getTime() + 60_000), step: 1, readDecisions: new Map(), draft: () => null };
    const res = executeLeadTool(baseCtx, "get_recent_updates", { hours: 24 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const body = res.body as { headline: string; tasksReady: { task: string }[]; directChatsUpdated: { chat: string; lastReplyPreview: string }[] };
      expect(body.tasksReady.map(t => t.task)).toContain("t-ready");
      expect(body.directChatsUpdated.map(c => c.chat)).toContain("dc-away");
      expect(body.directChatsUpdated[0]!.lastReplyPreview).toContain("3 missing case studies");
      expect(body.headline).toContain("1 ready result");
      expect(body.headline).toContain("1 updated Direct Chat");
    }
  });

  /** Alex presses Confirm on a card the Lead drafted. */
  const confirmDraft = (draft: { kind: Parameters<Store["draftLeadProposal"]>[0]["kind"]; payload: Record<string, unknown> }) => {
    const sessionId = store.mintLeadSession({
      approver: who.name,
      approverGeneration: who.generation,
      credentialKey: "sub:claude",
      ceilingMicrousd: 0,
      ceilingDigest: who.ceilingDigest,
      termsDigest: "t".repeat(64),
    }, T0);
    const thread = store.openLeadThread(who.name, who.ceilingDigest, T0).thread;
    const turn = store.openLeadTurn({
      approver: who.name,
      session: sessionId,
      thread: thread.id,
      credentialKey: "sub:claude",
      reservedMicrousd: 0,
      dailyTurns: 100,
      weeklyCeilingMicrousd: 0,
      deadlineMs: 60_000,
      provider: "claude",
    }, T0);
    if (!turn.ok) throw new Error(turn.reason);
    const started = store.startLeadTurn(turn.id, T0);
    if (!started.ok) throw new Error("turn did not start");
    const proposalId = store.draftLeadProposal({
      thread: thread.id,
      turn: turn.id,
      ceilingDigest: who.ceilingDigest,
      kind: draft.kind,
      payload: draft.payload,
    }, T0);
    expect(store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 10, tokensOut: 10 }, T0)).toBe(true);
    return confirmLeadProposal(store, who, proposalId, T0, { authority: "full", via: "web", person: true });
  };

  test("propose_direct_chat drafts 1-click confirmation cards (never auto-executed) and promote files a Task", () => {
    expect(findLeadTools("promote direct chat into a task").map(one => one.name)).toContain("propose_direct_chat");
    store.handle.prepare(
      `INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, effort, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("dc-prom", "alex", who.generation, "Fix mobile nav", REPO, "/tmp/clone-3", "toolroll/chat-3", "ghi789", "claude", "opus", "high", T0.toISOString(), T0.toISOString());
    store.handle.prepare(
      `INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, assistant_text, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("turn-prom", "dc-prom", 1, "Why does the nav clip?", "/tmp/l3.log", "/tmp/e3.log", "completed", "Sticky header overlaps at 375px.", T0.toISOString(), T0.toISOString());

    const drafted: { kind: Parameters<Store["draftLeadProposal"]>[0]["kind"]; payload: Record<string, unknown> }[] = [];
    const ctx: LeadToolContext = {
      store,
      who,
      now: T0,
      step: 1,
      readDecisions: new Map(),
      draft: (kind, payload) => {
        drafted.push({ kind, payload });
        return drafted.length;
      },
    };

    const startRes = executeLeadTool(ctx, "propose_direct_chat", { operation: "start", repo: "r1", prompt: "Inspect hero CSS", provider: "claude" });
    expect(startRes.ok).toBe(true);
    const replyRes = executeLeadTool(ctx, "propose_direct_chat", { operation: "reply", chat: "dc-prom", prompt: "Also check tablet breakpoint" });
    expect(replyRes.ok).toBe(true);
    const promoteRes = executeLeadTool(ctx, "propose_direct_chat", { operation: "promote", chat: "dc-prom", title: "Fix mobile nav clipping" });
    expect(promoteRes.ok).toBe(true);

    // None of the Direct Chat proposals may ever auto-execute without the owner's 1-click confirmation.
    expect(drafted).toHaveLength(3);
    for (const d of drafted) {
      expect(isSafeInstantLocalProposal(d.kind, d.payload)).toBe(false);
    }

    // Confirming the promote card files a real Task.
    const confirmed = confirmDraft(drafted[2]!);
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.taskId).toBeTruthy();
      expect(store.getTask(confirmed.taskId!)?.title).toBe("Fix mobile nav clipping");
    }
  });

  test("propose_report_followups batch-drafts Task confirmation cards from a verified Scout Report", () => {
    expect(findLeadTools("file follow-ups from scout report").map(one => one.name)).toContain("propose_report_followups");
    const root = mkdtempSync(join(tmpdir(), "toolroll-report-test-"));
    try {
      const filed = fileTaskProposal(store, { id: "t-scout", title: "Homepage review", repo: REPO, deliverable: "report", filedVia: "cli" }, T0);
      if (!filed.ok) throw new Error(filed.reason);
      const ref = store.lookupRef("t-scout")!;
      const runId = Number(store.handle.prepare(
        `INSERT INTO run (task_ref, lease_id, runner, role, provider, model, branch, worktree, started_at, finished_at, outcome)
         VALUES (?, 'lease-2', 'local', 'scout', 'codex', 'gpt-6-sol', 'tr/t-scout', '/tmp/wt-scout', ?, ?, 'built')`,
      ).run(ref.id, T0.toISOString(), T0.toISOString()).lastInsertRowid);
      const reportJson = JSON.stringify({
        version: REPORT_VERSION,
        title: "Homepage first-time visitor review",
        summary: "Three clear fixes to improve role clarity and proof of work.",
        report: "## Findings\nVisitors cannot tell what Alex ships.",
        followUps: [
          { title: "Clarify role in hero subhead", goal: "Update the hero copy to state Alex's current engineering role and focus." },
          { title: "Replace placeholder case study", goal: "Swap the Caliper placeholder MDX with one real shipped project." },
          { title: "Add direct contact CTA", goal: "Add a clear email and availability line near the top of the homepage." },
        ],
        items: [],
        images: [],
      });
      const bytes = Buffer.from(reportJson, "utf8");
      const relKey = join(String(runId), "report.json");
      mkdirSync(join(root, String(runId)), { recursive: true });
      writeFileSync(join(root, relKey), bytes, { mode: 0o600 });
      store.saveArtifact({
        run: runId,
        kind: "report",
        key: relKey,
        bytesOriginal: bytes.length,
        bytesStored: bytes.length,
        truncated: false,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        capture: "scout report",
      }, T0);

      const drafted: { kind: Parameters<Store["draftLeadProposal"]>[0]["kind"]; payload: Record<string, unknown> }[] = [];
      const ctx: LeadToolContext = {
        store,
        who,
        now: T0,
        step: 1,
        evidenceRoot: root,
        readDecisions: new Map(),
        draft: (kind, payload) => {
          drafted.push({ kind, payload });
          return drafted.length;
        },
      };

      const bad = executeLeadTool(ctx, "propose_report_followups", { task: "t-scout", indices: [9] });
      expect(bad.ok).toBe(false);

      const ok = executeLeadTool(ctx, "propose_report_followups", { task: "t-scout", indices: [1, 3] });
      expect(ok.ok).toBe(true);
      expect(drafted).toHaveLength(2);
      expect(drafted[0]!.kind).toBe("task");
      expect(drafted[0]!.payload["title"]).toBe("Clarify role in hero subhead");
      expect(drafted[1]!.payload["title"]).toBe("Add direct contact CTA");
      expect(drafted.map(one => one.payload["follows"])).toEqual(["t-scout", "t-scout"]);
      // The task it files keeps where the report's own task came from.
      keepAgentWords(store, "t-scout", T0);
      const made = confirmDraft(drafted[0]!);
      expect(made.ok && issueImported(store, made.taskId!)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a swept lead step preserves billing evidence and admits another message within the limits", () => {
    let clock = new Date(T0.getTime() + 120_000);
    /** One started lead step on this route, its deadline passed by the next sweep. */
    const startedStep = (credentialKey: string, provider: "gemini-subscription" | "claude-subscription" | "anthropic-api", metered: boolean) => {
      const session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey, ceilingMicrousd: metered ? 5_000_000 : 0, ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) }, clock);
      const thread = store.openLeadThread(who.name, who.ceilingDigest, clock).thread;
      const turnInput = { approver: who.name, session, thread: thread.id, credentialKey, reservedMicrousd: metered ? 500_000 : 0, dailyTurns: 100, weeklyCeilingMicrousd: metered ? 5_000_000 : 0, deadlineMs: 30_000, provider };
      const turn = store.openLeadTurn(turnInput, clock);
      if (!turn.ok) throw new Error(turn.reason);
      const started = store.startLeadTurn(turn.id, clock);
      if (!started.ok) throw new Error("start failed");
      const step = store.openLeadStep({ leadTurn: turn.id, generation: started.generation, approver: who.name, credentialKey, provider, model: metered ? "claude-sonnet-4-6" : "gpt-6-astra", deadlineMs: 30_000 }, clock);
      if (!step.ok) throw new Error(step.reason);
      expect(store.startChatTurn(step.id, clock).ok).toBe(true);
      return { step: step.id, session, again: (weeklyCeilingMicrousd = turnInput.weeklyCeilingMicrousd) => store.openLeadTurn({ ...turnInput, weeklyCeilingMicrousd }, clock) };
    };
    const sweep = () => { clock = new Date(clock.getTime() + 120_000); return store.sweepStaleLeadTurns(clock); };
    const unproved = startedStep("sub:gemini-subscription", "gemini-subscription", false);
    expect(sweep()).toBe(1);
    expect(store.getChatTurn(unproved.step)).toMatchObject({ state: "failed", unknownSpend: true, reservedMicrousd: 0, settledMicrousd: null });
    expect(store.getLeadSession(unproved.session)?.spentMicrousd).toBe(0);
    expect(unproved.again().ok).toBe(true);
    sweep();

    const proved = startedStep("sub:claude-subscription", "claude-subscription", false);
    store.handle.prepare("UPDATE chat_turn SET billing_reported = 'subscription' WHERE id = ?").run(proved.step);
    expect(sweep()).toBe(1);
    expect(store.getChatTurn(proved.step)).toMatchObject({ state: "failed", unknownSpend: false, settledMicrousd: 0 });
    expect(proved.again().ok).toBe(true);
    sweep();

    const keyed = startedStep("sub:claude-key", "claude-subscription", false);
    store.handle.prepare("UPDATE chat_turn SET billing_reported = 'api-key' WHERE id = ?").run(keyed.step);
    sweep();
    expect(store.getChatTurn(keyed.step)!.unknownSpend).toBe(true);

    const api = startedStep("api:anthropic-test", "anthropic-api", true);
    expect(sweep()).toBe(1);
    expect(store.getChatTurn(api.step)).toMatchObject({ unknownSpend: true, reservedMicrousd: 0 });
    expect(store.getLeadSession(api.session)?.spentMicrousd).toBe(500_000);
    expect(store.chatWeeklySpendMicrousd("api:anthropic-test", clock)).toBe(500_000);
    expect(store.monthSpend(clock).items.filter(i => i.microusd)).toMatchObject([{ microusd: 500_000, source: "estimated" }]);
    const rows = spendRows(store.handle, T0.toISOString(), clock.toISOString());
    expect(rows.filter(r => r.charge).map(r => r.charge)).toEqual([{ microusd: 500_000, basis: "estimated" }]);
    expect(rows.find(r => r.ref === `chat_turn:${unproved.step}`)).toMatchObject({ billing: "unproved", amount: null, charge: null });
    expect(rows.find(r => r.ref === `chat_turn:${keyed.step}`)?.billing).toBe("api-key");
    expect(api.again(500_000)).toEqual({ ok: false, reason: "over-budget" });
    store.setBudget({ scope: "installation", key: "", limitMicrousd: 999_999, hardStop: true }, "alex", clock);
    expect(api.again(1_000_000)).toEqual({ ok: false, reason: "monthly-budget" });
    store.setBudget({ scope: "installation", key: "", limitMicrousd: 1_000_001, hardStop: true }, "alex", clock);
    expect(api.again(1_000_000).ok).toBe(true);
    expect(store.openChatTurn({ approver: "bea", credentialKey: "api:anthropic-test", provider: "anthropic-api", model: "m",
      reservedMicrousd: 1, dailyTurns: 10, weeklyCeilingMicrousd: 1_000_000, deadlineMs: 30_000 }, clock)).toMatchObject({ reason: "over-budget" });
  });

  test("get_direct_chat_diff inspects clone changes and Ship readiness, and propose_direct_chat ship drafts a 1-click Ship handoff card", () => {
    const chatId = "0123456789abcdef0123456789abcdef";
    const diffCache = {
      changedFiles: ["src/hero.tsx", "src/hero.css"],
      diffText: "diff --git a/src/hero.tsx b/src/hero.tsx\n+export const Hero = () => <h1/>;\n",
      dirty: true,
    };
    store.handle.prepare(
      `INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, effort, diff_cache_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      chatId, "alex", who.generation, "Refactor hero layout", REPO, "/tmp/clone-hero", "toolroll/chat-hero", "abc123",
      "codex", "gpt-6-astra", "high", JSON.stringify(diffCache), T0.toISOString(), T0.toISOString(),
    );
    store.handle.prepare(
      `INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, assistant_text, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "turn-hero-1", chatId, 1, "Polish the hero", "/tmp/l.log", "/tmp/e.log",
      "completed", "Updated hero layout and spacing.", T0.toISOString(), T0.toISOString(),
    );

    const drafted: { kind: Parameters<Store["draftLeadProposal"]>[0]["kind"]; payload: Record<string, unknown> }[] = [];
    const ctx: LeadToolContext = {
      store,
      who,
      now: T0,
      step: 1,
      readDecisions: new Map(),
      draft: (kind, payload) => {
        drafted.push({ kind, payload });
        return drafted.length;
      },
    };

    const diffRes = executeLeadTool(ctx, "get_direct_chat_diff", { chat: chatId });
    expect(diffRes.ok).toBe(true);
    const diffBody = (diffRes as { ok: true; body: Record<string, unknown> }).body;
    expect(diffBody["changedFiles"]).toEqual(["src/hero.tsx", "src/hero.css"]);
    expect(diffBody["canShip"]).toBe(true);
    expect(diffBody["recommendedMode"]).toBe("keep-branch");
    expect(String(diffBody["patch"])).toContain("Hero");

    // get_recent_updates includes changedFilesCount and readyToShip for updated Direct Chats.
    const updates = executeLeadTool(ctx, "get_recent_updates", { hours: 24 });
    expect(updates.ok).toBe(true);
    const updatedChats = (updates as { ok: true; body: { directChatsUpdated: Record<string, unknown>[] } }).body.directChatsUpdated;
    expect(updatedChats[0]).toMatchObject({ chat: chatId, changedFilesCount: 2, readyToShip: true });

    // propose_direct_chat ship drafts a 1-click confirmation card that opens /direct-chats/<id>/ship on confirm.
    const shipDraft = executeLeadTool(ctx, "propose_direct_chat", { operation: "ship", chat: chatId });
    expect(shipDraft.ok).toBe(true);
    expect(drafted).toHaveLength(1);
    expect(drafted[0]!.payload["operation"]).toBe("direct_chat_ship");

    const sessionId = store.mintLeadSession({
      approver: who.name,
      approverGeneration: who.generation,
      credentialKey: "sub:claude",
      ceilingMicrousd: 0,
      ceilingDigest: who.ceilingDigest,
      termsDigest: "t".repeat(64),
    }, T0);
    const thread = store.openLeadThread(who.name, who.ceilingDigest, T0).thread;
    const turn = store.openLeadTurn({
      approver: who.name,
      session: sessionId,
      thread: thread.id,
      credentialKey: "sub:claude",
      reservedMicrousd: 0,
      dailyTurns: 100,
      weeklyCeilingMicrousd: 0,
      deadlineMs: 60_000,
      provider: "claude",
    }, T0);
    if (!turn.ok) throw new Error(turn.reason);
    const started = store.startLeadTurn(turn.id, T0);
    if (!started.ok) throw new Error("turn did not start");
    const proposalId = store.draftLeadProposal({
      thread: thread.id,
      turn: turn.id,
      ceilingDigest: who.ceilingDigest,
      kind: "action",
      payload: drafted[0]!.payload,
    }, T0);
    expect(store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 10, tokensOut: 10 }, T0)).toBe(true);
    const confirmed = confirmLeadProposal(store, who, proposalId, T0, { authority: "full", via: "web", person: true });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.href).toBe(`/direct-chats/${chatId}/ship`);
    }
    const archived = { ...diffCache, diffText: "diff --git a/k b/k\n@@ -1 +1 @@\n+shortTail==\n[a line was hidden]\n" +
      diffCache.diffText + "+partial " + "word ".repeat(50) };
    store.handle.prepare("UPDATE direct_chat_thread SET archived_at=?, diff_cache_json=? WHERE id=?")
      .run(T0.toISOString(), JSON.stringify(archived), chatId);
    const saved = executeLeadTool(ctx, "get_direct_chat_diff", { chat: chatId, max_patch_chars: 200 });
    expect(saved).toMatchObject({ ok: true, body: { patch: expect.stringContaining("Hero"), patchTruncated: true, canShip: false } });
    expect(JSON.stringify(saved)).not.toMatch(/shortTail|partial/);
  });
});
