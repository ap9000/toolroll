/**
 * Every way a request can take out of every kind of step, run on the real engine and held against the one table of them,
 * test/fixtures/workflow-ways.json. The apps read their rules from that table, so a change here has to be made there.
 * Only `usual` is a judgement: whether something happens as a matter of course isn't the engine's to say.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_OS_FENCE } from "../test/inside-fence.js";
import type { Runner } from "./backend.js";
import { FLOW_STAGE_KINDS, SORT_ROUTE_KEY, sortKeyOf } from "./contracts/flow.js";
import { STAGE_HANDOFFS } from "./contracts/stage-output.js";
import { storeEvidence } from "./evidence.js";
import { run as exec } from "./exec.js";
import { saveEmailSettings } from "./flow-actions.js";
import { advanceFlows, decideFlowCard, flowDefinitionOf, moveCardInFlow } from "./flow-engine.js";
import { recordSent, takeReply } from "./flow-replies.js";
import { saveScript } from "./flow-scripts.js";
import { chooseFlowCard } from "./flow-send.js";
import { runFlowSteps, type StepIo } from "./flow-steps.js";
import { readFlowDefinition, type FlowStageKind } from "./flows.js";
import { addToolTo, validateToolSpec } from "./project-tools.js";
import { observeChecks, publishPass, type PublishExec } from "./publish.js";
import { checkPublishing, savePublishing } from "./pull-request-flow.js";
import { addApprover, approve } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { SUBAGENT_TEMPLATES } from "./subagents.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { applySkillStepAction } from "./skill-step-runtime.js";

type Way = {
  event: string; way: string | null; when?: { path: string; is?: unknown[]; not?: unknown[] };
  made: "own" | "why" | "maybe" | "none"; rests: boolean; empty: "stays" | "closes" | "nothing" | "answer" | null; usual: boolean;
};
const { kinds } = JSON.parse(readFileSync(new URL("../test/fixtures/workflow-ways.json", import.meta.url), "utf8")) as { kinds: Record<FlowStageKind, Way[]> };

const T0 = new Date("2026-10-05T09:00:00.000Z");
const DAY = 24 * 60;
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const HEAD = "a".repeat(40);
const ok = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const LATE = "its time limit passes first";
/** Where a filled way leads. The first answer is the one every event picks. */
const TARGETS: Record<string, string> = { next: "next", onFail: "fail", "limit.to": "late", routes: "one", "sort.answers": "one", options: "one" };

