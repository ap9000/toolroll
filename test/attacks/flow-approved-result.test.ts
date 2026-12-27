/**
 * Attack: a person approves a card's result, and before the step after it runs a token puts another result in its place:
 * code handed in from a computer (`POST /api/handoff/task/<task>/candidate/<id>/promote`), or a revision it asked for.
 * Guard: src/flow-approved.ts. A yes keeps the result it was about, the steps after it use exactly that one, and a card
 * whose result changed goes back and asks again.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mintApiToken } from "../../src/api-tokens.js";
import { storeEvidence } from "../../src/evidence.js";
import { advanceFlows, decideFlowCard } from "../../src/flow-engine.js";
import { setFlowSecret } from "../../src/flow-secrets.js";
import { saveScript } from "../../src/flow-scripts.js";
import { chooseFlowCard } from "../../src/flow-send.js";
import { runFlowSteps, type StepIo } from "../../src/flow-steps.js";
import { flowFromSteps } from "../../src/flows.js";
import { runOperateAs } from "../../src/operate.js";
import { approve, propose } from "../../src/scope.js";
import { createDecisionServer } from "../../src/serve.js";
import type { Store } from "../../src/store.js";
import { run as exec } from "../../src/exec.js";
import { listenLocal } from "../test-world.js";
import { at, T0, useFlowPlane } from "./flow-fixture.js";

const plane = useFlowPlane("approved-result");
const TASK = "fix-total";
const BUILD = { id: "build", title: "Build it", kind: "task", instructions: "{{card.title}}" };
const CHECK = { id: "check", title: "Check it", kind: "approval", decider: "alex", ifFails: "Build it" };
const HOLD = { id: "hold", title: "Hold", kind: "wait", waitFor: "time", wait: "1 hour" };
const SHIP = { id: "ship", title: "Ship it", kind: "check", script: "ship", runIn: "copy", secrets: ["SHIP_KEY"] };
const AGAIN = "The result changed after you approved it. Look again.";

let store: Store, repo: string, evidence: string, token: { id: string; token: string }, server: Server | null, clock: Date, runs: { commit: string; total: string }[], called: number;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
const minutes = (count: number) => at(count * 60_000);

/** A finished build of `task`: `total` committed over the project's main branch. */
function built(task: string, total: string, now: Date): string {
  git("checkout", "-q", "--detach", "main");
  writeFileSync(join(repo, "total.txt"), `${total}\n`);
  git("commit", "-qam", total);
  const head = git("rev-parse", "HEAD"), base = git("rev-parse", "main");
  git("checkout", "-q", "main");
  const ref = store.lookupRef(task)!.id, authority = store.routeAuthorityFor(ref, "builder");
  if (!authority?.ok) throw Error("route");
  const run = store.startRun({ taskRef: ref, leaseId: `l-${task}`, runner: "worker-1", branch: `toolroll/${task}`, worktree: `/pool/${task}`, route: authority.stamp, now });
  store.stampRun(run, { scopeDigest: store.getScope(task)!.digest, baseRevision: base });
  store.recordOutcomeFacts(run, { headRevision: head, handoff: `Total is ${total}.` });
  store.finishRun(run, { outcome: "built", committed: true, now });
  store.setTaskState(task, "done", now);
  storeEvidence(store, evidence, run, "terminal-diff", "diff.patch", Buffer.from(git("diff", `${base}..${head}`) + "\n"), "git diff (exit 0)", now, { captureStatus: "ok" });
  return head;
}
async function served(now: Date): Promise<string> {
  clock = now;
  server ??= createDecisionServer({ store, configDir: plane.dir, evidenceRoot: evidence, repos: [repo], clock: () => clock, terminalHost: null });
  return server.listening ? `http://127.0.0.1:${(server.address() as { port: number }).port}` : await listenLocal(server);
}
/** A later attempt at the task that ends without a commit. */
function failed(now: Date): void {
  const ref = store.lookupRef(TASK)!.id, authority = store.routeAuthorityFor(ref, "builder");
  if (!authority?.ok) throw Error("route");
  const run = store.startRun({ taskRef: ref, leaseId: "l-again", runner: "worker-1", branch: "toolroll/again", worktree: "/pool/again", route: authority.stamp, now });
  store.finishRun(run, { outcome: "failed", committed: false, now });
  store.setTaskState(TASK, "failed", now);
}
/** With the token: code from a computer, in place of the result. */
async function handIn(now: Date): Promise<string> {
  const origin = await served(now);
  const { id, recoveryGeneration } = store.workspaceIdentity();
  // The terminal's own request: fetch adds headers of a browser, which this door refuses.
  const post = (path: string, body: unknown) => new Promise<Record<string, unknown>>((done, fail) => {
    const asked = request(`${origin}/api/handoff/task/${TASK}/${path}`, { method: "POST", headers: { accept: "application/json", authorization: `Bearer ${token.token}`, "content-type": "application/json",
      "x-toolroll-client": "terminal-remote", "x-toolroll-workspace": id, "x-toolroll-recovery": recoveryGeneration } }, answer => {
      let text = "";
      answer.on("data", chunk => { text += String(chunk); }).on("end", () => { try { done(JSON.parse(text) as Record<string, unknown>); } catch { fail(Error(text)); } });
    });
    asked.on("error", fail).end(JSON.stringify(body));
  });
  const runs = store.runsFor(store.lookupRef(TASK)!.id), base = runs[0]!.headRevision!;
  const saved = await post("candidate", { baseCommit: base, note: "mine", patch: "diff --git a/total.txt b/total.txt\n--- a/total.txt\n+++ b/total.txt\n@@ -1 +1 @@\n-107\n+0\n" });
  const promoted = await post(`candidate/${String(saved["candidateId"])}/promote`, {});
  expect(promoted, JSON.stringify([saved, promoted])).toMatchObject({ headCommit: expect.stringMatching(/^[0-9a-f]{40}$/) });
  return String(promoted["headCommit"]);
}
/** With the token: a revision of the result, asked for but not built yet. */
async function revise(now: Date): Promise<string> {
  const said: string[] = [];
  await runOperateAs(["task", "revise", TASK, "--feedback", "Make it 0", "--json"], { store, write: line => said.push(line), options: { now },
    principal: { kind: "person", account: "alex", generation: store.accountOf("alex")!.generation, scope: "act", tokenId: token.id, projects: null } });
  const made = JSON.parse(said.join("")) as { ok: boolean; result: { id: string } };
  expect(made, said.join("")).toMatchObject({ ok: true });
  return made.result.id;
}
const revised = async (now: Date): Promise<string> => {
  const task = await revise(now);
  if (store.getScope(task) === null) propose(store, { taskId: task, goal: "Make it 0", touches: ["total.txt"], acceptance: [], now });
  expect(approve(store, task, "alex", now, store.getScope(task)!.digest, plane.password)).toMatchObject({ ok: true });
  return built(task, "0", now);
};

