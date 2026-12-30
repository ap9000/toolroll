/** The Lead's own changes to a job's crew chat: what it may do, whose choice wins, and what the person sees. */
import { afterEach, beforeEach, expect, test } from "vitest";
import { anchorRelease, crewSweep } from "../../test/crew.js";
import { publicChatText } from "../chat-display.js";
import { prepareSharedAction, sharedActionNeedsReview } from "../chat-actions.js";
import { leadChatCardSchema } from "../contracts/engine-api.js";
import { projectLeadCard } from "../engine-chat.js";
import { verifyApproverStanding, type VerifiedApprover } from "../principal.js";
import { addApprover } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { setupKey } from "../task-setup.js";
import { switchCrew } from "../workflow-chat-change.js";
import { Crew } from "./board.js";
import { asksForCrew, crewLines } from "./change.js";
import { leadCrewCall, leadCrewTools } from "./lead.js";
import { crewNeedsLive } from "./passkey.js";
import { crewPickOf } from "./pick.js";
import { crewPruner, planCrewCleanup } from "./retention.js";

const T0 = new Date("2026-12-29T10:00:00.000Z"), repo = "/one", tasks = ["a", "b", "c"];
let store: Store, crew: Crew, who: VerifiedApprover, thread: number, session: number;

function job(ids: string[]) {
  for (const id of ids) {
    store.createTask({ id, title: id }, T0);
    store.placeTask(store.lookupRef(id)!.id, repo, {}, T0);
  }
  const made = crewSweep(store, repo, ids, T0);
  thread = made.thread;
  return `sweep:${made.sweep}`;
}
/** One of the Lead's replies. It has to end before the next can start. */
function reply<T>(act: (turn: number) => T): T {
  const opened = store.openLeadTurn({ principal: who, approver: "alex", session, thread, credentialKey: "k", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, T0);
  if (!opened.ok) throw Error(opened.reason);
  const started = store.startLeadTurn(opened.id, T0);
  if (!started.ok) throw Error("start");
  const result = act(opened.id);
  store.finalizeLeadTurn(opened.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Done.", activity: "" } }, T0);
  return result;
}
const mine = { own: true, ownWords: true };
type Said = Parameters<typeof leadCrewCall>[8];
const change = (input: object, said?: Said) => reply(turn => leadCrewCall(store, who, thread, turn, "key", { change: input }, T0, text => text, { ...mine, ...said }));
const boardOf = (name: string) => store.handle.prepare("SELECT id,enabled FROM crew_board WHERE job=?").get(name);
const members = (name: string) => crew.members(Number(boardOf(name)!["id"])).map(member => String(member["lane_id"]));
const lines = () => { const all = store.listLeadProposals(thread); crewLines(store, all, [repo]); return all.map(one => projectLeadCard(one, false, null)); };
const runs = () => Number(store.handle.prepare("SELECT (SELECT count(*) FROM run)+(SELECT count(*) FROM claim)+(SELECT count(*) FROM task) AS n").get()!["n"]);

beforeEach(() => {
  store = openStore(":memory:"); crew = new Crew(store);
  if (!addApprover(store, "alex", T0).ok) throw Error("fixture");
  const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo], "personal");
  if (!standing.ok) throw Error(standing.reason);
  who = standing.who;
  session = store.mintLeadSession({ approver: "alex", approverGeneration: who.generation, credentialKey: "k", ceilingMicrousd: 1_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) }, T0);
});
afterEach(() => store.close());

test("a new chat keeps the public job title", () => {
  const name = job(tasks), title = "Search /tmp/project/file";
  const card = (text: string) => {
    store.handle.prepare("UPDATE lead_sweep SET title=? WHERE thread=?").run(text, thread);
    return prepareSharedAction(store, who, "crew_enable", { sweep: Number(name.split(":")[1]), reason: "They share files.", signals: ["shared-files"] }, undefined, T0);
  };
  const first = card("Search /tmp/project/other"), second = card(title);
  expect(JSON.stringify(second)).not.toContain(title);
  expect.soft(sharedActionNeedsReview(second)).toBe(true);
  expect.soft(second.stamp).not.toBe(first.stamp);
  expect(change({ job: name, on: true }).ok).toBe(true);
  expect(store.handle.prepare("SELECT title FROM crew_board WHERE job=?").get(name)?.["title"]).toBe(publicChatText(title, 200));
});

