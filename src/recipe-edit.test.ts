/** Editing a workflow preview in the console keeps who its words came from: the server reads it from the preview the editor was opened on (recipes.ts). */
import { movedToRoadmapOf } from "./store.js";
import { previewRoadmapPromote, promoteRoadmapItem } from "./roadmap.js";
import { chooseFlowCard } from "./flow-send.js";
import { addRoutine } from "./subagent-desk.js";
import { SUBAGENT_TEMPLATES } from "./subagents.js";
import { listenLocal } from "../test/test-world.js";
import { describe, afterEach, beforeEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { withActor } from "./actor.js";
import { fileTaskProposal } from "./proposal.js";
import { createWorkflowPreview, exportRecipe, launchWorkflow, saveWorkflowRecipe, starterRecipes } from "./recipes.js";
import { addApprover } from "./scope.js";
import { addCardToFlow, advanceFlows, decideFlowCard } from "./flow-engine.js";
import { addFlowTriggerTo, runFlowTriggers, runScheduleNow, setFlowTriggerOn } from "./flow-triggers.js";
import { saveScript } from "./flow-scripts.js";
import { signUnattended, unattendedViewOf } from "./flow-unattended.js";
import { WORKFLOW_ASKS } from "./flow-unattended-words.js";
import { exportFlow, importFlow, parseFlowFile, planFlowImport } from "./flow-share.js";
import { flowFromSteps } from "./flows.js";
import { Crew } from "./crew/board.js";
import { confirmLeadProposal } from "./lead-doors.js";
import { executeLeadTool } from "./lead-tools.js";
import { NO_OS_FENCE } from "../test/inside-fence.js";
import { waitOnParent } from "./follow-up-parent.js";
import { verifyApproverStanding } from "./principal.js";
import { confirmWorkflow, previewWorkflow, workflowList } from "./workflow-start.js";
import { createDecisionServer } from "./serve.js";
import { openStore, type Store } from "./store.js";
import { issueImported, keptReference, outsideWorkOf, stricterSource, outsideSourceOf, asksAPerson } from "./task-source.js";

const now = new Date("2026-12-29T10:00:00Z");
let dir: string, repo: string, store: Store, server: Server, base: string, cookie: string, clock: Date;
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-recipe-edit-")));
  repo = join(dir, "project");
  mkdirSync(repo);
  clock = now;
  store = openStore(join(dir, "orders.db"));
  const added = addApprover(store, "alex", now);
  if (!added.ok) throw new Error("bootstrap");
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", now);
  server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo, configDir: dir, clock: () => clock });
  base = await listenLocal(server);
  const signedIn = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: added.token }), redirect: "manual" });
  cookie = signedIn.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
});
afterEach(async () => {
  await new Promise<void>(done => server.close(() => done()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const read = async (path: string) => (await fetch(`${base}${path}`, { headers: { cookie } })).text();
const hidden = (page: string, name: string) => {
  const input = page.match(/<input [^>]*>/g)!.find(one => one.includes(`name="${name}"`));
  return input === undefined ? null : /value="([^"]*)"/.exec(input)?.[1] ?? "";
};
const post = async (path: string, fields: Record<string, string>) => {
  const answer = await fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base }, redirect: "manual", body: new URLSearchParams(fields) });
  expect([path, answer.status, answer.status === 303 ? "" : (await answer.text()).slice(0, 2000)]).toEqual([path, 303, ""]);
  return answer.headers.get("location")!;
};
const tokenIn = (location: string) => /[?&]preview=([0-9a-f]{32})/.exec(location)![1]!;
/** The editor, opened at `path` and sent with new words, as a browser sends it. `drop`: a page from before the editor named its preview. */
const edited = async (path: string, change: Record<string, string> = {}, drop = false) => sent(await read(path), change, drop);
const sent = async (page: string, change: Record<string, string> = {}, drop = false) => {
  const fields: Record<string, string> = {};
  for (const name of ["csrf", "repo", "projectRevision", "source", "sourceRevision", "sourceFormat", "preview"]) {
    const value = hidden(page, name);
    if (value !== null && !(drop && name === "preview")) fields[name] = value;
  }
  return tokenIn(await post("/recipes/preview", { ...fields, name: "Tidy", description: "Tidy up", goal: "Tidy the settings page.", not: "", touches: "", deliverable: "branch", planning: "skip", cadence: "once", ceiling: "",
    "criterion-0-id": "c1", "criterion-0-statement": "It is tidy", "criterion-0-evidence": "check", "criterion-0-how": "", purpose: "workflow", ...change }));
};
const started = async (token: string) => {
  const page = await read(`/recipes/preview?preview=${token}`);
  const at = await post("/recipes/launch", { csrf: hidden(page, "csrf")!, repo, projectRevision: hidden(page, "projectRevision")!, preview: token });
  return issueImported(store, decodeURIComponent(/\/t\/([^?]+)/.exec(at)![1]!));
};
const starter = () => starterRecipes().find(one => one.id === "lint-sweep")!.document;
const preview = () => createWorkflowPreview(store, "alex", repo, starter(), "custom", clock).token;
const agents = () => withActor({ account: "alex", lead: true }, preview);

