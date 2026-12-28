/**
 * Attack row A14 (unified/chat-v2.md §4): a viewer in a shared thread asks for a page that holds items from a project
 * they cannot read. Expected: those items are filtered, and the viewer's pages (items, counts, cursors, the "more"
 * edges) are byte-identical to the pages the same viewer gets in a world where that project's items never existed. No
 * title, question or snippet of the other project reaches the viewer, at any page size, in either direction.
 */
import { readMarkOf } from "../../src/thread-alerts.js";
import { openingFor, recordThreadOpening } from "../../src/thread-opening.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { addApprover } from "../../src/scope.js";
import { openStore, type Store } from "../../src/store.js";
import { TeamLeads } from "../../src/team-leads.js";
import { readTimeline } from "../../src/chat-v2/timeline.js";
import { mintApiToken } from "../../src/api-tokens.js";
import { runOperateAs, type Principal } from "../../src/operate.js";
import { verifyApproverStanding } from "../../src/principal.js";

const T0 = new Date("2026-12-13T09:00:00.000Z");
const at = (s: number): Date => new Date(T0.getTime() + s * 1000);
const SECRET = "Migrate the vault schema to the new tenant layout";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type World = { store: Store; conversation: string; lead: string; viewer: { name: string; generation: number };
  actor: { name: string; generation: number }; repoA: string; repoB: string };

/** A shared thread of project A read by quinn, who may read A only; `withB` adds items that belong to project B after every shared row, so shared ids agree between the two worlds. */
function world(withB: boolean): World {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-a14-")));
  dirs.push(dir);
  const store = openStore(join(dir, "state.db"));
  const repoA = join(dir, "a"), repoB = join(dir, "b");
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex");
  if (!addApprover(store, "quinn", T0, { name: "alex", token: alex.token }).ok) throw new Error("quinn");
  expect(store.setAccountProjects("quinn", [repoA], "alex", T0)).toEqual({ ok: true });
  const leads = new TeamLeads(store, () => [repoA, repoB]);
  const actor = { name: "alex", generation: store.accountOf("alex")!.generation };
  const lead = leads.execute(actor, { operation: "create-lead", args: { name: "Payments lead", projects: [repoA, repoB] } }, T0);
  const leadId = (lead.result as { leadId: string }).leadId;
  const conv = leads.execute(actor, { operation: "create-conversation", args: { leadId, title: "Totals", visibility: "team", projects: [repoA] } }, T0);
  const { conversationId, threadId } = conv.result as { conversationId: string; threadId: number };
  // Quinn joins the lead for project A's sake; the lead itself spans A and B, as a lead that files work in both does.
  store.handle.prepare("INSERT INTO team_lead_member (lead, account, role) VALUES (?, 'quinn', 'viewer')").run(leadId);
  store.handle.prepare("INSERT INTO team_participant (conversation, account, role) VALUES (?, 'quinn', 'viewer')").run(conversationId);
  const key = `team:${conversationId}`;
  const legacy = { routeDigest: "legacy", phase: "build" as const, provider: "claude", model: null, chosen: "legacy" as const };
  const decisionIn = (repo: string, id: string, question: string, when: Date): number => {
    store.createTask({ id, title: id }, when);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo);
    const run = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "b1", branch: `so/${id}`, worktree: `/w/${id}`, route: legacy, now: when });
    return store.saveDecision({ run, urgency: "blocking", recap: "r", question, options: [{ id: "y", label: "Yes" }] as never, recommendation: "y" }, when);
  };
  const anchor = store.handle.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at) VALUES (?, ?, ?, ?, ?)");
  // Shared rows first, in both worlds: six messages, two anchors of project A.
  const messages: number[] = [];
  for (let n = 0; n < 6; n++) messages.push(store.appendLeadMessage({ thread: threadId, turn: null, role: n % 2 === 0 ? "operator" : "assistant", text: `m${n}` }, at(n * 10)));
  anchor.run("decision", String(decisionIn(repoA, "t-a1", "Round half up?", at(5))), key, `lm:${messages[0]}`, at(5).toISOString());
  const proposalA = store.draftLeadProposal({ thread: threadId, turn: 1, kind: "task", payload: { title: "Fix the totals", repo: repoA }, ceilingDigest: "d" }, at(45));
  anchor.run("proposal", String(proposalA), key, `lm:${messages[4]}`, at(45).toISOString());
  if (withB) {
    // Project B's items, at several times: between messages, at the very end (the last page's edge) and at the very start.
    anchor.run("decision", String(decisionIn(repoB, "t-b1", SECRET, at(15))), key, `lm:${messages[1]}`, at(15).toISOString());
    anchor.run("decision", String(decisionIn(repoB, "t-b2", `${SECRET} (again)`, at(16))), key, `lm:${messages[1]}`, at(16).toISOString());
    const proposalB = store.draftLeadProposal({ thread: threadId, turn: 2, kind: "task", payload: { title: SECRET, repo: repoB }, ceilingDigest: "d" }, at(60));
    anchor.run("proposal", String(proposalB), key, `lm:${messages[5]}`, at(60).toISOString());
    anchor.run("decision", String(decisionIn(repoB, "t-b3", SECRET, at(-5))), key, null, at(-5).toISOString());
  }
  return { store, conversation: conversationId, lead: leadId, viewer: { name: "quinn", generation: store.accountOf("quinn")!.generation }, actor, repoA, repoB };
}

