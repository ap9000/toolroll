/**
 * `chat-world` (unified/chat-v2.md §6): the Chat v2 byte gates' world. 5,000 timeline items across 12 threads: one central
 * lead thread (the heaviest, 1,400 items), five project threads (four personal, one shared), four task threads and two
 * direct chats; 2–8 KB code-block messages, 50 chat proposals (cards), 25 decisions in all four states, 15 attachments,
 * a status pin with 10 revisions, 15 saved tray answers, read marks and notification levels. The clock and seed are
 * fixed, so the same world is built every time and its bytes can be held to a ceiling.
 *
 * Reactions (300), quotes (120) and folds (40) are part of the world's shape and land with the slices that add their
 * tables (V2-C, V2-F); their counts are 0 here and named in `CHAT_WORLD_SHAPE.pending` so the gate grows with them.
 */
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { addApprover } from "../src/scope.js";
import type { Store } from "../src/store.js";
import { TeamLeads } from "../src/team-leads.js";
import { seeded } from "./wire-world.js";

const CHAT_WORLD_NOW = new Date("2026-12-13T09:00:00.000Z");

const CHAT_WORLD_SHAPE = {
  items: 5_000, threads: 12,
  perThread: { central: 1_400, shared: 800, project: 300, task: 250, direct: 300 },
  cards: 50, decisions: 25, attachments: 15, statusRevisions: 10, trayDrafts: 15,
  /** Seeded by later slices, once their tables exist. */
  pending: { reactions: 300, quotes: 120, folds: 40 },
} as const;

type ChatWorldThread = { key: string; label: string; items: number; readers: readonly string[] };

export type ChatWorld = {
  repos: string[];
  people: { alex: string; pat: string; quinn: string; vic: string };
  threads: ChatWorldThread[];
  /** The central thread, the heaviest. */
  heaviest: string;
  shared: string;
  counts: { items: number; messages: number; asides: number; pins: number; anchors: number; cards: number; attachments: number; trayDrafts: number; externalRefs: number; codeBlocks: number };
};

const PROJECTS = ["payments-api", "web-app", "mobile", "billing", "search"] as const;
const PEOPLE_SAY = [
  "Can we ship the rounding fix before the billing run tonight?", "Which checks still fail on the retry branch?", "Hold the webhook change until legal answers.",
  "What did the nightly export do with the empty rows?", "Please file a task for the search index rebuild.", "Who owns the checkout form now?",
  "Stop the mobile build; the signing key moved.", "Summarize what landed this week.", "Why is the orders list paging twice?", "Approve the small ones, hold the schema change.",
];
const LEAD_SAYS = [
  "Filed it; the builder is on the first attempt and the diff is small.", "Two checks fail on the retry branch: the timeout test and a lint rule. The fix is in review.",
  "Held. The webhook task waits on your word; nothing runs until then.", "The export skipped 14 empty rows and logged each one. No totals changed.",
  "Done: the index rebuild is queued behind the billing run so they never overlap.", "Pat owns the checkout form since Tuesday's hand-over.",
  "Stopped. The signing key path is updated in the task's notes; say when to retry.", "This week: 9 tasks landed, 2 are in review, 1 waits on you (the schema change).",
  "The list asked twice because the second page cursor was stale after a sort change; fixed in the paging task.", "Approved the three small ones; the schema change still waits.",
];
const CODE_LINES = [
  "export function totalOf(lines: readonly LineItem[], rules: TaxRules): Money {",
  "  const subtotal = lines.reduce((sum, line) => sum.add(line.price.times(line.quantity)), Money.zero(rules.currency));",
  "  if (rules.inclusive) return subtotal;",
  "  const tax = subtotal.times(rules.rate).round(rules.rounding);",
  "  return subtotal.add(tax);",
  "}",
  "test('rounds half up at the cent', () => {",
  "  expect(totalOf([line('0.005', 1)], HALF_UP).toString()).toBe('0.01');",
  "});",
];

const iso = (date: Date): string => date.toISOString();

