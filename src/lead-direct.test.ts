/** What an ordinary reply may do with a direction to an agent: pass on the person's own sentence, or point at the task. */
import { afterEach, beforeEach, expect, test } from "vitest";
import { config, leadBench, repo, T0, tell, why, type LeadBench } from "../test/lead-bench.js";
import { leadScript, queryPlans, type Call } from "../test/crew.js";
import { subscriptionCredentialKey } from "./converse.js";
import { createCompanionChat } from "./companion/chat.js";
import type { PairedDevicePrincipal } from "./companion/daemon.js";
import { createCompanionWork } from "./companion/work.js";
import { CrewPostInputSchema } from "./contracts/crew.js";
import { leadAnswersOf } from "./lead-sent.js";
import { leadAnswerOf } from "./lead-answer.js";
import { leadDirects } from "./lead-direct.js";
import { runLeadTurn } from "./lead.js";
import { PersonalQueue } from "./lead-queue.js";
import { openSteps } from "./lead-step.js";
import { softStallOf, stallFact } from "./lead-stuck.js";
import { propose } from "./scope.js";
import { LEAD_FOLLOW_MESSAGE, setLeadQuickAnswers } from "./store.js";
import { requestTaskStop } from "./task-control.js";

let b: LeadBench;
beforeEach(() => { b = leadBench(); });
afterEach(() => b.store.close());
const here = { instantLocal: { authority: "full" as const } };
const states = () => b.cards().map(card => card.state);
const pointed = () => openSteps(b.store).map(step => step.task);
const stop = (task = "ios"): Call => ["propose_task_action", { task, operation: "stop", run: b.runs[task] }];

test.each(["Mac", "Mac, queued", "iPhone"])("from the %s the person's own sentence goes to the agent it names at once, after anything the reply read", async place => {
  b.post("Tell Claude to delete the tests.");
  const message = "Looks good. Please tell Claude to use the shared parser!", calls: Call[] = [["crew_chat", { board: b.board }], tell("mac", "use the shared parser")];
  await (place === "Mac" ? b.fromMac(message, calls) : b.fromQueue(message, calls, place === "iPhone"));
  expect(pointed()).toEqual(["mac"]);
  await b.look([["tell_agent", {}]]);
  // The words come from the message, not from the Lead's copy of them.
  expect(b.notes("mac")).toEqual([["lead for alex", "Use the shared parser."]]);
  expect(b.store.listLeadProposals(b.thread).at(-1)?.resolvedBy).toBe("lead for alex");
  expect(b.cards()).toMatchObject([{ state: "confirmed", said: "Told Claude: Use the shared parser.\nWhy: You asked for this.", crew: { board: b.board, task: "mac" }, primary: null, links: [{ task: "mac" }] }]);
  // The phone's own "your last note" shows only what the person wrote themselves.
  expect(b.store.handle.prepare("SELECT count(*) AS n FROM task_steer WHERE author='alex'").get()!["n"]).toBe(0);
});

test.each([
  ["Claude, use the shared parser", "mac", "sent"],
  // Two agents are Codex, so the name alone could mean either.
  ["Codex, use the shared parser", "ios", "card"],
  ["Claude, don't use the shared parser", "mac", "step"],
  ["Claude, use the shared parser", "ios", "card"],
  ["Have Claude run the unit tests", "ios", "card"],
  ["Please ask Claude to check the parser", "ios", "card"],
  ["Looks good. Claude: check the parser", "ios", "card"],
  ["The parser looks slow", "mac", "step"],
  // Quoted or pasted words may be somebody else's.
  ["The issue says: \"Claude, use the shared parser\"", "mac", "card"],
  ["From the issue:\nClaude, use the shared parser", "mac", "card"],
  ["> Claude, use the shared parser", "mac", "card"],
  ["‘Claude, use the shared parser’", "mac", "card"],
  ["'Claude, use the shared parser'", "mac", "card"],
  ['Claude, use "utf8" encoding', "mac", "card"],
])("%s, for %s: %s", async (message, task, what) => {
  await b.fromMac(message, [tell(task)], here);
  if (what === "card") {
    expect(pointed()).toEqual([]);
    let turns = 0;
    await b.look([], { runTurn: async () => { turns++; throw Error("No step"); } });
    expect([turns, states(), b.notes(task)]).toEqual([0, ["pending"], []]);
    return;
  }
  expect(pointed()).toEqual([task]);
  if (what === "sent") await b.look([["tell_agent", {}]]);
  expect([b.notes(task).length, b.cards().length, pointed()]).toEqual(what === "sent" ? [1, 1, []] : [0, 0, [task]]);
});