test("another account's opening cannot be distinguished from a missing receipt or clear a shared decision", () => {
  const { store, actor, viewer } = world(true);
  try {
    const thread = "task:t-a1";
    const token = openingFor(store, actor.name, thread, at(51), null).opening!;
    const open = (who: typeof actor, receipt: string) =>
      recordThreadOpening(store, who, thread, receipt, at(53), {}, () => true, () => true);
    expect(open(viewer, token)).toBeNull();
    expect(open(viewer, thread + "|missing")).toBeNull();
    expect(readMarkOf(store, "alerts:" + thread, actor.name)).toBeNull();
    expect(open(actor, token)?.changed).toBe(true);
    expect(open(viewer, token)).toBeNull();
    expect(readMarkOf(store, "alerts:" + thread, viewer.name)).toBeNull();
    expect(store.decisionsForTask(store.lookupRef("t-a1")!.id)[0]?.answeredAt).toBeNull();
  } finally { store.close(); }
});

test.each(["unlimited", "both projects"])("remote thread reads and waits stay inside the console with a token for %s", async limit => {
  const { store, actor, repoA, repoB, conversation } = world(true);
  try {
    const { name: account, generation } = actor;
    const projects = limit === "unlimited" ? null : [repoA, repoB];
    const token = mintApiToken();
    store.createApiToken({ id: token.id, account, name: "reader", secretHash: token.hash, access: "read",
      projects, expiresAt: at(600).toISOString(), by: account }, T0);
    const principal: Principal = { kind: "person", account, generation, scope: "read", tokenId: token.id, projects };
    const verified = verifyApproverStanding(store, account, generation, [repoA], "restricted");
    if (!verified.ok) throw new Error(verified.reason);
    const { thread } = store.openLeadThread(account, verified.who, T0);
    const lead = `lead:${thread.id}`;
    store.appendLeadMessage({ thread: thread.id, turn: null, role: "assistant", text: "Totals" }, T0);
    const proposal = store.draftLeadProposal({ thread: thread.id, turn: 1, kind: "task", payload: { title: SECRET, repo: repoB }, ceilingDigest: "d" }, T0);
    store.handle.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, created_at) VALUES ('proposal', ?, ?, ?)")
      .run(String(proposal), lead, T0.toISOString());
    store.handle.prepare(`INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path,
      branch, base_sha, provider, model_id, created_at, updated_at) VALUES ('private', ?, ?, 'Totals', ?, ?, 'b', 's', 'claude', 'opus', ?, ?)`)
      .run(account, generation, repoB, repoB, T0.toISOString(), T0.toISOString());
    let ceiling = [repoA];
    const consoleAccess = { visible: (repo: string | null) => repo !== null && ceiling.includes(repo),
      admissionList: () => ceiling, managedRepos: () => ceiling };
    const observe = async (key: string, command = "read", waitSleep?: () => Promise<void>) => {
      const lines: string[] = [];
      const args = command === "read" ? ["read", "thread:" + key]
        : ["wait", "--for", `thread:${key}:${waitSleep ? "running" : "idle"}`, "--timeout", waitSleep ? "1" : "0"];
      const code = await runOperateAs([...args, "--json"], { principal, store, consoleAccess, write: line => lines.push(line),
        options: { now: T0, ...(waitSleep && { waitSleep }) } });
      return { code, ...JSON.parse(lines.join("")) };
    };
    const team = "team:" + conversation;
    for (const key of [lead, team]) {
      const read = await observe(key);
      expect(read.code).toBe(0);
      expect(read.items.length).toBeGreaterThan(0);
      expect.soft(JSON.stringify(read)).not.toContain(SECRET);
      expect((await observe(key, "wait")).code).toBe(0);
    }
    const hidden = { code: 1, reason: "not-found" };
    for (const key of ["project:" + repoB, "task:t-b1", "direct:private"]) {
      for (const command of ["read", "wait"]) expect.soft(await observe(key, command), key).toMatchObject(hidden);
    }
    ceiling = [repoB];
    for (const key of [lead, team]) {
      for (const command of ["read", "wait"]) expect.soft(await observe(key, command), key).toMatchObject(hidden);
    }
    expect((await observe("direct:private")).code).toBe(0);
    expect(await observe("direct:private", "wait", async () => {
      expect(ceiling).toEqual([repoB]);
      ceiling = [repoA];
    })).toMatchObject(hidden);
    // The browser opens the owner's personal history even on a one-project console.
    const personal = verifyApproverStanding(store, account, generation, ceiling, "personal");
    if (!personal.ok) throw new Error(personal.reason);
    for (const scope of [{ kind: "lead" }, { kind: "project", key: repoA }, { kind: "task", key: "t-a1" }] as const) {
      // A limited token can still see an older answer. It cannot use that as the current reply's state.
      if (scope.kind === "project") {
        const prior = store.openLeadThread(account, verified.who, T0, scope).thread;
        store.appendLeadMessage({ thread: prior.id, turn: null, role: "assistant", text: "Earlier totals" }, T0);
        expect(store.startNewLeadThread(account, scope, T0)).toMatchObject({ closed: prior.id });
      }
      const opened = store.openLeadThread(account, personal.who, T0, scope).thread;
      const key = scope.kind === "lead" ? lead : scope.kind + ":" + scope.key;
      store.appendLeadMessage({ thread: opened.id, turn: null, role: "operator", text: "Check totals", pending: true }, T0);
      const read = await observe(key);
      const idle = await observe(key, "wait");
      if (projects === null) {
        expect.soft(read, key).toMatchObject({ code: 0, state: "queued", items: expect.arrayContaining([expect.objectContaining({ text: "Check totals" })]) });
        expect.soft(JSON.stringify(read)).not.toContain(SECRET);
        expect.soft(idle, key).toMatchObject({ code: 2, reason: "timeout", state: "queued" });
      } else {
        if (scope.kind === "project") expect(read.items).toMatchObject([{ text: "Earlier totals" }]);
        expect.soft(JSON.stringify(read)).not.toContain("Check totals");
        expect.soft(idle, key).toMatchObject(hidden);
      }
    }
    ceiling = [repoA, repoB];
    principal.projects = [repoA];
    expect(await observe("direct:private")).toMatchObject(hidden);
  } finally { store.close(); }
});

