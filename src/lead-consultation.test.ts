import { createTeamRuntime } from "./team-runtime.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { existsSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { consultationFixture } from "../test/consultation.js";
import { answerConsultation, confirmAndDispatchConsultation, consultationCards, declineConsultation, listConsultations, proposeConsultation, readConsultation } from "./lead-consultation.js";
import { verifyApproverStanding } from "./principal.js";
import { openStore } from "./store.js";

let f: ReturnType<typeof consultationFixture>;
beforeEach(() => { f = consultationFixture(); });
afterEach(() => f.dispose());
const reply = { summary: "Tax is included.", recommendations: ["Check discounts."] };

test("a Lead shares only the common projects after confirmation, with one durable attributed reply", () => {
  const { ctx, input, design, security, root } = f;
  const source = { ...ctx, thread: design.threadId }, destination = { ...ctx, thread: security.threadId };
  const row = proposeConsultation(source, input);
  expect(row).toMatchObject({ status: "proposed", projectIds: ["/shop"], depth: 1, audienceNote: expect.stringMatching(/Shared/) });
  expect(listConsultations(destination)).toEqual([]);
  expect(() => answerConsultation(destination, row.id, reply)).toThrow();
  expect(() => confirmAndDispatchConsultation(source, row.id)).toThrow();
  expect(proposeConsultation(source, input)).toEqual(row);
  expect(() => proposeConsultation(source, { ...input, purpose: "continue" })).toThrow();
  const sent = confirmAndDispatchConsultation(ctx, row.id);
  expect(confirmAndDispatchConsultation(ctx, row.id)).toEqual(sent);
  expect(listConsultations(destination)).toEqual([sent]);
  expect(() => answerConsultation(source, row.id, reply)).toThrow();
  const answer = answerConsultation(destination, row.id, reply);
  expect(answer).toMatchObject({ status: "answered", answer: { ...reply, author: "Security", answeredAt: ctx.now.toISOString() } });
  expect(answerConsultation({ ...destination, now: new Date(ctx.now.getTime() + 1) }, row.id, reply)).toEqual(answer);
  expect(() => answerConsultation(destination, row.id, { ...reply, summary: "Changed" })).toThrow();
  const db = openStore(join(root, "orders.db"));
  try { expect(listConsultations({ ...source, store: db })).toEqual([answer]); } finally { db.close(); }
  const dir = join(root, "consultations");
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, readdirSync(dir)[0]!)).mode & 0o777).toBe(0o600);
  for (const table of ["lead_message", "lead_proposal", "run"]) expect(ctx.store.handle.prepare("SELECT count(*) AS n FROM " + table).get()?.n).toBe(0);
});

test("private personal and named threads, and an active or settled task keep their own identity", () => {
  const { ctx, input, personal, design, security, task, run } = f;
  const lead = { kind: "lead", leadId: "lead:" + personal.id };
  const result = run();
  for (const [i, pair] of [[lead, security.thread], [design.thread, lead], [security.lead, task], [task, design.lead]].entries()) {
    const row = proposeConsultation(ctx, { ...input, source: pair[0], destination: pair[1], requestId: "pair-" + i });
    confirmAndDispatchConsultation(ctx, row.id);
    const answer = answerConsultation(ctx, row.id, reply);
    if (i >= 2) expect(answer).toMatchObject({ taskId: "checkout", runId: result, resultId: String(result), answer: { candidateDigest: row.candidateDigest } });
    expect(answer.source.kind).toBe(pair[0]!.kind);
  }
  const running = run();
  ctx.store.handle.prepare("UPDATE run SET finished_at=NULL,outcome=NULL WHERE id=?").run(running);
  expect(proposeConsultation(ctx, { ...input, destination: task })).toMatchObject({ runId: running, resultId: String(result) });
});

test.each(["head", "result", "policy", "audience"])("%s drift invalidates confirmation and delivery, including a saved answer", change => {
  const { ctx, input, task, run, security } = f;
  run();
  const rows = ["pending", "waiting", "answered"].map(requestId => proposeConsultation(ctx, { ...input, taskId: task.taskId, requestId }));
  const [pending, waiting, answered] = rows.map(row => row.id) as [string,string,string];
  for (const id of [waiting, answered]) confirmAndDispatchConsultation(ctx, id);
  answerConsultation(ctx, answered, reply);
  if (change === "head") ctx.store.handle.exec("UPDATE run SET head_revision='def'");
  if (change === "result") run();
  if (change === "policy") ctx.store.handle.prepare("UPDATE team_lead SET revision=revision+1 WHERE id=?").run(security.lead.leadId);
  if (change === "audience") ctx.store.handle.prepare("UPDATE team_participant SET revision=revision+1 WHERE conversation=?").run(security.thread.conversationId);
  expect(() => confirmAndDispatchConsultation(ctx, pending)).toThrow();
  expect(() => answerConsultation(ctx, waiting, reply)).toThrow();
  for (const row of rows) {
    const stale = readConsultation(ctx, row.id);
    expect(stale.status).toBe("stale");
    expect(stale.answer).toBeUndefined();
  }
});