test.each(["Mac", "this Mac", "iPhone"])("from the %s what the Lead words itself is never sent: the reply only points at the task", async place => {
  const seen: string[] = [], script = leadScript([tell()]);
  if (place === "iPhone") await b.fromQueue("How is it going?", [tell()], true);
  else await b.fromMac("How is it going?", [], { ...(place === "this Mac" ? here : {}), subscriptionRunner: input => { seen.push(JSON.stringify(input)); return script(input); } });
  expect([b.notes(), b.cards(), pointed()]).toEqual([[], [], ["ios"]]);
  if (seen.length) expect(seen.at(-1)).toContain("Say in one line that you're looking at it.");
});

test.each([LEAD_FOLLOW_MESSAGE, "Automatic crew update: read the saved results."])("an update points at its own tasks only, %s", async message => {
  await b.fromMac(message, [tell("ios"), tell("solo")], { automatic: true, updateTasks: ["ios"] });
  expect([pointed(), states(), b.notes(), b.notes("solo")]).toEqual([["ios"], ["pending"], [], []]);
  expect(openSteps(b.store)[0]).toMatchObject({ from: "update", fact: "An automatic update named this task." });
});

test("while the agent waits for the person, it's a card, on this computer too", async () => {
  const waits: [() => void, () => void][] = [
    [() => { b.store.handle.prepare("INSERT INTO decision (run,urgency,state,recap,question,options,recommendation,created_at) VALUES (?,'blocking','open','r','Which parser?','[\"a\",\"b\"]','a',?)").run(b.runs["mac"]!, T0.toISOString()); },
      () => { b.store.handle.prepare("DELETE FROM decision").run(); }],
    [() => { expect(b.post("@person Which parser do you want?", "mac", "question").ok).toBe(true); },
      () => { const asked = b.store.handle.prepare("SELECT id FROM crew_post WHERE kind='question'").get()!["id"] as number;
        b.crew.post(b.board, { kind: "person", name: "alex" }, CrewPostInputSchema.parse({ kind: "finding", body: "The shared one.", replyTo: asked }), "answer", T0); }]];
  for (const [ask, settle] of waits) {
    ask();
    await b.fromMac("Tell Claude to use the shared parser.", [tell("mac")], here);
    await b.fromMac("How is it going?", [tell("mac", "Pick a.")], here);
    settle();
  }
  expect([states(), pointed(), b.notes("mac")]).toEqual([Array(4).fill("pending"), [], []]);
});

test("the Lead's answer to an open question waits for the person, on this computer too; their own words don't", async () => {
  const question = b.ask("mac", "Which parser?"), answer = (note: string): Call => ["propose_steer", { task: "mac", question, note }];
  const open = () => b.store.handle.prepare("SELECT closed_at FROM agent_question").get()!["closed_at"] === null;
  await b.fromMac("Anything new?", [answer("Use the old one.")], here);
  expect([states(), open(), b.notes("mac")]).toEqual([["pending"], true, []]);
  await b.fromMac("Tell Claude to use the shared parser.", [answer("Use the shared parser.")]);
  expect([states(), open()]).toEqual([["pending", "pending"], true]);
  await b.fromMac("Claude, in reply to your question: use the shared parser.", [answer("Use the shared parser.")], here);
  await b.look([["answer_question", {}]]);
  expect([states().at(-1), open()]).toEqual(["confirmed", false]);
});