let dir: string, repo: string, store: Store, token: string, clock = 0;
beforeEach(() => {
  clock = 0;
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-ways-")));
  repo = join(dir, "shop");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "Shop\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "seed"]);
  store = openStore(join(dir, "orders.db"));
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", T0);
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("bootstrap");
  token = alex.token;
  if (NO_OS_FENCE) store.setUnfencedAgentsAllowed(true, "alex", T0);
  store.createSubagent({ repo, handle: "maya", soul: SUBAGENT_TEMPLATES[0]!.soul, model: null, manager: "alex", by: "alex" }, T0);
  expect(saveEmailSettings(dir, { host: "127.0.0.1", port: "25", secure: undefined, user: "", from: "team@shop.example", password: "" })).toMatchObject({ ok: true });
  expect(addToolTo(store, repo, validateToolSpec({ name: "echo", command: process.execPath, args: ["echo.mjs"], secrets: [], about: "Echoes" }), "test", "alex", T0, { home: dir })).toMatchObject({ ok: true });
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

/** What makes an event happen: the step's settings, what the outside world answers, and what a person, a clock or an
 * agent then does (`act`). Without that last part the engine's own passes are enough. */
type Event = {
  set?: Record<string, unknown>; io?: Partial<StepIo>; own?: RegExp; github?: true;
  before?: (card: number) => void | Promise<void>; act?: (card: number, minute: number) => void | Promise<void>;
};
const later = () => { clock = 3 * DAY; };

const answers = [{ answer: "One", to: "one" }, { answer: "Two", to: "two" }];
const sorted = { question: "Which?", answers: answers.map(one => ({ ...one, means: one.answer })), sureAt: 0.8, notes: [] };
const turn = (value: Record<string, unknown>): Partial<StepIo> => ({ subagent: async () => ({ ok: true, ms: 1,
  value: { answer: "", text: "", note: "", question: "", options: [], reason: "", tool: "", input: "", remember: "", ...value } }) });
const handled = (text: string, answer?: string): Event => ({ set: { subagent: "maya", ...(answer === undefined ? {} : { routes: answers }) },
  io: turn({ action: "route", answer: answer ?? "Carry on", text }), own: /^Dear Priya$/ });
const staffed = (value: Record<string, unknown>): Event => ({ set: { subagent: "maya", toOwner: true }, io: turn(value) });
const jev = (confidence: number): Event => ({ set: { sort: sorted }, io: { openRouterKey: () => "key",
  fetch: (async () => Response.json({ answers: { [SORT_ROUTE_KEY]: { choice: sortKeyOf("One"), confidence } } })) as typeof fetch } });
const script = (body: string): Event => ({ set: { script: "look", runIn: "folder", routes: answers }, own: /^looked/,
  before: () => { saveScript(store, repo, { name: "look", about: "Looks", body }, "alex", T0); } });
const request = (status: number, body: string): Event => ({ set: { request: { method: "POST", url: "https://shop.example/orders", headers: {}, body: "{}" } },
  io: { fetch: (async () => new Response(body, { status })) as typeof fetch }, own: /^stored it$/ });
const mail = (to: string): Event => ({ set: { email: { to, subject: "Hi", body: "Hello" } }, io: { mail: async () => ({ ok: true, id: "<1@shop.example>" }) }, own: /^Sent to priya@example\.com/ });
const tool = (isError: boolean, text: string): Event => ({ set: { tool: { server: "echo", name: "echo", args: "{}" } }, own: /^posted$/,
  io: { toolHome: dir, callTool: (async () => ({ ok: true, isError, text })) as unknown as NonNullable<StepIo["callTool"]> } });
const update = (code: number): Event => ({ set: { message: "Done", close: false }, io: { gh: async () => ({ ...ok, code }) }, own: /^Commented on/, github: true });
const decide = (decision: "approve" | "send-back"): Event => ({ set: { toOwner: true },
  act: (card, minute) => { decideFlowCard(store, { card, decision, note: "Shorter", actor: "alex", repos: [repo] }, at(minute)); } });
const choose = (choice: number | null): Event => ({ set: { options: [{ label: "One", to: "one" }, { label: "Two", to: "two" }] },
  act: (card, minute) => { expect(chooseFlowCard(store, { card, choice, note: choice === null ? "Shorter" : null, actor: "alex", where: "", repos: [repo] }, at(minute))).toMatchObject({ ok: true }); } });
const wait = (set: Record<string, unknown>, act?: Event["act"]): Event => ({ set: { wait: set }, ...(act === undefined ? {} : { act }),
  before: card => recordSent(store, store.getFlowCard(card)!, { id: "<sent-1@shop.example>", to: ["priya@example.com"] }, T0) });
const work = (state: "done" | "failed" | "cancelled"): Event => ({ own: /Result ready|report is ready/, act: card => { store.setTaskState(store.getFlowCard(card)!.task!, state, T0); } });

/** A finished build of a card's task, its checks passed or failed. */
function build(id: string, exitCode: number): void {
  expect(approve(store, id, "alex", T0, store.getScope(id)!.digest, token).ok).toBe(true);
  const ref = store.lookupRef(id)!.id, authority = store.routeAuthorityFor(ref, "builder");
  if (!authority?.ok) throw new Error("route");
  const run = store.startRun({ taskRef: ref, leaseId: "lease", runner: "builder", branch: `toolroll/${id}`, worktree: "/pool/fix", route: authority.stamp, now: T0 });
  store.stampRun(run, { scopeDigest: store.getScope(id)!.digest, baseRevision: "b".repeat(40) });
  store.recordOutcomeFacts(run, { headRevision: HEAD, handoff: "Totals fixed." });
  store.finishRun(run, { outcome: "built", committed: true, now: T0 });
  store.setTaskState(id, "done", T0);
  store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 300_000, approvedBy: "alex" }, T0);
  storeEvidence(store, dir, run, "terminal-diff", "diff.patch", Buffer.from("--- a/total.ts\n+++ b/total.ts\n"), "git diff (exit 0)", T0, { captureStatus: "ok" });
  storeEvidence(store, dir, run, "check-log", "checks.txt", Buffer.from("checks"), "npm test", T0, { captureStatus: "ok" });
  sealVerificationReceipt(store, dir, run, HEAD, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode }, T0);
}