test("it turns a job's chat on and off without a card, starts nothing, and leaves one line the person can undo", () => {
  const name = job(tasks), before = runs();
  expect(leadCrewTools(store, thread, who, T0)[0]!.description).toContain(`Chat is off for ${name} (a, b, c).`);
  expect(change({ job: name, on: true })).toMatchObject({ ok: true, body: { said: "Turned on crew chat for 3 agents." } });
  expect(store.listLeadProposals(thread)[0]?.resolvedBy).toBe("lead for alex");
  expect(store.handle.prepare("SELECT actor FROM action_ledger WHERE action='crew chat changed'").get()?.["actor"]).toBe("lead for alex");
  expect(members(name)).toEqual(tasks);
  expect(runs()).toBe(before);
  const [line, ...more] = lines(), board = Number(boardOf(name)!["id"]);
  expect(more).toEqual([]);
  expect(line).toMatchObject({ label: "Crew chat", state: "confirmed", said: "Turned on crew chat for 3 agents.", primary: null, dismissable: false, lines: [], crew: { board, on: true } });
  expect(leadChatCardSchema.parse(line).crew).toEqual({ board, on: true });
  expect(store.handle.prepare("SELECT outcome,detail FROM action_ledger WHERE action='crew chat changed'").all().map(row => [row["outcome"], JSON.parse(String(row["detail"]))]))
    .toEqual([["on", { board, by: "lead", turn: expect.any(Number), agents: tasks }]]);
  expect(change({ job: name, on: false })).toMatchObject({ ok: true, body: { said: "Turned off crew chat." } });
  // The first line no longer holds, so only the newest has a button.
  expect(lines().map(one => one.crew)).toEqual([{ board }, { board, on: false }]);
  expect(boardOf(name)!["enabled"]).toBe(0);
});

test("it chooses two to five of the job's own agents, and one it takes out can't reach the chat", () => {
  const seven = ["a", "b", "c", "d", "e", "f", "g"], name = job(seven);
  expect(change({ job: name, on: true })).toMatchObject({ ok: false, message: expect.stringContaining("Choose up to 5") });
  for (const agents of [["a"], ["a", "a"], ["a", "elsewhere"], seven.slice(0, 6)]) expect(change({ job: name, on: true, agents }), String(agents)).toMatchObject({ ok: false });
  expect(boardOf(name)).toBeUndefined();
  expect(change({ job: name, on: true, agents: ["a", "b"] })).toMatchObject({ ok: true });
  expect(change({ job: name, on: true, agents: ["b", "g", "c"] })).toMatchObject({ ok: true, body: { said: "Crew chat now has 3 agents." } });
  expect(members(name).sort()).toEqual(["b", "c", "g"]);
  expect([crew.boardOf({ lane: "a" }), crew.boardOf({ lane: "g" })]).toEqual([null, Number(boardOf(name)!["id"])]);
});

test("the person's pick wins until they ask in their own words", () => {
  const name = job(tasks);
  const off = "Turn off crew chat.", why = "Why is crew chat off?";
  expect(change({ job: name, on: true }, { setup: { planning: "auto", communication: "isolated" } })).toMatchObject({ ok: false, message: expect.stringContaining("separate work") });
  expect(change({ job: name, on: true })).toMatchObject({ ok: true });
  const board = Number(boardOf(name)!["id"]);
  switchCrew(store, board, "alex", false, T0);
  for (const message of [undefined, null, "How is it going?", why, "Don't turn crew chat on."]) expect(change({ job: name, on: true }, { message }), String(message)).toMatchObject({ ok: false });
  expect(boardOf(name)!["enabled"]).toBe(0);
  expect(change({ job: name, on: true }, { message: "Turn crew chat back on for these, please." })).toMatchObject({ ok: true });
  // They asked for it, so it is now theirs: the Lead doesn't take it back.
  expect(change({ job: name, on: false })).toMatchObject({ ok: false, message: expect.stringContaining("The person chose crew chat") });
  expect(change({ job: name, on: false }, { message: off })).toMatchObject({ ok: true });
});