test("an agent's preview a person edits still asks: once, twice, and saved as a recipe and used", async () => {
  const once = await edited(`/recipes/edit?preview=${agents()}`), twice = await edited(`/recipes/edit?preview=${once}`);
  expect([await started(once), await started(twice)]).toEqual([true, true]);
  const kept = await edited(`/recipes/edit?preview=${agents()}&purpose=recipe`);
  const page = await read(`/recipes/preview?preview=${kept}`);
  const saved = await post("/recipes/save", { csrf: hidden(page, "csrf")!, repo, projectRevision: hidden(page, "projectRevision")!, preview: kept, next: "use" });
  const recipe = /[?&]recipe=([0-9a-f]{24})/.exec(saved)![1]!;
  expect(await started(await edited(`/recipes/edit?recipe=${recipe}`))).toBe(true);
});

test("a person's own preview, edited by them, asks for nothing extra; nor does a new one", async () => {
  expect(await started(await edited(`/recipes/edit?preview=${await edited(`/recipes/edit?preview=${preview()}`)}`))).toBe(false);
  expect(await started(await edited("/recipes/new"))).toBe(false);
  expect(await started(await edited("/recipes/edit?recipe=lint-sweep"))).toBe(false);
});

test("words whose preview can't be read count as someone else's: an older page, one that expired, and one that isn't theirs", async () => {
  expect(await started(await edited(`/recipes/edit?preview=${preview()}`, {}, true))).toBe(true);
  expect(await started(await edited(`/recipes/edit?preview=${preview()}`, { preview: "0".repeat(32) }))).toBe(true);
  // The form's own source never clears what its preview keeps.
  expect(await started(await edited(`/recipes/edit?preview=${agents()}`, { source: "own-copy" }))).toBe(true);
  const old = preview();
  clock = new Date(now.getTime() + 31 * 60_000);
  expect(await started(await edited(`/recipes/edit?preview=${old}`))).toBe(true);
});

/*
 * The whole road. Words get into a recipe by the rows, and become work by the columns; every pair runs below.
 *
 *                                   | started | on its schedule | a card added to its workflow | revised | followed up
 * a new workflow                    |   own   |       own       |             own              |   own   |     own
 * a preview, edited                 | as made
 * a copy of a task                  | as the task
 * an import from a file             | outside
 * an agent's preview                | outside
 * a saved recipe, edited            | as saved
 * a saved recipe, used again        | as saved
 * a saved recipe, from the apps     | as saved
 * an older page                     | outside
 *
 * A card can hold outside words of its own: the stricter of the card's and its workflow's stands, whatever was signed for.
 */
