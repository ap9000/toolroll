import { assignmentOf } from "./assignment.js";
import { noteAssignmentStatus } from "./assignment-status.js";
import { asTokenRequest, programSender, remoteWords } from "./remote-run.js";
import { historyFor } from "./lead.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { credentialKeyOf, TURN_WALL_CLOCK_MS } from "./converse.js";
import { proposalActGate, PROPOSAL_CHAT_REASON } from './lead-doors.js';
import { LEAD_ABORT_GRACE_MS, LEAD_FAILURE_COPY } from "./lead.js";
import { fileTaskProposal } from "./proposal.js";
import { leadTimeoutNotice, openStore, shortWriterWait, type ChatConfig, type Store } from "./store.js";
import type { SubscriptionLeadRunner } from "./subscription-chat.js";
import { createTeamRuntime } from "./team-runtime.js";
import type { TeamActor } from "./team-contract.js";

const T0 = new Date("2026-10-04T23:00:00.000Z");
const REPO = "/repo/team-stall";
const SUB: ChatConfig = { provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0, updatedAt: T0.toISOString(), updatedBy: "alex" };
const DIRECT = { ...SUB, provider: "anthropic-api", model: "claude-sonnet-5", weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 3, priceOutMicrousd: 15 } satisfies ChatConfig;
const reply = (text: string, calls: { id: string; name: string; args: Record<string, unknown> }[] = []) =>
  ({ ok: true as const, answer: { text, calls, tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null } });

