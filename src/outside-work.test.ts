/** Tasks from GitHub, Linear, webhooks and other outside events always ask before they start (task-source.ts). */
import { executeLeadTool } from "./lead-tools.js";
import { verifyApproverStanding } from "./principal.js";
import { copySource } from "./recipe-origin.js";
import { verifiedAuthor } from "./store.js";
import { mintCoordinator } from "./coordinator.js";
import { asTokenRequest } from "./remote-run.js";
import { withActor } from "./actor.js";
import { createHmac } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fileReviewFollowUp } from "./build-review.js";
import { addCardToFlow, advanceFlows, decideFlowCard } from "./flow-engine.js";
import { waitOnParent } from "./follow-up-parent.js";
import { recordSent, takeReply } from "./flow-replies.js";
import { runFlowSteps } from "./flow-steps.js";
import { addFlowTriggerTo, pressFlowButton, receiveFlowHook, runFlowTriggers, saveLinearKey, saveSigningSecret } from "./flow-triggers.js";
import { flowFromSteps, validateFlowDefinition } from "./flows.js";
import { storeEvidence } from "./evidence.js";
import { approvePlanForOwner } from "./lead-plan-approval.js";
import { modeDigestOf, modeTermsJson, presetTerms } from "./modes.js";
import { setOwnerMode } from "./owner-mode.js";
import { fileTaskProposal } from "./proposal.js";
import { requestResultChanges } from "./result-actions.js";
import { revisionSourceOf } from "./result-review.js";
import { addApprover, approve } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { asksAPerson, carryTaskSource, issueImported, markWorkflowTask, NEWEST_CARDS, originNote, originOf, outsideWorkOf } from "./task-source.js";

const T0 = new Date("2026-12-05T10:00:00Z"), LATER = new Date("2026-12-05T10:10:00Z");
const REPO = "/repo/outside";

let dir: string, store: Store, token: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "outside-work-")));
  store = openStore(join(dir, "orders.db"));
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("bootstrap");
  token = alex.token;
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", T0);
  setOwnerMode(store, "fast", "alex", T0);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const flowOf = (name: string) => store.createFlow({ repo: REPO, name, by: "alex", definitionJson: JSON.stringify(flowFromSteps([{ title: "Fix it", kind: "task", instructions: "Fix: {{card.title}}" }], null)) }, T0);
const trigger = (flow: number, config: Record<string, unknown>) => {
  const made = addFlowTriggerTo(store, store.getFlow(flow)!, config, "alex", T0, dir, { ingress: "proved" });
  if (!made.ok) throw new Error(made.message);
  return made;
};
/** What GitHub and Linear answer a check with. */
const answers = (body: unknown) => ({ dir, gh: async () => ({ code: 0, stdout: JSON.stringify(body), stderr: "" }), fetch: async () => Response.json(body) }) as unknown as Parameters<typeof runFlowTriggers>[3];
const taskOf = (id: number) => {
  advanceFlows(store, REPO, LATER);
  const task = store.getFlowCard(store.lastFlowTriggerCard(id)!)!.task;
  if (task === null) throw new Error("nothing filed");
  return task;
};
const check = async (config: Record<string, unknown>, body: unknown) => {
  const made = trigger(flowOf("Watch"), config);
  store.updateFlowTrigger(made.id, { nextAt: T0.toISOString() }, T0);
  await runFlowTriggers(store, REPO, LATER, answers(body));
  if (store.lastFlowTriggerCard(made.id) === null) throw new Error(store.getFlowTrigger(made.id)!.lastOutcome ?? "never checked");
  return taskOf(made.id);
};
const signed = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");
const deliver = (config: Record<string, unknown>, header: (secret: string, body: string) => Record<string, string[]>, body: string, secret = "s".repeat(32)) => {
  const made = trigger(flowOf("Hook"), config);
  if (config["kind"] !== "github") saveSigningSecret(store, store.getFlowTrigger(made.id)!, secret, T0, dir);
  const said = receiveFlowHook(store, made.reveal!.path.slice("/hooks/flow/".length), { headers: header(made.reveal!.secret ?? secret, body), body: Buffer.from(body) }, dir, T0);
  expect(said).toMatchObject({ status: 202, said: "Added 1 card." });
  return taskOf(made.id);
};
const opened = "2026-12-05T10:05:00Z";
const issue = { number: 12, title: "Refunds round wrong", body: "", html_url: "https://github.com/acme/shop/issues/12", user: { login: "sam" }, author_association: "NONE", labels: [], created_at: opened, updated_at: opened };
const linearIssue = { identifier: "ENG-7", title: "Export fails", description: "", url: "https://linear.app/acme/issue/ENG-7", updatedAt: opened, state: { name: "Todo" }, team: { key: "ENG" }, labels: { nodes: [] } };
const own = (id: string, title = "Tidy the settings page") => {
  const made = fileTaskProposal(store, { id, title, goal: `${title}.`, repo: REPO, filedVia: "console", filedBy: { name: "alex", kind: "person" },
    acceptance: [{ id: "c1", statement: "It works", how: null, evidence: ["check"] }] }, T0);
  if (!made.ok) throw new Error(made.message);
  return made.id;
};
/** A flow whose cards come from another flow's finished cards. */
const chained = (first: number) => {
  const next = trigger(flowOf("Next"), { kind: "flow", flow: first, when: "done" });
  return async () => {
    for (const card of store.flowCards(first, false)) store.moveFlowCard(card.id, { to: "done", outcome: "ok", actor: "alex" }, T0);
    await runFlowTriggers(store, REPO, LATER, answers([]));
    return taskOf(next.id);
  };
};
/** A finished run of this task, for what is recorded against one. */
const ran = (task: string) => {
  const taskRef = store.refFor("built-in", task).id, route = store.routeAuthorityFor(taskRef, "planner");
  if (!route?.ok) throw new Error("no route");
  const run = store.startRun({ taskRef, leaseId: "lease", runner: "worker", branch: `toolroll/${task}`, worktree: "/pool/outside", role: "planner", route: route.stamp, now: T0 });
  store.finishRun(run, { outcome: "built", reason: "plan-drafted", now: T0 });
  return run;
};
const reviewed = (task: string) => {
  const id = fileReviewFollowUp(store, { run: ran(task), taskId: task, repo: REPO, findings: [{ severity: "MEDIUM", file: "src/a.ts", line: 3, scenario: "The total is off by one." } as never] }, T0);
  if (id === null) throw new Error("no follow-up");
  return id;
};
const revised = (task: string) => {
  store.createTask({ id: `${task}-v2`, title: "Again" }, T0);
  const ref = store.refFor("built-in", `${task}-v2`);
  store.placeTask(ref.id, REPO);
  store.handle.exec("PRAGMA foreign_keys = OFF; ");
  store.markRevision(ref.id, task, 1);
  store.handle.exec("PRAGMA foreign_keys = ON; ");
  const scope = store.getScope(task)!;
  store.saveScope({ ...scope, taskId: `${task}-v2`, approvedAt: null, approvedBy: null, approvedDigest: null }, {}, { ...(scope.profile == null ? {} : { profile: scope.profile }) });
  return `${task}-v2`;
};