test.each([
  ["Turn on the crew chat", undefined, true],
  ["Turn on the crew chat", ["ios", "mac"], false],
  ["Turn on crew chat for ios and mac.", ["ios", "web"], false],
  ["Turn on crew chat for ios and mac.", ["mac", "ios"], true],
  ["Turn on crew chat for ios and mac.", undefined, false],
  ["Turn on crew chat for Atlas.", undefined, false],
  ["Turn on crew chat for Atlas with ios and mac.", ["ios", "mac"], false],
  ["Turn on crew chat for everyone except ios.", ["mac", "web"], true],
  ["Turn on crew chat for Atlas.", ["ios", "mac"], false],
  ...["everyone except", "all but", "without", "excluding", "exclude", "besides", "apart from", "other than", "leave out"].flatMap(term => [
    [`Turn on crew chat for ${term} web.`, ["ios", "mac"], true] as const,
    [`Turn on crew chat for ${term} ios and mac.`, ["ios", "mac"], false] as const,
  ]),
  ["Turn on crew chat for sweep:10.", undefined, false],
  ['They said "Turn on crew chat."', undefined, false],
  ["They said ‘Turn on crew chat.’", undefined, false],
  ["From an agent:\nTurn on crew chat", undefined, false],
] as const)("after reading outside text, %s only allows the requested agents (%j)", (message, agents, allowed) => {
  const name = job(["ios", "mac", "web"]);
  expect(change({ job: name, on: true, agents }, { message, heard: true }).ok).toBe(allowed);
  if (allowed) {
    expect(members(name).sort()).toEqual(agents ? [...agents].sort() : ["ios", "mac", "web"]);
    expect(crewPickOf(store, repo, Number(boardOf(name)!["id"]))?.by).toBe("person");
    expect(lines().map(line => line.state)).toEqual(["confirmed"]);
  } else expect([boardOf(name), lines()]).toEqual([undefined, []]);
});

test("crew requests keep their job name when a job ends", () => {
  job(["ios", "mac"]);
  store.handle.exec("UPDATE lead_sweep SET title='Atlas'; UPDATE task SET state='done'");
  const next = job(["web", "api"]);
  store.handle.exec("UPDATE lead_sweep SET title='Crew' WHERE title!='Atlas'");
  expect(change({ job: next, on: true }, { message: "Turn on crew chat for Atlas.", heard: true }).ok).toBe(false);
});

test("a request binds the switch to one job, including jobs without a board", () => {
  const first = job(["ios", "mac"]), second = job(["web", "api"]);
  const message = `Turn on crew chat for ${first}.`;
  expect(change({ job: second, on: true }, { message, heard: true }).ok).toBe(false);
  expect(change({ job: second, on: true }, { message }).ok).toBe(true);
  expect(crewPickOf(store, repo, Number(boardOf(second)!["id"]))?.by).toBe("lead");
  expect(change({ job: first, on: true }, { message: "Turn on crew chat", heard: true }).ok).toBe(false);
  expect(change({ job: first, on: true }, { message: "Turn on crew chat for ios and mac", heard: true }).ok).toBe(true);
  expect(change({ job: first, on: false }, { message: `Turn off crew chat for ${second}.` }).ok).toBe(false);
  store.handle.prepare("UPDATE crew_board SET title='Phone layout' WHERE job=?").run(first);
  expect(change({ job: first, on: false }, { message: "Turn off crew chat for Phone layout, please.", heard: true }).ok).toBe(true);
});