// Release check 2438: in a shared conversation the lead proposed, never finished its reply, and the next message got no answer.
describe("a shared conversation's turn that never finishes", () => {
  let dir: string;
  let store: Store;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "so-team-stall-"));
    store = openStore(":memory:");
    store.saveApprover("alex", "h".repeat(64), T0);
    const filed = fileTaskProposal(store, { id: "digest", title: "wire the nightly digest", repo: REPO, filedVia: "cli" }, T0);
    if (!filed.ok) throw new Error(filed.reason);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a token waking one team runtime never names its account in another private thread", async () => {
    store.saveApprover("bob", "b".repeat(64), T0);
    const calls: { text: string; sender: string | null; remote: boolean }[] = [];
    const runtime = createTeamRuntime({ store, repos: () => [REPO], evidenceRoot: dir, provider: () => ({ config: SUB, key: null }), clock: () => T0,
      subscriptionRunner: async input => {
        calls.push({ text: input.history.filter(row => row.role === "operator").map(row => row.text).join("\n"), sender: programSender(), remote: remoteWords() });
        return reply("Done");
      } });
    const room = async (name: string) => {
      const actor = { name, generation: store.accountOf(name)!.generation };
      const lead = await runtime.execute(actor, { operation: "create-lead", args: { name: "Lead " + name, projects: [REPO] } });
      const { leadId } = lead.result as { leadId: string };
      const created = await runtime.execute(actor, { operation: "create-conversation", args: { leadId, title: "Plans", visibility: "private", projects: [REPO] } });
      const { conversationId, threadId } = created.result as { conversationId: string; threadId: number };
      expect(await runtime.execute(actor, { operation: "authorize", args: { conversationId, termsDigest: created.snapshot!.chatAuthorization!.termsDigest } })).toMatchObject({ ok: true });
      return { actor, leadId, conversationId, threadId };
    };
    try {
      const bob = await room("bob"), alex = await room("alex");
      expect(await runtime.execute(bob.actor, { operation: "follow", args: { conversationId: bob.conversationId, enabled: true } })).toMatchObject({ ok: true });
      expect(runtime.domain.recordTaskOwner("digest", bob.leadId, bob.conversationId, bob.actor, T0)).toBe(true);
      const task = assignmentOf(store, "digest", T0, { principal: "operator", repos: [REPO] })!;
      expect(noteAssignmentStatus(store, { ...task, state: "cancelled" }, T0)).not.toBeNull();
      await asTokenRequest(() => runtime.execute(alex.actor, { operation: "send", args: { conversationId: alex.conversationId, text: "Check work", requestId: "trigger" } }), "alex");
      await vi.waitFor(() => expect(calls.length).toBe(2));
      const update = calls.find(call => call.text.includes("nightly digest"))!;
      expect.soft(update).toMatchObject({ sender: null, remote: false });
      expect.soft(update.text).not.toContain("alex");
      expect.soft(update.text).toContain("From Toolroll:");
      expect.soft(historyFor(store, bob.threadId, undefined, true).find(row => row.role === "operator")?.text).toContain("From Toolroll:");
      expect.soft(store.listLeadMessages(bob.threadId, 10).find(row => row.role === "operator")?.activity).toBe("Automatic update");
      expect.soft(calls.find(call => call !== update)?.text).toContain("From program for alex:");
    } finally { await runtime.close(); }
  });

  test.each(['ended', 'generation', 'credential', 'ceiling', 'terms', 'daily', 'model', 'weekly', 'price', 'rotated-key', 'missing-key', 'missing-provider'])(
    'runtime and door reject the same stale team grant: %s', async change => {
      const granted = { config: { ...DIRECT }, key: 'test-key' as string | null };
      let live: typeof granted | null = granted;
      const provider = () => live;
      const runtime = createTeamRuntime({ store, repos: () => [REPO], evidenceRoot: dir, provider, clock: () => T0 });
      const actor = { name: 'alex', generation: store.accountOf('alex')!.generation };
      const lead = await runtime.execute(actor, { operation: 'create-lead', args: { name: 'Launch lead', projects: [REPO] } });
      const leadId = (lead.result as { leadId: string }).leadId;
      const created = await runtime.execute(actor, { operation: 'create-conversation', args: { leadId, title: 'Launch', visibility: 'team', projects: [REPO] } });
      const conversation = created.snapshot!.selected!;
      const terms = created.snapshot!.chatAuthorization!;
      expect(await runtime.execute(actor, { operation: 'authorize', args: { conversationId: conversation.id, termsDigest: terms.termsDigest } })).toMatchObject({ ok: true });
      const grant = () => runtime.execute(actor, { operation: 'show', args: { conversationId: conversation.id } });
      expect((await grant()).snapshot!.chatAuthorization!.enabled).toBe(true);
      expect(proposalActGate(store, actor, conversation.threadId, T0, provider)).toEqual({ ok: true });
      // No live credential resolver means direct grants fail closed.
      expect(proposalActGate(store, actor, conversation.threadId, T0)).toMatchObject({ ok: false, said: PROPOSAL_CHAT_REASON });
      const session = store.teamMateSession(actor.name, conversation.threadId)!;
      if (change === 'ended') store.handle.prepare('UPDATE lead_session SET ended_at=? WHERE id=?').run(T0.toISOString(), session.id);
      if (change === 'generation') store.handle.prepare('UPDATE lead_session SET approver_generation=approver_generation+1 WHERE id=?').run(session.id);
      if (change === 'credential') store.handle.prepare('UPDATE lead_session SET credential_key=? WHERE id=?').run(credentialKeyOf('anthropic-api', 'other-key'), session.id);
      if (change === 'ceiling') store.handle.prepare('UPDATE lead_session SET ceiling_digest=? WHERE id=?').run('different-projects', session.id);
      if (change === 'terms') store.handle.prepare('UPDATE lead_session SET terms_digest=? WHERE id=?').run('old-terms', session.id);
      if (change === 'daily') granted.config.dailyTurns++;
      if (change === 'model') granted.config.model = 'different-model';
      if (change === 'weekly') granted.config.weeklyCeilingMicrousd++;
      if (change === 'price') granted.config.priceOutMicrousd++;
      if (change === 'rotated-key') granted.key = 'rotated-key';
      if (change === 'missing-key') granted.key = null;
      if (change === 'missing-provider') live = null;
      expect((await grant()).snapshot!.chatAuthorization!.enabled).toBe(false);
      expect(proposalActGate(store, actor, conversation.threadId, T0, provider)).toEqual({ ok: false, reason: 'session-ended', said: PROPOSAL_CHAT_REASON });
      await runtime.close();
    });

  test("a team thread counts once and must fit each project it covers", async () => {
    const projects = [REPO, "/repo/second"];
    const config = DIRECT;
    const runtime = createTeamRuntime({ store, repos: () => projects, evidenceRoot: dir, provider: () => ({ config, key: "key" }), clock: () => T0 });
    const actor = { name: "alex", generation: store.accountOf("alex")!.generation };
    const lead = await runtime.execute(actor, { operation: "create-lead", args: { name: "Launch", projects } });
    const leadId = (lead.result as { leadId: string }).leadId;
    const created = await runtime.execute(actor, { operation: "create-conversation", args: { leadId, title: "Plans", visibility: "team", projects } });
    const { id, threadId } = created.snapshot!.selected!;
    await runtime.execute(actor, { operation: "authorize", args: { conversationId: id, termsDigest: created.snapshot!.chatAuthorization!.termsDigest } });
    const session = store.teamMateSession(actor.name, threadId)!;
    for (const key of projects) store.setBudget({ scope: "project", key, limitMicrousd: key === REPO ? 2_000_000 : 600_000, hardStop: true }, actor.name, T0);
    const open = (reservedMicrousd: number) => store.openLeadTurn({ approver: actor.name, thread: threadId, session: session.id, credentialKey: session.credentialKey,
      provider: config.provider, reservedMicrousd, dailyTurns: 50, weeklyCeilingMicrousd: config.weeklyCeilingMicrousd, deadlineMs: 60_000 }, T0);
    expect.soft(open(600_001)).toMatchObject({ reason: "monthly-budget" });
    expect.soft(open(600_000).ok).toBe(true);
    expect(store.monthSpend(T0).items.filter(i => i.kind === "chat")).toHaveLength(1);
    expect(store.monthSpend(T0).budgets.map(b => b.spentMicrousd)).toEqual([600_000, 600_000]);
    const { runOperate } = await import("./operate.js");
    const databaseFile = join(dir, "team.db");
    store.handle.prepare("VACUUM INTO ?").run(databaseFile);
    for (const project of [...projects, "/repo/unrelated"]) {
      const lines: string[] = [];
      await runOperate("spend", ["--json", "--project", project], line => lines.push(line), { databaseFile, now: T0 });
      expect.soft(JSON.parse(lines.join("")), lines.join("")).toMatchObject({ ok: true, totalMicrousd: projects.includes(project) ? 600_000 : 0 });
    }
    // A Grok Bot that can see only one of the team's projects sees none of its cost, with or without --project.
    const { withActor } = await import("./actor.js");
    for (const [access, total] of [[[REPO], 0], [projects, 600_000]] as const) {
      const limited = openStore(databaseFile);
      limited.handle.prepare("UPDATE approver SET projects_json=? WHERE name=?").run(JSON.stringify(access), actor.name);
      limited.close();
      for (const filter of [[], ["--project", REPO]]) {
        const lines: string[] = [];
        await withActor({ account: actor.name, lead: false, grok: true }, () => runOperate("spend", ["--json", ...filter], line => lines.push(line), { databaseFile, now: T0 }));
        expect.soft(JSON.parse(lines.join("")), `${access.length} ${filter.join(" ")}`).toMatchObject({ ok: true, totalMicrousd: total });
      }
    }
    await runtime.close();
  });

  test("team admission treats dailyTurns 0 as no daily limit and still blocks at a positive cap", async () => {
    const uncapped: ChatConfig = { ...SUB, dailyTurns: 0 };
    let current = uncapped;
    const runtime = createTeamRuntime({ store, repos: () => [REPO], evidenceRoot: dir, provider: () => ({ config: current, key: null }), clock: () => T0 });
    const actor: TeamActor = { name: "alex", generation: store.accountOf("alex")!.generation };
    const leadId = ((await runtime.execute(actor, { operation: "create-lead", args: { name: "Launch lead", projects: [REPO] } })).result as { leadId: string }).leadId;
    const created = await runtime.execute(actor, { operation: "create-conversation", args: { leadId, title: "Launch", visibility: "team", projects: [REPO] } });
    const conversationId = (created.result as { conversationId: string }).conversationId;
    expect(await runtime.execute(actor, { operation: "authorize", args: { conversationId, termsDigest: created.snapshot!.chatAuthorization!.termsDigest } })).toMatchObject({ ok: true });
    // Record a completed turn today: cap 0 still has no waitingReason.
    const opened = store.openChatTurn({ approver: "alex", credentialKey: "sub", provider: "claude-subscription", model: "default", reservedMicrousd: 0, dailyTurns: 0, weeklyCeilingMicrousd: 0, deadlineMs: 60_000 }, T0);
    if (!opened.ok) throw new Error("unreachable");
    const started = store.startChatTurn(opened.id, T0);
    if (!started.ok) throw new Error("unreachable");
    store.finalizeChatTurn(opened.id, started.generation, { state: "answered", tokensIn: 1, tokensOut: 1, settledMicrousd: 0, unknownSpend: false }, T0);
    expect((await runtime.execute(actor, { operation: "show", args: { conversationId } })).snapshot!.chatAuthorization!.waitingReason).toBeUndefined();
    // Positive cap at limit blocks admission.
    current = { ...SUB, dailyTurns: 1 };
    const refreshed = await runtime.execute(actor, { operation: "show", args: { conversationId } });
    expect(await runtime.execute(actor, { operation: "authorize", args: { conversationId, termsDigest: refreshed.snapshot!.chatAuthorization!.termsDigest } })).toMatchObject({ ok: true });
    expect((await runtime.execute(actor, { operation: "show", args: { conversationId } })).snapshot!.chatAuthorization!.waitingReason).toContain("daily chat limit");
    await runtime.close();
  });

  test.each(["claude-subscription", "gemini-subscription"] as const)("%s ends at its deadline with its proposal and answers the queued next message", async provider => {
    const signals: AbortSignal[] = [];
    let hung!: () => void;
    const hanging = new Promise<void>(resolve => { hung = resolve; });
    const subscriptionRunner: SubscriptionLeadRunner = request => {
      signals.push(request.signal!);
      if (signals.length === 1) return Promise.resolve(reply("Holding it.", [{ id: "h1", name: "propose_hold", args: { task: "digest", reason: "not this week" } }]));
      if (signals.length === 2) { hung(); return new Promise(() => undefined); }
      return Promise.resolve(reply("Nothing else needs you."));
    };
    const runtime = createTeamRuntime({ store, repos: () => [REPO], evidenceRoot: dir, provider: () => ({ config: { ...SUB, provider }, key: null }), subscriptionRunner, clock: () => T0, capacity: 1 });
    const actor: TeamActor = { name: "alex", generation: store.accountOf("alex")!.generation };
    const leadId = ((await runtime.execute(actor, { operation: "create-lead", args: { name: "Launch lead", projects: [REPO] } })).result as { leadId: string }).leadId;
    const created = await runtime.execute(actor, { operation: "create-conversation", args: { leadId, title: "Launch", visibility: "team", projects: [REPO] } });
    const conversationId = (created.result as { conversationId: string }).conversationId;
    const terms = created.snapshot!.chatAuthorization!;
    expect(await runtime.execute(actor, { operation: "authorize", args: { conversationId, termsDigest: terms.termsDigest } })).toMatchObject({ ok: true });
    const send = (text: string, requestId: string) => runtime.execute(actor, { operation: "send", args: { conversationId, text, requestId } });
    expect(await send("hold the nightly digest", "first")).toMatchObject({ ok: true });
    expect(await send("anything else?", "second")).toMatchObject({ ok: true });
    const statuses = () => runtime.domain.snapshot(actor, conversationId).messages.map(one => [one.role, one.status, one.error]);

    await runtime.pass();
    await hanging;
    // The second message waits behind the running one.
    await runtime.pass();
    expect(statuses()).toEqual([["operator", "running", null], ["operator", "queued", null]]);

    await vi.advanceTimersByTimeAsync(TURN_WALL_CLOCK_MS);
    expect(signals[1]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(LEAD_ABORT_GRACE_MS);
    // One plain notice in the thread (none repeated on the message), and the proposal it made.
    expect(statuses()).toEqual([["operator", "failed", null], ["operator", "queued", null], ["assistant", "answered", null]]);
    const view = runtime.domain.snapshot(actor, conversationId);
    expect(view.messages[2]).toMatchObject({ text: leadTimeoutNotice(true), turnId: view.messages[0]?.turnId });
    const proposals = (await runtime.execute(actor, { operation: "send", args: { conversationId, text: "anything else?", requestId: "second" } })).snapshot?.proposals;
    expect(proposals).toMatchObject([{ state: "pending", href: expect.stringContaining("proposal=") }]);

    // Older workers marked a missing usage report uncertain even with a saved terminal receipt.
    if (provider === "gemini-subscription") store.handle.prepare("UPDATE team_message SET status = 'uncertain' WHERE status = 'failed'").run();
    await runtime.pass();
    await vi.waitFor(() => expect(statuses()).toHaveLength(4));
    expect(statuses()[0]).toEqual(["operator", "failed", null]);
    expect(statuses()[1]).toEqual(["operator", "answered", null]);
    expect(runtime.domain.snapshot(actor, conversationId).messages.at(-1)).toMatchObject({ role: "assistant", text: "Nothing else needs you." });
    // Simulate recovery after a claim loses access, then a stale binding to another message's turn.
    const [first, second] = runtime.domain.snapshot(actor, conversationId).messages;
    store.handle.prepare("UPDATE team_message SET status='uncertain', author_generation=author_generation+1 WHERE turn_id=?").run(second!.turnId);
    runtime.domain.reconcileFinished(T0);
    expect.soft(statuses()[1]).toEqual(["operator", "answered", null]);
    store.handle.prepare("UPDATE team_message SET status='uncertain', turn_id=? WHERE turn_id=?").run(second!.turnId, first!.turnId);
    expect.soft(runtime.domain.reconcileFinished(T0)).toBe(0);
    store.handle.prepare("UPDATE team_message SET status='running', turn_id=? WHERE request_id='first'").run(first!.turnId);
    store.handle.prepare("UPDATE mate_turn SET failure_reason='provider-error', failure_detail='lost' WHERE id=?").run(first!.turnId);
    runtime.domain.reconcileFinished(T0);
    expect(statuses()[0]).toEqual(["operator", "failed", LEAD_FAILURE_COPY.lost]);
    store.handle.prepare("UPDATE team_message SET status='uncertain' WHERE request_id='first'").run();
    store.handle.prepare("UPDATE mate_turn SET failure_reason='stopped', failure_detail=NULL WHERE id=?").run(first!.turnId);
    runtime.domain.reconcileFinished(T0);
    expect(statuses()[0]).toEqual(["operator", "failed", LEAD_FAILURE_COPY.stopped]);
    // A replayed receipt for another message cannot finish a new claim.
    await send("check again", "third");
    const claim = runtime.domain.claimNext("worker", T0)!;
    runtime.domain.finish(claim, { status: "answered", turnId: second!.turnId! }, T0);
    expect(statuses().at(-1)?.[1]).toBe("uncertain");
    await runtime.close();
  });
});