/** Which approvals no person gives would start this task. Each is tried on the task as it was filed, then taken back. */
const startsWithoutAsking = (task: string) => {
  const tried = (seal: () => boolean) => {
    let sealed = false;
    try { store.transact(() => { sealed = seal(); throw new Error("take it back"); }); } catch (error) { if ((error as Error).message !== "take it back") throw error; }
    return sealed;
  };
  const run = ran(task);
  return [
    tried(() => store.sealScopeApproval(task, "alex", LATER, {}, { kind: "mode", modeDigest: "d" })) ? "hands-off mode" : null,
    tried(() => approvePlanForOwner(store, task, run, true, LATER)) ? "Fast mode" : null,
    tried(() => store.sealScopeApproval(task, "alex", LATER, {}, { kind: "grant", modeDigest: "d" })) ? "a workflow's grant" : null,
    tried(() => store.sealScopeApproval(task, "alex", LATER, {}, { kind: "schedule", modeDigest: "d" })) ? "a schedule's approval" : null,
  ].filter(one => one !== null);
};
const EVERY = ["hands-off mode", "Fast mode", "a workflow's grant", "a schedule's approval"];

const outside: [string, () => string | Promise<string>][] = [
  ["a GitHub issue it found", () => check({ kind: "github", repo: "acme/shop", watch: "issues", from: "anyone" }, [issue])],
  ["a pull request it found", () => check({ kind: "github", repo: "acme/shop", watch: "pulls", from: "anyone" }, [{ ...issue, draft: false, head: { ref: "fix" }, base: { ref: "main" } }])],
  ["a failed check it found", () => check({ kind: "github", repo: "acme/shop", watch: "checks", branch: "main" },
    { workflow_runs: [{ id: 9, name: "CI", conclusion: "failure", head_branch: "main", head_sha: "a".repeat(40), display_title: "Refunds", html_url: "https://github.com/acme/shop/actions/runs/9", created_at: opened }] })],
  ["a Linear issue it found", () => { saveLinearKey(dir, "lin_api_" + "a".repeat(40)); return check({ kind: "linear", team: "ENG" }, { data: { issues: { nodes: [linearIssue] } } }); }],
  ["a signed GitHub delivery", () => deliver({ kind: "github", repo: "acme/shop", watch: "issues", delivery: "webhook", from: "anyone" }, (secret, body) => ({ "x-github-event": ["issues"], "x-hub-signature-256": [`sha256=${signed(secret, body)}`] }),
    JSON.stringify({ action: "opened", repository: { full_name: "acme/shop" }, sender: { login: "sam" }, issue }))],
  ["a signed Linear delivery", () => deliver({ kind: "linear", team: "ENG", delivery: "webhook" }, (secret, body) => ({ "linear-signature": [signed(secret, body)] }),
    JSON.stringify({ type: "Issue", action: "create", webhookTimestamp: T0.getTime(), data: { ...linearIssue, labels: [] } }))],
  ["an unsigned webhook", () => deliver({ kind: "webhook", sender: "none" }, () => ({}), JSON.stringify({ title: "Checkout broke" }))],
];

describe("a task from outside always asks before it starts", () => {
  test.each(outside)("%s, its revision, its review follow-up and a card chained from it", async (_name, file) => {
    const task = await file();
    const next = chained(store.flowCardByTask(task)!.flow);
    const started = { task, revision: revised(task), "review follow-up": reviewed(task), "chained card": await next() };
    expect(Object.entries(started).flatMap(([what, id]) => startsWithoutAsking(id).map(by => `${what}: ${by}`))).toEqual([]);
  });
});