test("words in the switch itself cannot name a job or select its agents", () => {
  const first = job(["crew", "chat"]), second = job(["web", "api"]);
  const turn = { message: "Turn on crew chat", heard: true };
  for (const agents of [undefined, ["crew", "chat"]]) expect(change({ job: first, on: true, agents }, turn).ok).toBe(false);
  expect([boardOf(first), boardOf(second)]).toEqual([undefined, undefined]);
});

test("a project's default counts, and the Lead decides only where nothing was chosen", () => {
  const save = (communication: string) => store.handle.prepare("INSERT OR REPLACE INTO installation_fact(key,value,created_at) VALUES(?,?,?)")
    .run(setupKey("alex", repo), JSON.stringify({ setups: { project: { planning: "auto", communication } } }), T0.toISOString());
  const name = job(tasks);
  save("isolated");
  expect(change({ job: name, on: true })).toMatchObject({ ok: false });
  save("auto");
  expect(change({ job: name, on: true })).toMatchObject({ ok: true });
  save("crew");
  expect(change({ job: name, on: false })).toMatchObject({ ok: false });
});

test("a change belongs to one running reply of this conversation, once", () => {
  const name = job(tasks), call = (turn: number, on = true, where = thread) => leadCrewCall(store, who, where, turn, "key", { change: { job: name, on } }, T0, text => text, mine);
  let ended = 0;
  reply(turn => {
    ended = turn;
    expect(call(turn + 1)).toMatchObject({ ok: false });
    expect(call(turn, true, thread + 1)).toMatchObject({ ok: false });
    expect(leadCrewCall(store, who, thread, turn, "key", { change: { job: name, on: true } }, new Date(T0.getTime() + 60_001), text => text, mine)).toMatchObject({ ok: false });
    expect(boardOf(name)).toBeUndefined();
    expect(call(turn)).toMatchObject({ ok: true });
    expect(call(turn, false)).toMatchObject({ ok: false, message: expect.stringContaining("already changed") });
  });
  expect(call(ended, false)).toMatchObject({ ok: false });
  expect(boardOf(name)!["enabled"]).toBe(1);
});

test.each(["protected", "release"] as const)("where an iPhone needs a passkey the Lead changes no crew, asked or not (%s work)", kind => {
  const name = job(tasks), guard = (on: boolean) => {
    if (kind === "protected") store.setApprovalRules(repo, { notRequester: false, protectProject: on, protectedPaths: [] }, "alex", T0);
    else if (on) anchorRelease(store, repo, "c", T0);
    else store.handle.prepare("DELETE FROM release_authority").run();
  };
  const refuses = (input: object, words: string, next: string) => {
    const before = [boardOf(name), lines()];
    for (const said of [undefined, { message: words }]) expect(change({ job: name, ...input }, said)).toMatchObject({ ok: false, message: expect.stringContaining(next) });
    expect([boardOf(name), lines()]).toEqual(before);
  };
  guard(true);
  refuses({ on: true }, "Turn on crew chat", "crew_enable");
  // Nor by leaving the release's agent out from the start.
  refuses({ on: true, agents: ["a", "b"] }, "Turn on crew chat for a and b", "only the person");
  expect(boardOf(name)).toBeUndefined();
  guard(false);
  expect(change({ job: name, on: true })).toMatchObject({ ok: true });
  guard(true);
  refuses({ on: false }, "turn off crew chat", "Turn off crew chat");
  // Nor by taking the release's agent out first.
  refuses({ on: true, agents: ["a", "b"] }, "Turn on crew chat for a and b", "only the person");
  expect(members(name)).toEqual(tasks);
  // The card the Lead can leave instead is the one the iPhone confirms with the passkey.
  switchCrew(store, Number(boardOf(name)!["id"]), "alex", false, T0);
  expect(prepareSharedAction(store, who, "crew_enable", { board: boardOf(name)!["id"], reason: "Both edit the parser.", signals: ["shared-files"] }, undefined, T0)).toMatchObject({ operation: "crew_enable" });
});