// Restyling the workbench is the person's own conversation's: a shared team conversation's lead is refused, in words,
// and nothing is written (view-tools.ts; the team runtime never hands a lead turn the writer).
describe("a shared conversation never restyles the workbench", () => {
  let dir: string;
  let store: Store;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "so-team-view-"));
    store = openStore(":memory:");
    store.saveApprover("alex", "h".repeat(64), T0);
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("toolroll_view_set from a team conversation's lead is refused and the history holds no change", async () => {
    const requests: { history: unknown; data: string }[] = [];
    const subscriptionRunner: SubscriptionLeadRunner = request => {
      requests.push({ history: request.history, data: request.dataDocument });
      if (requests.length === 1) return Promise.resolve(reply("", [{ id: "f1", name: "find_tools", args: { query: "restyle the workbench theme" } }]));
      if (requests.length === 2) return Promise.resolve(reply("", [{ id: "v1", name: "toolroll_view_set", args: { theme: "light" } }]));
      return Promise.resolve(reply("I can't from here."));
    };
    const runtime = createTeamRuntime({ store, repos: () => [REPO], evidenceRoot: dir, provider: () => ({ config: SUB, key: null }), subscriptionRunner, clock: () => T0, capacity: 1 });
    const actor: TeamActor = { name: "alex", generation: store.accountOf("alex")!.generation };
    const leadId = ((await runtime.execute(actor, { operation: "create-lead", args: { name: "Launch lead", projects: [REPO] } })).result as { leadId: string }).leadId;
    const created = await runtime.execute(actor, { operation: "create-conversation", args: { leadId, title: "Launch", visibility: "team", projects: [REPO] } });
    const conversationId = (created.result as { conversationId: string }).conversationId;
    expect(await runtime.execute(actor, { operation: "authorize", args: { conversationId, termsDigest: created.snapshot!.chatAuthorization!.termsDigest } })).toMatchObject({ ok: true });
    expect(await runtime.execute(actor, { operation: "send", args: { conversationId, text: "make my workbench light", requestId: "view" } })).toMatchObject({ ok: true });
    await runtime.pass();
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(JSON.stringify(requests[0]!.history)).not.toContain("Launch lead");
    expect(requests[0]!.data).toContain("Launch lead");
    expect(JSON.stringify(requests[2]!.history)).toContain("person's own conversation in the console on this computer");
    expect(store.handle.prepare("SELECT count(*) AS n FROM action_ledger WHERE action = 'workbench look changed'").get()?.["n"]).toBe(0);
    await runtime.close();
  });
});