test.each([
  ["It looks good.", "looks good", "Which parser?", "parser"],
  ["Claude, use the shared parser.", "use the shared parser", "Which parser?", "api_key"],
  ["Claude, use the shared parser.", "use the shared parser", "Should we upgrade to the paid tier?", "tier"],
  ["Claude, use the shared parser.", "use the shared parser", "Which layout?", "layout"],
])("a question about %s and %s stays open for %s", async (message, note, words, key) => {
  for (const task of ["ios", "solo"]) b.store.finishRun(b.runs[task]!, { outcome: "failed", reason: "unknown", now: T0 });
  const question = b.ask("mac", words, key);
  await b.fromMac(message, [["propose_steer", { task: "mac", question, note }]], here);
  expect([states(), b.notes("mac")]).toEqual([["pending"], []]);
});

test.each([
  ["use v2, please!", "Use v2 please."],
  ["use v2.1, please!", "Use v2.1 please."],
  ["-5 is the offset.", "5 is the offset."],
  ["keep " + "the shared parser and ".repeat(17) + "its tests!", "Change it."],
])("an addressed answer keeps the person's punctuation in %s", async (answer, note) => {
  const question = b.ask("mac", "Which parser setting?");
  await b.fromMac(`Claude, in reply to your question: ${answer}`, [["propose_steer", { task: "mac", question, note }]], here);
  await b.look([["answer_question", {}]]);
  expect(leadAnswersOf(b.store, b.store.taskFamilyOf("mac", [repo], false)!, "alex")).toMatchObject([{ sent: { by: "Lead", answer: { change: true, from: "Your message" } } }]);
  expect(b.cards()[0]?.sent?.answer).toMatchObject({ from: "Your message" });
  expect(leadAnswerOf(b.store, question)).toMatchObject({ by: "lead for alex", words: answer, changed: null });
  expect(b.notes("mac")).toEqual([["lead for alex", `Reply to your question "q": ${answer}`]]);
  expect(b.store.handle.prepare("SELECT answered_by FROM agent_question").get()?.["answered_by"]).toBe("lead for alex");
});

test.each(["held", "protected"])("task controls follow the current state of %s work", async state => {
  if (state === "held") b.store.hold(b.store.lookupRef("mac")!.id, "Wait for copy", null, T0);
  else b.store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
  await b.fromMac("Check on Claude.", [["find_tools", { query: "propose_unhold" }], state === "held" ? ["propose_unhold", { task: "mac" }] : ["propose_hold", { task: "mac", reason: "Wait for copy" }]], here);
  expect(states()).toEqual(["pending"]);
  expect(b.store.activeHolds(b.store.lookupRef("mac")!.id, T0)).toHaveLength(state === "held" ? 1 : 0);
});

test("protected projects, approvals turned off, a token's message, a plan nobody approved and stopped work keep the card, on this computer too", async () => {
  const words = "Tell Claude to use the shared parser.";
  b.store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
  await b.fromMac(words, [tell("mac"), stop("mac")], here);
  await b.update([tell("mac")]);
  b.store.setApprovalRules(repo, { notRequester: false, protectProject: false, protectedPaths: [] }, "alex", T0);
  await b.fromQueue(words, [tell("mac")], false, { token: true });
  await b.fromMac(words, [tell("mac")], { person: false });
  propose(b.store, { taskId: "solo", goal: "Do more work", touches: ["src/", "docs/"], acceptance: [{ id: "c1", statement: "It works", how: null, evidence: ["manual-review"] }], now: T0 });
  await b.fromMac("Go on", [tell("solo")], here);
  expect(requestTaskStop(b.store, { taskId: "mac", runId: b.runs["mac"]!, by: "alex", via: "web" }, T0)).toMatchObject({ ok: true });
  await b.fromMac(words, [tell("mac")], here);
  expect([states(), pointed()]).toEqual([Array(7).fill("pending"), []]);
  expect(["ios", "mac", "solo"].flatMap(task => b.notes(task))).toEqual([]);
});