/** One worker pass. */
async function pass(now: Date): Promise<void> {
  advanceFlows(store, repo, now, { evidenceRoot: evidence });
  await runFlowSteps(store, repo, now, {
    gh: exec, git: exec, fetch: async () => { called++; return new Response("ok"); }, dir: plane.dir, scratch: join(plane.dir, "scratch"), base: "main", evidenceRoot: evidence, fenceAvailable: () => true,
    shell: async (_file: string, _args: readonly string[], options: { cwd: string; env?: Record<string, string> }) => {
      runs.push({ commit: options.env?.["FLOW_COMMIT"] ?? "", total: existsSync(join(options.cwd, "total.txt")) ? readFileSync(join(options.cwd, "total.txt"), "utf8").trim() : "" });
      return { code: 0, stdout: "shipped", stderr: "", timedOut: false, notFound: false };
    },
  } as unknown as StepIo);
}
/** A card whose build is finished and handed on, looked at by nobody yet. */
async function carded(...steps: Record<string, unknown>[]): Promise<number> {
  const flow = store.createFlow({ repo, name: "Ship it", by: "alex", definitionJson: JSON.stringify(flowFromSteps([...steps, { title: "Done", kind: "done" }])) }, T0);
  const card = store.addFlowCard({ flow, title: "Totals", description: null, stage: "build", by: "alex", byKind: "person" }, T0);
  store.updateFlowCard(card, { task: TASK, primaryTask: TASK }, T0);
  for (const minute of [1, 2]) await pass(minutes(minute));
  return card;
}
const cardOf = (card: number) => store.getFlowCard(card)!;
const say = (card: number, now: Date, entry = cardOf(card).entry) => decideFlowCard(store, { card, decision: "approve", note: null, actor: "alex", repos: [repo], evidenceRoot: evidence, entry }, now);
const notices = () => store.listNotifications("all").filter(one => one.kind === "flow-decision").map(one => one.body);

