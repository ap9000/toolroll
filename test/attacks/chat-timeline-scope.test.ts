/**
 * Attack row A14 (unified/chat-v2.md §4): a viewer in a shared thread asks for a page that holds items from a project
 * they cannot read. Expected: those items are filtered, and the viewer's pages (items, counts, cursors, the "more"
 * edges) are byte-identical to the pages the same viewer gets in a world where that project's items never existed. No
 * title, question or snippet of the other project reaches the viewer, at any page size, in either direction.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { addApprover } from "../../src/scope.js";
import { openStore, type Store } from "../../src/store.js";
import { TeamLeads } from "../../src/team-leads.js";
import { readTimeline } from "../../src/chat-v2/timeline.js";

const T0 = new Date("2026-12-13T09:00:00.000Z");
const at = (s: number): Date => new Date(T0.getTime() + s * 1000);
const SECRET = "Migrate the vault schema to the new tenant layout";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type World = { store: Store; conversation: string; lead: string; viewer: { name: string; generation: number } };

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
  return { store, conversation: conversationId, lead: leadId, viewer: { name: "quinn", generation: store.accountOf("quinn")!.generation } };
}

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