const answering = (replies: Record<string, string>): PublishExec => async (file, args) =>
  ({ ...ok, stdout: Object.entries(replies).find(([start]) => [file, ...args].join(" ").startsWith(start))?.[1] ?? "" });
/** A pull request for the card's build, and what its checks come to. */
const pull = (conclusion: "SUCCESS" | "FAILURE"): Event => ({ own: /pull\/12 \(checks passed\)$/,
  before: async card => {
    const setup = await checkPublishing(repo, { exec: answering({ "git remote get-url origin": "git@github.com:alex/shop.git\n", "gh api user": "alex\n",
      "gh repo view": JSON.stringify({ nameWithOwner: "alex/shop", defaultBranchRef: { name: "main" }, viewerPermission: "WRITE" }) }) });
    if (!setup.ok) throw new Error(setup.message);
    savePublishing(store, setup.plan, "alex", {}, T0);
    const other = cardAt([{ id: "it", title: "Build", kind: "task", instructions: "Do it", zone: {} }]);
    advanceFlows(store, repo, T0, { evidenceRoot: dir });
    const task = store.getFlowCard(other)!.task!;
    store.updateFlowCard(other, { state: "cancelled" }, T0);
    build(task, 0);
    store.updateFlowCard(card, { primaryTask: task }, T0);
  },
  act: async (_card, minute) => {
    expect(await publishPass(store, { repo, exec: answering({ "gh pr list": "[]", "gh pr create": "https://github.com/alex/shop/pull/12\n" }), clock: () => at(minute), evidenceRoot: dir })).toMatchObject({ opened: 1 });
    const checks = [{ __typename: "CheckRun", name: "unit tests", status: "COMPLETED", conclusion, detailsUrl: "https://github.com/alex/shop/actions/runs/77/job/991" }];
    await observeChecks(store, { exec: answering({ "gh pr view": JSON.stringify({ statusCheckRollup: checks, headRefOid: HEAD, state: "OPEN", isDraft: false, mergeCommit: null }) }), clock: () => at(minute) });
  } });