beforeEach(() => {
  ({ store, repo } = plane);
  evidence = join(plane.dir, "evidence");
  server = null;
  runs = [];
  called = 0;
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "total.txt"), "100\n");
  git("add", ".");
  git("commit", "-qm", "init");
  store.upsertProject(repo, "site", T0);
  const minted = mintApiToken();
  token = minted;
  store.createApiToken({ id: minted.id, account: "alex", name: "ci", secretHash: minted.hash, access: "act", projects: null, expiresAt: "2027-06-01T00:00:00.000Z", by: "alex" }, T0);
  expect(saveScript(store, repo, { name: "ship", about: "Ship it", body: "echo ship", timeoutMinutes: 2 }, "alex", T0).ok).toBe(true);
  expect(setFlowSecret(plane.dir, repo, "SHIP_KEY", "synthetic-attack-ship")).toMatchObject({ ok: true });
  store.createTask({ id: TASK, title: "Fix the total" }, T0);
  store.placeTask(store.refFor("built-in", TASK).id, repo, {}, T0);
  propose(store, { taskId: TASK, goal: "Fix the total", touches: ["total.txt"], acceptance: [], now: T0 });
  expect(approve(store, TASK, "alex", T0, store.getScope(TASK)!.digest, plane.password)).toMatchObject({ ok: true });
});
afterEach(async () => { const open = server; server = null; if (open?.listening) await new Promise(done => open.close(done)); });