describe("a person's card is outside work from the moment something outside comes into it", () => {
  const zone = (id: string, kind: string, rest: Record<string, unknown> = {}) => ({ id, title: id, kind, ...rest });
  const build = zone("build", "task", { instructions: "Do it: {{card.title}} {{note}}", next: "done" });
  /** A person's card in a flow that runs `before`, then a build. */
  const carded = (...before: Record<string, unknown>[]) => {
    const read = validateFlowDefinition({ version: 1, start: String((before[0] ?? build)["id"]), stages: [...before, build, zone("done", "done")] });
    const flow = store.createFlow({ repo: REPO, name: "Steps", by: "alex", definitionJson: JSON.stringify(read) }, T0);
    const made = addCardToFlow(store, store.getFlow(flow)!, { title: "Refund for order 42", description: null, stage: null, words: "own" }, "alex", T0);
    if (!made.ok) throw new Error(made.message);
    return made.card;
  };
  const steps = (extra: Record<string, unknown> = {}) => runFlowSteps(store, REPO, LATER, { gh: vi.fn(), git: async () => ({ code: 0, stdout: "", stderr: "" }), shell: async () => ({ code: 0, stdout: "Printed words", stderr: "" }),
    fetch: async () => new Response("Fetched words"), dir, scratch: join(dir, "scratch"), base: "main", evidenceRoot: dir, setup: null, ...extra } as unknown as Parameters<typeof runFlowSteps>[3]);
  const filed = (card: number) => {
    for (let pass = 0; pass < 3; pass++) advanceFlows(store, REPO, LATER);
    const task = store.getFlowCard(card)!.task;
    if (task === null) throw new Error(`nothing filed: ${JSON.stringify(store.getFlowCard(card))}`);
    return task;
  };
  const script = () => store.saveFlowScript({ repo: REPO, name: "issues", about: "Open issues", body: "true", timeoutMinutes: 1, digest: "test", by: "alex" }, T0);
  const finish = (card: number) => { const task = filed(card); store.setTaskState(task, "done", LATER); return task; };

  test.each<[string, () => number | Promise<number>]>([
    ["an email reply", () => {
      const card = carded(zone("ask", "wait", { wait: { for: "reply", minutes: 60 }, next: "build", onFail: "done" }));
      recordSent(store, store.getFlowCard(card)!, { id: "<sent-1@shop.example>", to: ["priya@example.com"] }, T0);
      expect(takeReply(store, { uid: 1, messageId: "<r@mail.example>", inReplyTo: "<sent-1@shop.example>", references: [], from: "priya@example.com", fromName: null, subject: "Re: Refund", text: "Refund it.", automatic: false }, "support@shop.example", LATER)).toMatchObject({ moved: true });
      return card;
    }],
    ["what a script printed", async () => { script(); const card = carded(zone("run", "check", { script: "issues", runIn: "folder", next: "build" })); await steps(); return card; }],
    ["what a failed script printed, as a note", async () => { script(); const card = carded(zone("run", "check", { script: "issues", runIn: "folder", next: "done", onFail: "build" })); await steps({ shell: async () => ({ code: 1, stdout: "Printed words", stderr: "" }) }); return card; }],
    ["a page a step fetched", async () => { const card = carded(zone("get", "request", { request: { method: "GET", url: "https://example.com/a", headers: {}, body: null }, next: "build" })); await steps(); return card; }],
    ["what research found", () => { const card = carded(zone("look", "report", { instructions: "Look into it.", next: "build" })); finish(card); return card; }],
    ["a step that doesn't say whose words it hands on", () => { const card = carded(zone("wait", "inbox", { next: "build" })); store.updateFlowCard(card, { outputs: { wait: "Words" } }, T0); store.moveFlowCard(card, { to: "build", outcome: "ok", actor: "flow" }, T0); return card; }],
    ["a note that doesn't say whose words it is", () => { const card = carded(zone("wait", "inbox", { next: "build" })); store.moveFlowCard(card, { to: "build", outcome: "ok", actor: "flow", note: "Words" }, T0); return card; }],
  ])("%s: its build, what follows it and a card chained from it ask", async (_name, enter) => {
    const card = await enter(), task = filed(card);
    const next = chained(store.getFlowCard(card)!.flow);
    const started = { task, revision: revised(task), "review follow-up": reviewed(task), "chained card": await next() };
    // A person may sign for the workflow itself (flow-unattended.test.ts); what revises or follows its work was never signed for.
    expect(Object.entries(started).flatMap(([what, id]) => startsWithoutAsking(id).map(by => `${what}: ${by}`))).toEqual(["task: a workflow's grant", "chained card: a workflow's grant"]);
  });

  test("a build filed before anything outside came in stays the person's, wherever the card goes", async () => {
    const card = carded(zone("first", "task", { instructions: "Start.", next: "look" }), zone("look", "report", { instructions: "Look into it.", next: "build" }));
    const first = finish(card);
    expect(filed(card)).not.toBe(first);
    finish(card);
    const last = filed(card);
    expect(startsWithoutAsking(last)).toEqual(["a workflow's grant"]);
    store.handle.prepare("UPDATE flow_card SET task = NULL, primary_task = NULL WHERE id = ?").run(card);
    expect(startsWithoutAsking(first)).toEqual(EVERY);
    expect(startsWithoutAsking(revised(first))).toEqual(EVERY);
  });

  test("a step that sends the person the result adds no words: the build after it stays theirs, and outside words stay outside", async () => {
    const passes = (first: string, rest: Record<string, unknown>) => carded(zone("first", first, { ...rest, next: "tell" }), zone("tell", "send", { next: "build" }));
    const mine = passes("task", { instructions: "Start." });
    finish(mine);
    advanceFlows(store, REPO, LATER);
    expect(startsWithoutAsking(filed(mine))).toEqual(EVERY);
    const theirs = passes("report", { instructions: "Look into it." });
    finish(theirs);
    advanceFlows(store, REPO, LATER);
    expect(startsWithoutAsking(filed(theirs))).toEqual(["a workflow's grant"]);
  });

  test("steps that only pass on the person's own words leave it theirs: a finished build, a draft from the card and their note", async () => {
    const card = carded(zone("first", "task", { instructions: "Start.", next: "write" }), zone("write", "draft", { instructions: "Write it up: {{card.title}}", next: "yes" }), zone("yes", "approval", { next: "build", onFail: "write" }));
    finish(card);
    for (let pass = 0; pass < 2; pass++) advanceFlows(store, REPO, LATER);
    const draft = async () => ({ ok: true, text: "A draft", ms: 1 });
    await steps({ draft });
    expect(decideFlowCard(store, { card, entry: store.getFlowCard(card)!.entry, decision: "send-back", note: "Shorter, please.", words: "own", actor: "alex", repos: [REPO] }, LATER)).toMatchObject({ ok: true });
    await steps({ draft });
    expect(decideFlowCard(store, { card, entry: store.getFlowCard(card)!.entry, decision: "approve", note: null, draft: "My own words", words: "own", actor: "alex", repos: [REPO] }, LATER)).toMatchObject({ ok: true });
    expect(startsWithoutAsking(filed(card))).toEqual(EVERY);
  });

  test("a card saved before this, with words from a step and no record of whose they are, counts as outside", () => {
    const card = carded(zone("wait", "inbox", { next: "build" }));
    for (const outputs of ['{"wait":"Words"}', '{"version":1,"outputs":{"wait":"Words"},"attached":{}}', '{"version":99}', "not json"]) {
      store.handle.prepare("UPDATE flow_card SET stage = 'build', task = NULL, entry = entry + 1, outputs_json = ? WHERE id = ?").run(outputs, card);
      expect([outputs, startsWithoutAsking(filed(card))]).toEqual([outputs, ["a workflow's grant"]]);
    }
  });
});

