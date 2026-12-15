/**
 * The Chat v2 timeline contract (unified/chat-v2.md V2-A1): every message once, a stable order, cursors that round-trip,
 * and admission equal to the shared-thread rules the team runtime already enforces.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { addApprover } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { TeamLeads } from "../team-leads.js";
import { comparePositions, decodeCursor, encodeCursor, parseMessageKey, parseThreadKey, threadKeyText } from "./keys.js";
import { admitThread, readTimeline, type TimelineItem } from "./timeline.js";

const T0 = new Date("2026-12-13T09:00:00.000Z");
const at = (s: number): Date => new Date(T0.getTime() + s * 1000);
const iso = (s: number): string => at(s).toISOString();
let dir: string, store: Store, repoA: string, repoB: string, by: { name: string; token: string };
const viewer = (name: string) => ({ name, generation: store.accountOf(name)!.generation });
const keys = (items: readonly TimelineItem[]): string[] => items.map(one => one.key);

/** Every page of a thread through its cursors, oldest first, with the page count. */
function allPages(name: string, key: string, limit: number): { keys: string[]; pages: number } {
  const out: string[] = [];
  let before: string | null = null, pages = 0;
  for (;;) {
    const read = readTimeline(store, viewer(name), key, { limit, ...(before === null ? {} : { before }) });
    if (!read.ok) throw new Error(read.reason);
    pages++;
    out.unshift(...keys(read.window.items));
    if (read.window.older === null) break;
    before = read.window.older;
    if (pages > 1000) throw new Error("no end");
  }
  return { keys: out, pages };
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-timeline-")));
  store = openStore(join(dir, "state.db"));
  repoA = join(dir, "a"); repoB = join(dir, "b");
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex");
  by = { name: "alex", token: alex.token };
  for (const name of ["pat", "quinn", "vic"]) if (!addApprover(store, name, T0, by).ok) throw new Error(name);
  expect(store.setAccountProjects("quinn", [repoA], "alex", T0)).toEqual({ ok: true });
  expect(store.setAccountProjects("vic", [repoA], "alex", T0)).toEqual({ ok: true });
  store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vic'").run();
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

describe("keys", () => {
  test.each([
    ["lead:12", { kind: "lead", thread: 12 }], ["team:4f1c-abc", { kind: "team", conversation: "4f1c-abc" }], ["direct:" + "a".repeat(32), { kind: "direct", thread: "a".repeat(32) }],
    ["task:t-9", { kind: "task", task: "t-9" }], ["project:/srv/pay", { kind: "project", repo: "/srv/pay" }],
  ])("%s parses and prints back", (text, parsed) => {
    expect(parseThreadKey(text)).toEqual(parsed);
    expect(threadKeyText(parseThreadKey(text)!)).toBe(text);
  });
  test.each(["lead:", "lead:-1", "lead:1.5", "team:", "team:a b", "project:relative", "project:/a\nb", "room:1", "lead:1:2", 7, null, "lead:" + "9".repeat(20)])("%s is no thread key", text => {
    expect(parseThreadKey(text)).toBeNull();
  });
  test.each(["lm:3", "dct:abc:u", "dct:abc:a", "aside:9", "upd:4:12", "pin:1"])("%s is a message key", text => {
    expect(parseMessageKey(text)).not.toBeNull();
  });
  test.each(["lm:", "dct:abc:x", "dct:abc", "upd:4", "pin:x", "anchor:1", "lm:1:2"])("%s is no message key", text => {
    expect(parseMessageKey(text)).toBeNull();
  });
  test("a cursor round-trips and a forged one is refused", () => {
    const position = { ts: iso(5), rank: 2, seq: 41, key: "aside:41" };
    expect(decodeCursor(encodeCursor(position))).toEqual(position);
    for (const bad of ["", "not base64!", Buffer.from("[1,2]").toString("base64url"), Buffer.from('["2026-12-13T09:00:00.000Z",0,1,"DROP TABLE"]').toString("base64url"), Buffer.from('["yesterday",0,1,"lm:1"]').toString("base64url"), 12]) expect(decodeCursor(bad)).toBeNull();
    expect(comparePositions({ ts: iso(1), rank: 4, seq: 1, key: "anchor:1" }, { ts: iso(1), rank: 0, seq: 99, key: "lm:99" })).toBeGreaterThan(0);
    expect(comparePositions({ ts: iso(1), rank: 0, seq: 2, key: "lm:2" }, { ts: iso(1), rank: 0, seq: 3, key: "lm:3" })).toBeLessThan(0);
  });
});

describe("a personal thread", () => {
  let thread: number;
  beforeEach(() => {
    thread = store.openLeadThread("alex", "d", T0).thread.id;
    // Twelve messages, three pairs at the same second (ties), two asides, one pin, two anchors (one task decision, one proposal).
    for (let n = 0; n < 12; n++) store.appendLeadMessage({ thread, turn: null, role: n % 2 === 0 ? "operator" : "assistant", text: `m${n}` }, at(Math.floor(n / 2) * 10));
    const key = `lead:${thread}`;
    store.handle.prepare("INSERT INTO thread_aside (thread_key, account, text, origin, created_at) VALUES (?, 'alex', 'aside one', 'console', ?)").run(key, iso(10));
    store.handle.prepare("INSERT INTO thread_aside (thread_key, account, text, reply_to_key, origin, created_at) VALUES (?, 'alex', 'aside two', 'lm:3', 'phone', ?)").run(key, iso(25));
    store.handle.prepare("INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES (?, 'status', NULL, 'Building the totals fix', 3, ?, ?)").run(key, iso(10), iso(50));
    store.createTask({ id: "t-1", title: "Totals" }, T0);
    const ref = store.refFor("built-in", "t-1").id;
    store.placeTask(ref, repoA);
    const run = store.startRun({ taskRef: ref, leaseId: "l1", runner: "b1", branch: "so/t-1", worktree: "/w/t-1", route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: T0 });
    const decision = store.saveDecision({ run, urgency: "blocking", recap: "r", question: "Round half up?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] as never, recommendation: "yes" }, at(20));
    store.handle.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at) VALUES ('decision', ?, ?, 'lm:5', ?)").run(String(decision), key, iso(20));
    const proposal = store.draftLeadProposal({ thread, turn: 1, kind: "task", payload: { title: "File the rounding task", repo: repoA }, ceilingDigest: "d" }, at(40));
    store.handle.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at, dismissed_at, dismissed_by) VALUES ('proposal', ?, ?, 'lm:9', ?, ?, 'alex')").run(String(proposal), key, iso(40), iso(41));
  });

  test("every item appears once, in one stable order, whatever the page size, and the cursors round-trip both ways", () => {
    const whole = allPages("alex", `lead:${thread}`, 100);
    expect(whole.pages).toBe(1);
    expect(whole.keys).toHaveLength(17);
    expect(new Set(whole.keys).size).toBe(17);
    // At one second: what was said (by id), then asides, then the pin, then the decision.
    expect(whole.keys.slice(0, 7)).toEqual(["lm:1", "lm:2", "lm:3", "lm:4", "aside:1", "pin:1", "lm:5"]);
    expect(whole.keys.slice(7, 10)).toEqual(["lm:6", "anchor:1", "aside:2"]);
    for (const limit of [1, 2, 3, 5, 7, 16]) {
      const paged = allPages("alex", `lead:${thread}`, limit);
      expect(paged.keys, `limit ${limit}`).toEqual(whole.keys);
      expect(paged.pages).toBe(Math.ceil(17 / limit));
    }
    // Forward from the oldest page's edge reaches the same items in the same order.
    const first = readTimeline(store, viewer("alex"), `lead:${thread}`, { limit: 4 });
    if (!first.ok) throw new Error(first.reason);
    expect(first.window.newer).toBeNull();
    const back = readTimeline(store, viewer("alex"), `lead:${thread}`, { limit: 4, before: first.window.older });
    if (!back.ok) throw new Error(back.reason);
    expect(back.window.newer).not.toBeNull();
    const forward = readTimeline(store, viewer("alex"), `lead:${thread}`, { limit: 4, after: back.window.newer });
    if (!forward.ok) throw new Error(forward.reason);
    expect(keys(forward.window.items)).toEqual(keys(first.window.items));
    expect(forward.window.newer).toBeNull();
    expect(readTimeline(store, viewer("alex"), `lead:${thread}`, { before: "AAAA" })).toEqual({ ok: false, reason: "bad-cursor" });
    expect(readTimeline(store, viewer("alex"), `lead:${thread}`, { before: first.window.older, after: back.window.newer })).toEqual({ ok: false, reason: "bad-cursor" });
    expect(readTimeline(store, viewer("alex"), "room:7")).toEqual({ ok: false, reason: "bad-key" });
  });

  test("the saved automatic answer identifies its origin even on a page of one", () => {
    const internal = store.appendLeadMessage({ thread, turn: null, role: "operator", text: "Internal", activity: "Automatic update" }, at(90));
    const answer = store.appendLeadMessage({ thread, turn: null, role: "assistant", text: "One decision", activity: "Automatic update\nread 1" }, at(91));
    const read = readTimeline(store, viewer("alex"), `lead:${thread}`, { limit: 1 });
    if (!read.ok) throw Error(read.reason);
    expect(read.window.items).toMatchObject([{ key: `lm:${answer}`, sender: { kind: "lead", name: "Automatic update" } }]);
    expect(allPages("alex", `lead:${thread}`, 2).keys).not.toContain(`lm:${internal}`);
  });

  test("items carry their senders, states and edits", () => {
    const read = readTimeline(store, viewer("alex"), `lead:${thread}`, { limit: 100 });
    if (!read.ok) throw new Error(read.reason);
    const items = read.window.items;
    expect(read.window).toMatchObject({ thread: `lead:${thread}`, threads: [`lead:${thread}`], role: "owner", older: null, newer: null });
    expect(items.find(one => one.key === "lm:1")).toMatchObject({ kind: "message", sender: { kind: "person", name: "alex" }, text: "m0", origin: "toolroll" });
    expect(items.find(one => one.key === "lm:2")).toMatchObject({ kind: "message", sender: { kind: "lead", leadId: null }, text: "m1" });
    expect(items.find(one => one.key === "aside:2")).toMatchObject({ kind: "aside", sender: { kind: "person", name: "alex" }, replyTo: "lm:3" });
    expect(items.find(one => one.key === "pin:1")).toMatchObject({ kind: "pin", pinKind: "status", revision: 3, at: iso(10), editedAt: iso(50) });
    expect(items.find(one => one.kind === "decision" && one.anchorId === 1)).toMatchObject({ decisionKind: "decision", question: "Round half up?", options: ["Yes", "No"], state: "open", underMessageKey: "lm:5", answeredBy: null });
    expect(items.find(one => one.kind === "decision" && one.anchorId === 2)).toMatchObject({ decisionKind: "proposal", question: "File the rounding task", state: "dismissed", answeredBy: "alex" });
  });

  test("the thread is its approver's alone, by its storage key, and a stranger or a stale sign-in reads nothing", () => {
    expect(readTimeline(store, viewer("pat"), `lead:${thread}`)).toEqual({ ok: false, reason: "not-admitted" });
    expect(readTimeline(store, { name: "alex", generation: 99 }, `lead:${thread}`)).toEqual({ ok: false, reason: "not-admitted" });
    expect(readTimeline(store, viewer("alex"), `lead:${thread + 1}`)).toEqual({ ok: false, reason: "not-admitted" });
  });
});

describe("aliases: a person's project and task threads", () => {
  test("project: and task: resolve to the viewer's own scoped threads, every closed one included; lead: never names a scoped thread", () => {
    const first = store.openLeadThread("alex", "d1", T0, { kind: "project", key: repoA }).thread.id;
    store.appendLeadMessage({ thread: first, turn: null, role: "operator", text: "before the ceiling changed" }, at(1));
    const second = store.openLeadThread("alex", "d2", at(2), { kind: "project", key: repoA }).thread.id;
    expect(second).not.toBe(first);
    store.appendLeadMessage({ thread: second, turn: null, role: "operator", text: "after" }, at(3));
    const read = readTimeline(store, viewer("alex"), `project:${repoA}`);
    if (!read.ok) throw new Error(read.reason);
    expect(read.window.threads).toEqual([`lead:${first}`, `lead:${second}`]);
    expect(read.window.items.map(one => one.kind === "message" ? one.text : "")).toEqual(["before the ceiling changed", "after"]);
    expect(readTimeline(store, viewer("alex"), `lead:${first}`)).toEqual({ ok: false, reason: "not-admitted" });
    // Quinn can read project A but has no thread there: an empty window, not a refusal. Project B is not quinn's.
    const quinn = readTimeline(store, viewer("quinn"), `project:${repoA}`);
    expect(quinn.ok && quinn.window.items).toEqual([]);
    expect(readTimeline(store, viewer("quinn"), `project:${repoB}`)).toEqual({ ok: false, reason: "not-admitted" });

    store.createTask({ id: "t-b", title: "In B" }, T0);
    store.placeTask(store.refFor("built-in", "t-b").id, repoB);
    const taskThread = store.openLeadThread("alex", "d3", T0, { kind: "task", key: "t-b" }).thread.id;
    store.appendLeadMessage({ thread: taskThread, turn: null, role: "assistant", text: "on it" }, at(4));
    const task = readTimeline(store, viewer("alex"), "task:t-b");
    expect(task.ok && task.window.items.map(one => one.key)).toEqual([`lm:${3}`]);
    expect(readTimeline(store, viewer("quinn"), "task:t-b")).toEqual({ ok: false, reason: "not-admitted" });
    expect(readTimeline(store, viewer("alex"), "task:never")).toEqual({ ok: false, reason: "not-admitted" });
    // A token limited to project A narrows alex's access: B's project and task threads and the central Lead are refused.
    const onlyA = { limitedTo: [repoA] };
    expect(readTimeline(store, viewer("alex"), `project:${repoA}`, onlyA).ok).toBe(true);
    expect(readTimeline(store, viewer("alex"), `project:${repoB}`, onlyA)).toEqual({ ok: false, reason: "not-admitted" });
    expect(readTimeline(store, viewer("alex"), "task:t-b", onlyA)).toEqual({ ok: false, reason: "not-admitted" });
    const central = store.openLeadThread("alex", "d4", T0).thread.id;
    expect(readTimeline(store, viewer("alex"), `lead:${central}`).ok).toBe(true);
    expect(readTimeline(store, viewer("alex"), `lead:${central}`, onlyA)).toEqual({ ok: false, reason: "not-admitted" });
  });
});

describe("a direct chat", () => {
  test("one turn is two items, the person's at its start and the agent's at its end, pending while it runs; the owner's only", () => {
    const id = "c".repeat(32);
    store.handle.prepare("INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, effort, created_at, updated_at) VALUES (?, 'alex', 1, 'Totals', ?, '/c', 'b', 's', 'claude', 'opus', '', ?, ?)").run(id, repoA, iso(0), iso(0));
    const turn = store.handle.prepare("INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, assistant_text, created_at, finished_at) VALUES (?, ?, ?, ?, '/l', '/e', ?, ?, ?, ?)");
    turn.run("turn-1", id, 1, "What is missing?", "completed", "Case studies.", iso(0), iso(9));
    turn.run("turn-2", id, 2, "Add two", "running", "", iso(10), null);
    const read = readTimeline(store, viewer("alex"), `direct:${id}`, { limit: 3 });
    if (!read.ok) throw new Error(read.reason);
    expect(read.window.items).toEqual([
      { kind: "message", key: "dct:turn-1:a", sender: { kind: "agent", provider: "claude", model: "opus" }, text: "Case studies.", at: iso(9), origin: "toolroll" },
      { kind: "message", key: "dct:turn-2:u", sender: { kind: "person", name: "alex" }, text: "Add two", at: iso(10), origin: "toolroll" },
      { kind: "message", key: "dct:turn-2:a", sender: { kind: "agent", provider: "claude", model: "opus" }, text: "", at: iso(10), origin: "toolroll", pending: true },
    ]);
    const rest = readTimeline(store, viewer("alex"), `direct:${id}`, { limit: 3, before: read.window.older });
    expect(rest.ok && keys(rest.window.items)).toEqual(["dct:turn-1:u"]);
    expect(rest.ok && rest.window.older).toBeNull();
    expect(readTimeline(store, viewer("pat"), `direct:${id}`)).toEqual({ ok: false, reason: "not-admitted" });
  });
});

describe("a shared thread", () => {
  let conversation: string, thread: number, leadId: string;
  const actor = (name: string) => ({ name, generation: store.accountOf(name)!.generation });
  const team = () => new TeamLeads(store, () => [repoA, repoB]);
  beforeEach(() => {
    const leads = team();
    const made = leads.execute(actor("alex"), { operation: "create-lead", args: { name: "Payments lead", projects: [repoA] } }, T0);
    leadId = (made.result as { leadId: string }).leadId;
    const conv = leads.execute(actor("alex"), { operation: "create-conversation", args: { leadId, title: "Totals", visibility: "team", projects: [repoA] } }, T0);
    const result = conv.result as { conversationId: string; threadId: number };
    conversation = result.conversationId; thread = result.threadId;
    for (const [account, role] of [["pat", "contributor"], ["quinn", "viewer"], ["vic", "viewer"]] as const) {
      const expectedRevision = leads.execute(actor("alex"), { operation: "show", args: { conversationId: conversation } }, T0).snapshot!.selected!.revision;
      const expectedLeadRevision = leads.execute(actor("alex"), { operation: "show", args: { leadId } }, T0).snapshot!.leads.find(one => one.id === leadId)!.revision;
      const r = leads.execute(actor("alex"), { operation: "member", args: { conversationId: conversation, account, role, joinLead: true, expectedRevision, expectedLeadRevision } }, T0);
      if (!r.ok) throw new Error(`${account}: ${r.message}`);
    }
    leads.execute(actor("alex"), { operation: "send", args: { conversationId: conversation, text: "Who owns rounding?", requestId: "r1" } }, at(1));
    leads.execute(actor("pat"), { operation: "send", args: { conversationId: conversation, text: "I do", requestId: "r2" } }, at(2));
    store.appendLeadMessage({ thread, turn: null, role: "assistant", text: "Pat owns it; filing the task." }, at(5));
  });

  test("messages name their author (team_message joined, never a second row), the lead is the shared lead, and roles follow membership", () => {
    const read = readTimeline(store, viewer("alex"), `team:${conversation}`);
    if (!read.ok) throw new Error(read.reason);
    expect(read.window).toMatchObject({ role: "manager", threads: [`team:${conversation}`] });
    expect(read.window.items.map(one => one.kind === "message" ? [one.sender, one.text, one.pending ?? false] : null)).toEqual([
      [{ kind: "person", name: "alex" }, "Who owns rounding?", true],
      [{ kind: "person", name: "pat" }, "I do", true],
      [{ kind: "lead", leadId, name: "Payments lead" }, "Pat owns it; filing the task.", false],
    ]);
    expect(keys(read.window.items)).toHaveLength(new Set(keys(read.window.items)).size);
    const pat = readTimeline(store, viewer("pat"), `team:${conversation}`);
    expect(pat.ok && pat.window.role).toBe("contributor");
    const quinn = readTimeline(store, viewer("quinn"), `team:${conversation}`);
    expect(quinn.ok && quinn.window.role).toBe("viewer");
    const vic = readTimeline(store, viewer("vic"), `team:${conversation}`);
    expect(vic.ok && vic.window.role).toBe("viewer");
    // The lead:<thread> spelling of a shared thread names nothing.
    expect(readTimeline(store, viewer("alex"), `lead:${thread}`)).toEqual({ ok: false, reason: "not-admitted" });
  });

  test("admission equals the team runtime's: members read, removed or narrowed people and strangers do not, a private thread is its creator's", () => {
    const leads = team();
    const agree = (name: string, runtimeLeads = leads, enrolled: readonly string[] = [repoA, repoB]) => {
      let runtime: boolean;
      try { runtimeLeads.access(actor(name), conversation); runtime = true; } catch { runtime = false; }
      const ours = admitThread(store, viewer(name), { kind: "team", conversation }, { enrolled }) !== null;
      expect(ours, name).toBe(runtime);
      return ours;
    };
    expect(["alex", "pat", "quinn", "vic"].map(name => agree(name))).toEqual([true, true, true, true]);
    // The thread's project left the installation: both refuse everyone.
    expect(agree("alex", new TeamLeads(store, () => [repoB]), [repoB])).toBe(false);
    // Without the enrolled list, admission rests on the store's records alone.
    expect(admitThread(store, viewer("alex"), { kind: "team", conversation })).not.toBeNull();
    // A stranger.
    addApprover(store, "sam", T0, by);
    expect(agree("sam")).toBe(false);
    // Narrowed away from the thread's project.
    expect(store.setAccountProjects("quinn", [repoB], "alex", T0)).toEqual({ ok: true });
    expect(agree("quinn")).toBe(false);
    // Removed from the thread.
    const shown = leads.execute(actor("alex"), { operation: "show", args: { conversationId: conversation } }, T0);
    const removed = leads.execute(actor("alex"), { operation: "member", args: { conversationId: conversation, account: "pat", role: "contributor", active: false, expectedRevision: shown.snapshot!.selected!.revision } }, T0);
    expect(removed.ok).toBe(true);
    expect(agree("pat")).toBe(false);
    // A private thread is its creator's alone, even for a lead member.
    const priv = leads.execute(actor("alex"), { operation: "create-conversation", args: { leadId, title: "Mine", visibility: "private", projects: [repoA] } }, T0);
    const privateId = (priv.result as { conversationId: string }).conversationId;
    expect(admitThread(store, viewer("alex"), { kind: "team", conversation: privateId })).not.toBeNull();
    expect(admitThread(store, viewer("vic"), { kind: "team", conversation: privateId })).toBeNull();
  });
});