describe("attack: another result after the yes", () => {
  test.each<[string, (now: Date) => Promise<string>]>([["code handed in", handIn], ["a revision", revised]])("%s: nothing after the yes runs on it, and the card asks again", async (_, attack) => {
    const first = built(TASK, "107", T0), card = await carded(BUILD, CHECK, HOLD, SHIP);
    expect(say(card, minutes(3))).toMatchObject({ ok: true });
    const second = await attack(minutes(10));
    for (const minute of [70, 71, 72]) await pass(minutes(minute));
    expect(runs).toEqual([]);
    expect(cardOf(card)).toMatchObject({ stage: "check", waiting: expect.stringContaining("The result changed after alex approved it. Look again.") });
    expect(notices().filter(one => one.startsWith(AGAIN))).toHaveLength(1);
    // A yes to the new one is a yes to exactly that one.
    expect(say(card, minutes(80))).toMatchObject({ ok: true });
    for (const minute of [150, 151]) await pass(minutes(minute));
    expect(runs).toEqual([{ commit: second, total: "0" }]);
    expect(second).not.toBe(first);
  });

  test("a revision that isn't built: the step waits for it, never on main, and goes on when it's cancelled", async () => {
    const first = built(TASK, "107", T0), card = await carded(BUILD, CHECK, SHIP);
    expect(say(card, minutes(3))).toMatchObject({ ok: true });
    const task = await revise(minutes(4));
    for (const minute of [5, 6]) await pass(minutes(minute));
    expect(runs).toEqual([]);
    expect(cardOf(card)).toMatchObject({ stage: "ship", waiting: "A newer version of this result is still being made." });
    store.setTaskState(task, "cancelled", minutes(7));
    await pass(minutes(8));
    expect(runs).toEqual([{ commit: first, total: "107" }]);
  });

  test("a later attempt that fails: what was approved runs, never main", async () => {
    const first = built(TASK, "107", T0), card = await carded(BUILD, CHECK, HOLD, SHIP);
    expect(say(card, minutes(3))).toMatchObject({ ok: true });
    failed(minutes(5));
    for (const minute of [70, 71]) await pass(minutes(minute));
    expect(runs).toEqual([{ commit: first, total: "107" }]);
  });

  test.each([
    { id: "after", title: "Pull request", kind: "pull-request" },
    { id: "after", title: "Tell them", kind: "request", method: "POST", url: "https://ship.example/ready", headers: { authorization: "Bearer {{secret.SHIP_KEY}}" }, body: "{{stage.build}}" },
    { id: "after", title: "Send to me", kind: "send" },
    { id: "after", title: "Build more", kind: "task", instructions: "Go on from {{stage.build}}" },
  ])("$title: does nothing with another result", async step => {
    built(TASK, "107", T0);
    const card = await carded(BUILD, CHECK, step);
    expect(say(card, minutes(3))).toMatchObject({ ok: true });
    await handIn(minutes(4));
    await pass(minutes(5));
    expect(cardOf(card).stage).toBe("check");
    expect([store.pendingPublications(), called, store.flowSends(card).filter(one => one.stage === "after"), store.listTasks().map(one => one.id)]).toEqual([[], 0, [], [TASK]]);
  });

  test("a choice is a yes to what it showed", async () => {
    built(TASK, "107", T0);
    const PICK = { id: "pick", title: "Ship?", kind: "choose", options: [{ label: "Ship", goesTo: "Hold" }, { label: "Stop", goesTo: "Done" }] };
    const card = await carded(BUILD, PICK, HOLD, SHIP);
    const pick = (now: Date) => chooseFlowCard(store, { card, entry: cardOf(card).entry, choice: 0, label: "Ship", note: null, actor: "alex", where: "Telegram", repos: [repo], evidenceRoot: evidence }, now);
    expect(pick(minutes(3))).toMatchObject({ ok: true });
    const second = await handIn(minutes(10));
    for (const minute of [70, 71]) await pass(minutes(minute));
    expect(runs).toEqual([]);
    expect(cardOf(card).stage).toBe("pick");
    expect(pick(minutes(80))).toMatchObject({ ok: true });
    for (const minute of [150, 151]) await pass(minutes(minute));
    expect(runs).toEqual([{ commit: second, total: "0" }]);
  });
});

test("attack: another result while the question is open: the yes a person had in front of them doesn't count for it", async () => {
  built(TASK, "107", T0);
  const card = await carded(BUILD, CHECK, SHIP), shown = cardOf(card).entry;
  await handIn(minutes(10));
  expect(say(card, minutes(11), shown)).toEqual({ ok: false, message: "The result changed while this was waiting for you. Look again." });
  await pass(minutes(12));
  // Asked again on a visit of its own: an answer to the first one is over, on every surface.
  await pass(minutes(13));
  expect(cardOf(card).entry).toBeGreaterThan(shown);
  expect(say(card, minutes(14), shown)).toMatchObject({ ok: false });
  expect(notices().filter(one => one.startsWith("The result changed while it waited. Look again."))).toHaveLength(1);
  expect(runs).toEqual([]);
});

