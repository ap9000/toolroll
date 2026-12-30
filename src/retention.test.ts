/**
 * Retention (v105): how long evidence and logs, finished checkout records,
 * chat messages and notifications are kept (evidence 28 days and the rest
 * forever until someone chooses),
 * the daily sweep that deletes what is older and says so in the ledger once,
 * and what is never deleted: the ledger, and anything a task still needs.
 */
import { listenLocal } from "../test/test-world.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { crewSweep } from "../test/crew.js";
import { Crew } from "./crew/board.js";
import { CrewPostInputSchema } from "./contracts/crew.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { runOperate } from "./operate.js";
import { readVerifiedArtifact, storeEvidence } from "./evidence.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import { dailyRetention, parsePeriod, retentionPlan, sweepRetention } from "./retention.js";

let dir: string, file: string, root: string, store: Store;
const NOW = new Date("2026-09-20T12:00:00.000Z");
const OLD = new Date("2026-05-01T12:00:00.000Z");
const REPO = "/repo/shop";
const DAY = 86_400_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-retention-"));
  file = join(dir, "orders.db");
  root = join(dir, "evidence");
  mkdirSync(root);
  store = openStore(file);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const legacy = { routeDigest: "legacy", phase: "build" as const, provider: "claude", model: null, chosen: "legacy" as const };
let serial = 0;
type Finish = "completed" | "ready" | "queued" | "failed" | "cancelled" | "held";
/** A task with one finished run at `at` and a saved check log, left in the state `finish` names. */
function work(finish: Finish, at = OLD): { id: string; ref: number; run: number; artifact: number } {
  const id = `t-${++serial}`;
  store.createTask({ id, title: id }, at);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, REPO);
  const run = store.startRun({ taskRef: ref, leaseId: `l-${serial}`, runner: "b1", branch: `standing-orders/${id}`, worktree: `/w/${id}`, route: legacy, now: at });
  const artifact = storeEvidence(store, root, run, "check-log", "check.log", Buffer.from("x".repeat(40_000)), "the check", at, { captureStatus: "ok" });
  store.finishRun(run, { outcome: "built", now: at });
  if (finish === "completed" || finish === "ready" || finish === "held") store.setTaskState(id, "done", at);
  if (finish === "failed") store.setTaskState(id, "failed", at);
  if (finish === "cancelled") store.setTaskState(id, "cancelled", at);
  if (finish === "completed" || finish === "held") {
    store.recordAction({ at: at.toISOString(), actor: "operator:alex", repo: REPO, taskId: id, runId: run, action: COMPLETION_ACTION, outcome: "a".repeat(64), source: "work" });
  }
  if (finish === "held") store.hold(ref, "waiting on legal", null, at);
  return { id, ref, run, artifact };
}