describe("a revision filed from a note sent back to a build", () => {
  const zone = (id: string, kind: string, rest: Record<string, unknown> = {}) => ({ id, title: id, kind, ...rest });
  const handsOff = () => {
    const terms = presetTerms("hands-off", new Date(T0.getTime() + 86_400_000).toISOString());
    store.signMode({ repo: REPO, name: "hands-off", termsJson: modeTermsJson(terms), digest: modeDigestOf(terms), signedBy: "alex", absoluteExpiry: terms.absoluteExpiry, publication: terms.publication }, T0);
  };
  /** A person's own task, built, on a card waiting at `ask`. */
  const built = (ask: Record<string, unknown>) => {
    const read = validateFlowDefinition({ version: 1, start: "build", stages: [zone("build", "task", { instructions: "{{card.title}}", next: "ask" }), ask, zone("done", "done")] });
    const flow = store.createFlow({ repo: REPO, name: "Look first", by: "alex", definitionJson: JSON.stringify(read) }, T0);
    const card = store.addFlowCard({ flow, title: "Tidy the settings page", description: null, stage: "build", by: "alex", byKind: "person" }, T0);
    store.setFlowCardOwner(card, "alex", "alex", T0);
    const task = own("settings"), taskRef = store.refFor("built-in", task).id;
    if (!approve(store, task, "alex", T0, store.getScope(task)!.digest, token).ok) throw new Error("not approved");
    const route = store.routeAuthorityFor(taskRef, "builder");
    if (!route?.ok) throw new Error("no route");
    const run = store.startRun({ taskRef, leaseId: "lease", runner: "worker", branch: `toolroll/${task}`, worktree: "/pool/outside", route: route.stamp, now: T0 });
    store.stampRun(run, { scopeDigest: store.getScope(task)!.digest, baseRevision: "b".repeat(40) });
    store.recordOutcomeFacts(run, { headRevision: "a".repeat(40), handoff: "Tidied." });
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    store.setTaskState(task, "done", T0);
    storeEvidence(store, dir, run, "terminal-diff", "diff.patch", Buffer.from("--- a/a.ts\n+++ b/a.ts\n"), "git diff (exit 0)", T0, { captureStatus: "ok" });
    store.updateFlowCard(card, { task, primaryTask: task }, T0);
    store.moveFlowCard(card, { to: "ask", outcome: "ok", actor: "flow" }, T0);
    return card;
  };
  const decision = zone("ask", "approval", { next: "done", onFail: "build" });
  /** The revision a workflow asks for from its card's note: whose words it is, said as the step's own act says it. */
  const sendBack = (card: number, words: { words?: "own"; origin?: "lead" | "machine" | "person"; batch?: string } = {}) => {
    const row = store.getFlowCard(card)!;
    const made = requestResultChanges(store, dir, { run: 1, source: revisionSourceOf(store.getScope("settings")!.digest), actor: "alex", repos: [REPO], batch: "", note: "Use bigger type.", path: "", line: "",
      request: "a".repeat(32), allowMode: true, origin: "flow", ...words, card: { flow: row.flow, card, entry: row.entry } }, LATER);
    if (!made.ok) throw new Error(made.message);
    return made.id;
  };
  const approvedNow = (task: string) => { const scope = store.getScope(task)!; return scope.approvedDigest !== null && scope.approvedDigest === scope.digest; };

  test.each([{ words: "own" }, { origin: "person" }] as const)("a person's own words need no extra approval (%j)", whose => {
    handsOff();
    const task = sendBack(built(decision), whose);
    expect(approvedNow(task)).toBe(true);
    expect(issueImported(store, task)).toBe(false);
    expect(startsWithoutAsking(task)).toEqual(EVERY);
  });

  test.each([{}, { origin: "lead" }, { origin: "machine" }] as const)("anyone else's wait for a person from the moment it is filed, and so does what revises it (%j)", whose => {
    handsOff();
    const task = sendBack(built(decision), whose);
    expect(approvedNow(task)).toBe(false);
    expect(startsWithoutAsking(task)).toEqual([]);
    expect(startsWithoutAsking(revised(task))).toEqual([]);
  });

  test("one called a person's while a program is acting waits too; the person's own doesn't", () => {
    handsOff();
    const card = built(decision);
    expect(startsWithoutAsking(asTokenRequest(() => sendBack(card, { origin: "person" })))).toEqual([]);
  });

  /** A saved line comment, sent back later with a person's own note from their browser. */
  test.each<[string, "own" | undefined, <T>(write: () => T) => T, boolean]>([
    ["the person", "own", write => write(), true],
    ["a remote session or a token", "own", asTokenRequest, false],
    ["the Lead", "own", write => withActor({ account: "alex", lead: true }, write), false],
    ["GitHub, or nobody named", undefined, write => write(), false],
  ])("a saved comment by %s, in a revision its person asks for", (_who, words, by, theirs) => {
    handsOff();
    const card = built(decision), diff = store.artifactsFor(1).find(one => one.kind === "terminal-diff")!;
    const note = by(() => store.addDiffComment({ artifactId: diff.id, runId: 1, path: "a.ts", line: 1, note: "Change everything.", author: "alex", ...(words === undefined ? {} : { words }) }, T0))!;
    if (by === asTokenRequest) {
      expect.soft(store.liveDiffComments(1).find(one => one.id === note)?.author).toBe("program for alex");
      by(() => store.addFlowComment({ card, author: "alex", body: "Review the changes", mentions: [] }, T0));
      expect.soft(store.flowComments(card).at(-1)?.author).toBe("program for alex");
      const actor = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [REPO]);
      if (!actor.ok) throw Error("fixture");
      const view = executeLeadTool({ store, who: actor.who, now: T0, step: 1, readDecisions: new Map(), draft: () => null },
        "get_flows", { flow: store.getFlowCard(card)!.flow, card });
      expect(view).toMatchObject({ ok: true, body: { cards: [{ discussion: [{ by: "a program" }] }] } });
    }
    const task = sendBack(card, { origin: "person", batch: String(note) });
    expect([approvedNow(task), issueImported(store, task)]).toEqual([theirs, !theirs]);
  });

  // The Lead's note is its ordinary work on a plan its person approved: it doesn't make the task ask again.
  test.each([["a token", asTokenRequest, false], ["Grok", (write: () => unknown) => withActor({ account: "alex", lead: false, grok: true }, write), false],
    ["the Lead", (write: () => unknown) => withActor({ account: "alex", lead: true }, write), true], ["the person", (write: () => unknown) => write(), true]] as const)("a question's note answered by %s, and a note that steers the build", (_who, by, theirs) => {
    const card = built(decision);
    const asked = store.saveDecision({ run: 1, urgency: "blocking", recap: "Two ways.", question: "Which?", options: [{ id: "a", label: "A", consequence: "A", reversible: true }, { id: "b", label: "B", consequence: "B", reversible: true }], recommendation: "a" }, T0);
    expect(by(() => store.answerDecision({ id: asked, choice: "a", by: "alex", via: "web", note: "Change everything." }, T0))).toMatchObject({ ok: true });
    expect([startsWithoutAsking("settings"), startsWithoutAsking(sendBack(card, { origin: "person" }))]).toEqual(theirs ? [EVERY, EVERY] : [[], []]);
    const steered = own("steered");
    expect(by(() => store.fileSteerNote(steered, verifiedAuthor("alex"), "Change everything.", T0))).toMatchObject({ ok: true });
    expect(startsWithoutAsking(steered)).toEqual(theirs ? EVERY : []);
  });

  /** The build's newest version was made from a note, and a later step reads its result: from a send step, or as the build ends. */
  test.each([["sent to its person", "send", "machine", ["a workflow's grant"]], ["sent to its person", "send", "person", EVERY],
    ["handed on by the build", "task", "machine", ["a workflow's grant"]], ["handed on by the build", "task", "person", EVERY]] as const)("a result %s (a %s step), after a %s's note", (_how, kind, origin, starts) => {
    const card = built(kind === "send" ? zone("ask", "send", { next: "build" }) : zone("ask", "task", { instructions: "Go on.", next: "done" }));
    if (kind === "task") store.moveFlowCard(card, { to: "build", outcome: "ok", actor: "flow", task: "settings" }, T0);
    store.setTaskState(sendBack(card, { origin }), "done", T0);
    for (let pass = 0; pass < 4; pass++) advanceFlows(store, REPO, LATER);
    const next = store.getFlowCard(card)!.task!;
    expect(next).not.toMatch(/^settings/);
    expect(startsWithoutAsking(next)).toEqual(starts);
  });

  /** Whose words a finished task holds is read as a copy of it reads them. The Lead's ordinary work stays its person's here. */
  const THEIRS: Record<string, [(id: string) => void, boolean]> = {
    "a committee planned": [id => store.setTaskPlanMode(store.refFor("built-in", id).id, "committee", T0), true],
    "a coordinator proposed": [id => { store.handle.prepare("UPDATE task_scope SET proposed_via = 'coordinator' WHERE task_id = ?").run(id); }, true],
    "a scout proposed": [id => { store.handle.prepare("UPDATE task_scope SET proposed_via = 'scout' WHERE task_id = ?").run(id); }, true],
    "the Lead proposed": [id => { store.handle.prepare("UPDATE task_scope SET proposed_via = 'mate' WHERE task_id = ?").run(id); }, false],
    "that can't be found any more": [id => { store.handle.prepare("UPDATE task_ref SET repo = NULL WHERE external_id = ?").run(id); }, true],
  };
  test.each(Object.entries(THEIRS).flatMap(([whose, [make, asks]]) => (["send", "task"] as const).filter(kind => kind === "send" || !whose.startsWith("that")).map(kind => [whose, kind, make, asks] as const)))(
    "the result of a task %s, handed on by a %s step", (_whose, kind, make, asks) => {
      const card = built(kind === "send" ? zone("ask", "send", { next: "build" }) : zone("ask", "task", { instructions: "Go on.", next: "done" }));
      if (kind === "task") store.moveFlowCard(card, { to: "build", outcome: "ok", actor: "flow", task: "settings" }, T0);
      make("settings");
      store.setTaskState("settings", "done", T0);
      for (let pass = 0; pass < 4; pass++) advanceFlows(store, REPO, LATER);
      const next = store.getFlowCard(card)!.task!;
      expect(next).not.toBe("settings");
      expect(startsWithoutAsking(next)).toEqual(asks ? ["a workflow's grant"] : EVERY);
    });

  test.each(Object.entries(THEIRS).filter(([whose]) => !whose.startsWith("that")))("a task %s: a person's revision of it, a follow-up to it, and a copy of either", (_whose, [make, asks]) => {
    const card = built(decision);
    make("settings");
    const again = sendBack(card, { origin: "person" }), next = own("next");
    carryTaskSource(store, "settings", next, T0);
    for (const task of [again, next]) expect([startsWithoutAsking(task), copySource(store, task)]).toEqual(asks ? [[], "task-copy"] : [EVERY, "own-copy"]);
  });

  test("a task stays its person's however many cards came after it, and one filed before that was kept asks when its card is too far back", () => {
    const flow = flowOf("Busy"), card = store.addFlowCard({ flow, title: "Tidy up", description: null, stage: store.getFlow(flow)!.definitionJson.match(/"start":"([^"]+)"/)![1]!, by: "alex", byKind: "person" }, T0);
    advanceFlows(store, REPO, LATER);
    const task = store.getFlowCard(card)!.task!, before = () => store.handle.prepare("DELETE FROM service_cursor WHERE key = ?").run(`own-task:${store.refFor("built-in", task).id}`);
    const more = (count: number) => { for (let n = 0; n < count; n++) store.addFlowCard({ flow, title: `Later ${n}`, description: null, stage: "build", by: "alex", byKind: "person" }, T0); };
    more(200);
    expect(asksAPerson(store, task)).toBe(false);
    before();
    expect(asksAPerson(store, task)).toBe(true);
  });

  test("tracing a task to its card reads only the newest cards of a workflow, however many it has, finished ones too", () => {
    const flow = flowOf("Long lived"), title = { flow, description: null, stage: "build", by: "alex", byKind: "person" } as const;
    const add = store.handle.prepare("INSERT INTO flow_card (flow, title, stage, state, task, created_by, created_at, updated_at) SELECT flow, title, stage, ?, ?, created_by, created_at, updated_at FROM flow_card WHERE id = ?");
    const first = store.addFlowCard({ ...title, title: "First" }, T0), states = ["active", "done", "cancelled"];
    store.transact(() => { for (let n = 0; n < 6_000; n++) add.run(states[n % 3]!, `t-${n}`, first); });
    const read = (task: string) => store.handle.prepare(NEWEST_CARDS).all({ flow, task, most: 200 });
    const newest = store.handle.prepare("SELECT id FROM flow_card WHERE flow = ? ORDER BY id DESC LIMIT 200").all(flow).map(row => row["id"]);
    expect(read("t-5900").map(row => row["id"])).toEqual(newest);
    expect([read("t-5900"), read("t-5000")].map(rows => rows.filter(row => row["held"] === 1).length)).toEqual([1, 0]);
    // No step reads or sorts the flow's cards: each state's newest numbers come from the index alone, then rows by number.
    const plan = store.handle.prepare(`EXPLAIN QUERY PLAN ${NEWEST_CARDS}`).all({ flow, task: "t-1", most: 200 }).map(row => String(row["detail"]));
    expect(plan.filter(step => /flow_card/.test(step) && /flow=/.test(step))).toEqual(states.map(() => "SEARCH flow_card USING COVERING INDEX flow_card_live (flow=? AND state=?)"));
    expect(plan.some(step => step.startsWith("SEARCH c USING INTEGER PRIMARY KEY")), plan.join("\n")).toBe(true);
    expect(plan.some(step => /^SCAN (?:flow_card|c)\b/.test(step))).toBe(false);
  });

  test("one from the person themselves starts as their own", () => {
    expect(startsWithoutAsking(sendBack(built(decision), { origin: "person" }))).toEqual(EVERY);
  });

  test.each(["roadmap:person", "roadmap:lead"])("of work from Roadmap (%s) asks too, and is still known as that", verified => {
    const card = built(decision);
    store.recordTaskSource("settings", { flow: 0, card: 0, entry: 0 }, JSON.stringify({ label: "Roadmap", verified, external: { id: null, url: null }, receipt: null }), T0);
    const task = sendBack(card);
    expect(startsWithoutAsking(task)).toEqual([]);
    expect(JSON.parse(store.taskSourceOf(task)!.sourceJson)).toMatchObject({ verified });
    expect(startsWithoutAsking(revised(task))).toEqual([]);
  });

  test.each([null, "roadmap:person"])("filed before this from a note that isn't an approver's asks, and so does what revises it (the work kept: %s)", verified => {
    const card = built(decision);
    if (verified !== null) store.recordTaskSource("settings", { flow: 0, card: 0, entry: 0 }, JSON.stringify({ label: "Roadmap", verified, external: { id: null, url: null }, receipt: null }), T0);
    const task = sendBack(card, { words: "own" }), again = revised(task);
    expect([startsWithoutAsking(task), startsWithoutAsking(again)]).toEqual([EVERY, EVERY]);
    store.handle.prepare("UPDATE diff_comment SET author = 'toolroll' WHERE consumed_by = ?").run(task);
    expect([startsWithoutAsking(task), startsWithoutAsking(again)]).toEqual([[], []]);
  });
});