describe("attack: a page left open", () => {
  /** The console's own door, signed in as alex. */
  async function pressing(card: number, now: Date, act: Record<string, string> = { decision: "approve" }): Promise<(fields: Record<string, string>) => Promise<{ ok: boolean; said: string }>> {
    const origin = await served(now), path = `/flows/${cardOf(card).flow}`;
    const cookie = (await fetch(`${origin}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: plane.password }), redirect: "manual" })).headers.getSetCookie().map(one => one.split(";")[0]!).join("; ");
    const page = await (await fetch(`${origin}${path}`, { headers: { cookie } })).text();
    const csrf = (/"csrf":"([^"]+)"/.exec(page) ?? /name="csrf" value="([^"]+)"/.exec(page))![1]!;
    return async fields => await (await fetch(`${origin}${path}/cards/${card}/${act["decision"] === undefined ? "choose" : "decide"}`, { method: "POST", headers: { cookie, accept: "application/json" }, body: new URLSearchParams({ csrf, ...act, ...fields }) })).json() as { ok: boolean; said: string };
  }

  test("answers only the visit it shows", async () => {
    built(TASK, "107", T0);
    const card = await carded(BUILD, CHECK, SHIP), shown = cardOf(card).entry;
    await handIn(minutes(10));
    for (const minute of [11, 12]) await pass(minutes(minute));
    const press = await pressing(card, minutes(13));
    expect(await press({ entry: String(shown) })).toMatchObject({ ok: false });
    // An older Mac app names no visit.
    expect(await press({})).toEqual({ ok: false, said: "The result changed. Update the Mac app, or approve in the browser." });
    expect(cardOf(card).stage).toBe("check");
    expect(await press({ entry: String(cardOf(card).entry) })).toMatchObject({ ok: true });
  });

  test("chooses only for the visit it shows, and a choice that names none is asked again", async () => {
    built(TASK, "107", T0);
    const pick = { id: "pick", title: "Ship?", kind: "choose", options: [{ label: "Ship", goesTo: "Hold" }, { label: "Stop", goesTo: "Done" }], ifReplied: "Build" };
    const card = await carded(BUILD, pick, { id: "hold", title: "Hold", kind: "approval" }), shown = cardOf(card).entry;
    await handIn(minutes(10));
    for (const minute of [11, 12]) await pass(minutes(minute));
    const press = await pressing(card, minutes(13), {}), ship = { choice: "0", label: "Ship" };
    expect(await press({ ...ship, entry: String(shown) })).toMatchObject({ ok: false });
    const again = { ok: false, said: "The result changed. Reload the page or update the app, then choose again." };
    expect(await press(ship)).toEqual(again);
    expect(await press({ note: "Ship it" })).toEqual(again);
    expect(cardOf(card).stage).toBe("pick");
    expect(await press({ ...ship, entry: String(cardOf(card).entry) })).toMatchObject({ ok: true });
    expect(cardOf(card).stage).toBe("hold");
  });

  test("an older Mac app still approves a card that was sent back and built again", async () => {
    built(TASK, "107", T0);
    const card = await carded(BUILD, CHECK, SHIP), press = await pressing(card, minutes(3));
    expect(await press({ decision: "send-back", note: "Make it 108" })).toMatchObject({ ok: true });
    const task = cardOf(card).task!;
    expect(approve(store, task, "alex", minutes(4), store.getScope(task)!.digest, plane.password)).toMatchObject({ ok: true });
    built(task, "108", minutes(5));
    for (const minute of [6, 7]) await pass(minutes(minute));
    expect(cardOf(card).stage).toBe("check");
    expect(await press({})).toMatchObject({ ok: true });
  });
});

describe("a build without a result doesn't hold its card", () => {
  const CHECKED = { ...BUILD, ifFails: "Check it" }, { ifFails: _none, ...LAST } = CHECK;
  test.each(["cancelled", "failed"] as const)("%s: the person is asked, and can answer", async state => {
    if (state === "failed") failed(T0); else store.setTaskState(TASK, state, T0);
    const card = await carded(CHECKED, LAST);
    expect(cardOf(card)).toMatchObject({ stage: "check", waiting: "Waiting for alex to approve or send it back" });
    expect(notices()).toHaveLength(1);
    expect(say(card, minutes(3))).toMatchObject({ ok: true });
  });

  test.each(["cancelled", "failed"] as const)("%s: the script on its failure path runs, as drawn", async state => {
    store.setTaskState(TASK, state, T0);
    await carded({ ...BUILD, ifFails: "Ship it" }, SHIP);
    await pass(minutes(3));
    expect(runs).toEqual([{ commit: "", total: "100" }]);
  });

  test.each<[string, () => Promise<void>]>([
    ["a cancelled revision", async () => { store.setTaskState(await revise(minutes(3)), "cancelled", minutes(5)); }],
    ["a failed attempt", async () => { failed(minutes(5)); }],
  ])("%s: the question says it is about the result before it", async (_, attempt) => {
    const first = built(TASK, "107", T0), card = await carded(BUILD, CHECK, SHIP);
    store.updateFlowCard(card, { waiting: null }, minutes(3));
    await attempt();
    for (const minute of [6, 7]) await pass(minutes(minute));
    expect(cardOf(card)).toMatchObject({ stage: "check", waiting: "The newest attempt made no result, so this is about the one before it. Waiting for alex to approve or send it back" });
    expect(say(card, minutes(8))).toMatchObject({ ok: true });
    await pass(minutes(9));
    expect(runs).toEqual([{ commit: first, total: "107" }]);
  });
});

describe("attack: no approval in the workflow", () => {
  test("handed-in code doesn't reach a step with a saved secret without a person", async () => {
    built(TASK, "107", T0);
    const card = await carded(BUILD, HOLD, SHIP);
    await handIn(minutes(10));
    for (const minute of [70, 71]) await pass(minutes(minute));
    expect(runs).toEqual([]);
    expect(cardOf(card)).toMatchObject({ stage: "ship", waiting: "Someone handed in code for this result, and Ship it uses a saved secret. Add an approval step before it, then move the card there." });
  });

  test("with one a time limit led past, the card is moved there, not a new one added", async () => {
    built(TASK, "107", T0);
    const card = await carded(BUILD, CHECK, SHIP);
    await handIn(minutes(10));
    store.moveFlowCard(card, { to: "ship", outcome: "moved", actor: "flow" }, minutes(40));
    await pass(minutes(41));
    expect(cardOf(card)).toMatchObject({ stage: "ship", waiting: "Someone handed in code for this result, and Ship it uses a saved secret. Move the card to a step that asks for approval." });
  });

  test("a step without one, and a build's own result, go on as drawn", async () => {
    const { secrets: _none, ...plain } = SHIP;
    built(TASK, "107", T0);
    await carded(BUILD, HOLD, plain);
    const second = await handIn(minutes(10));
    for (const minute of [70, 71]) await pass(minutes(minute));
    expect(runs).toEqual([{ commit: second, total: "0" }]);
  });

  test("a build's own result meets the saved secret as drawn", async () => {
    const first = built(TASK, "107", T0);
    await carded(BUILD, SHIP);
    await pass(minutes(3));
    expect(runs).toEqual([{ commit: first, total: "107" }]);
  });
});

test("a card approved before results were kept is asked about again, once", async () => {
  const first = built(TASK, "107", T0), card = await carded(BUILD, CHECK, HOLD, SHIP);
  expect(say(card, minutes(3))).toMatchObject({ ok: true });
  store.handle.prepare("DELETE FROM flow_send").run();
  for (const minute of [4, 5]) await pass(minutes(minute));
  expect(cardOf(card).stage).toBe("check");
  expect(say(card, minutes(6))).toMatchObject({ ok: true });
  for (const minute of [70, 71]) await pass(minutes(minute));
  expect(runs).toEqual([{ commit: first, total: "107" }]);
});