const ledgerCount = () => Number(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger").get()!["n"]);
const everything = (days: number) => { for (const kind of ["evidence", "checkouts", "chat", "notifications"] as const) store.setRetentionPeriod(kind, days, "alex", NOW); };

test("periods: evidence 28 days and the rest forever by default; a day count, weeks or years from 1 day to 10 years; each change is in the ledger with before → after", () => {
  expect(store.retentionPeriods()).toEqual({ evidence: 28, checkouts: null, chat: null, notifications: null });
  expect(parsePeriod("forever")).toBeNull();
  expect(parsePeriod("1d")).toBe(1);
  expect(parsePeriod("1")).toBe(1);
  expect(parsePeriod("90")).toBe(90);
  expect(parsePeriod("90d")).toBe(90);
  expect(parsePeriod("12w")).toBe(84);
  expect(parsePeriod("1y")).toBe(365);
  for (const bad of ["0d", "0", "11y", "-5", "soon", ""]) expect(parsePeriod(bad)).toBeUndefined();

  store.setRetentionPeriod("chat", 90, "alex", NOW);
  store.setRetentionPeriod("chat", 90, "alex", NOW);
  store.setRetentionPeriod("chat", null, "alex", NOW);
  expect(store.retentionPeriods().chat).toBeNull();
  const changes = store.actionLedger({ repos: null }).filter(one => one.action === "retention changed: chat");
  expect(changes.map(one => one.detail).sort()).toEqual(["90 days → forever", "forever → 90 days"]);
  expect(changes.every(one => one.source === "policy" && one.actor === "alex")).toBe(true);
});

test("with every period forever the sweep deletes nothing and writes nothing", async () => {
  // Ready, not completed: its progress updates are still needed, so the fixed rule (notification-retention.ts) has
  // nothing either.
  const done = work("ready");
  store.setRetentionPeriod("evidence", null, "alex", NOW);
  const before = ledgerCount();
  const swept = (await sweepRetention(store, root, NOW));
  expect(swept).toMatchObject({ counts: [], freed: 0, ledgerId: null });
  expect(ledgerCount()).toBe(before);
  expect(readVerifiedArtifact(root, store.artifactsFor(done.run)[0]!).ok).toBe(true);
});

test("the sweep removes only evidence older than its period, and never what a task still needs; one ledger entry says what and how much", async () => {
  const completed = work("completed");
  const cancelled = work("cancelled");
  const recent = work("completed", new Date(NOW.getTime() - 5 * DAY));
  const ready = work("ready");
  const queued = work("queued");
  const failed = work("failed");
  const held = work("held");
  store.setRetentionPeriod("evidence", 30, "alex", NOW);
  const before = ledgerCount();

  const preview = (await retentionPlan(store, root, NOW));
  expect(preview.items.evidence.map(one => one.run).sort()).toEqual([completed.run, cancelled.run].sort());
  expect(existsSync(join(root, String(completed.run), "check.log"))).toBe(true);

  const swept = (await sweepRetention(store, root, NOW));
  const evidence = swept.counts.find(one => one.kind === "evidence")!;
  expect(evidence.count).toBe(2);
  expect(swept.freed).toBeGreaterThanOrEqual(80_000);
  for (const gone of [completed, cancelled]) {
    const read = readVerifiedArtifact(root, store.artifactsFor(gone.run)[0]!);
    expect(read).toEqual({ ok: false, problem: "the file was removed by the retention setting" });
    // The record of what it was stays.
    expect(store.artifactsFor(gone.run)).toHaveLength(1);
  }
  for (const kept of [recent, ready, queued, failed, held]) expect(readVerifiedArtifact(root, store.artifactsFor(kept.run)[0]!).ok).toBe(true);

  // Exactly one ledger entry for the sweep; the ledger only grew.
  expect(ledgerCount()).toBe(before + 1);
  const entry = store.actionLedger({ repos: null }).find(one => one.id === swept.ledgerId)!;
  expect(entry).toMatchObject({ action: "retention sweep", outcome: "removed", source: "policy", actor: "worker" });
  // The finished tasks' settled progress updates go on the fixed rule in the same sweep (notification-retention.ts).
  expect(entry.detail).toMatch(/^2 runs' evidence; \d+ progress updates; about \d+ KB freed$/);

  // Nothing left to remove: the next sweep says so and frees nothing.
  const again = (await sweepRetention(store, root, new Date(NOW.getTime() + DAY)));
  expect(again.freed).toBe(0);
  expect(store.actionLedger({ repos: null }).find(one => one.id === again.ledgerId)!.detail).toBe("nothing was due");
});

test("chat retention keeps open jobs and recent messages, then removes finished crew history",async()=>{
  addApprover(store,"alex",OLD);
  const crew=new Crew(store), db=store.handle;
  const job=(finish:Finish)=>{
    const tasks=[work(finish).id,work("cancelled").id];
    const board=crew.register({...crewSweep(store,REPO,tasks,OLD),tasks,repo:REPO,owner:"alex"},OLD);
    crew.configure(board,true,OLD);
    const post=(date:Date)=>crew.post(board,{kind:"person",name:"alex"},
      CrewPostInputSchema.parse({kind:"decision",body:"Shared code"}),date.toISOString(),date);
    expect(post(OLD).ok).toBe(true);
    db.prepare("INSERT INTO crew_spend VALUES(?,?,?, ?,?)").run(board,tasks[0],"turn","task",12);
    return {board,post,task:tasks[0]!};
  };
  const closed=job("completed"),open=job("ready"),recent=job("cancelled");
  expect(recent.post(NOW).ok).toBe(true);
  const messages=(board:number)=>db.prepare("SELECT seq FROM crew_post WHERE board_id=? ORDER BY seq").all(board).map(r=>r.seq);
  await sweepRetention(store,root,NOW);
  expect(messages(closed.board)).toEqual([1]);
  store.setRetentionPeriod("chat",30,"alex",NOW);
  await sweepRetention(store,root,NOW);
  expect(messages(closed.board)).toEqual([]);
  expect(messages(open.board)).toEqual([1]);
  expect(messages(recent.board)).toEqual([2]);
  for(const table of ["crew_member","crew_wake","crew_spend","crew_claim"]) expect(db.prepare("SELECT 1 FROM "+table+" WHERE board_id=? LIMIT 1").get(closed.board)).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM crew_board WHERE id=?").get(closed.board)).toBeUndefined();
});

test("crew chat shares the Lead message sweep limit and preserves active workflows",async()=>{
  addApprover(store,"alex",OLD);
  const tasks=[work("completed").id], crew=new Crew(store), db=store.handle;
  const {thread}=crewSweep(store,REPO,tasks,OLD);
  const flow=store.createFlow({repo:REPO,name:"Shop",by:"alex",definitionJson:"{}"},OLD);
  const card=store.addFlowCard({flow,title:"Checkout",description:null,stage:"build",by:"alex",byKind:"person"},OLD);
  const board=crew.register({thread,owner:"alex",repo:REPO,card,tasks},OLD);
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2001)
    INSERT INTO crew_post(board_id,lead_key,seq,author,kind,body,files_json,created_at,retry,digest)
    SELECT ?,'job',i,'{}','status','Done','[]',?,i,'fixture' FROM n`).run(board,OLD.toISOString());
  store.setRetentionPeriod("chat",30,"alex",NOW);
  expect((await retentionPlan(store,root,NOW)).items.chat).toHaveLength(0);
  db.prepare("UPDATE flow_card SET state='done' WHERE id=?").run(card);
  store.appendLeadMessage({thread,turn:null,role:"operator",text:"Start"},OLD);
  const swept=await sweepRetention(store,root,NOW);
  expect(swept.counts.find(c=>c.kind==="chat")).toMatchObject({count:2000,more:true});
  expect(db.prepare("SELECT seq FROM crew_post WHERE board_id=? ORDER BY seq LIMIT 3").all(board)).toEqual([{seq:2000},{seq:2001}]);
  await sweepRetention(store,root,NOW);
  expect(db.prepare("SELECT id FROM crew_board WHERE id=?").get(board)).toBeUndefined();
});

test("chat messages, notifications and finished checkout records older than their periods go; newer ones and those a task needs stay", async () => {
  const open = work("queued");
  const finished = work("completed");
  const thread = (scope: "lead" | "task", key: string | null) => Number(store.handle.prepare("INSERT INTO lead_thread (approver, ceiling_digest, opened_at, scope_kind, scope_key) VALUES ('alex', 'd', ?, ?, ?)").run(OLD.toISOString(), scope, key).lastInsertRowid);
  const lead = thread("lead", null), openTask = thread("task", open.id);
  const oldMessage = store.appendLeadMessage({ thread: lead, turn: null, role: "operator", text: "what's running?" }, OLD);
  const newMessage = store.appendLeadMessage({ thread: lead, turn: null, role: "assistant", text: "two builds" }, new Date(NOW.getTime() - DAY));
  const neededMessage = store.appendLeadMessage({ thread: openTask, turn: null, role: "operator", text: "keep the old API" }, OLD);
  // Timeline side rows (v226): the swept message's go with it, the kept message's stay.
  const anchor = store.handle.prepare("INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at) VALUES ('proposal', ?, ?, ?, ?)");
  anchor.run("1", `lead:${lead}`, `lm:${oldMessage}`, OLD.toISOString()); anchor.run("2", `lead:${openTask}`, `lm:${neededMessage}`, OLD.toISOString());
  store.handle.prepare("INSERT INTO chat_external_ref (provider, installation, channel, external_msg_id, thread_key, message_key, direction, created_at) VALUES ('telegram', 'b', 'c', '9', ?, ?, 'in', ?)").run(`lead:${lead}`, `lm:${oldMessage}`, OLD.toISOString());

  const notify = (key: string, at: Date, resolved: boolean, source?: { taskRef: number }) => {
    store.enqueueNotification({ dedupeKey: key, kind: "note", subject: key, body: "body", ...(source === undefined ? {} : { source }) }, at);
    if (resolved) store.resolveEpisode(key, at);
  };
  notify("old-resolved", OLD, true);
  notify("old-waiting", OLD, false);
  notify("old-open-task", OLD, false, { taskRef: open.ref });
  notify("new-resolved", new Date(NOW.getTime() - DAY), true);
  store.handle.prepare("INSERT INTO notification_delivery (notification, destination, delivered_at) SELECT id, 'telegram:1', ? FROM notification WHERE dedupe_key = 'old-resolved'").run(OLD.toISOString());

  const checkout = (path: string, ref: number, released: Date) => store.handle.prepare("INSERT INTO worktree (path, repo, branch, task_ref, created_at, released_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(path, REPO, `b-${path.length}-${ref}`, ref, released.toISOString(), released.toISOString());
  const onDisk = join(dir, "still-here");
  mkdirSync(onDisk);
  checkout(join(dir, "gone"), finished.ref, OLD);
  checkout(join(dir, "gone-open"), open.ref, OLD);
  checkout(onDisk, finished.ref, OLD);

  everything(30);
  const swept = (await sweepRetention(store, root, NOW));
  const count = (kind: string) => swept.counts.find(one => one.kind === kind)!.count;
  expect([count("chat"), count("notifications"), count("checkouts")]).toEqual([1, 1, 1]);

  const messages = store.handle.prepare("SELECT id FROM lead_message ORDER BY id").all().map(row => Number(row["id"]));
  expect(messages).toEqual([newMessage, neededMessage]);
  expect(messages).not.toContain(oldMessage);
  expect(store.handle.prepare("SELECT under_message_key FROM decision_anchor").all().map(row => row["under_message_key"])).toEqual([`lm:${neededMessage}`]);
  expect(store.handle.prepare("SELECT COUNT(*) AS n FROM chat_external_ref").get()!["n"]).toBe(0);
  const notifications = store.handle.prepare("SELECT dedupe_key FROM notification WHERE dedupe_key NOT LIKE 'life:%' ORDER BY id").all().map(row => String(row["dedupe_key"]));
  expect(notifications).toEqual(["old-waiting", "old-open-task", "new-resolved"]);
  expect(store.handle.prepare("SELECT COUNT(*) AS n FROM notification_delivery").get()!["n"]).toBe(0);
  const checkouts = store.listWorktrees().map(row => row.path).sort();
  expect(checkouts).toEqual([join(dir, "gone-open"), onDisk].sort());
  const detail = store.actionLedger({ repos: null }).find(one => one.id === swept.ledgerId)!.detail!;
  expect(detail).toContain("1 checkout record, 1 chat message, 1 notification");
  expect(detail).toMatch(/about \d+ KB freed$/);
});

test("the action ledger is never removed, whatever the periods", async () => {
  work("completed");
  everything(7);
  const before = store.handle.prepare("SELECT id FROM action_ledger ORDER BY id").all().map(row => Number(row["id"]));
  expect(before.length).toBeGreaterThan(0);
  (await sweepRetention(store, root, new Date("2030-01-01T00:00:00.000Z")));
  const after = store.handle.prepare("SELECT id FROM action_ledger ORDER BY id").all().map(row => Number(row["id"]));
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after).toHaveLength(before.length + 1);
  expect(store.ledgerChain({ full: true }).ok).toBe(true);
});

test("the sweep runs once a day", async () => {
  const first = work("completed");
  everything(30);
  expect((await dailyRetention(store, root, NOW))).not.toBeNull();
  const second = work("completed");
  expect((await dailyRetention(store, root, new Date(NOW.getTime() + DAY - 1)))).toBeNull();
  expect(readVerifiedArtifact(root, store.artifactsFor(second.run)[0]!).ok).toBe(true);
  expect((await dailyRetention(store, root, new Date(NOW.getTime() + DAY)))).not.toBeNull();
  expect(readVerifiedArtifact(root, store.artifactsFor(second.run)[0]!).ok).toBe(false);
  expect(readVerifiedArtifact(root, store.artifactsFor(first.run)[0]!).ok).toBe(false);
});

test("evidence keeps 28 days only while nobody chose: a saved choice, forever included, replaces it", async () => {
  const old = work("completed", new Date(NOW.getTime() - 40 * DAY));
  const young = work("completed", new Date(NOW.getTime() - 20 * DAY));
  expect(store.retentionChosen()).toEqual({});
  expect((await retentionPlan(store, root, NOW)).items.evidence.map(one => one.run)).toEqual([old.run]);
  store.setRetentionPeriod("evidence", null, "alex", NOW);
  expect(store.retentionPeriods().evidence).toBeNull();
  expect(store.retentionChosen()).toEqual({ evidence: null });
  expect((await retentionPlan(store, root, NOW)).items.evidence).toEqual([]);
  store.setRetentionPeriod("evidence", 1, "alex", NOW);
  expect(store.retentionPeriods().evidence).toBe(1);
  expect((await retentionPlan(store, root, NOW)).items.evidence.map(one => one.run).sort((a, b) => a - b)).toEqual([old.run, young.run].sort((a, b) => a - b));
  expect(store.actionLedger({ repos: null }).filter(one => one.action === "retention changed: evidence").map(one => one.detail).sort())
    .toEqual(["28 days → forever", "forever → 1 day"]);
});

test("a 1-day sweep never removes what a task still needs: Ready, unfinished, failed, on hold, live or a release candidate", async () => {
  const twoDaysAgo = new Date(NOW.getTime() - 2 * DAY);
  const completed = work("completed", twoDaysAgo);
  const ready = work("ready", twoDaysAgo);
  const queued = work("queued", twoDaysAgo);
  const failed = work("failed", twoDaysAgo);
  const held = work("held", twoDaysAgo);
  const live = work("completed", twoDaysAgo);
  store.startRun({ taskRef: live.ref, leaseId: "l-live", runner: "b2", branch: `standing-orders/${live.id}-2`, worktree: `/w/${live.id}-2`, route: legacy, now: NOW });
  const candidate = work("completed", twoDaysAgo);
  store.handle.prepare("INSERT INTO task_scope (task_id, goal, proposed_at, digest, candidate) VALUES (?, 'g', ?, 'd', 'abc')").run(candidate.id, NOW.toISOString());
  store.setRetentionPeriod("evidence", 1, "alex", NOW);

  const swept = (await sweepRetention(store, root, NOW));
  expect(swept.counts.find(one => one.kind === "evidence")!.count).toBe(1);
  expect(readVerifiedArtifact(root, store.artifactsFor(completed.run)[0]!)).toEqual({ ok: false, problem: "the file was removed by the retention setting" });
  for (const kept of [ready, queued, failed, held, live, candidate]) expect(readVerifiedArtifact(root, store.artifactsFor(kept.run)[0]!).ok).toBe(true);
});

test("the command line shows periods, previews without deleting, and sets them for an instance operator", async () => {
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex");
  const done = work("completed", new Date(Date.now() - 400 * DAY));
  store.close();
  let lines: string[] = [];
  const run = async (argv: string[]) => { lines = []; const code = await runOperate("retention", argv, line => { lines.push(line); }, { databaseFile: file }); return { code, out: lines.join("\n") }; };
  try {
    expect(JSON.parse((await run(["show", "--json"])).out)).toMatchObject({ ok: true, periods: { evidence: 28, checkouts: null, chat: null, notifications: null }, defaulted: ["evidence", "checkouts", "chat", "notifications"] });
    expect((await run(["show"])).out).toMatch(/evidence\s+28 days \(default\)/);
    expect((await run(["preview"])).out).toContain("1 run's evidence older than 28 days");
    expect((await run(["set", "evidence", "90d", "--json"])).code).toBe(3);
    expect((await run(["set", "evidence", "0d", "--as", "alex", "--token", alex.token])).code).toBe(2);
    expect((await run(["set", "evidence", "1d", "--as", "alex", "--token", alex.token])).out).toContain("Run evidence and logs: kept for 1 day.");
    expect((await run(["show"])).out).toMatch(/evidence\s+1 day\s/);
    expect((await run(["set", "evidence", "90d", "--as", "alex", "--token", alex.token])).out).toContain("Run evidence and logs: kept for 90 days.");
    expect((await run(["show"])).out).toMatch(/evidence\s+90 days \(custom\)/);
    expect(JSON.parse((await run(["show", "--json"])).out).defaulted).toEqual(["checkouts", "chat", "notifications"]);
    const preview = await run(["preview", "--json"]);
    expect(JSON.parse(preview.out).counts.find((one: { kind: string }) => one.kind === "evidence")).toMatchObject({ count: 1, days: 90 });
    expect((await run(["preview"])).out).toContain("1 run's evidence older than 90 days");
    expect(existsSync(join(root, String(done.run), "check.log"))).toBe(true);
  } finally {
    store = openStore(file);
  }
  expect(store.actionLedger({ repos: null }).filter(one => one.action === "retention sweep")).toEqual([]);
});

test("Settings → Retention is an instance operator's; saving takes the password and the ledger keeps each change", async () => {
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex");
  const sam = addApprover(store, "sam", NOW, { name: "alex", token: alex.token });
  if (!sam.ok) throw new Error("sam");
  expect(store.setAccountProjects("sam", [REPO], "alex", NOW)).toEqual({ ok: true });
  const server = createDecisionServer({ store, evidenceRoot: root, repo: REPO });
  const base = await listenLocal(server);
  try {
    const signIn = async (name: string, token: string) => (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name, token }), redirect: "manual" }))
      .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const cookie = await signIn("alex", alex.token);
    const page = await (await fetch(`${base}/settings/retention`, { headers: { cookie } })).text();
    expect(page).toContain('<h2 class="k-same">Retention</h2>');
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)![1]!;
    const post = (fields: Record<string, string>) => fetch(`${base}/settings/retention`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, ...fields }), redirect: "manual" });
    const choices = { evidence: "1", checkouts: "365", chat: "forever", notifications: "30" };
    expect((await post({ ...choices, password: "wrong" })).headers.get("location")).toContain("problem=");
    expect(store.retentionPeriods()).toEqual({ evidence: 28, checkouts: null, chat: null, notifications: null });
    // Only the periods the page offers for each kind save.
    for (const bad of ["2", "365"]) expect((await post({ ...choices, evidence: bad, password: alex.token })).headers.get("location")).toContain("problem=");
    expect((await post({ ...choices, chat: "1", password: alex.token })).headers.get("location")).toContain("problem=");
    expect(store.retentionChosen()).toEqual({});
    expect((await post({ ...choices, password: alex.token })).headers.get("location")).toContain("said=");
    expect(store.retentionPeriods()).toEqual({ evidence: 1, checkouts: 365, chat: null, notifications: 30 });
    expect(store.actionLedger({ repos: null }).filter(one => one.action.startsWith("retention changed")).map(one => one.detail).sort())
      .toEqual(["28 days → 1 day", "forever → 1 year", "forever → 30 days"]);
    const samCookie = await signIn("sam", sam.token);
    expect((await fetch(`${base}/settings/retention`, { headers: { cookie: samCookie }, redirect: "manual" })).status).toBe(403);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a completed task's evidence stays while any revision below it is unfinished (Ready included), at any depth", async () => {
  const parent = work("completed");
  const child = work("completed");
  const grandchild = work("ready");
  store.handle.prepare("UPDATE task_ref SET revision_of = ? WHERE id = ?").run(parent.id, child.ref);
  store.handle.prepare("UPDATE task_ref SET revision_of = ? WHERE id = ?").run(child.id, grandchild.ref);
  const lone = work("completed");
  store.setRetentionPeriod("evidence", 30, "alex", NOW);
  // The Ready grandchild's review still reads its ancestors' evidence: neither ancestor's goes, nor its own.
  expect((await retentionPlan(store, root, NOW)).items.evidence.map(one => one.run)).toEqual([lone.run]);
  // Once it's completed too, the whole family's can go.
  store.recordAction({ at: NOW.toISOString(), actor: "operator:alex", repo: REPO, taskId: grandchild.id, runId: grandchild.run, action: COMPLETION_ACTION, outcome: "b".repeat(64), source: "work" });
  expect((await retentionPlan(store, root, NOW)).items.evidence.map(one => one.run).sort((a, b) => a - b)).toEqual([parent.run, child.run, grandchild.run, lone.run].sort((a, b) => a - b));
});


test("a retention sweep reclaims a file over 25% free without changing kept history or summaries", async () => {
  const kept = work("ready");
  store.handle.prepare("INSERT INTO run_process(run, pid, host, process_group, observed_at, exited_at) VALUES(?, 1234, 'fixture', 1, ?, ?)").run(kept.run, OLD.toISOString(), OLD.toISOString());
  store.compactRunProcesses(NOW);
  store.handle.exec("CREATE TABLE reclaim_fixture(id INTEGER PRIMARY KEY, payload BLOB); INSERT INTO reclaim_fixture VALUES(1, zeroblob(8000000)); PRAGMA wal_checkpoint(TRUNCATE)");
  const bytes = statSync(file).size;
  store.handle.exec("DELETE FROM reclaim_fixture");
  const summaries = store.handle.prepare("SELECT * FROM run_process_summary").all();
  expect(summaries).toHaveLength(1);
  const sweep = (await dailyRetention(store, root, NOW))!;
  expect(sweep.ledgerId).toBeGreaterThan(0);
  expect(statSync(file).size).toBeLessThan(bytes / 2);
  expect(store.handle.prepare("PRAGMA freelist_count").get()?.["freelist_count"]).toBe(0);
  expect(store.getRun(kept.run)).not.toBeNull();
  expect(store.handle.prepare("SELECT * FROM run_process_summary").all()).toEqual(summaries);
  expect(store.ledgerChain({ full: true }).ok).toBe(true);
});

test("on the service's housekeeping thread the daily sweep leaves the file as it is: no VACUUM holding the write lock", async () => {
  store.handle.exec("CREATE TABLE reclaim_fixture(id INTEGER PRIMARY KEY, payload BLOB); INSERT INTO reclaim_fixture VALUES(1, zeroblob(8000000)); PRAGMA wal_checkpoint(TRUNCATE)");
  store.handle.exec("DELETE FROM reclaim_fixture");
  const free = Number(store.handle.prepare("PRAGMA freelist_count").get()?.["freelist_count"]);
  expect(free).toBeGreaterThan(0);
  const sweep = (await dailyRetention(store, root, NOW, { reclaim: false }))!;
  expect(sweep.ledgerId).toBeGreaterThan(0);
  expect(Number(store.handle.prepare("PRAGMA freelist_count").get()?.["freelist_count"])).toBe(free);
});