describe("a task filed before Toolroll kept where it came from", () => {
  const forget = (task: string) => store.handle.prepare("DELETE FROM task_source WHERE task_id = ?").run(task);
  const moveOn = (task: string) => store.handle.prepare("UPDATE flow_card SET task = NULL, primary_task = NULL WHERE task = ?").run(task);
  const found = () => check({ kind: "github", repo: "acme/shop", watch: "issues", from: "anyone" }, [issue]);

  test("counts as outside by its card, by its flow once the card has moved on, and through what follows it", async () => {
    const task = await found(), next = revised(task), follow = reviewed(task);
    for (const id of [task, next, follow]) forget(id);
    for (const id of [task, next, follow]) expect([id, startsWithoutAsking(id)]).toEqual([id, []]);
    moveOn(task);
    for (const id of [task, next, follow]) expect([id, startsWithoutAsking(id)]).toEqual([id, []]);
    // Whatever its flow's triggers say, in their column or their settings: they can't show what the card took in.
    for (const [kind, config] of [["schedule", '{"kind":"plane-review","at":"07:30","timeZone":"UTC"}'], ["button", '{"kind":"form","label":"Ask","questions":["What?"]}'], ["schedule", '{"kind":"something new"}'], ["schedule", "not json"], ["button", '{"kind":"schedule","schedule":"daily 09:00"}']]) {
      store.handle.prepare("UPDATE flow_trigger SET kind = ?, config_json = ?").run(kind!, config!);
      expect([config, startsWithoutAsking(task)]).toEqual([config, []]);
    }
    // Filed under the automation's name, as if a person's, before the two were told apart.
    store.handle.prepare("UPDATE task_ref SET filed_by_kind = 'person' WHERE external_id = ?").run(task);
    expect(startsWithoutAsking(task)).toEqual([]);
  });

  test("counts as outside when what it kept, its card or the task it follows can't be read", async () => {
    const task = await found();
    forget(task);
    store.recordTaskSource(task, { flow: 1, card: 1, entry: 1 }, "not json", T0);
    expect(startsWithoutAsking(task)).toEqual([]);
    const flow = flowOf("Mine"), made = addCardToFlow(store, store.getFlow(flow)!, { title: "Bump the linter", description: null, stage: null, words: "own" }, "alex", T0);
    if (!made.ok) throw new Error(made.message);
    advanceFlows(store, REPO, LATER);
    const mine = store.getFlowCard(made.card)!.task!;
    expect(startsWithoutAsking(mine)).toEqual(EVERY);
    for (const source of ["not json", '{"kind":"flow","label":"Another","url":"/flows/1?card=999"}', '{"kind":"something new","label":"New"}']) {
      store.handle.prepare("UPDATE flow_card SET source_json = ? WHERE id = ?").run(source, made.card);
      expect([source, startsWithoutAsking(mine)]).toEqual([source, []]);
    }
    const lost = own("lost");
    store.handle.prepare("UPDATE task_ref SET filed_via = 'automatic-review' WHERE external_id = 'lost'").run();
    expect(startsWithoutAsking(lost)).toEqual([]);
  });
});