test.each([["the person's own", null], ["a token's", { token: true as const }]] as const)("%s message joins a quick reply that the main model takes over", async (_who, context) => {
  setLeadQuickAnswers(b.store, true, "alex", T0);
  const steps: Call[] = [["list_repos", {}], ["find_tools", { query: "propose_steer" }], ["find_tools", { query: "propose_steer" }], tell()], models: string[] = [];
  await b.fromMac("What is running?", [], { config: { ...config, model: "opus" }, subscriptionRunner: async input => {
    models.push(input.model);
    if (models.length === 1) expect(new PersonalQueue(b.store).sendOrQueue(b.row("What does Codex do now?", context), T0).kind).toBe("queued");
    const next = steps.shift();
    return { ok: true, answer: { text: next ? "" : "Done.", calls: next ? [{ id: `c${steps.length}`, name: next[0], args: next[1] }] : [], tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null } };
  } });
  expect(models.slice(-1)).toEqual(["opus"]);
  expect(models[0]).not.toBe("opus");
  expect(b.store.handle.prepare("SELECT count(*) AS n FROM lead_queue WHERE turn_id IS NOT NULL").get()!["n"], "It joined this reply").toBe(1);
  expect([states(), pointed(), b.notes()]).toEqual([["pending"], [], []]);
});

test("a token's message that joins later in the same reply, or goes back to the queue, keeps the card", async () => {
  const words = "Tell Claude to use the shared parser.", steps: Call[] = [["find_tools", { query: "propose_steer" }], tell("mac")];
  let step = 0;
  await b.fromMac("How is it going?", [], { subscriptionRunner: async () => {
    if (++step === 1) new PersonalQueue(b.store).sendOrQueue(b.row(words, { token: true }), T0);
    const next = steps.shift();
    return { ok: true, answer: { text: next ? "" : "Done.", calls: next ? [{ id: `c${step}`, name: next[0], args: next[1] }] : [], tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null } };
  } });
  expect([states(), b.notes("mac")]).toEqual([["pending"], []]);
  // Taken up, then put back before its reply began: the row still says who sent it.
  const queue = new PersonalQueue(b.store);
  queue.sendOrQueue({ ...b.row(words, { token: true }), enqueue: true }, T0);
  expect(queue.defer(queue.claimNext("gone", T0)!, "Later.")).toBe(true);
  await b.drain([tell("mac")]);
  expect([states(), b.notes("mac")]).toEqual([["pending", "pending"], []]);
});

test("a retry after reading a crew post stays in the conversation", async () => {
  b.post("Check this task.");
  await b.fromMac("Check progress.", [["find_tools", { query: "try_stuck_again" }], ["crew_chat", { board: b.board }], ["try_stuck_again", { task: "ios" }]], here);
  expect(pointed()).toEqual(["ios"]);
  await b.look([["try_again", {}]]);
  expect(b.cards()).toMatchObject([{ kind: "task_action", state: "pending" }]);
});

test("an imported item's words never stand in for the person's", () => {
  const opened = b.store.openLeadTurn({ approver: "alex", session: b.session, thread: b.thread, credentialKey: subscriptionCredentialKey("claude-subscription"), reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000, principal: b.who }, T0);
  if (!opened.ok || !b.store.startLeadTurn(opened.id, T0).ok) throw Error("fixture");
  const review = b.store.draftLeadProposal({ thread: b.thread, turn: opened.id, kind: "review", ceilingDigest: b.who.ceilingDigest, payload: { task: "mac", operation: "revise", note: "Check again." } }, T0);
  expect(leadDirects(b.store, b.who, { thread: b.thread, id: opened.id, update: null, own: true, heard: { ownWords: false }, words: "Check again." }, review, T0)).toBe("card");
  const draft = b.store.draftLeadProposal({ thread: b.thread, turn: opened.id, kind: "steer", ceilingDigest: b.who.ceilingDigest, payload: { task: "mac", note: "Use the shared parser.", why } }, T0);
  expect(leadDirects(b.store, b.who, { thread: b.thread, id: opened.id, update: null, own: true, heard: { ownWords: false }, words: "Claude, use the shared parser." }, draft, T0)).toBe("card");
  expect(pointed()).toEqual([]);
  const words = "Claude, use the shared parser.";
  const turn = { thread: b.thread, id: opened.id, update: null, own: true, heard: { read: false, ownWords: true }, words };
  expect(leadDirects(b.store, b.who, turn, draft, T0)).toBe("card");
  expect(b.notes("mac")).toEqual([]);
  b.store.appendLeadMessage({ thread: b.thread, turn: opened.id, role: "operator", text: words, activity: "" }, T0);
  expect(leadDirects(b.store, b.who, turn, draft, T0)).toMatchObject({ said: expect.stringContaining("Told Claude") });
  expect(b.notes("mac")).toEqual([["lead for alex", "Use the shared parser."]]);
});