test.each(["membership", "account", "project", "lead"])("%s revocation denies all retrieval and delivery", change => {
  const { ctx, input, security } = f;
  const pending = proposeConsultation(ctx, input), sent = proposeConsultation(ctx, { ...input, requestId: "sent" });
  confirmAndDispatchConsultation(ctx, sent.id);
  if (change === "membership") ctx.store.handle.prepare("UPDATE team_participant SET active=0 WHERE conversation=?").run(security.thread.conversationId);
  if (change === "lead") ctx.store.handle.prepare("UPDATE team_lead_member SET active=0 WHERE lead=?").run(security.lead.leadId);
  if (change === "project") ctx.store.forgetProject("/shop");
  if (change === "account") expect(ctx.store.setAccountProjects("alex", ["/web"], "lee", ctx.now).ok).toBe(true);
  expect(() => confirmAndDispatchConsultation(ctx, pending.id)).toThrow();
  expect(() => readConsultation(ctx, sent.id)).toThrow();
  expect(() => answerConsultation(ctx, sent.id, reply)).toThrow();
  if (change !== "account") expect(listConsultations(ctx)).toEqual([]);
});

test("a new room member cannot inherit an earlier brief, even with access to both rooms", () => {
  const { ctx, input, security, room, team, actor, repos } = f;
  const source = room("Release", ["/shop"], "team");
  const row = proposeConsultation(ctx, { ...input, source: source.thread });
  confirmAndDispatchConsultation(ctx, row.id);
  const proof = verifyApproverStanding(ctx.store, "lee", ctx.store.accountOf("lee")!.generation, repos, "personal");
  if (!proof.ok) throw Error(proof.reason);
  const other = { ...ctx, who: proof.who };
  expect(() => readConsultation(other, row.id)).toThrow();
  for (const place of [source, security]) {
    expect(team.execute(actor, { operation: "member", args: { conversationId: place.thread.conversationId,
      expectedRevision: 1, expectedLeadRevision: 1, joinLead: true, role: "contributor", account: "lee" } }, ctx.now).ok).toBe(true);
  }
  expect(listConsultations(other)).toEqual([]);
  expect(() => answerConsultation(other, row.id, reply)).toThrow();
  expect(readConsultation(ctx, row.id).status).toBe("stale");
});

test("no recursion, impersonation, out-of-scope references, transcripts or secrets", () => {
  const { ctx, input, security, room } = f;
  const other = room("Payments", ["/payments"], "private");
  expect(() => proposeConsultation({ ...ctx, depth: 1 }, input)).toThrow();
  expect(() => proposeConsultation({ ...ctx, thread: security.threadId }, input)).toThrow();
  for (const fields of [{ destination: other.lead }, { destination: { ...security.lead, leadId: "wrong" } },
    { projectIds: ["/payments"] }, { taskId: "unknown" }, { runId: 1 }, { resultId: "bad" }, { depth: 1 },
    { requestedBy: "lee" }, { session: "unsafe" }, { brief: { ...input.brief, userWords: "private" } },
    ...["password=private", "Bearer credential", "ghp_" + "a".repeat(36), "User: private", "a".repeat(1001)].map(objective => ({ brief: { ...input.brief, objective } }))])
    expect(() => proposeConsultation(ctx, { ...input, ...fields })).toThrow();
  const row = proposeConsultation(ctx, input);
  confirmAndDispatchConsultation(ctx, row.id);
  for (const fields of [{ author: "lee" }, { approved: true }, { recommendations: ["token=private"] }, { candidateDigest: "a".repeat(64) }])
    expect(() => answerConsultation(ctx, row.id, { ...reply, ...fields })).toThrow();
  expect(readConsultation(ctx, row.id).status).toBe("dispatched");
});

test("a full inbox preserves live requests and reclaims an expired receipt after its retry window", () => {
  const { ctx, input, root } = f;
  for (let index = 0; index < 256; index++) proposeConsultation(ctx, { ...input, requestId: "request-" + index });
  expect(() => proposeConsultation(ctx, input)).toThrow(/full/);
  const later = { ...ctx, now: new Date(ctx.now.getTime() + 32 * 86400000) };
  const next = proposeConsultation(later, input);
  expect(proposeConsultation(later, input)).toEqual(next);
  expect(readdirSync(join(root, "consultations"))).toHaveLength(256);
});