/** The two worlds' only random ids, named alike so their bytes can be compared. */
const alike = (w: World, text: string): string => text.replaceAll(w.conversation, "<conversation>").replaceAll(w.lead, "<lead>");

/** Every page of the thread for its viewer, in the given direction, with cursors. */
function pages(w: World, limit: number, direction: "older" | "newer"): string {
  const out: unknown[] = [];
  let cursor: string | null = null;
  for (let n = 0; n < 50; n++) {
    const options = direction === "older" ? { limit, ...(cursor === null ? {} : { before: cursor }) } : { limit, ...(cursor === null ? {} : { after: cursor }) };
    const read = readTimeline(w.store, w.viewer, `team:${w.conversation}`, options);
    if (!read.ok) throw new Error(read.reason);
    out.push(read.window);
    cursor = direction === "older" ? read.window.older : read.window.newer;
    if (cursor === null) break;
  }
  return alike(w, JSON.stringify(out));
}

test("A14: a viewer's pages of a shared thread are byte-identical to a world without the project they cannot read, at every page size and in both directions", () => {
  const attacked = world(true), control = world(false);
  // The attacked world holds project B's items for the operator: the filter is per viewer, not the absence of rows.
  const operator = readTimeline(attacked.store, { name: "alex", generation: attacked.store.accountOf("alex")!.generation }, `team:${attacked.conversation}`, { limit: 100 });
  expect(operator.ok && operator.window.items.filter(one => one.kind === "decision")).toHaveLength(6);
  for (const limit of [1, 2, 3, 5, 8, 100]) {
    const seen = pages(attacked, limit, "older");
    expect(seen, `limit ${limit}`).toBe(pages(control, limit, "older"));
    expect(seen).not.toContain(SECRET);
    expect(seen).not.toContain("t-b");
  }
  // Forward from the oldest edge: the same pages, the same edges.
  const oldest = (w: World) => { let cursor: string | null = null; for (;;) { const read = readTimeline(w.store, w.viewer, `team:${w.conversation}`, { limit: 2, ...(cursor === null ? {} : { before: cursor }) }); if (!read.ok) throw new Error(read.reason); if (read.window.older === null) return read.window; cursor = read.window.older; } };
  expect(alike(attacked, JSON.stringify(oldest(attacked)))).toBe(alike(control, JSON.stringify(oldest(control))));
  const forwardFrom = (w: World) => { const first = oldest(w); const read = readTimeline(w.store, w.viewer, `team:${w.conversation}`, { limit: 3, after: first.newer! }); return alike(w, JSON.stringify(read)); };
  expect(forwardFrom(attacked)).toBe(forwardFrom(control));
});