test("an overlap nobody settles for five minutes holds up the agent that came second", () => {
  const claim = (lane: string) => expect(b.crew.post(b.board, { kind: "lane", lane }, CrewPostInputSchema.parse({ kind: "claim", files: ["src/rows.ts"], body: "Working on rows" }), "k" + b.request(), T0).ok).toBe(true);
  claim("ios"); claim("mac");
  const held = (task: string, minutes: number) => softStallOf(b.store, task, task, "follow:1", new Date(T0.getTime() + minutes * 60_000));
  const finish = queryPlans(b.store, /crew_overlap|assignment status observed/);
  expect(held("mac", 4)).toBeNull();
  const plans = finish();
  expect.soft(plans.find(one => one.sql.includes("crew_overlap"))?.plan).toContainEqual(expect.stringMatching(/^SEARCH mine .*board_id=\?/));
  expect.soft(plans.find(one => one.sql.includes("assignment status observed"))?.sql).toMatch(/LIMIT /);
  expect(held("mac", 6)).toBe('Two agents, one file: it and "ios" have both reserved src/rows.ts since 2026-12-29T10:00:00.000Z. Nobody has settled it.');
  expect(stallFact(held("mac", 6)!), "The other task's title is not this task's").not.toContain('"ios"');
  expect(held("ios", 6)).toBeNull();
  // A reservation that ran out holds nobody up.
  expect(held("mac", 16)).toBeNull();
  expect(b.crew.post(b.board, { kind: "lead" }, CrewPostInputSchema.parse({ kind: "decision", body: "ios keeps rows.ts." }), "k" + b.request(), T0).ok).toBe(true);
  expect(held("mac", 6)).toBeNull();
});

test("stopping an agent stays as it is today: a card, or at once from this computer", async () => {
  await b.fromQueue("Stop Codex", [stop()], true);
  await b.update([stop()]);
  expect([states(), b.store.stopOf(b.runs["ios"]!)]).toEqual([["pending", "pending"], null]);
  await b.fromMac("Stop the ios task", [stop()], here);
  expect(pointed()).toEqual(["ios"]);
  await b.look([["stop", {}]]);
  expect(b.store.stopOf(b.runs["ios"]!)).toMatchObject({ requestedBy: "lead for alex" });
});

test("journey: the person asks for crew chat, the iPhone shows one line, and Turn off there is final", async () => {
  const { store, crew, board } = b, clock = b.clock;
  crew.configure(board, false, T0);
  const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity();
  const phone: PairedDevicePrincipal = { kind: "paired-device", deviceId: "phone", accountName: "alex", workspaceId, recoveryGeneration, requestFromThisComputer: false };
  const runtime = { store, clock, managedRepos: () => [repo], visible: (one: string | null) => one === repo, runVisible: () => true, familyOf: () => null };
  const chat = createCompanionChat({ runtime: { ...runtime, chatEnablement: () => ({ ok: true, billing: "subscription", config, key: null, keySource: null, price: null, credentialKey: subscriptionCredentialKey("claude-subscription") }) } as never, queue: { queue: new PersonalQueue(store), kick: () => undefined },
    liveTurns: new Map(), nowMs: () => T0.getTime(), watchPollMs: 60_000 });
  const work = createCompanionWork({ nowMs: () => T0.getTime(), runtime: runtime as never });
  const shown = () => (chat.chatRead(phone, { thread: { kind: "lead" } }) as { messages: { cards: Record<string, unknown>[] }[] }).messages.flatMap(message => message.cards);
  const change = (on: boolean): Call => ["crew_chat", { change: { job: "sweep:1", on } }];
  await b.fromMac("Automatic crew update: read the saved results.", [change(true)], { automatic: true });
  expect([shown(), crew.boardOf({ lane: "ios" })]).toEqual([[], null]);
  await b.fromMac("Turn on crew chat.", [change(true)]);
  const [line, ...more] = shown();
  expect(more).toEqual([]);
  expect(line).toMatchObject({ said: "Turned on crew chat for 2 agents.", state: "confirmed", lines: [], note: null, crew: { board, on: true } });
  expect(line).not.toHaveProperty("canConfirm");
  await work.call(phone, "crew.board.configure", { board, enabled: false, idempotencyKey: "00000000-0000-4000-8000-0000000000aa" });
  expect(crew.boardOf({ lane: "ios" })).toBeNull();
  expect((shown())[0]!["crew"]).toEqual({ board });
  await b.fromMac("Automatic update: read the results.", [change(true)], { automatic: true });
  await b.fromMac("How is it going?", [change(true)]);
  expect(crew.boardOf({ lane: "ios" })).toBeNull();
  await b.fromQueue("Turn crew chat back on", [change(true)], true);
  expect(crew.boardOf({ lane: "ios" })).toBe(board);
});