// Another process writing to the database at the moment the thread has to. Until a message has its turn nothing was
// sent, so it goes back in line; after that its turn's record settles it, and it is never sent again.
describe("a shared conversation's message that meets a busy database", () => {
  test.each([
    ["before anything was sent", false, { status: "answered", sent: 1 }],
    ["before anything was sent", true, { status: "cancelled", sent: 0 }],
    ["after the answer was saved", false, { status: "answered", sent: 1 }],
    ["while the answer came in", false, { status: "answered", sent: 1 }],
    ["each time the answer was saved", false, { status: "uncertain", sent: 1 }],
  ] as const)("%s (its author stopped it: %s)", async (moment, stopped, wanted) => {
    const dir = mkdtempSync(join(tmpdir(), "so-team-busy-")), file = join(dir, "orders.db"), store = openStore(file);
    store.saveApprover("alex", "h".repeat(64), T0);
    shortWriterWait(store, 1);
    const other = new DatabaseSync(file);
    let armed = false, sent = 0;
    // The wait for the answer's save is the turn's own deadline: time goes past it once the message was seen running.
    const real = performance.now.bind(performance), time = vi.spyOn(performance, "now");
    let ahead = 0;
    time.mockImplementation(() => real() + ahead);
    const hold = (now: typeof moment) => { if (armed && now === moment) { armed = false; other.exec("BEGIN IMMEDIATE"); } };
    const saveAnswer = store.finalizeLeadTurn.bind(store);
    store.finalizeLeadTurn = (...given) => { hold("while the answer came in"); if (moment === "each time the answer was saved") { armed = false; throw Object.assign(new Error("database is locked"), { errcode: 5 }); } const saved = saveAnswer(...given); hold("after the answer was saved"); return saved; };
    const runtime = createTeamRuntime({ store, repos: () => [REPO], evidenceRoot: dir, clock: () => T0, provider: () => ({ config: SUB, key: null }),
      subscriptionRunner: async () => { sent++; return reply("Answered."); } });
    try {
      const actor: TeamActor = { name: "alex", generation: store.accountOf("alex")!.generation };
      const leadId = ((await runtime.execute(actor, { operation: "create-lead", args: { name: "Launch lead", projects: [REPO] } })).result as { leadId: string }).leadId;
      const created = await runtime.execute(actor, { operation: "create-conversation", args: { leadId, title: "Launch", visibility: "team", projects: [REPO] } });
      const conversationId = created.snapshot!.selected!.id;
      await runtime.execute(actor, { operation: "authorize", args: { conversationId, termsDigest: created.snapshot!.chatAuthorization!.termsDigest } });
      const message = () => runtime.domain.snapshot(actor, conversationId).messages.find(one => one.role === "operator")!;
      // The first thing a claimed message's run asks: its claim is saved, and nothing else is yet.
      const current = runtime.domain.current.bind(runtime.domain);
      runtime.domain.current = claim => { const answer = current(claim); hold("before anything was sent"); return answer; };
      armed = true;
      const said = await runtime.execute(actor, { operation: "send", args: { conversationId, text: "anything new?", requestId: "first" } });
      expect(said).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(armed).toBe(false));
      await vi.waitFor(() => expect(message()).toMatchObject({ status: "running", error: null }));
      await new Promise(resolve => setImmediate(resolve));
      if (other.isTransaction) other.exec("ROLLBACK");
      if (moment === "each time the answer was saved") ahead = 300_000;
      if (stopped) await runtime.execute(actor, { operation: "stop", args: { conversationId, messageId: message().id } });
      await vi.waitFor(async () => { await runtime.pass(); expect(message().status).toBe(wanted.status); });
      await runtime.pass();
      expect(message()).toMatchObject({ status: wanted.status, error: wanted.status === "answered" ? null : wanted.status === "cancelled" ? "Stopped." : expect.stringContaining("Check the saved activity") });
      expect(sent).toBe(wanted.sent);
    } finally { time.mockRestore(); if (other.isTransaction) other.exec("ROLLBACK"); await runtime.close(); other.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