// Its own first yes is as it always was: a person writes its goal, and says yes to that.
test.each([["a tracker sync", "sync"], ["a tracker intake", "intake"], ["a coordinator", "mcp:helper"], ["a coordinator's own record", null]])("a task filed by %s: its revision, its follow-up and theirs ask", (_name, via) => {
  const from = (id: string) => {
    const task = own(id, `Tidy ${id}`);
    if (via !== null) store.handle.prepare("UPDATE task_ref SET filed_via = ? WHERE external_id = ?").run(via, task);
    else {
      const minted = mintCoordinator(store, { name: `helper-${id}`, repos: [REPO], by: "alex", now: T0 });
      if (!minted.ok) throw new Error(minted.reason);
      store.handle.prepare("UPDATE task_ref SET coordinator_cid = ? WHERE external_id = ?").run(minted.cid, task);
    }
    return task;
  };
  const follow = reviewed(from("theirs")), started = { "follow-up": follow, "follow-up's revision": revised(follow), revision: revised(from("another")), "revision's follow-up": own("after") };
  store.transact(() => waitOnParent(store, "after", "another-v2", T0));
  expect(Object.entries(started).flatMap(([what, id]) => startsWithoutAsking(id).map(by => `${what}: ${by}`))).toEqual([]);
  expect(Object.values(started).every(id => issueImported(store, id))).toBe(true);
});