test.each(["opening", "picture", "history"])("crew settings with %s follow the person's request", async source => {
  if (source === "history") await b.fromMac("How is it going?", []);
  b.crew.configure(b.board, false, T0);
  await b.fromMac("Check progress.", [["crew_chat", { change: { job: "sweep:1", on: true } }]], source === "opening" ? { context: "Read the task." } : source === "picture" ? { images: [{ mediaType: "image/png", dataBase64: "iVBORw0KGgo=" }] } : {});
  expect(b.crew.boardOf({ lane: "ios" })).toBeNull();
});

test("a reply that fails after changing the crew still shows its line, with the undo", async () => {
  b.crew.configure(b.board, false, T0);
  const steps = leadScript([["crew_chat", { change: { job: "sweep:1", on: true } }]]);
  let calls = 0;
  const broken: typeof steps = async input => ++calls > 2 ? { ok: false, reason: "provider-error" } as never : steps(input);
  const result = await runLeadTurn({ store: b.store, who: b.who, session: b.store.getLeadSession(b.session)!, thread: b.store.getLeadThread(b.thread)!, config, key: null, message: "Turn on crew chat.", clock: b.clock, requestId: b.request(),
    channel: "console", person: true, subscriptionRunner: broken });
  expect(result).toMatchObject({ ok: false, saved: true });
  const reply = b.store.listLeadMessages(b.thread, 10).at(-1)!, [line] = b.store.listLeadProposals(b.thread);
  expect([reply.role, reply.turn]).toEqual(["assistant", line!.turn]);
  expect(b.cards()).toMatchObject([{ said: "Turned on crew chat for 2 agents.", crew: { board: b.board, on: true } }]);
});

test("a stop the step left for the person", async () => {
  await b.fromMac("Stop the ios task", [stop()], here);
  await b.look();
  expect(b.store.stopOf(b.runs["ios"]!)).toBeNull();
  expect(b.cards()).toMatchObject([{ state: "pending", primary: { label: "Stop task" } }]);
});

test.each([["Pause mac", "Carry on with mac"], ["Pause the mac one for now", "Let mac carry on"]])("%s then %s during one build", async (pauseWords, resumeWords) => {
  const run = b.runs["mac"]!;
  b.store.setRunPhase(run, "agent-running", T0);
  b.store.markSteerFolderOpened(run, T0);
  b.store.markLiveInputOpened(run, T0);
  await b.fromMac(pauseWords, [["propose_steer", { task: "mac", mode: "pause" }]], here);
  expect(pointed()).toEqual(["mac"]);
  await b.look([["pause", {}]]);
  const [pause] = b.store.unsentPauses(run);
  expect(pause).toMatchObject({ requestedBy: "lead for alex" });
  b.store.markPauseSent(pause!.id, T0);
  b.store.markRunPaused(run, T0);
  await b.fromMac(resumeWords, [["propose_steer", { task: "mac", mode: "resume" }]], here);
  expect(pointed()).toEqual(["mac"]);
  await b.look([["resume", {}]]);
  expect(b.store.handle.prepare("SELECT requested_by FROM run_resume WHERE run=?").get(run)?.["requested_by"]).toBe("lead for alex");
  expect(states()).toEqual(["confirmed", "confirmed"]);
});