/** Every event of the table. A list is one event that comes about in more than one way. */
const EVENTS: Record<FlowStageKind, Record<string, () => Event | Event[]>> = {
  // By hand, and nothing but a person ever does: the engine has no use for this step's `next`.
  inbox: { "a person moves it on": () => ({ act: (card, minute) => {
    const to = flowDefinitionOf(store.getFlow(store.getFlowCard(card)!.flow)!)!.stages[0]!.next;
    if (to !== null) expect(moveCardInFlow(store, store.getFlowCard(card)!, to, "alex", at(minute))).toMatchObject({ ok: true });
  } }) },
  task: { "the work is done": () => work("done"), "the project's checks fail on it": () => ({ act: card => build(store.getFlowCard(card)!.task!, 1) }), "the task fails or is cancelled": () => [work("failed"), work("cancelled")] },
  report: { "the report is done": () => work("done"), "the task fails or is cancelled": () => [work("failed"), work("cancelled")] },
  approval: { "a person approves": () => decide("approve"), "a person sends it back": () => decide("send-back"),
    "a subagent approves": () => staffed({ action: "approve" }), "a subagent sends it back": () => staffed({ action: "send_back", note: "Shorter" }) },
  check: { "it passes": () => script("echo looked"), "it picks an answer": () => script("echo looked\necho 'goto: One'"), "it fails": () => script("echo broken >&2\nexit 3") },
  "pull-request": { "its checks pass": () => pull("SUCCESS"), "its checks fail": () => pull("FAILURE"), "there is nothing to open one for": () => ({}) },
  update: { "it is posted": () => update(0), "it can't be posted": () => update(1) },
  notify: { "it is posted": () => ({ set: { message: "Hello" } }) },
  sort: { "it is sure": () => ({ ...jev(0.95), own: /^One, 95% sure/ }), "it isn't sure": () => ({ ...jev(0.4), own: /^Not sure: 40% One/ }),
    "it can't be asked": () => ({ set: { sort: sorted }, io: { openRouterKey: () => "key" } }) },
  draft: { "it is written": () => ({ set: { instructions: "Write" }, io: { draft: async () => ({ ok: true, text: "Dear Priya", ms: 1 }) }, own: /^Dear Priya$/ }),
    "it can't be written": () => ({ set: { instructions: "Write" }, io: { draft: async () => ({ ok: false, said: "Claude isn't signed in." }) } }) },
  request: { "it is answered": () => request(200, "stored it"), "it is refused": () => [request(403, "no"), request(503, "busy")] },
  email: { "it is sent": () => mail("{{card.email}}"), "it can't be sent": () => mail("{{note}}") },
  tool: { "it answers": () => tool(false, "posted"), "it fails": () => tool(true, "Channel not found") },
  wait: {
    "a reply comes": () => ({ ...wait({ for: "reply", minutes: DAY }, (_card, minute) => {
      expect(takeReply(store, { uid: 1, messageId: "<r@example.com>", inReplyTo: "<sent-1@shop.example>", references: [], from: "priya@example.com", fromName: null,
        subject: "Re: Hi", text: "Yes please", automatic: false }, "team@shop.example", at(minute))).not.toBeNull(); }), own: /Yes please$/ }),
    "no reply comes in time": () => wait({ for: "reply", minutes: DAY }, later),
    "the time is over": () => wait({ for: "time", minutes: DAY }, later),
    "the clock is inside its hours": () => wait({ for: "hours", minutes: 0, from: "08:00", to: "18:00", timeZone: "UTC" }),
  },
  subagent: { "it picks an answer": () => [handled("Dear Priya", "One"), handled("", "One")], "it is done": () => [handled("Dear Priya"), handled("")],
    "it can't handle it": () => ({ set: { subagent: "maya" }, io: turn({ action: "cant", note: "Too hard" }) }) },
  send: { "it is sent": () => ({ own: /Refund for order 42/ }) },
  choose: { "a person picks": () => choose(0), "a person replies instead": () => choose(null) },
  skill: {
    "a person finishes the step": () => ({
      set: { skill: { name: "grill-me" } },
      own: /Requirements Brief/,
      act: (card, minute) => {
        const row = store.getFlowCard(card)!;
        const flow = store.getFlow(row.flow)!;
        const def = flowDefinitionOf(flow)!;
        applySkillStepAction(store, flow, def, card, "alex", { action: "approve-spec", expectedRevision: 1 }, at(minute));
      },
    }),
    "a person requests fixes": () => ({
      set: { skill: { name: "review-triage" } },
      own: /\[FIX\]/,
      act: (card, minute) => {
        const row = store.getFlowCard(card)!;
        const flow = store.getFlow(row.flow)!;
        const def = flowDefinitionOf(flow)!;
        applySkillStepAction(store, flow, def, card, "alex", { action: "triage-finding", expectedRevision: 1, findingId: "finding-1", decision: "fix" }, at(minute));
        applySkillStepAction(store, flow, def, card, "alex", { action: "complete-triage", expectedRevision: 2 }, at(minute));
      },
    }),
  },
  done: { "a request gets here": () => ({}) },
};
const main = (kind: FlowStageKind): Event => [EVENTS[kind][kinds[kind][0]!.event]!()].flat()[0]!;
const eventsOf = (kind: FlowStageKind, way: Way): Event[] =>
  way.event === LATE ? [{ ...main(kind), act: later }] : [EVENTS[kind][way.event]!()].flat();