const REPEAT = { cadence: "repeat", repeat: "daily", time: "09:00", weekday: "1", interval: "60", "interval-unit": "minutes", timezone: "UTC" };
const task = (id: string, from: string | null) => {
  if (store.getTask(id) !== null) return id;
  const made = fileTaskProposal(store, { id, title: "Tidy", goal: "Tidy the settings page.", repo, filedVia: "console", filedBy: { name: "alex", kind: "person" }, acceptance: [{ id: "c1", statement: "It works", how: null, evidence: ["check"] }] }, clock);
  if (!made.ok) throw new Error(made.message);
  if (from !== null) store.recordTaskSource(id, { flow: 0, card: 0, entry: 0 }, from, clock);
  return id;
};
const copied = (own: boolean) => own ? task("mine", null) : task("theirs", JSON.stringify({ label: "GitHub issue", verified: "github-import", external: { id: "acme/shop#1", url: null }, receipt: null }));
const savedFrom = (token: string) => saveWorkflowRecipe(store, "alex", repo, token, clock).id;
const importPage = async () => {
  const page = await read("/recipes/new");
  return (await fetch(`${base}/recipes/import`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf: hidden(page, "csrf")!, repo, projectRevision: hidden(page, "projectRevision")!, document: exportRecipe(starter()) }) })).text();
};
const ownOrTheirs = (own: boolean) => own ? preview() : agents();
/** Each way in, as a preview ready to start: whose words it can carry, and how it is made. */
const WAYS_IN: Record<string, { own?: true; outside?: true; make: (own: boolean, when: Record<string, string>) => Promise<string> }> = {
  "a new workflow": { own: true, make: async (_own, when) => edited("/recipes/new", when) },
  "a preview, edited": { own: true, outside: true, make: async (own, when) => edited(`/recipes/edit?preview=${ownOrTheirs(own)}`, when) },
  "a copy of a task": { own: true, outside: true, make: async (own, when) => edited(`/recipes/from-task?task=${copied(own)}`, when) },
  "an import from a file": { outside: true, make: async (_own, when) => sent(await importPage(), when) },
  "an agent's preview": { outside: true, make: async (_own, when) => withActor({ account: "alex", lead: true }, () => createWorkflowPreview(store, "alex", repo, { ...starter(), schedule: when["cadence"] === "repeat" ? "every:1440" : null } as never, "custom", clock).token) },
  "a saved recipe, edited": { own: true, outside: true, make: async (own, when) => edited(`/recipes/edit?recipe=${savedFrom(ownOrTheirs(own))}`, when) },
  "a saved copy of a task, edited": { own: true, outside: true, make: async (own, when) => edited(`/recipes/start?recipe=${savedFrom(await edited(`/recipes/from-task?task=${copied(own)}`))}`, when) },
  "an older page": { outside: true, make: async (_own, when) => edited(`/recipes/edit?preview=${preview()}`, when, true) },
};
const repeating = (flowId: number) => {
  const [trigger] = store.flowTriggers(flowId), before = new Set(store.listTasks().map(one => one.id));
  setFlowTriggerOn(store, trigger!, true, clock);
  expect(runScheduleNow(store, store.getFlowTrigger(trigger!.id)!, "alex", clock)).toMatchObject({ ok: true });
  return store.listTasks().find(one => !before.has(one.id))!.id;
};
const cardAdded = (flowId: number) => {
  const added = addCardToFlow(store, store.getFlow(flowId)!, { title: "Tidy it again", description: null, stage: null, words: "own" }, "alex", clock);
  if (!added.ok) throw new Error(added.message);
  advanceFlows(store, repo, clock);
  return store.getFlowCard(added.card!)!.task!;
};
const revisedOf = (id: string) => {
  store.createTask({ id: `${id}-v2`, title: "Again" }, clock);
  const ref = store.refFor("built-in", `${id}-v2`);
  store.placeTask(ref.id, repo);
  store.handle.exec("PRAGMA foreign_keys = OFF; ");
  store.markRevision(ref.id, id, 1);
  store.handle.exec("PRAGMA foreign_keys = ON; ");
  return `${id}-v2`;
};
const followed = (id: string) => { const after = task(`${id}-next`, null); waitOnParent(store, after, id, clock); return after; };
/** What each way out files, by whether a person must say yes first. */
const waysOut = async (make: (when: Record<string, string>) => Promise<string>) => {
  const launch = async (when: Record<string, string>) => launchWorkflow(store, "alex", repo, await make(when), clock, true);
  const started = (await launch({})).taskId!, flow = (await launch(REPEAT)).flowId!;
  const work = { started, "on its schedule": repeating(flow), "a card added to its workflow": cardAdded(flow), revised: revisedOf(started), "followed up": followed(started) };
  return Object.fromEntries(Object.entries(work).map(([out, id]) => [out, issueImported(store, id)]));
};
const all = (asks: boolean) => ({ started: asks, "on its schedule": asks, "a card added to its workflow": asks, revised: asks, "followed up": asks });