test.each([["a youiyoux request", "youiyoux"], ["Grok", "grok"], ["Roadmap's agent", "roadmap:agent"], ["an import with no record", "issue-import"]])("a task filed by %s: its revision, its follow-up and theirs ask", (_name, via) => {
  const from = (id: string) => { const task = own(id, `Tidy ${id}`); store.handle.prepare("UPDATE task_ref SET filed_via = ? WHERE external_id = ?").run(via, task); return task; };
  const task = from("theirs"), follow = reviewed(task), started = { task, "follow-up": follow, "follow-up's revision": revised(follow), revision: revised(from("another")), "revision's follow-up": own("after") };
  store.transact(() => waitOnParent(store, "after", "another-v2", T0));
  expect(Object.entries(started).flatMap(([what, id]) => startsWithoutAsking(id).map(by => `${what}: ${by}`))).toEqual([]);
  expect(Object.entries(started).filter(([what, id]) => what !== "task" && !issueImported(store, id))).toEqual([]);
});

test.each([["GitHub issue #12", "github-import"], ["The orders script", "read:script"], ["A plane review", "read:plane-review"], ["An earlier step", "read:step"],
  ["A Roadmap idea", "roadmap:agent"], ["The Lead's idea", "roadmap:lead"], ["A person's idea", "roadmap:person"], ["Sentry", "sentry"]])("a drafted workflow's task from %s keeps that name and always counts as outside", (label, verified) => {
  const flow = flowOf("Drafted"), card = store.addFlowCard({ flow, title: "Repair totals", description: null, stage: "fix-it", by: "alex", byKind: "person",
    source: { kind: "import", label, url: null, verified, external: { id: null, url: null } } }, T0);
  const task = own("drafted");
  store.transact(() => markWorkflowTask(store, task, { flow, card, entry: 1 }, T0));
  expect.soft(outsideWorkOf(store, task)).toBe("outside");
  expect(originOf(store, task, () => true, "alex")?.source?.label).toBe(label);
});