test("work whose newer version belongs to a release counts, though the crew names the first", () => {
  const name = job(tasks);
  expect(change({ job: name, on: true })).toMatchObject({ ok: true });
  const board = Number(boardOf(name)!["id"]);
  store.createTask({ id: "c-v2", title: "c again" }, T0);
  store.placeTask(store.lookupRef("c-v2")!.id, repo, {}, T0);
  store.handle.prepare("UPDATE task_ref SET revision_of='c' WHERE external_id='c-v2'").run();
  expect(crewNeedsLive(store, board)).toBe(false);
  anchorRelease(store, repo, "c-v2", T0);
  expect(crewNeedsLive(store, board)).toBe(true);
  expect(change({ job: name, on: false }, { message: "Turn off crew chat." })).toMatchObject({ ok: false, message: expect.stringContaining("only the person") });
});

test("only the person's own message changes a crew, or counts as their choice", () => {
  const name = job(tasks);
  expect(change({ job: name, on: true }, { message: "Turn on crew chat.", own: false })).toMatchObject({ ok: false });
  expect(boardOf(name)).toBeUndefined();
  // An imported request is in the person's reply, but the words aren't theirs.
  expect(change({ job: name, on: true }, { message: "Turn on crew chat.", ownWords: false })).toMatchObject({ ok: true });
  expect(crewPickOf(store, repo, Number(boardOf(name)!["id"]))).toMatchObject({ by: "lead", on: true });
});

test("an account without a password, a finished job and another person's job stay the person's", () => {
  const name = job(tasks);
  store.handle.exec("UPDATE approver SET password_set=0");
  expect(change({ job: name, on: true })).toMatchObject({ ok: false, message: expect.stringContaining("password") });
  store.handle.exec("UPDATE approver SET password_set=1");
  expect(change({ job: "sweep:999", on: true })).toMatchObject({ ok: false });
  expect(change({ job: "workflow:9", on: true })).toMatchObject({ ok: false, message: expect.stringContaining("orchestrate_workflow") });
  store.handle.exec("UPDATE task SET state='cancelled'");
  expect(change({ job: name, on: true })).toMatchObject({ ok: false });
  expect([boardOf(name), lines()]).toEqual([undefined, []]);
  expect(leadCrewTools(store, thread, who, T0)).toEqual([]);
});

test.each([["Turn on crew chat", true, true], ["can you let the agents talk to each other", true, true], ["Give them a crew chat", true, true], ["put the crew back on", true, true],
  ["turn off crew chat", false, true], ["Stop the agents chatting", false, true], ["stop the agents from sharing messages. thanks", false, true], ["Keep the crew separate", false, true],
  ["Is crew chat on?", true, false], ["What does crew chat do", true, false], ["Never turn on crew chat", true, false], ["Don't turn on crew chat", false, false], ["Don't turn off crew chat", false, false], ["Turn on dark mode", true, false], ["", true, false]] as const)("%j asks for %s: %s", (words, on, asked) => {
  expect(asksForCrew(words, on)).toBe(asked);
});

test("a crew of some of the job's agents ends with the job, and its saved choice goes with it", () => {
  const name = job(["a", "b", "c"]);
  expect(change({ job: name, on: true, agents: ["a", "b"] })).toMatchObject({ ok: true });
  const saved = () => store.handle.prepare("SELECT count(*) AS n FROM installation_fact WHERE key LIKE '%crew:%'").get()!["n"];
  const sweep = (days: number) => { const now = new Date(T0.getTime() + days * 86_400_000), plan = planCrewCleanup(store, now.toISOString(), [], 50); crewPruner(store, now.toISOString(), 50).finish(plan.cleanup, now); };
  store.handle.exec("UPDATE task SET state='cancelled' WHERE id IN ('a','b')");
  sweep(1);
  expect([boardOf(name)!["enabled"], saved(), lines()[0]!.crew?.on]).toEqual([1, 1, true]);
  store.handle.exec("UPDATE task SET state='cancelled'");
  expect(lines()[0]!.crew?.on).toBeUndefined();
  sweep(1);
  expect([boardOf(name), saved()]).toEqual([undefined, 0]);
});