function cardAt(stages: unknown[], github?: true): number {
  const read = readFlowDefinition({ version: 1, start: "it", stages });
  if (!read.ok) throw new Error(read.issues.map(one => one.line).join("\n"));
  const flow = store.createFlow({ repo, name: "Ways", by: "alex", definitionJson: JSON.stringify(read.value) }, T0);
  return store.addFlowCard({ flow, title: "Refund for order 42", description: "From priya@example.com", stage: "it", by: "alex", byKind: "person",
    ...(github ? { source: { kind: "github" as const, label: "GitHub issue #12", url: "https://github.com/acme/shop/issues/12" } } : {}) }, T0);
}

const has = (kind: FlowStageKind, way: string) => kinds[kind].some(one => one.way === way);
/** One step whose every setting that could lead on leads somewhere of its own, but for the one left empty. The ways a
 * kind has no row for are set too where they can be, and a time limit that only reminds is soon over. */
function draw(kind: FlowStageKind, event: Event, empty?: string): number {
  const limit = kind === "wait" || kind === "done" ? {} : { limit: has(kind, "limit.to") ? { minutes: 2 * DAY, to: "late" } : { minutes: 1, to: null } };
  const step: Record<string, unknown> = structuredClone({ id: "it", title: "It", kind, zone: {}, instructions: "Do it", ...(kind === "done" ? {} : { next: "next", onFail: "fail" }), ...limit, ...event.set });
  if (empty === "limit.to") step["limit"] = { minutes: 2 * DAY, to: null };
  else if (empty === "options") (step["options"] as { to: string }[])[0]!.to = "end";
  else if (empty === "routes" || empty === "sort.answers") {
    const list = (empty === "routes" ? step["routes"] : (step["sort"] as Record<string, unknown>)["answers"]) as { to: string }[];
    list[0]!.to = "";
  } else if (empty !== undefined) step[empty] = null;
  return cardAt([step, ...["next", "fail", "late", "one", "two"].map(id => ({ id, title: id, kind: "inbox", zone: {} }))], event.github);
}

async function pass(event: Event, minute: number): Promise<void> {
  advanceFlows(store, repo, at(minute), { evidenceRoot: dir });
  await runFlowSteps(store, repo, at(minute), { gh: (async () => ok) as Runner, git: exec, shell: exec, fetch: (async () => { throw new Error("no network"); }) as typeof fetch,
    dir, scratch: join(dir, "scratch"), base: "main", toolHome: dir, evidenceRoot: dir, ...event.io });
}

/** An hour of passes, long enough for every retry; then what the event needs, and what follows. Returns where the
 * request was before anything but the engine did something. Time that ran out before the step had its turn has no hour. */
async function happen(card: number, event: Event, late: boolean): Promise<string> {
  await event.before?.(card);
  if (!late) for (const minute of [0, 6, 22, 40]) await pass(event, minute);
  const alone = store.getFlowCard(card)!.stage;
  if (event.act !== undefined) {
    await event.act(card, 41);
    for (const minute of [clock + 42, clock + 43]) await pass(event, minute);
  }
  return alone;
}

test("the table has every kind of step and every event this file makes, and something is made only where a step hands something on", () => {
  expect(Object.keys(kinds).sort()).toEqual([...FLOW_STAGE_KINDS].sort());
  for (const kind of FLOW_STAGE_KINDS) {
    expect(kinds[kind].some(one => one.made !== "none"), kind).toBe(STAGE_HANDOFFS[kind] !== null);
    expect(Object.keys(EVENTS[kind]).sort(), kind).toEqual(kinds[kind].map(one => one.event).filter(one => one !== LATE).sort());
  }
});