export function seedChatWorld(store: Store, root: string): ChatWorld {
  const random = seeded(20261213);
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const db = store.handle;
  // Real paths: project access compares canonical folders, and a temp root is often a symlink.
  mkdirSync(root, { recursive: true });
  const base = realpathSync(root);
  const repos = PROJECTS.map(name => { const repo = join(base, "projects", name); mkdirSync(repo, { recursive: true }); return repo; });
  const counts: ChatWorld["counts"] = { items: 0, messages: 0, asides: 0, pins: 0, anchors: 0, cards: 0, attachments: 0, trayDrafts: 0, externalRefs: 0, codeBlocks: 0 };
  const threads: ChatWorldThread[] = [];
  const started = new Date(CHAT_WORLD_NOW.getTime() - 30 * 86_400_000);

  // People: the operator, an approver on every project, an approver on three, a watch-only account on one.
  const alex = addApprover(store, "alex", started);
  if (!alex.ok) throw new Error("chat world: alex");
  const by = { name: "alex", token: alex.token };
  for (const name of ["pat", "quinn", "vic"]) if (!addApprover(store, name, started, by).ok) throw new Error(`chat world: ${name}`);
  if (!store.setAccountProjects("quinn", repos.slice(0, 3), "alex", started).ok) throw new Error("chat world: quinn");
  if (!store.setAccountProjects("vic", [repos[0]!], "alex", started).ok) throw new Error("chat world: vic");
  db.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vic'").run();
  const project = db.prepare("INSERT INTO project(path,name,added_at,last_opened_at) VALUES(?,?,?,?)");
  repos.forEach((repo, index) => project.run(repo, PROJECTS[index]!, iso(started), iso(started)));

  // A code block of 2–8 KB, deterministic.
  const codeBlock = (): string => {
    const target = 2_048 + Math.floor(random() * 6_144);
    let out = "```ts\n";
    for (let n = 0; out.length < target; n++) out += `${CODE_LINES[n % CODE_LINES.length]}\n`;
    counts.codeBlocks++;
    return `${out}\`\`\``;
  };

  // Tasks for the task threads and for decisions, each with one run.
  const legacy = { routeDigest: "legacy", phase: "build" as const, provider: "claude", model: null, chosen: "legacy" as const };
  const task = (id: string, repo: string): { ref: number; run: number } => {
    store.createTask({ id, title: `Task ${id}` }, started);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo);
    const run = store.startRun({ taskRef: ref, leaseId: `lease-${id}`, runner: "worker-1", branch: `toolroll/${id}`, worktree: `/build/${id}`, route: legacy, now: started });
    return { ref, run };
  };

  const insertAside = db.prepare("INSERT INTO thread_aside (thread_key, account, text, reply_to_key, origin, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  const insertPin = db.prepare("INSERT INTO thread_pin (thread_key, pin_kind, lead, message_key, text, revision, created_at, refreshed_at) VALUES (?, 'status', ?, ?, ?, ?, ?, ?)");
  const insertAnchor = db.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at, dismissed_at, dismissed_by) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insertRef = db.prepare("INSERT INTO chat_external_ref (provider, installation, channel, external_msg_id, thread_key, message_key, direction, created_at) VALUES ('slack', 'T0CHAT', 'C0TOTALS', ?, ?, ?, ?, ?)");
  const insertAttachment = db.prepare("INSERT INTO chat_attachment (id, account, origin, kind, mime, bytes, sha256, filename, state, thread, message, created_at) VALUES (?, 'alex', 'console', 'file', 'text/plain', ?, ?, ?, 'attached', ?, ?, ?)");
  const insertTeamMessage = db.prepare("INSERT INTO team_message (message, conversation, author, author_generation, lead_member_revision, participant_revision, request_id, payload_hash, status) VALUES (?, ?, ?, 1, 1, 1, ?, ?, 'answered')");
  const insertRead = db.prepare("INSERT INTO thread_read (thread_key, account, last_read_key, last_read_at, updated_at) VALUES (?, ?, ?, ?, ?)");
  const insertNotify = db.prepare("INSERT INTO thread_notify (thread_key, account, level, until, updated_at) VALUES (?, ?, ?, NULL, ?)");

  /** Fills one lead thread with `total` items: messages first, then asides, one pin and `anchors` decisions, time-ordered with ties. */
  const fill = (leadThread: number, key: string, total: number, options: { asides: number; anchors: number; people: readonly string[]; conversation: string | null; lead: string | null; mirrored: boolean; pinRevision?: number; decisions: () => { kind: "decision" | "proposal" | "lead_ask"; ref: string; dismissed: boolean }[] }): void => {
    const messages = total - options.asides - 1 - options.anchors;
    let clock = new Date(started.getTime() + Math.floor(random() * 3_600_000));
    const step = (): Date => { clock = new Date(clock.getTime() + (random() < 0.02 ? 0 : 1_000 + Math.floor(random() * 540_000))); return clock; };
    const ids: number[] = [];
    for (let n = 0; n < messages; n++) {
      const at = step();
      const role = n % 2 === 0 ? "operator" : "assistant";
      const text = role === "operator" ? pick(PEOPLE_SAY) : (n % 20 === 19 ? `${pick(LEAD_SAYS)}\n\n${codeBlock()}` : pick(LEAD_SAYS));
      const id = store.appendLeadMessage({ thread: leadThread, turn: null, role, text }, at);
      ids.push(id);
      counts.messages++;
      if (options.conversation !== null && role === "operator") insertTeamMessage.run(id, options.conversation, pick(options.people), `r-${id}`, `h-${id}`);
      if (options.mirrored && n % 8 === 0) { insertRef.run(`${at.getTime() / 1000}.${id}`, key, `lm:${id}`, role === "operator" ? "in" : "out", iso(at)); counts.externalRefs++; }
    }
    for (let n = 0; n < options.asides; n++) {
      const under = pick(ids);
      insertAside.run(key, pick(options.people), "Between us: let's keep the lead on the totals and take the rest ourselves.", n % 3 === 0 ? `lm:${under}` : null, n % 5 === 0 ? "phone" : "console", iso(new Date(started.getTime() + Math.floor(random() * (clock.getTime() - started.getTime())))));
      counts.asides++;
    }
    insertPin.run(key, options.lead, `lm:${ids[ids.length - 1]!}`, "Working on the totals fix · 2 checks green · 1 in review", options.pinRevision ?? 1, iso(new Date(started.getTime() + 60_000)), iso(clock));
    counts.pins++;
    for (const decision of options.decisions()) {
      const at = new Date(started.getTime() + Math.floor(random() * (clock.getTime() - started.getTime())));
      insertAnchor.run(decision.kind, decision.ref, key, `lm:${pick(ids)}`, iso(at), decision.dismissed ? iso(new Date(at.getTime() + 60_000)) : null, decision.dismissed ? "alex" : null);
      counts.anchors++;
    }
    for (const person of options.people) {
      insertRead.run(key, person, `lm:${ids[Math.floor(ids.length * 0.9)]!}`, iso(clock), iso(CHAT_WORLD_NOW));
      if (person !== "alex") insertNotify.run(key, person, pick(["all", "mentions", "muted"] as const), iso(CHAT_WORLD_NOW));
    }
    counts.items += total;
    threads.push({ key, label: key, items: total, readers: options.people });
  };

  // Decisions: 50 proposals (cards) in the central thread, 25 anchors in all four states across the central and shared threads.
  const proposalStates = ["drafting", "pending", "confirmed", "dismissed", "expired", "pending", "confirmed", "confirmed", "refused", "pending"] as const;
  const cardIds: number[] = [];
  const makeCards = (leadThread: number, repo: string): void => {
    for (let n = 0; n < CHAT_WORLD_SHAPE.cards; n++) {
      const id = store.draftLeadProposal({ thread: leadThread, turn: n + 1, kind: "task", payload: { title: `${pick(["Fix", "Add", "Harden", "Speed up"])} ${pick(["receipt totals", "webhook retries", "the search index", "login rate limits"])}`, repo }, ceilingDigest: "chat-world" }, started);
      const state = proposalStates[n % proposalStates.length]!;
      if (state !== "drafting") db.prepare("UPDATE lead_proposal SET state = ?, resolved_at = ?, resolved_by = ? WHERE id = ?").run(state, state === "pending" ? null : iso(started), state === "confirmed" || state === "refused" || state === "dismissed" ? "alex" : null, id);
      cardIds.push(id);
      counts.cards++;
    }
  };
  const decisionIds: number[] = [];
  for (let n = 0; n < 9; n++) {
    const { run } = task(`decide-${n}`, repos[n % repos.length]!);
    const id = store.saveDecision({ run, urgency: "blocking", recap: "The builder needs a word before it goes on.", question: pick(["Round half up at the cent?", "Keep the old API alive one more release?", "Retry the webhook three times or five?"]), options: [{ id: "a", label: "Yes" }, { id: "b", label: "No" }] as never, recommendation: "a" }, started);
    if (n % 3 === 1) db.prepare("UPDATE decision SET state = 'answered', answered_at = ?, answered_by = 'pat' WHERE id = ?").run(iso(started), id);
    decisionIds.push(id);
  }
  const session = store.mintLeadSession({ approver: "alex", approverGeneration: store.accountOf("alex")!.generation, credentialKey: "chat-world", ceilingMicrousd: 10_000_000, ceilingDigest: "chat-world", termsDigest: "t".repeat(64) }, started);

  // The shared thread's lead, thread and members through the team runtime (each call its own transaction).
  const leads = new TeamLeads(store, () => repos);
  const actor = { name: "alex", generation: store.accountOf("alex")!.generation };
  const lead = leads.execute(actor, { operation: "create-lead", args: { name: "Payments lead", projects: [repos[0]!] } }, started);
  if (!lead.ok) throw new Error(`chat world: lead: ${lead.message}`);
  const leadId = (lead.result as { leadId: string }).leadId;
  const conv = leads.execute(actor, { operation: "create-conversation", args: { leadId, title: "Totals and rounding", visibility: "team", projects: [repos[0]!] } }, started);
  if (!conv.ok) throw new Error(`chat world: shared thread: ${conv.message}`);
  const shared = conv.result as { conversationId: string; threadId: number };
  for (const [account, role] of [["pat", "contributor"], ["quinn", "viewer"], ["vic", "viewer"]] as const) {
    const expectedRevision = leads.execute(actor, { operation: "show", args: { conversationId: shared.conversationId } }, started).snapshot!.selected!.revision;
    const expectedLeadRevision = leads.execute(actor, { operation: "show", args: { leadId } }, started).snapshot!.leads.find(one => one.id === leadId)!.revision;
    const added = leads.execute(actor, { operation: "member", args: { conversationId: shared.conversationId, account, role, joinLead: true, expectedRevision, expectedLeadRevision } }, started);
    if (!added.ok) throw new Error(`chat world: ${account}: ${added.message}`);
  }

  store.transact(() => {
    // 1. The central thread.
    const central = store.openLeadThread("alex", "chat-world", started).thread.id;
    const centralKey = `lead:${central}`;
    makeCards(central, repos[0]!);
    const asks: number[] = [];
    // Two answered turns that each left a question (lead_ask); one turn at a time, as the lead runs.
    for (let n = 0; n < 2; n++) {
      const turn = store.openLeadTurn({ approver: "alex", session, thread: central, credentialKey: "chat-world", provider: "anthropic-api", reservedMicrousd: 500, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000 }, started);
      if (!turn.ok) throw new Error(`chat world: lead turn: ${turn.reason}`);
      const begun = store.startLeadTurn(turn.id, started);
      if (!begun.ok) throw new Error("chat world: lead turn start");
      store.recordLeadAsk({ turn: turn.id, thread: central, question: "Keep the old API alive one more release?", options: ["Yes", "No", "Ask pat"] }, started);
      store.finalizeLeadTurn(turn.id, begun.generation, { state: "answered", settledMicrousd: 400, unknownSpend: false, tokensIn: 900, tokensOut: 120 }, started);
      asks.push(turn.id);
    }
    fill(central, centralKey, CHAT_WORLD_SHAPE.perThread.central, { asides: 40, anchors: 15, people: ["alex"], conversation: null, lead: null, mirrored: false, pinRevision: CHAT_WORLD_SHAPE.statusRevisions,
      decisions: () => [
        ...cardIds.slice(0, 8).map((ref, n) => ({ kind: "proposal" as const, ref: String(ref), dismissed: n === 3 })),
        ...decisionIds.slice(0, 5).map((ref, n) => ({ kind: "decision" as const, ref: String(ref), dismissed: n === 4 })),
        ...asks.map(ref => ({ kind: "lead_ask" as const, ref: String(ref), dismissed: false })),
      ] });
    threads[threads.length - 1]!.label = "central";

    // 2. The shared project thread (payments-api), with the lead that Leads L0-A revived.
    const sharedKey = `team:${shared.conversationId}`;
    fill(shared.threadId, sharedKey, CHAT_WORLD_SHAPE.perThread.shared, { asides: 30, anchors: 10, people: ["alex", "pat", "quinn", "vic"], conversation: shared.conversationId, lead: leadId, mirrored: true,
      decisions: () => [
        ...cardIds.slice(8, 14).map((ref, n) => ({ kind: "proposal" as const, ref: String(ref), dismissed: n === 1 })),
        ...decisionIds.slice(5, 9).map(ref => ({ kind: "decision" as const, ref: String(ref), dismissed: false })),
      ] });
    threads[threads.length - 1]!.label = "shared";

    // 3. Four personal project threads.
    for (const repo of repos.slice(1)) {
      const thread = store.openLeadThread("alex", "chat-world", started, { kind: "project", key: repo }).thread.id;
      fill(thread, `lead:${thread}`, CHAT_WORLD_SHAPE.perThread.project, { asides: 10, anchors: 0, people: ["alex"], conversation: null, lead: null, mirrored: false, decisions: () => [] });
      threads[threads.length - 1]!.label = `project ${PROJECTS[repos.indexOf(repo)]}`;
      threads[threads.length - 1]!.key = `project:${repo}`;
    }

    // 4. Four task threads.
    for (let n = 0; n < 4; n++) {
      const id = `task-${n + 1}`;
      task(id, repos[n]!);
      const thread = store.openLeadThread("alex", "chat-world", started, { kind: "task", key: id }).thread.id;
      fill(thread, `lead:${thread}`, CHAT_WORLD_SHAPE.perThread.task, { asides: 5, anchors: 0, people: ["alex"], conversation: null, lead: null, mirrored: false, decisions: () => [] });
      threads[threads.length - 1]!.label = `task ${id}`;
      threads[threads.length - 1]!.key = `task:${id}`;
    }

    // 5. Two direct chats of 150 turns.
    const insertDirect = db.prepare("INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, effort, created_at, updated_at) VALUES (?, 'alex', 1, ?, ?, ?, ?, 'abc123', ?, ?, 'high', ?, ?)");
    const insertTurn = db.prepare("INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, assistant_text, created_at, finished_at) VALUES (?, ?, ?, ?, '/dev/null', '/dev/null', 'completed', ?, ?, ?)");
    for (let n = 0; n < 2; n++) {
      const id = `d${n}`.padEnd(32, "0");
      insertDirect.run(id, n === 0 ? "Portfolio review" : "Paging bug", repos[n]!, join(base, "clones", id), `toolroll/chat-${n}`, n === 0 ? "claude" : "codex", n === 0 ? "opus" : "gpt-5-codex", iso(started), iso(CHAT_WORLD_NOW));
      let clock = new Date(started.getTime() + n * 3_600_000);
      for (let seq = 1; seq <= CHAT_WORLD_SHAPE.perThread.direct / 2; seq++) {
        const asked = new Date(clock.getTime() + 1_000 + Math.floor(random() * 300_000));
        const answered = new Date(asked.getTime() + 2_000 + Math.floor(random() * 120_000));
        insertTurn.run(`${id}-${seq}`, id, seq, pick(PEOPLE_SAY), seq % 10 === 0 ? `${pick(LEAD_SAYS)}\n\n${codeBlock()}` : pick(LEAD_SAYS), iso(asked), iso(answered));
        clock = answered;
        counts.messages += 2;
      }
      counts.items += CHAT_WORLD_SHAPE.perThread.direct;
      threads.push({ key: `direct:${id}`, label: `direct ${n + 1}`, items: CHAT_WORLD_SHAPE.perThread.direct, readers: ["alex"] });
    }

    // 6. Attachments on central messages, saved tray answers for alex.
    const centralMessages = db.prepare("SELECT id FROM lead_message WHERE thread = ? ORDER BY id LIMIT ?").all(central, CHAT_WORLD_SHAPE.attachments) as { id: number }[];
    centralMessages.forEach((row, n) => {
      insertAttachment.run(`att-${n}`, 1_200 + n * 37, "a".repeat(64), `notes-${n}.txt`, central, row.id, iso(started));
      counts.attachments++;
    });
    const draft = db.prepare("INSERT INTO tray_draft (account, need_id, payload_json, terms_digest, updated_at, expires_at) VALUES ('alex', ?, ?, NULL, ?, ?)");
    for (let n = 0; n < CHAT_WORLD_SHAPE.trayDrafts; n++) {
      draft.run(`ask:${n}`, JSON.stringify({ answer: n % 2 === 0 ? "Yes" : "Ask pat" }), iso(CHAT_WORLD_NOW), iso(new Date(CHAT_WORLD_NOW.getTime() + 86_400_000)));
      counts.trayDrafts++;
    }
  });

  return { repos, people: { alex: "alex", pat: "pat", quinn: "quinn", vic: "vic" }, threads, heaviest: threads[0]!.key, shared: threads[1]!.key, counts };
}