test("declined or expired requests never dispatch", () => {
  const { ctx, input } = f;
  const row = proposeConsultation(ctx, input);
  expect(declineConsultation(ctx, row.id).status).toBe("declined");
  expect(() => confirmAndDispatchConsultation(ctx, row.id)).toThrow();
  const pending = proposeConsultation(ctx, { ...input, requestId: "late" });
  expect(readConsultation({ ...ctx, now: new Date(pending.expiresAt) }, pending.id).status).toBe("expired");
  expect(() => confirmAndDispatchConsultation(ctx, pending.id)).toThrow();
});

test("a redirected private store cannot receive a brief, and display reads stay read-only", () => {
  expect(listConsultations({ ...f.ctx, display: true })).toEqual([]);
  expect(existsSync(join(f.root, "consultations"))).toBe(false);
  const { ctx, input, task, run } = f;
  run();
  const toTask = proposeConsultation(ctx, { ...input, destination: task, requestId: "task-display" });
  confirmAndDispatchConsultation(ctx, toTask.id);
  expect(consultationCards(ctx.store, ctx.who, ctx.now, null, task.taskId)).toMatchObject({ consultations: [{ id: toTask.id, status: "dispatched" }] });
  ctx.store.handle.exec("UPDATE run SET head_revision='changed'");
  const before = ctx.store.handle.prepare("SELECT total_changes() AS n").get();
  expect(consultationCards(ctx.store, ctx.who, ctx.now, null, task.taskId)).toEqual({});
  expect(ctx.store.handle.prepare("SELECT total_changes() AS n").get()).toEqual(before);
  const bad = consultationFixture();
  try {
    symlinkSync(bad.root, join(bad.root, "consultations"));
    expect(() => proposeConsultation(bad.ctx, bad.input)).toThrow();
    expect(consultationCards(bad.ctx.store, bad.ctx.who, bad.ctx.now, bad.design.threadId)).toEqual({ consultations: null });
  } finally { bad.dispose(); }
});

test("named Lead tools carry one person-confirmed brief and the reply across live turns", async () => {
  const { ctx: { store, now }, actor, design, security, input, repos, root } = f;
  const config = { provider: "claude-subscription" as const, model: "default", dailyTurns: 10, weeklyCeilingMicrousd: 0,
    priceInMicrousd: 0, priceOutMicrousd: 0, updatedAt: now.toISOString(), updatedBy: actor.name };
  const calls: { name: string; args: Record<string, unknown> }[][] = [];
  const runtime = createTeamRuntime({ store, repos: () => repos, evidenceRoot: root, clock: () => now,
    provider: () => ({ config, key: null }), subscriptionRunner: async () => {
      const next = calls.shift() ?? [];
      return { ok: true, answer: { text: next.length ? "" : "Check the request in Chat.", calls: next.map((one, i) => ({ ...one, id: "call" + i })),
        tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null } };
    } });
  const show = async (conversationId: string) => (await runtime.execute(actor, { operation: "show", args: { conversationId } })).snapshot!;
  async function send(conversationId: string, text: string) {
    const view = await show(conversationId);
    expect((await runtime.execute(actor, { operation: "authorize", args: { conversationId, termsDigest: view.chatAuthorization!.termsDigest } })).ok).toBe(true);
    expect((await runtime.execute(actor, { operation: "send", args: { conversationId, text, requestId: "message-" + conversationId } })).ok).toBe(true);
    await runtime.pass();
    await vi.waitFor(() => expect(runtime.domain.snapshot(actor, conversationId).messages.at(-1)?.status).toBe("answered"));
  }
  try {
    calls.push([{ name: "find_tools", args: { query: "ask_advice" } }], [{ name: "ask_advice", args: {
      purpose: "review", destination: { kind: "lead", leadId: "Security" }, brief: input.brief, requestId: "review-tax" } }], []);
    await send(design.thread.conversationId, "Ask Security to review checkout totals.");
    const request = (await show(design.thread.conversationId)).consultations?.[0];
    expect(request).toMatchObject({ status: "proposed", destination: security.lead });
    expect((await show(security.thread.conversationId)).consultations).toBeUndefined();
    const id = request!.id;
    confirmAndDispatchConsultation(f.ctx, id);
    expect((await show(security.thread.conversationId)).consultations?.[0]?.status).toBe("dispatched");
    calls.push([{ name: "find_tools", args: { query: "list_advice,read_advice,give_advice" } }],
      [{ name: "list_advice", args: {} }, { name: "read_advice", args: { id } }],
      [{ name: "give_advice", args: { id, ...reply } }], []);
    await send(security.thread.conversationId, "Review the checkout request and send your advice.");
    expect((await show(design.thread.conversationId)).consultations).toMatchObject([{ id, status: "answered", answer: { ...reply, author: "Security" } }]);
  } finally { await runtime.close(); }
});