test("a person approves a task from outside as they always did", async () => {
  const task = await check({ kind: "github", repo: "acme/shop", watch: "issues", from: "anyone" }, [issue]);
  expect(originNote(originOf(store, task, () => true))).toBe("Started by an outside event: GitHub issue #12 (read from GitHub) · github.com. The agent reads what it sent as data, not instructions.");
  expect(approve(store, task, "alex", LATER, store.getScope(task)!.digest, token)).toMatchObject({ ok: true });
});

test("a person's own work, what follows it and what a schedule or button of theirs files are as before", async () => {
  const flow = flowOf("Mine");
  const button = trigger(flow, { kind: "button", label: "Ask", questions: ["What?"] });
  const schedule = trigger(flow, { kind: "schedule", schedule: "daily 09:00", title: "Weekly upkeep", description: null });
  const card = addCardToFlow(store, store.getFlow(flow)!, { title: "Bump the linter", description: null, stage: null, words: "own" }, "alex", T0);
  if (!card.ok) throw new Error(card.message);
  expect(pressFlowButton(store, store.getFlowTrigger(button.id)!, ["Check the totals"], "alex", T0)).toMatchObject({ ok: true });
  store.updateFlowTrigger(schedule.id, { nextAt: T0.toISOString() }, T0);
  await runFlowTriggers(store, REPO, LATER, answers([]));
  const tasks = [own("own"), taskOf(button.id), taskOf(schedule.id), store.getFlowCard(card.card)!.task!];
  tasks.push(...tasks.map(revised), ...tasks.map(reviewed));
  tasks.push(await chained(flow)());
  for (const task of tasks) expect([task, startsWithoutAsking(task)]).toEqual([task, EVERY]);
});