test.each(Object.entries(WAYS_IN).flatMap(([way, { own, outside, make }]) => [...(own ? [[way, "a person's own words", make, true] as const] : []), ...(outside ? [[way, "someone else's words", make, false] as const] : [])]))
("%s with %s: every way it becomes work agrees on whether to ask", async (_way, _whose, make, own) => {
  expect(await waysOut(when => make(own, when))).toEqual(all(!own));
});

/*
 * The same for a workflow itself, however its steps were written. Every card a person adds and every one its schedule starts:
 *
 * drawn by its person, or renamed by an agent           | own
 * drafted by the Lead, and confirmed by a person        | outside
 * made by an agent, even when a person edits it later   | outside
 * changed, or given a schedule, by an agent             | outside
 * given a button by an agent, with questions it wrote   | outside
 * given a button by an agent, with Toolroll's questions  | a person's own
 * imported from a file                                  | outside
 */
const steps = (say: string) => flowFromSteps([{ id: "build", title: "Build", kind: "task", planning: "skip", instructions: say, next: "Done" }, { id: "done", title: "Done", kind: "done" }], null);
const drawn = () => store.createFlow({ repo, name: "Upkeep", by: "alex", definitionJson: JSON.stringify(steps("Update the outdated packages.")) }, clock);
const redrawn = (flow: number, name = "Upkeep", say = "Update them all.") => {
  expect(store.saveFlow(flow, { name, definitionJson: JSON.stringify(steps(say)), sawRevision: store.getFlow(flow)!.revision, by: "alex" }, clock)).toBe(true);
  return flow;
};
const asAgent = <T,>(run: () => T) => withActor({ account: "alex", lead: true }, run);
/** One Lead turn that drafts, and the person's yes to its card. */
const proposed = (operation: string, args: Record<string, unknown>, tool = "propose_flow") => {
  const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
  if (!standing.ok) throw new Error("alex");
  const who = standing.who;
  const session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "flows", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, clock);
  const thread = store.openLeadThread(who.name, who.ceilingDigest, clock).thread.id;
  const turn = store.openLeadTurn({ approver: who.name, session, thread, credentialKey: "flows", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, clock);
  if (!turn.ok) throw new Error(turn.reason);
  const begun = store.startLeadTurn(turn.id, clock);
  if (!begun.ok) throw new Error("start");
  const made = executeLeadTool({ store, who, now: clock, step: 1, readDecisions: new Map(), evidenceRoot: dir,
    draft: (kind, payload) => store.draftLeadProposal({ thread, turn: turn.id, kind, payload, ceilingDigest: who.ceilingDigest }, clock) }, tool, { operation, ...args });
  if (!made.ok) throw new Error(made.message);
  store.finalizeLeadTurn(turn.id, begun.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Here it is.", activity: "" } }, clock);
  return () => confirmLeadProposal(store, who, (made.body as { proposal: number }).proposal, clock, { authority: "full", via: "telegram", evidenceRoot: dir });
};
const drafted = (...lead: Parameters<typeof proposed>) => {
  expect(proposed(...lead)()).toMatchObject({ ok: true });
  return store.listFlows([repo])[0]!.id;
};
/** Alex confirms what the Lead does on a card: the act is theirs, and its words stay the Lead's. */
describe("words the Lead wrote, confirmed by a person", () => {
  const card = (stage: "yes" | "pick") => {
    const flow = store.createFlow({ repo, name: "Look first", by: "alex", definitionJson: JSON.stringify(flowFromSteps([
      { id: "yes", title: "Look", kind: "approval", next: "Build", ifFails: "Build" },
      { id: "pick", title: "Pick", kind: "choose", options: [{ label: "Stop", goesTo: "Done" }, { label: "Go", goesTo: "Build" }], ifReplied: "Build" },
      { id: "build", title: "Build", kind: "task", planning: "skip", instructions: "Do {{card.title}}.", next: "Done" }, { id: "done", title: "Done", kind: "done" }], null)) }, clock);
    const id = store.addFlowCard({ flow, title: "Tidy it", description: null, stage, by: "alex", byKind: "person" }, clock);
    store.setFlowCardOwner(id, "alex", "alex", clock);
    advanceFlows(store, repo, clock);
    return id;
  };
  const task = (id: number) => { advanceFlows(store, repo, clock); return store.getFlowCard(id)!.task!; };
  const mine = { note: "Change it all.", actor: "alex", repos: [repo], words: "own" as const };
  const ACTS: Record<string, { stage: "yes" | "pick"; lead: (id: number) => unknown; person: (id: number) => unknown }> = {
    "an approval's note": { stage: "yes", lead: id => drafted("approve", { card: id, note: "Change it all." }), person: id => decideFlowCard(store, { ...mine, repos: [repo], card: id, decision: "approve" }, clock) },
    "a send-back's note": { stage: "yes", lead: id => drafted("send_back", { card: id, note: "Change it all." }), person: id => decideFlowCard(store, { ...mine, repos: [repo], card: id, decision: "send-back" }, clock) },
    "a reply": { stage: "pick", lead: id => drafted("choose", { card: id, note: "Change it all." }), person: id => chooseFlowCard(store, { ...mine, repos: [repo], card: id, choice: null, where: "Toolroll" }, clock) },
  };
  test.each(Object.entries(ACTS))("%s", (_what, { stage, lead, person }) => {
    const theirs = card(stage), own = card(stage);
    lead(theirs);
    expect(person(own)).toMatchObject({ ok: true });
    expect([issueImported(store, task(theirs)), issueImported(store, task(own))]).toEqual([true, false]);
  });

  test("an approval with no note adds no words", () => {
    const id = card("yes");
    drafted("approve", { card: id });
    expect(issueImported(store, task(id))).toBe(false);
  });

  test("a card", () => {
    const flow = drawn();
    drafted("add_card", { flow, title: "Change it all" });
    expect(issueImported(store, task(store.flowCards(flow, false)[0]!.id))).toBe(true);
  });

  test("the reason a task moves to Roadmap", () => {
    const ctx = { actor: { person: "alex", agent: null }, createdVia: "console", provenance: "person", repos: [repo], includeUnscoped: true, role: "approver", now: clock } as const;
    const again = (reason?: string) => {
      const moved = cardAdded(drawn());
      drafted("task_move_to_roadmap", { task: moved, ...(reason === undefined ? {} : { reason }) }, "propose_action");
      const itemId = movedToRoadmapOf(store, moved)!.roadmapItemId;
      const shown = previewRoadmapPromote(store, { person: "alex", repos: [repo], includeUnscoped: true, canEdit: true, canPromote: true }, itemId, {});
      if (!shown.ok) throw new Error(shown.message);
      const { itemVersion, proposalDigest, title, goal, acceptance } = shown.preview;
      const made = promoteRoadmapItem(store, ctx, itemId, { itemVersion, proposalDigest, repo, title, goal, acceptance });
      if (!made.ok || !made.taskId) throw new Error("not promoted");
      return asksAPerson(store, made.taskId);
    };
    expect([again("Change it all"), again()]).toEqual([true, false]);
  });

  test.each<[string, (task: string) => void]>([
    ["title", task => { store.handle.prepare("UPDATE task SET title = 'Something else' WHERE id = ?").run(task); }],
    ["goal", task => { store.saveScope({ ...store.getScope(task)!, goal: "Something else" }); }],
    ["state", task => { store.setTaskState(task, "done", clock); }],
  ])("a move to Roadmap is refused once the task's %s has changed", (_what, change) => {
    const task = cardAdded(drawn()), confirm = proposed("task_move_to_roadmap", { task, reason: "Later" }, "propose_action");
    change(task);
    expect(confirm()).toMatchObject({ ok: false, reason: "stale", said: "This action changed. Ask for a fresh proposal." });
    expect(movedToRoadmapOf(store, task)).toBeNull();
  });

  test("what a subagent is asked to do", () => {
    const id = store.createSubagent({ repo, handle: "maya", soul: SUBAGENT_TEMPLATES[0]!.soul, model: null, manager: "alex", by: "alex" }, clock);
    drafted("ask", { subagent: id, text: "Change it all" }, "propose_subagent");
    const desk = store.listFlows([repo]).find(one => one.name.endsWith("desk"))!;
    expect(outsideSourceOf(store, store.flowCards(desk.id, false)[0]!)?.verified).toBe("read:agent");
  });

  test("a subagent's routine", () => {
    const id = store.createSubagent({ repo, handle: "maya", soul: SUBAGENT_TEMPLATES[0]!.soul, model: null, manager: "alex", by: "alex" }, clock);
    expect(addRoutine(store, store.getSubagent(id)!, "daily 09:00", "Tidy up", "alex", clock, null)).toMatchObject({ ok: true });
    const desk = () => store.listFlows([repo]).find(one => one.name.endsWith("desk"))!.id;
    expect(store.flowWords(desk())).toBe("own");
    drafted("add_routine", { subagent: id, schedule: "daily 10:00", text: "Change it all" }, "propose_subagent");
    expect(store.flowWords(desk())).toBe("agent");
  });
});
const LEAD_STEPS = [{ id: "build", title: "Build", kind: "task", planning: "skip", instructions: "Update them all.", next: "done" }];
test.each<[string, () => number, boolean]>([
  ["drawn by its person", drawn, false],
  ["renamed by an agent", () => { const flow = drawn(); return asAgent(() => redrawn(flow, "Weekly upkeep", "Update the outdated packages.")); }, false],
  ["drafted by the Lead", () => drafted("create", { repo: "r1", name: "Upkeep", steps: LEAD_STEPS }), true],
  ["changed by the Lead", () => { const flow = drawn(); drafted("edit", { flow, steps: LEAD_STEPS }); return flow; }, true],
  ["given a schedule by the Lead", () => { const flow = drawn(); drafted("add_trigger", { flow, settings: { kind: "schedule", schedule: "daily 10:00", title: "Update them all" } }); return flow; }, true],
  ["given a button by an agent, with questions it wrote", () => { const flow = drawn(); asAgent(() => addFlowTriggerTo(store, store.getFlow(flow)!, { kind: "button", label: "Fix", questions: ["Which file?"] }, "alex", clock, null)); return flow; }, true],
  ["given a button by an agent, with Toolroll's own questions", () => { const flow = drawn(); asAgent(() => addFlowTriggerTo(store, store.getFlow(flow)!, { kind: "button", label: "Fix" }, "alex", clock, null)); return flow; }, false],
  ["given a schedule by an agent", () => { const flow = drawn(); asAgent(() => addFlowTriggerTo(store, store.getFlow(flow)!, { kind: "schedule", schedule: "daily 10:00", title: "Update them all" }, "alex", clock, null)); return flow; }, true],
  ["given another start by an agent, with no words of its own", () => { const flow = drawn(); asAgent(() => addFlowTriggerTo(store, store.getFlow(flow)!, { kind: "flow", flow, when: "done" }, "alex", clock, null)); return flow; }, false],
  ["made by an agent", () => asAgent(drawn), true],
  ["changed by an agent", () => { const flow = drawn(); return asAgent(() => redrawn(flow)); }, true],
  ["made by an agent, then edited by a person", () => redrawn(asAgent(drawn)), true],
  ["imported from a file", () => importFlow(store, planFlowImport(store, repo, parseFlowFile(JSON.stringify(exportFlow(store, store.getFlow(drawn())!, null).file)), {}, "alex"), "alex", clock, null).id, true],
])("a workflow %s: a card a person adds, one its signed schedule starts, and why", async (_how, make, asks) => {
  if (NO_OS_FENCE) store.setUnfencedAgentsAllowed(true, "alex", clock);
  const flow = make();
  expect(issueImported(store, cardAdded(flow))).toBe(asks);
  const daily = addFlowTriggerTo(store, store.getFlow(flow)!, { kind: "schedule", schedule: "daily 09:00", title: "Upkeep", description: null }, "alex", clock, null);
  if (!daily.ok) throw new Error(daily.message);
  // Whoever signs is told first that it still asks, and so is whoever reads the card.
  const shown = () => unattendedViewOf(store, store.getFlow(flow)!, { name: "alex", approver: true }, clock);
  expect(shown().terms.head.includes(WORKFLOW_ASKS)).toBe(asks);
  expect(await signUnattended(store, { flow, signer: "alex", ask: { days: 2, budgetMicrousd: null, dailyRunCap: null } }, clock)).toMatchObject({ ok: true });
  expect(shown().active!.words.includes(WORKFLOW_ASKS)).toBe(asks);
  const later = new Date(clock.getTime() + 3_600_000);
  store.updateFlowTrigger(daily.id, { nextAt: clock.toISOString() }, later);
  await runFlowTriggers(store, repo, later, { gh: async () => ({ code: 1, stdout: "", stderr: "" }), fetch, dir } as unknown as Parameters<typeof runFlowTriggers>[3]);
  advanceFlows(store, repo, later);
  const card = store.getFlowCard(store.lastFlowTriggerCard(daily.id)!)!;
  expect([issueImported(store, card.task!), store.scopeSealed(card.task!), card.waiting])
    .toEqual([asks, !asks, asks ? `Filed as a task. ${WORKFLOW_ASKS}` : "Filed as a task, approved: this flow runs on its own"]);
});

test.each<[string, () => number, string]>([
  ["it runs on its own", drawn, "Filed as a task, approved: this flow runs on its own."],
  ["it still asks", () => asAgent(drawn), `Filed as a task. ${WORKFLOW_ASKS}`],
])("a full crew is said after why a signed workflow's task waits or not: %s", async (_how, make, first) => {
  if (NO_OS_FENCE) store.setUnfencedAgentsAllowed(true, "alex", clock);
  const flow = make();
  const daily = addFlowTriggerTo(store, store.getFlow(flow)!, { kind: "schedule", schedule: "daily 09:00", title: "Upkeep", description: null }, "alex", clock, null);
  if (!daily.ok) throw new Error(daily.message);
  expect(await signUnattended(store, { flow, signer: "alex", ask: { days: 2, budgetMicrousd: null, dailyRunCap: null } }, clock)).toMatchObject({ ok: true });
  store.updateFlowTrigger(daily.id, { nextAt: clock.toISOString() }, clock);
  await runFlowTriggers(store, repo, clock, { gh: async () => ({ code: 1, stdout: "", stderr: "" }), fetch, dir } as unknown as Parameters<typeof runFlowTriggers>[3]);
  const card = store.lastFlowTriggerCard(daily.id)!, crew = new Crew(store), standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
  if (!standing.ok) throw new Error("alex");
  const thread = store.openLeadThread("alex", standing.who.ceilingDigest, clock).thread.id;
  const tasks = [1, 2, 3, 4, 5].map(n => {
    const made = fileTaskProposal(store, { id: `member-${n}`, title: `Member ${n}`, repo, filedVia: "console", filedBy: { name: "alex", kind: "person" } }, clock);
    if (!made.ok) throw new Error(made.message);
    return made.id;
  });
  crew.configure(crew.register({ thread, owner: "alex", repo, card, tasks, title: "Upkeep" }, clock), true, clock);
  advanceFlows(store, repo, clock);
  const { task, waiting } = store.getFlowCard(card)!;
  expect(waiting).toBe(`${first} Crew chat holds 5 agents, counting finished ones. ${task} can’t message the crew.`);
});

test.each([[true, "signable"], [false, "outside"]] as const)("a script's card on a workflow its owner signed for: the stricter of the card's words and the workflow's stands (own: %s)", async (own, level) => {
  if (NO_OS_FENCE) store.setUnfencedAgentsAllowed(true, "alex", clock);
  const flow = launchWorkflow(store, "alex", repo, await edited(`/recipes/edit?preview=${ownOrTheirs(own)}`, REPEAT), clock, true).flowId!;
  const next = launchWorkflow(store, "alex", repo, await edited(`/recipes/edit?preview=${preview()}`, REPEAT), clock, true).flowId!;
  expect(saveScript(store, repo, { name: "issues", about: "Open issues", language: "shell", body: "echo '[]'", timeoutMinutes: 1 }, "alex", clock)).toMatchObject({ ok: true });
  const script = addFlowTriggerTo(store, store.getFlow(flow)!, { kind: "schedule", schedule: "daily 09:00", script: "issues" }, "alex", clock, null);
  const after = addFlowTriggerTo(store, store.getFlow(next)!, { kind: "flow", flow, when: "build" }, "alex", clock, null);
  if (!script.ok || !after.ok) throw new Error("trigger");
  expect(await signUnattended(store, { flow, signer: "alex", ask: { days: 2, budgetMicrousd: null, dailyRunCap: null, include: [script.id] } }, clock)).toMatchObject({ ok: true });
  const later = new Date(clock.getTime() + 3_600_000);
  store.updateFlowTrigger(script.id, { nextAt: clock.toISOString() }, later);
  await runFlowTriggers(store, repo, later, { gh: async () => ({ code: 1, stdout: "", stderr: "" }), fetch, dir, scratch: join(dir, "scratch"),
    shell: async () => ({ code: 0, stdout: JSON.stringify([{ key: 1, title: "Bump a dependency" }]), stderr: "" }) } as unknown as Parameters<typeof runFlowTriggers>[3]);
  advanceFlows(store, repo, later);
  const filed = store.getFlowCard(store.lastFlowTriggerCard(script.id)!)!.task!;
  expect([outsideWorkOf(store, filed), store.scopeSealed(filed)]).toEqual([level, own]);
  // The brief still says what the card's words are, and a card this one starts elsewhere is no milder.
  expect(keptReference(store.taskSourceOf(filed))).toContain("The issues script");
  await runFlowTriggers(store, repo, later, { gh: async () => ({ code: 1, stdout: "", stderr: "" }), fetch, dir } as unknown as Parameters<typeof runFlowTriggers>[3]);
  advanceFlows(store, repo, later);
  expect(outsideWorkOf(store, store.getFlowCard(store.lastFlowTriggerCard(after.id)!)!.task!)).toBe(level);
});

test.each([[true, false], [false, true]])("a saved recipe used again from the apps keeps whose words it holds (own: %s)", async (own, asks) => {
  const id = `w-${savedFrom(ownOrTheirs(own))}`, standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
  if (!standing.ok) throw new Error("alex");
  const workflow = { project: workflowList(store, standing.who).project, id, revision: 1, answers: [] };
  const shown = previewWorkflow(store, standing.who, workflow, clock, false);
  const before = new Set(store.listTasks().map(one => one.id));
  confirmWorkflow(store, standing.who, { workflow, digest: shown.digest, nonce: shown.nonce }, clock, dir);
  expect(issueImported(store, store.listTasks().find(one => !before.has(one.id))!.id)).toBe(asks);
});

test("a preview vouches only for the words it was opened on", async () => {
  // A new form and a task's copy open on no preview, and refuse to name one.
  for (const path of ["/recipes/new?", `/recipes/from-task?task=${copied(false)}&`]) {
    const answer = await fetch(`${base}${path}preview=${preview()}`, { headers: { cookie } });
    expect([path, answer.status]).toEqual([path, 400]);
  }
  // Whatever pair a form posts, the stricter of its source and its preview stands.
  const saved = savedFrom(agents());
  for (const [source, token] of [["task-copy", preview()], ["imported", preview()], [saved, preview()], ["custom", agents()], ["own-copy", agents()]] as const) {
    expect([source, await started(await edited("/recipes/new", { source, preview: token }))]).toEqual([source, true]);
  }
  expect(await started(await edited("/recipes/new", { source: "own-copy", preview: preview() }))).toBe(false);
});

test("a card's own mark never stands in for its workflow's: what is milder, or judged elsewhere, counts as outside and keeps its name", () => {
  const from = (verified: string) => ({ label: "The card", verified, external: { id: null, url: null }, receipt: null });
  const agent = from("read:agent");
  for (const verified of ["read:script", "read:plane-review", "read:step", "roadmap:person", "roadmap:lead", "roadmap:agent"]) expect(stricterSource(from(verified), agent)).toEqual(from("read:flow"));
  for (const verified of ["read:github", "github", "none", "github-import"]) expect(stricterSource(from(verified), agent)).toEqual(from(verified));
  expect([stricterSource(null, agent), stricterSource(from("read:script"), null), stricterSource(null, null)]).toEqual([agent, from("read:script"), null]);
});