describe.each(FLOW_STAGE_KINDS)("%s", kind => {
  test.each(kinds[kind].map(way => [way.event, way] as const))("%s: where it goes, what is made, and whether that took a person, a clock or an agent", async (_event, way) => {
    const made: string[] = [];
    for (const event of eventsOf(kind, way)) {
      clock = 0;
      const card = draw(kind, event), alone = await happen(card, event, way.event === LATE);
      const now = store.getFlowCard(card)!, words = now.outputs["it"] ?? "";
      expect(now.stage, now.waiting ?? "").toBe(way.way === null ? "it" : TARGETS[way.way]);
      expect(alone === "it" && way.way !== null, "still there after an hour of passes").toBe(way.rests);
      made.push(words === "" ? "none" : event.own?.test(words) === true ? "own" : "why");
    }
    expect([...new Set(made)]).toEqual(way.made === "maybe" ? ["own", "none"] : [way.made]);
  });

  test.each(kinds[kind].filter(way => way.way !== null).map(way => [way.event, way] as const))("%s, with nowhere to go", async (_event, way) => {
    const event = eventsOf(kind, way)[0]!, late = way.event === LATE;
    if (way.empty === null) { expect(() => draw(kind, event, way.way!)).toThrow(/\.to: /); return; }
    const card = draw(kind, event, way.way!), now = () => store.getFlowCard(card)!;
    if (way.empty === "nothing") {
      // Nothing comes of it: what else can happen at the step still does.
      const other = late ? kinds[kind][0]! : kinds[kind].find(one => one.way !== way.way && one.event !== LATE && eventsOf(kind, one)[0]!.act !== undefined)!;
      await happen(card, event, late);
      if (now().stage === "it") {
        expect(now().state).toBe("active");
        await eventsOf(kind, other)[0]!.act!(card, clock + 50);
        await pass(event, clock + 51);
      }
      expect(now().stage).toBe(TARGETS[other.way!]);
      return;
    }
    await happen(card, event, late);
    if (way.empty === "answer") { expect(now().stage).toBe("one"); return; }
    if (way.empty === "closes") { expect(now().stage).toBe("it"); expect(now().state).not.toBe("active"); return; }
    // It stays, whatever else the step's settings say, until a person moves it or its time limit does.
    await pass(event, clock + 60);
    expect(now()).toMatchObject({ stage: "it", state: "active" });
    expect(now().waiting ?? "", "it isn't waiting for that any more").not.toMatch(/^Waiting/);
    await pass(event, clock + 3 * DAY);
    expect(now()).toMatchObject({ stage: has(kind, "limit.to") ? "late" : "it", state: "active" });
  });
});

test.each(FLOW_STAGE_KINDS.filter(kind => !has(kind, "limit.to")))("%s: its time limit leads nowhere", kind => {
  expect(() => draw(kind, { ...main(kind), set: { ...main(kind).set, limit: { minutes: 5, to: "late" } } })).toThrow(/limit/);
});

test("a subagent with answers of its own can't just carry on", async () => {
  const event: Event = { ...handled("", "One"), io: turn({ action: "route", answer: "Carry on" }) }, card = draw("subagent", event);
  await happen(card, event, false);
  expect(store.getFlowCard(card)).toMatchObject({ stage: "it", waiting: expect.stringContaining("wasn't one this zone allows") as string });
});

test("a round nothing rests in goes on with every pass for as long as its step fails", async () => {
  const event = request(403, "no");
  const card = cardAt([{ id: "it", title: "Save", kind: "request", zone: {}, ...event.set, onFail: "tell" }, { id: "tell", title: "Tell", kind: "notify", message: "It failed", zone: {}, next: "it" }]);
  for (let minute = 0; minute < 20; minute++) await pass(event, minute);
  expect(store.getFlowCard(card)!.entry).toBeGreaterThan(19);
});