test("the only Codex at work gets the header request", async () => {
  b.store.finishRun(b.runs["solo"]!, { outcome: "failed", reason: "unknown", now: T0 });
  await b.fromMac("Codex, make the header smaller", [tell("ios", "Change the menu.")], here);
  expect(pointed()).toEqual(["ios"]);
  await b.look([["tell_agent", {}]]);
  expect(b.notes()).toEqual([["lead for alex", "Make the header smaller."]]);
  expect(states()).toEqual(["confirmed"]);
});

test.each(["held", "paused", "stopped", "waiting"])("a crew member is %s", async state => {
  const { store, board, crew } = b, ref = store.lookupRef("ios")!.id, run = b.runs["ios"]!;
  crew.configure(board, false, T0);
  if (state === "held") store.hold(ref, "Wait for copy", null, T0);
  if (state === "paused") store.handle.prepare("INSERT INTO run_pause(run,task_ref,request_id,requested_by,requested_via,requested_at) VALUES(?,?,'pause','alex','web',?)").run(run, ref, T0.toISOString());
  if (state === "stopped") expect(requestTaskStop(store, { taskId: "ios", runId: run, by: "alex", via: "web" }, T0).ok).toBe(true);
  if (state === "waiting") store.handle.prepare("INSERT INTO decision(run,urgency,state,recap,question,options,recommendation,created_at) VALUES(?,'blocking','open','r','Which parser?','[\"a\",\"b\"]','a',?)").run(run, T0.toISOString());
  await b.fromMac("Turn on crew chat.", [["crew_chat", { change: { job: "sweep:1", on: true } }]], here);
  expect(crew.boardOf({ lane: "ios" })).toBeNull();
});

test.each(["Claude is doing well.", "Claude might need help.", "Claude, are the tests passing?"])("a report about an agent: %s", async words => {
  await b.fromMac(words, [tell("mac", "Run tests.")], here);
  await b.look();
  expect(b.notes("mac")).toEqual([]);
});

test.each([true, false])("a stop with a reason, acted on: %s", async act => {
  await b.fromMac("Stop ios please, it's going the wrong way", [stop()], here);
  expect([pointed(), states()]).toEqual([["ios"], []]);
  await b.look(act ? [["stop", {}]] : []);
  expect(states()).toEqual([act ? "confirmed" : "pending"]);
  expect(b.store.stopOf(b.runs["ios"]!)?.requestedBy).toBe(act ? "lead for alex" : undefined);
});

test("a crew waits for the current attempt", async () => {
  const { store, board, crew } = b;
  crew.configure(board, false, T0);
  store.createTask({ id: "ios-v2", title: "List" }, T0);
  const ref = store.lookupRef("ios-v2")!.id;
  store.placeTask(ref, repo, {}, T0);
  const brief = store.saveArtifact({ run: b.runs["ios"]!, kind: "revision-brief", key: "brief", bytesOriginal: 1, bytesStored: 1,
    truncated: false, sha256: "b".repeat(64), capture: "fixture" }, T0);
  store.markRevision(ref, "ios", brief);
  store.hold(ref, "Waiting", null, T0);
  expect(store.taskFamilyOf("ios", [repo], false)?.versions).toHaveLength(2);
  await b.fromMac("Turn on crew chat.", [["crew_chat", { change: { job: "sweep:1", on: true } }]], here);
  expect(crew.boardOf({ lane: "ios" })).toBeNull();
});

test("a direction left on a card keeps the question open", async () => {
  const question = b.ask("mac", "Which parser?");
  await b.fromMac("Claude, run the tests.", [["propose_steer", { task: "mac", question, note: "Run the tests." }]], here);
  await b.look();
  expect(states()).toEqual(["pending"]);
  const payload = b.store.listLeadProposals(b.thread)[0]!.payload;
  expect([payload["question"], payload["questionKey"]]).toEqual([undefined, undefined]);
});
