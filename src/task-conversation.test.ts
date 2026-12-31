/**
 * A task as one conversation, read the way its clients read it: a paired phone (task.conversation.read) and a browser
 * session (GET /t/<task>/conversation), over real rows and real live files.
 */
import { fstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { draftedFor } from "./actor.js";
import { answerAgentQuestion, attemptKeyOf, ingestStatus } from "./agent-board.js";
import { acquire } from "./claim.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "./companion/store.js";
import type { CompanionReadHandlers, PairedDevicePrincipal } from "./companion/daemon.js";
import { taskConversationSchema, type ConversationItem, type TaskConversation } from "./contracts/engine-api.js";
import { storeEvidence } from "./evidence.js";
import { LEAD_ANSWER_ACTION, LEAD_DIRECTION_ACTION, LEAD_PASSED_ON_ACTION } from "./lead-try-again.js";
import { LIVE_FILE_CAP, liveDir, liveLogPath, openLiveLog } from "./live.js";
import { register } from "./runner.js";
import { addApprover, propose } from "./scope.js";
import { createDecisionServer, phoneReadsOf } from "./serve.js";
import { captureRunLiveDetail, markTypedByPerson, openStore, verifiedAuthor, type Store } from "./store.js";
import { liveLineText, parseLiveRecord } from "./live-records.js";
import { CONVERSATION_SQL, conversationReader, PAGE, taskConversationOf, type ConversationAsk } from "./task-conversation.js";

/** What reading the live files cost: bytes taken from disk, and records run through the redacting reader. */
/** `during`: runs before each window of a file is read, as a build that writes while a page is made. */
const cost = vi.hoisted(() => ({ bytes: 0, records: 0, opened: [] as number[], during: null as null | (() => void) }));
vi.mock("./live-records.js", async original => {
  const real = await original<typeof import("./live-records.js")>();
  return { ...real, parseLiveRecord: (...given: Parameters<typeof real.parseLiveRecord>) => { cost.records += 1; return real.parseLiveRecord(...given); } };
});
vi.mock("./live-open.js", async original => {
  const real = await original<typeof import("./live-open.js")>();
  const counted = (from: number, to: number) => { cost.bytes += Math.max(0, Math.min(to - from, real.READ_WINDOW)); };
  return { ...real,
    openLiveTrusted: (...given: Parameters<typeof real.openLiveTrusted>) => { const got = real.openLiveTrusted(...given); if (typeof got !== "string") cost.opened.push(got.fd); return got; },
    bytesBefore: (...given: Parameters<typeof real.bytesBefore>) => { cost.bytes += Math.min(given[1], given[2]); return real.bytesBefore(...given); },
    readLiveLines: (...given: Parameters<typeof real.readLiveLines>) => { cost.during?.(); counted(given[2], given[1]); return real.readLiveLines(...given); },
    nextLineStart: (...given: Parameters<typeof real.nextLineStart>) => { counted(given[2], given[1]); return real.nextLineStart(...given); },
    readLinesBack: (...given: Parameters<typeof real.readLinesBack>) => { counted(0, given[1]); return real.readLinesBack(...given); } };
});

const T0 = Date.parse("2026-12-20T10:00:00.000Z");
let dir: string, evidenceRoot: string, repoA: string, repoB: string, store: Store, server: Server, reads: CompanionReadHandlers;
let ana: PairedDevicePrincipal, bea: PairedDevicePrincipal, clockAt: number, token: string;
const at = (second: number) => new Date(T0 + second * 1_000);

function phone(account: string, n: number): PairedDevicePrincipal {
  const identity = store.workspaceIdentity(), deviceId = `dev_${account}`;
  savePendingDevice(store.handle, { deviceId, accountName: account, deviceName: `${account}'s phone`, phoneStaticPub: Buffer.alloc(32, n), deviceRelayPub: Buffer.alloc(32, n + 1),
    devicePsk: Buffer.alloc(32, n + 2), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf(account)!.generation, createdAt: at(0).toISOString() });
  expect(activatePendingDevice(store, deviceId, at(0))).toBe("activated");
  return { kind: "paired-device", deviceId, accountName: account, workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
}

beforeEach(() => {
  clockAt = T0 + 3_600_000;
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-convo-")));
  evidenceRoot = join(dir, "evidence");
  repoA = join(dir, "shop"); repoB = join(dir, "other");
  for (const one of [evidenceRoot, liveDir(evidenceRoot), repoA, repoB]) mkdirSync(one, { mode: 0o700 });
  store = openStore(join(dir, "state.db"));
  const first = addApprover(store, "ana", at(0));
  if (!first.ok) throw new Error("ana");
  token = first.token;
  if (!addApprover(store, "bea", at(0), { name: "ana", token: first.token }).ok) throw new Error("bea");
  loadOrCreateCompanionHostKeys(store.handle, at(0));
  register(store, { name: "desk", host: "desk", capacity: 6, repos: [repoA, repoB], now: at(0), newToken: () => "tok" });
  server = createDecisionServer({ store, connectionHome: dir, evidenceRoot, repos: [repoA, repoB], localRunner: "desk", clock: () => new Date(clockAt),
    connectionProbe: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, notFound: true }) });
  reads = phoneReadsOf(server)!;
  ana = phone("ana", 1); bea = phone("bea", 11);
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function file(id: string, second: number, repo = repoA): number {
  store.createTask({ id, title: `Task ${id}` }, at(second));
  const ref = store.refFor("built-in", id, "ours").id;
  store.placeTask(ref, repo);
  return ref;
}
function start(ref: number, second: number, provider = "claude"): number {
  const took = acquire(store, ref, "desk", { now: at(second), token: "tok", ttlMs: 36_000_000 });
  if (!took.ok) throw new Error(took.reason);
  const run = store.startRun({ taskRef: ref, leaseId: took.claim.leaseId, runner: "desk", role: "builder", branch: `b-${ref}`, worktree: repoA, now: at(second),
    route: { routeDigest: "legacy", phase: "build", provider, model: "sonnet", chosen: "legacy" } });
  store.handle.prepare("UPDATE run SET provider_started_at = ? WHERE id = ?").run(at(second).toISOString(), run);
  store.handle.prepare("INSERT INTO agent_now (task_ref, run, attempt_key, state, state_at, transcript_at) VALUES (?, ?, ?, 'busy', ?, ?)").run(ref, run, attemptKeyOf(store, run)!, at(second).toISOString(), at(second).toISOString());
  return run;
}
/** Live records exactly as the recorder writes them, in the file it opened (its first record brought to the test's clock).
 * Again for the same run: written over the same file. */
function live(run: number, records: object[], commands = false): void {
  openLiveLog(evidenceRoot, run, { base: repoA, commands })?.close();
  const path = liveLogPath(evidenceRoot, run), opened = JSON.parse(readFileSync(path, "utf8").split("\n")[0]!) as object;
  writeFileSync(path, [{ ...opened, at: at(0).toISOString() }, ...records].map(one => `${JSON.stringify(one)}\n`).join(""));
}
const say = (second: number, ...t: string[]) => ({ k: "say", at: at(second).toISOString(), t });
const step = (second: number, id: string, kind: string, target: string) => ({ k: "step", at: at(second).toISOString(), id, kind, target });
const done = (second: number, id: string, ok = true) => ({ k: "done", at: at(second).toISOString(), id, ok });
const read = async (who: PairedDevicePrincipal, task: string, before?: string) =>
  await reads.taskConversation!(who, { task, ...(before === undefined ? {} : { before }) }) as { page: TaskConversation; valid: () => boolean };
/** Every page, oldest item first, each checked against the contract and the size a page may take. */
async function whole(who: PairedDevicePrincipal, task: string): Promise<{ items: ConversationItem[]; pages: number; largest: number }> {
  const newestFirst: ConversationItem[][] = [];
  let before: string | undefined, pages = 0, largest = 0;
  do {
    const { page } = await read(who, task, before);
    expect(taskConversationSchema.strict().parse(page)).toEqual(page);
    const bytes = Buffer.byteLength(JSON.stringify(page));
    expect(bytes).toBeLessThan(60 * 1024);
    largest = Math.max(largest, bytes);
    newestFirst.push(page.items);
    before = page.older ?? undefined;
    if (++pages > 400) throw new Error("the pages never end");
  } while (before !== undefined);
  return { items: newestFirst.reverse().flat(), pages, largest };
}

/** A build with two notes and an answered question, sent back as a revision that is working now. */
function story() {
  const ref = file("fix-total", 0);
  store.handle.prepare("UPDATE task_ref SET filed_by = 'ana', filed_by_kind = 'person' WHERE id = ?").run(ref);
  const run = start(ref, 10);
  live(run, [say(11, "Reading the cart code."), step(12, "s1", "read", "src/cart.ts"), done(13, "s1"), step(14, "s2", "edit", "src/cart.ts"), done(15, "s2", false), say(60, "The total rounds once now.")]);
  const typed = store.fileSteerNoteForRun("fix-total", verifiedAuthor("ana"), "Keep the old name.", at(20), { run, key: null });
  if (!typed.ok) throw new Error(typed.reason);
  markTypedByPerson(store, { steer: typed.id }, "ana", "Keep the old name.", at(20));
  ingestStatus(store, run, attemptKeyOf(store, run)!, { nextOffset: 1, lines: [{ status: "needs-decision", key: "size", question: "60 or 64?" }] }, at(30));
  const question = Number(store.handle.prepare("SELECT id FROM agent_question WHERE run = ?").get(run)!["id"]);
  expect(answerAgentQuestion(store, { question, answer: "Use 60.", author: "bea", at: at(40), file: (task, note) => store.fileSteerNoteForRun(task, verifiedAuthor("bea"), note, at(40), { run, key: null }) as { ok: true; id: number } }).ok).toBe(true);
  store.finishRun(run, { outcome: "built", committed: true, now: at(70) });
  store.recordOutcomeFacts(run, { handoff: "The total rounds once now." });
  storeEvidence(store, evidenceRoot, run, "diff-stat", "diff-stat.json", Buffer.from(JSON.stringify({ base: "1".repeat(40), head: "2".repeat(40), filesTruncated: false, fileCount: 1, additions: 3, deletions: 1, binaryCount: 0,
    files: [{ path: "src/cart.ts", additions: 3, deletions: 1 }] })), "git diff --numstat", at(70), { captureStatus: "ok" });
  const diff = storeEvidence(store, evidenceRoot, run, "terminal-diff", "diff.patch", Buffer.from("diff --git a/src/cart.ts b/src/cart.ts\n--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -1 +1 @@\n-a\n+b\n"), "git diff (exit 0)", at(70), { captureStatus: "ok" });
  const comment = store.addDiffComment({ artifactId: diff, runId: run, path: null, line: null, note: "Make it 48.", author: "ana" }, at(80));
  const next = file("fix-total-v2", 90);
  store.markRevision(next, "fix-total", storeEvidence(store, evidenceRoot, run, "revision-brief", "brief.md", Buffer.from("Make it 48."), "sent back", at(90), { captureStatus: "ok" }));
  store.handle.prepare("UPDATE diff_comment SET consumed_by = 'fix-total-v2' WHERE id = ?").run(comment);
  const second = start(next, 100, "codex");
  live(second, [step(101, "s1", "command", "")]);
  return { run, second, question };
}

describe("a task's conversation", () => {
  test("holds the request, a revision, two notes, an answered question and the steps, once each and in order", async () => {
    const { run, second } = story();
    const { items } = await whole(ana, "fix-total-v2");
    expect(items.map(one => `${one.kind}${"run" in one ? `:${one.run === run ? 1 : 2}` : ""}`)).toEqual([
      "request", "started:1", "agent:1", "step:1", "step:1", "message", "question:1", "agent:1", "files:1", "ended:1", "revision", "started:2", "step:2"]);
    expect(new Set(items.map(one => one.key)).size).toBe(items.length);
    expect(items.map(one => one.at)).toEqual([...items.map(one => one.at)].sort());
    expect(items[0]).toMatchObject({ text: "Task fix-total", by: "ana", mine: true });
    expect(items[3]).toMatchObject({ tool: "read", target: "src/cart.ts", endedAt: at(13).toISOString(), ok: true });
    expect(items[4]).toMatchObject({ tool: "edit", ok: false });
    expect(items[5]).toMatchObject({ text: "Keep the old name.", mine: true, from: "person", receipt: "sent" });
    expect(items[6]).toMatchObject({ ask: "reply", text: "60 or 64?", state: "answered" });
    expect(items[8]).toMatchObject({ count: 1, additions: 3, deletions: 1, files: [{ path: "src/cart.ts" }] });
    expect(items[10]).toMatchObject({ task: "fix-total-v2", notes: [{ text: "Make it 48.", mine: true, from: "sent" }], more: 0 });
    expect(items[12]).toMatchObject({ run: second, endedAt: null, live: "s1" });
    const { page } = await read(ana, "fix-total");
    expect(page).toMatchObject({ root: "fix-total", agent: { provider: "codex" }, live: { run: second } });
    // The live window goes on from where the page ended: nothing twice, nothing skipped.
    const more = JSON.stringify(say(110, "Now 48.")) + "\n";
    writeFileSync(liveLogPath(evidenceRoot, second), more, { flag: "a" });
    const window = await reads.runWindowRead(ana, { run: second, cursor: page.live!.cursor! }) as { window: { records: { k: string }[] } };
    expect(window.window.records).toMatchObject([{ k: "say", t: ["Now 48."] }]);
  });

  test("each person's phone reads their own notes and answers; words are a person's only when Toolroll saw them typed", async () => {
    const { run } = story();
    const hers = (await whole(bea, "fix-total")).items;
    expect(hers.filter(one => one.kind === "message")).toMatchObject([{ text: "Use 60.", by: "bea", mine: true, from: "sent", replyTo: hers.find(one => one.kind === "question")!.key }]);
    expect(JSON.stringify(hers)).not.toContain("Keep the old name.");
    expect(hers.find(one => one.kind === "revision")).toMatchObject({ notes: [], more: 0 });
    expect(hers[0]).toMatchObject({ kind: "request", mine: false });
    store.handle.prepare("UPDATE diff_comment SET author = ? WHERE run = ?").run(draftedFor("ana", "lead", false), run);
    store.handle.prepare("UPDATE task_ref SET revision_origin = 'automatic-review' WHERE external_id = 'fix-total-v2'").run();
    const revision = async (viewer: PairedDevicePrincipal) => (await whole(viewer, "fix-total")).items.find(one => one.kind === "revision");
    expect(await revision(ana)).toMatchObject({ notes: [{ text: "Make it 48.", by: "ana", mine: true, from: "lead" }] });
    expect(await revision(bea)).toMatchObject({ notes: [], more: 0 });
  });

  test("pages of a long run join up exactly: every record once, in the file's order", async () => {
    const ref = file("long", 0), run = start(ref, 1);
    const lines = 6_000;
    // Many share an instant, and one line in fifty says a time before its neighbours'.
    live(run, Array.from({ length: lines }, (_, i) => say(i % 50 === 0 ? 1 : 2 + Math.floor(i / 9), `line ${i} ${"x".repeat(200)}`)));
    store.finishRun(run, { outcome: "failed", reason: "check-failed", now: at(5_000) });
    const { items, pages } = await whole(ana, "long");
    const said = items.flatMap(one => one.kind === "agent" ? [Number(one.text.split(" ")[1])] : []);
    expect(said).toEqual(Array.from({ length: lines }, (_, i) => i));
    expect(pages).toBeGreaterThan(140);
    expect(items.at(-1)).toMatchObject({ kind: "ended", outcome: "failed", text: expect.stringMatching(/\S/) });
  });

  test("a step that ends windows later still shows how it ended", async () => {
    const ref = file("slow", 0), run = start(ref, 1);
    live(run, [step(2, "s1", "command", ""), ...Array.from({ length: 900 }, (_, i) => say(3 + i, `${i} ${"x".repeat(200)}`)), done(2_000, "s1", false)]);
    store.finishRun(run, { outcome: "built", committed: true, now: at(2_100) });
    expect((await whole(ana, "slow")).items.find(one => one.kind === "step")).toMatchObject({ endedAt: at(2_000).toISOString(), ok: false });
  });

  test("a key in the log stays hidden on every page, wherever the page begins", async () => {
    const ref = file("keys", 0), run = start(ref, 1), fence = "-".repeat(5);
    live(run, [say(2, `${fence}BEGIN PRIVATE KEY${fence}`), ...Array.from({ length: 700 }, (_, i) => say(3, `hidden${i} ${"a".repeat(180)}`)), say(4, `${fence}END PRIVATE KEY${fence}`), ...Array.from({ length: 80 }, (_, i) => say(5, `after ${i}`))]);
    store.finishRun(run, { outcome: "built", committed: true, now: at(10) });
    const text = JSON.stringify((await whole(ana, "keys")).items);
    expect(text).not.toMatch(/hidden\d/);
    expect(text).toContain("after 79");
  });

  test("access is asked for again between pages, after the read, and until the page is sent", async () => {
    story();
    const newest = await read(bea, "fix-total");
    expect(newest.valid()).toBe(true);
    const ref = file("private", 0, repoB), run = start(ref, 1);
    live(run, Array.from({ length: 100 }, (_, i) => say(2 + i, `line ${i}`)));
    const page = await read(bea, "private");
    expect(page.page.older).not.toBeNull();
    // The cursor is one task's: another's is refused, and so is one that was changed.
    await expect(read(bea, "fix-total", page.page.older!)).rejects.toMatchObject({ code: "invalid_cursor" });
    await expect(read(bea, "private", `${page.page.older!}x`)).rejects.toMatchObject({ code: "invalid_cursor" });
    const during = read(bea, "private", page.page.older!);
    expect(store.setAccountProjects("bea", [repoA], "ana", at(0))).toEqual({ ok: true });
    await expect(during).rejects.toMatchObject({ code: "not_found" });
    expect(page.valid()).toBe(false);
    await expect(read(bea, "private", page.page.older!)).rejects.toMatchObject({ code: "standing_revoked" });
    expect((await read(ana, "private")).page.items).toHaveLength(40);
  });

  test("commands show only while the run's Show commands holds, and a page that has them stops being valid with it", async () => {
    const ref = file("cmd", 0), run = start(ref, 1);
    live(run, [step(2, "s1", "command", "npm test")], true);
    const hidden = await read(ana, "cmd");
    expect(JSON.stringify(hidden.page.items)).not.toContain("npm test");
    expect(hidden.valid()).toBe(true);
    captureRunLiveDetail(store, run, true, at(1));
    const shown = await read(ana, "cmd");
    expect(shown.page.items.find(one => one.kind === "step")).toMatchObject({ target: "npm test" });
    expect(shown.valid()).toBe(true);
    // The capture's own record says whose choice it was; another, private one means the permission no longer holds.
    store.recordAction({ at: at(3).toISOString(), actor: "nobody", repo: null, taskId: null, runId: run, action: "live command capture", outcome: "private", source: "policy" });
    expect(shown.valid()).toBe(false);
  });

  test("a file put in the old one's place ends the older pages instead of mixing the two", async () => {
    const ref = file("swap", 0), run = start(ref, 1), lines = (word: string) => Array.from({ length: 100 }, (_, i) => say(2, `${word} ${i}`));
    live(run, lines("first"));
    const { page } = await read(ana, "swap");
    const path = liveLogPath(evidenceRoot, run), body = readFileSync(path, "utf8").replaceAll("first", "other");
    renameSync(path, `${path}.kept`);
    writeFileSync(path, body, { mode: 0o600 });
    await expect(read(ana, "swap", page.older!)).rejects.toMatchObject({ code: "invalid_cursor" });
    const { items } = await whole(ana, "swap");
    expect(items.filter(one => one.kind === "agent")).toHaveLength(100);
    expect(JSON.stringify(items)).not.toContain("first");
  });

  test("many notes at one instant page without losing or repeating one", async () => {
    const ref = file("notes", 0);
    const insert = store.handle.prepare("INSERT INTO task_steer (task_ref, author, note, created_at, authorship_state) VALUES (?, 'ana', ?, ?, 'verified')");
    for (let i = 0; i < 130; i++) insert.run(ref, `note ${i}`, at(5).toISOString());
    const { items } = await whole(ana, "notes");
    expect(items.flatMap(one => one.kind === "message" ? [one.text] : [])).toEqual(Array.from({ length: 130 }, (_, i) => `note ${i}`));
  });

  test("a busy project's other notes and questions don't slow a page, and its reads don't grow with them", async () => {
    story();
    const other = file("busy", 0), run = start(other, 1);
    store.transact(() => {
      const note = store.handle.prepare("INSERT INTO task_steer (task_ref, author, note, created_at, authorship_state) VALUES (?, 'ana', ?, ?, 'verified')");
      for (let i = 0; i < 20_000; i++) note.run(other, `other ${i} ${"x".repeat(200)}`, at(i).toISOString());
      const ask = store.handle.prepare("INSERT INTO decision (run, urgency, recap, question, options, recommendation, created_at, state, choice, answered_at, answered_by, answered_via) VALUES (?, 'blocking', 'r', ?, '[]', 'a', ?, 'answered', 'a', ?, 'ana', 'web')");
      for (let i = 0; i < 5_000; i++) ask.run(run, `ask ${i}?`, at(i).toISOString(), at(i).toISOString());
    });
    await read(ana, "fix-total");
    let best = Infinity;
    for (let i = 0; i < 3; i++) { const began = performance.now(); await read(ana, "fix-total"); best = Math.min(best, performance.now() - began); }
    process.stderr.write(`20,000 other notes and 5,000 other questions: ${best.toFixed(0)} ms a page\n`);
    expect(best).toBeLessThan(300);
  });

  test("a browser session reads the same conversation with everyone's notes; a token reads none of it", async () => {
    story();
    const base = await new Promise<string>(resolve => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    const signIn = await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ name: "ana", token }) });
    const cookie = signIn.headers.getSetCookie().map(one => one.split(";")[0]).join("; ");
    const get = (query: string, headers: Record<string, string>) => fetch(`${base}/t/fix-total/conversation${query}`, { headers, redirect: "manual" });
    const response = await get("", { cookie });
    expect(response.status).toBe(200);
    const page = taskConversationSchema.strict().parse(await response.json());
    expect(page.items.flatMap(one => one.kind === "message" ? [[one.by, one.from, one.mine]] : [])).toEqual([["ana", "person", true], ["bea", "sent", false]]);
    expect((await get("?before=nothing", { cookie })).status).toBe(400);
    expect((await get("?file=main", { cookie })).status).toBe(400);
    expect([401, 403]).toContain((await get("", { authorization: `Bearer ana:${token}` })).status);
  });

  test("a task's row names its agent by id: the live run's, else the newest build's, and nobody before there is one", async () => {
    story();
    file("later", 200);
    const { rows } = await reads.workRows(ana, {}) as { rows: { id: string; provider?: string }[] };
    expect(Object.fromEntries(rows.map(row => [row.id, row.provider]))).toEqual({ "fix-total": "codex", later: undefined });
  });

  test("steps that are gone, or on another computer, say so", async () => {
    const ref = file("old", 0), run = start(ref, 1);
    store.finishRun(run, { outcome: "built", committed: true, now: at(10) });
    expect((await whole(ana, "old")).items.find(one => one.kind === "gone")).toMatchObject({ run, reason: "expired" });
    store.handle.prepare("UPDATE run SET runner = 'laptop' WHERE id = ?").run(run);
    expect((await whole(ana, "old")).items.find(one => one.kind === "gone")).toMatchObject({ reason: "elsewhere", computer: "laptop" });
  });

  test("the largest log a run can keep reads in pages that fit a phone's frame", async () => {
    const ref = file("huge", 0), run = start(ref, 1);
    const line = (i: number) => say(2 + i, `${i} ${"word ".repeat(300)}`);
    const count = Math.floor((LIVE_FILE_CAP - 2_000) / (Buffer.byteLength(JSON.stringify(line(9_999))) + 1));
    live(run, Array.from({ length: count }, (_, i) => line(i)));
    store.finishRun(run, { outcome: "built", committed: true, now: at(count + 10) });
    const page = await read(ana, "huge").then(one => one.page);
    const all = await whole(ana, "huge");
    const largest = all.largest;
    process.stderr.write(`largest log: ${count} records, first page ${Buffer.byteLength(JSON.stringify(page))} bytes, ${all.pages} pages, largest ${largest} bytes\n`);
    expect(all.items.filter(one => one.kind === "agent")).toHaveLength(count);
    expect(largest).toBeLessThan(PAGE.bytes + 2_048);
  });

  test("opening a task reads the end of its log: the same work for a long one as for the longest", async () => {
    const opening = async (task: string) => {
      Object.assign(cost, { bytes: 0, records: 0 });
      const { page } = await read(ana, task);
      const spent = { ...cost };
      // An older page walks the whole file. Knowing all of it, the newest page is the same, to the last place in it.
      const before = (await read(ana, task, page.older!)).page;
      expect((await read(ana, task)).page.items).toEqual(page.items);
      const records = [...before.items, ...page.items].flatMap(one => one.key.startsWith("r:") ? [one.key] : []);
      expect(new Set(records).size).toBe(records.length);
      return spent;
    };
    const costs: Record<string, { bytes: number; records: number }> = {};
    for (const [name, megabytes] of [["one", 1], ["four", 4]] as const) {
      const words = start(file(`words-${name}`, 0), 1), steps = start(file(`steps-${name}`, 0), 1);
      const size = megabytes * 1_000_000;
      live(words, Array.from({ length: Math.floor(size / 1_570) }, (_, i) => say(2 + i, `${i} ${"word ".repeat(300)}`)));
      // A step and its end every 190 bytes, and a sentence after each ten.
      live(steps, Array.from({ length: Math.floor(size / 2_320) }, (_, i) => [...Array.from({ length: 10 }, (_, n) => [step(2 + i, `s${i * 10 + n + 1}`, "read", `src/part-${n}.ts`), done(2 + i, `s${i * 10 + n + 1}`)]).flat(),
        say(2 + i, `Checked group ${i}. ${"word ".repeat(80)}`)]).flat());
      costs[`words ${name}`] = await opening(`words-${name}`);
      costs[`steps ${name}`] = await opening(`steps-${name}`);
    }
    process.stderr.write(`opening costs: ${JSON.stringify(costs)}\n`);
    for (const kind of ["words", "steps"]) {
      const one = costs[`${kind} one`]!, four = costs[`${kind} four`]!;
      expect(four.records).toBeLessThan(one.records * 1.1);
      expect(four.bytes).toBeLessThan(one.bytes * 1.1);
      expect(four.records).toBeLessThan(1_700);
      expect(four.bytes).toBeLessThan(700 * 1024);
    }
  });

  /** Whether a descriptor this test saw opened still holds the run's log. */
  const heldOpen = (run: number) => {
    const { ino } = statSync(liveLogPath(evidenceRoot, run));
    return cost.opened.some(fd => { try { return fstatSync(fd).ino === ino; } catch { return false; } });
  };
  const counted = async <T,>(work: () => Promise<T>) => {
    Object.assign(cost, { bytes: 0, records: 0, opened: [] });
    // How often other work got its turn meanwhile.
    let turns = 0, over = false;
    const other = () => { turns += 1; if (!over) setImmediate(other); };
    setImmediate(other);
    try { return { value: await work(), bytes: cost.bytes, records: cost.records, turns }; } finally { over = true; }
  };

  test("a long log of steps without a word costs a first page no more than its limit, and the next page shows them all by name", async () => {
    // Uncertain whether it starts inside a key, a read would hide each step's name. Only text settles that.
    const run = start(file("quiet", 0), 1), count = 18_000;
    live(run, Array.from({ length: count }, (_, i) => [step(2 + i, `s${i + 1}`, "read", `src/part-${i}.ts`), done(2 + i, `s${i + 1}`)]).flat());
    expect(statSync(liveLogPath(evidenceRoot, run)).size).toBeGreaterThan(2_500_000);
    const first = await counted(() => read(ana, "quiet"));
    expect(first.value.page).toMatchObject({ items: [], older: expect.any(String), live: { run, cursor: null } });
    expect(first.bytes).toBeLessThan((1024 + 64) * 1024 + 1);
    expect(first.records).toBe(0);
    expect(first.turns).toBeGreaterThan(14);
    expect(heldOpen(run)).toBe(false);
    const names = Array.from({ length: 40 }, (_, i) => `src/part-${count - 40 + i}.ts`);
    const named = (page: TaskConversation) => page.items.flatMap(one => one.kind === "step" && one.ok === true ? [one.target] : []);
    expect(named((await read(ana, "quiet", first.value.page.older!)).page)).toEqual(names);
    // Its place is known now, so the newest page has them, and what to follow.
    const again = await counted(() => read(ana, "quiet"));
    expect(named(again.value.page)).toEqual(names);
    expect(again.value.page.live?.cursor).toEqual(expect.any(String));
    expect(again.bytes).toBeLessThan(256 * 1024);
  });

  test("a finished log without words gives each step and the hand-in once, across every page", async () => {
    const run = start(file("handed", 0), 1), count = 4_500;
    live(run, Array.from({ length: count }, (_, i) => [step(2 + i, `s${i + 1}`, "read", `src/part-${i}-${"d".repeat(150)}.ts`), done(2 + i, `s${i + 1}`)]).flat());
    expect(statSync(liveLogPath(evidenceRoot, run)).size).toBeGreaterThan(1_300_000);
    store.finishRun(run, { outcome: "built", committed: true, now: at(count + 10) });
    store.recordOutcomeFacts(run, { handoff: "All parts are read." });
    const { items } = await whole(ana, "handed");
    expect(items.flatMap(one => one.kind === "step" ? [Number(/part-(\d+)-/.exec(one.target ?? "")?.[1])] : [])).toEqual(Array.from({ length: count }, (_, i) => i));
    expect(items.filter(one => one.kind === "agent" && one.text === "All parts are read.")).toHaveLength(1);
    expect(items.filter(one => one.kind === "ended")).toHaveLength(1);
  });

  test("a log whose end is nearly all command output never makes a first page read the whole of it", async () => {
    const run = start(file("output", 0), 1), count = 480;
    live(run, Array.from({ length: count }, (_, i) => [step(2 + i, `s${i + 1}`, "read", `src/part-${i}.ts`),
      { ...done(2 + i, `s${i + 1}`), out: Array.from({ length: 20 }, (_, n) => `${n} ${"o".repeat(370)}`) }]).flat());
    expect(statSync(liveLogPath(evidenceRoot, run)).size).toBeGreaterThan(3_000_000);
    const first = await counted(() => read(ana, "output"));
    expect(first.value.page.items.length).toBeGreaterThan(0);
    expect(first.value.page.older).toEqual(expect.any(String));
    expect(first.bytes).toBeLessThan(1_500 * 1024);
    expect(first.records).toBeLessThan(400);
    const { items } = await whole(ana, "output");
    expect(items.flatMap(one => one.kind === "step" ? [one.target] : [])).toEqual(Array.from({ length: count }, (_, i) => `src/part-${i}.ts`));
  });

  test("a log past the file limit is refused before any of it is read, and closed", async () => {
    const run = start(file("huge-file", 0), 1);
    live(run, []);
    const line = `${JSON.stringify(step(2, "s1", "read", "src/a.ts"))}\n`;
    writeFileSync(liveLogPath(evidenceRoot, run), line.repeat(Math.ceil((LIVE_FILE_CAP + 80 * 1024) / line.length)));
    const got = await counted(() => read(ana, "huge-file"));
    expect(got.value.page.items).toContainEqual(expect.objectContaining({ kind: "gone", run, reason: "unreadable" }));
    expect({ bytes: got.bytes, records: got.records, open: heldOpen(run) }).toEqual({ bytes: 0, records: 0, open: false });
  });

  test("a key that began before the part a first page reads stays hidden on it", async () => {
    const fence = "-".repeat(5), secret = (i: number) => say(3, `hidden${i} ${"a".repeat(180)}`), filler = Array.from({ length: 900 }, (_, i) => say(2, `before ${i} ${"b".repeat(180)}`));
    // It ends just before the page, and it is still open at the end.
    const closed = start(file("closed", 0), 1), open = start(file("open", 0), 1), block = [say(3, `${fence}BEGIN PRIVATE KEY${fence}`), ...Array.from({ length: 280 }, (_, i) => secret(i))];
    live(closed, [...filler, ...block, say(4, `${fence}END PRIVATE KEY${fence}`), ...Array.from({ length: 10 }, (_, i) => say(5, `after ${i}`))]);
    live(open, [...filler, ...block]);
    for (const task of ["closed", "open"]) {
      const { page } = await read(ana, task);
      expect(JSON.stringify(page)).not.toMatch(/hidden\d/);
    }
    expect(JSON.stringify((await read(ana, "closed")).page)).toContain("after 9");
  });

  test("a log whose clock once ran ahead loses no step between the page read from its end and the ones before it", async () => {
    const run = start(file("clock", 0), 1);
    live(run, Array.from({ length: 3_000 }, (_, i) => say(i === 5 ? 9_000 : 2 + i, `line ${i} ${"x".repeat(200)}`)));
    const said = (await whole(ana, "clock")).items.flatMap(one => one.kind === "agent" ? [Number(one.text.split(" ")[1])] : []);
    expect(said).toEqual(Array.from({ length: 3_000 }, (_, i) => i));
  });

  test("a cursor is its own reader's: another person's is refused, on the phone and between surfaces", async () => {
    const run = start(file("shared", 0), 1);
    live(run, Array.from({ length: 100 }, (_, i) => say(2 + i, `line ${i}`)));
    const older = (await read(ana, "shared")).page.older!;
    await expect(read(bea, "shared", older)).rejects.toMatchObject({ code: "invalid_cursor" });
    expect((await read(ana, "shared", older)).page.items).toHaveLength(40);
  });

  test("a Lead's note its person confirmed is on their phone as the Lead's; one they never saw, a program's and another person's are not", async () => {
    const run = start(file("noted", 0), 1);
    const note = (author: string, words: string, second: number) => expect(store.fileSteerNote("noted", verifiedAuthor(author), words, at(second))).toMatchObject({ ok: true });
    note(draftedFor("ana", "lead", true), "Make the header smaller.", 1);
    note(draftedFor("ana", "lead", false), "Applied without a card.", 2);
    note(draftedFor("ana", "program", false), "Uploaded by a script.", 3);
    note(draftedFor("bea", "lead", true), "For bea.", 4);
    note("ana", "My own.", 5);
    const author = draftedFor("ana", "lead", false);
    const record = (action: string, note: number, second: number) => store.recordAction({ taskId: "noted", runId: run, actor: author, at: at(second).toISOString(),
      action, outcome: "saved", source: "work", repo: repoA, detail: JSON.stringify({ note }) });
    const send = (text: string, second: number) => store.fileSteerNote("noted", verifiedAuthor(author), text, at(second));
    const direction = send("Run the narrow check.", 6), passed = send("Keep version 2.1!", 7);
    if (!direction.ok || !passed.ok) throw Error("fixture");
    record(LEAD_DIRECTION_ACTION, direction.id, 6);
    record(LEAD_PASSED_ON_ACTION, passed.id, 7);
    ingestStatus(store, run, attemptKeyOf(store, run)!, { nextOffset: 1, lines: [{ status: "needs-decision", key: "parser", question: "Which parser?" }] }, at(8));
    const question = Number(store.handle.prepare("SELECT id FROM agent_question WHERE run = ?").get(run)!["id"]);
    const reply = answerAgentQuestion(store, { question, author, answer: "The shared parser.", at: at(9), file: (_, text) => send(text, 9) });
    if (!reply.ok) throw Error(reply.reason);
    record(LEAD_ANSWER_ACTION, reply.note, 9);
    const sent = ["Run the narrow check.", "Keep version 2.1!", "The shared parser."].map(text => ({ text, by: "ana", mine: true, from: "lead" }));
    const messages = (items: ConversationItem[]) => items.filter(one => one.kind === "message");
    const confirmed = { text: "Make the header smaller.", by: "ana", mine: true, from: "lead" }, own = { text: "My own.", by: "ana", mine: true, from: "sent" };
    const mine = messages((await whole(ana, "noted")).items);
    expect(mine).toMatchObject([confirmed, own, ...sent]);
    expect(mine.at(-1)?.replyTo).toBe(`a:${question}`);
    expect(messages((await whole(bea, "noted")).items)).toMatchObject([{ text: "For bea.", by: "bea", mine: true, from: "lead" }]);
    // The Mac and the web read everyone's, each as whose words they are.
    const got = await taskConversationOf(conversationReader(Buffer.alloc(32, 7)), { store, evidenceRoot, family: store.taskFamilyOf("noted", null, true)!, now: new Date(clockAt), viewer: "ana", ownNotesOnly: false, before: null,
      localRunner: "desk", runVisible: () => true, commands: () => false });
    if (!got.ok) throw new Error(got.reason);
    expect(messages(got.page.items)).toMatchObject([confirmed, { text: "Applied without a card.", by: "ana", from: "lead" }, { text: "Uploaded by a script.", by: "ana", from: "agent" },
      { text: "For bea.", by: "bea", mine: false, from: "lead" }, own, ...sent]);
  });

  test("only words someone was seen typing are theirs: never the request, a planner's goal, or an answer from a command, a chat or a note", async () => {
    // Filed under ana's sign-in, which a form, a command, a token and a recipe all use.
    const ref = file("asked", 0);
    store.handle.prepare("UPDATE task_ref SET filed_by = 'ana', filed_by_kind = 'person' WHERE id = ?").run(ref);
    const planner = start(ref, 1);
    propose(store, { taskId: "asked", goal: "Count each line once.", touches: ["src/"], acceptance: [{ id: "c1", statement: "Counts", how: null, evidence: ["manual-review"] }], now: at(1) });
    expect((await read(ana, "asked")).page.items[0]).toMatchObject({ kind: "request", text: "Count each line once.", mine: true, from: "sent" });
    // Then a planner puts its own goal there. It isn't what ana asked.
    store.handle.prepare("UPDATE run SET role = 'planner' WHERE id = ?").run(planner);
    store.finishRun(planner, { outcome: "built", reason: "plan-drafted", now: at(6) } as never);
    expect((await read(ana, "asked")).page.items[0]).toMatchObject({ kind: "request", text: "Task asked", from: "sent" });

    const insert = store.handle.prepare(`INSERT INTO decision (run, urgency, recap, question, options, recommendation, created_at, state, choice, note, answered_at, answered_by, answered_via)
      VALUES (?, 'blocking', 'r', 'Which size?', '[{"id":"a","label":"60 points"}]', 'a', ?, 'answered', 'a', ?, ?, 'ana', ?)`);
    for (const [index, [via, note]] of ([["cli", null], ["web", null], ["telegram", null], ["phone", "with a note"], ["phone", null]] as const).entries()) insert.run(planner, at(10 + index).toISOString(), note, at(20 + index).toISOString(), via);
    expect((await read(ana, "asked")).page.items.flatMap(one => one.kind === "answer" ? [[one.text, one.note ?? null, one.mine, one.from]] : [])).toEqual([
      ["60 points", null, true, "sent"], ["60 points", null, true, "sent"], ["60 points", null, true, "sent"], ["60 points", "with a note", true, "sent"], ["60 points", null, true, "person"]]);
  });

  test("a key or a control character in any row's text, name or path is taken out for every reader", async () => {
    const secret = ["gh", "p_", "a1B2c3D4e5F6".repeat(3)].join(""), ref = file("leak", 0), run = start(ref, 1);
    // One hides its key behind characters nobody sees, which a screen that looked first would miss.
    const split = `${secret.slice(0, 10)}\u200b${secret.slice(10)}`;
    store.handle.prepare("UPDATE task SET title = ? WHERE id = 'leak'").run(`Use ${secret}`);
    ingestStatus(store, run, attemptKeyOf(store, run)!, { nextOffset: 1, lines: [{ status: "needs-decision", key: "size", question: "60 or 64?" }] }, at(2));
    store.handle.prepare("UPDATE agent_question SET question = ? WHERE run = ?").run(`Is it ${split}?`, run);
    store.handle.prepare(`INSERT INTO decision (run, urgency, recap, question, options, recommendation, created_at, state, choice, note, answered_at, answered_by, answered_via)
      VALUES (?, 'blocking', 'r', ?, ?, 'a', ?, 'answered', 'a', ?, ?, 'ana', 'web')`).run(run, `Keep ${secret}?`, JSON.stringify([{ id: "a", label: `Yes ${secret}` }]), at(3).toISOString(), `because ${secret}`, at(4).toISOString());
    store.handle.prepare("INSERT INTO task_steer (task_ref, author, note, created_at, authorship_state) VALUES (?, 'ana', ?, ?, 'verified')").run(ref, `Put ${secret} in\u001b[31m`, at(5).toISOString());
    store.finishRun(run, { outcome: "built", committed: true, now: at(10) });
    store.recordOutcomeFacts(run, { handoff: `Saved ${secret}` });
    storeEvidence(store, evidenceRoot, run, "diff-stat", "diff-stat.json", Buffer.from(JSON.stringify({ base: "1".repeat(40), head: "2".repeat(40), filesTruncated: false, fileCount: 1, additions: 1, deletions: 0, binaryCount: 0,
      files: [{ path: `src/${secret}.ts`, additions: 1, deletions: 0 }] })), "git diff --numstat", at(10), { captureStatus: "ok" });
    const diff = storeEvidence(store, evidenceRoot, run, "terminal-diff", "diff.patch", Buffer.from("diff --git a/a b/a\n"), "git diff (exit 0)", at(10), { captureStatus: "ok" });
    const comment = store.addDiffComment({ artifactId: diff, runId: run, path: `src/${secret}.ts`, line: 1, note: `Drop ${secret}`, author: "ana" }, at(11));
    const next = file("leak-v2", 12);
    store.markRevision(next, "leak", storeEvidence(store, evidenceRoot, run, "revision-brief", "brief.md", Buffer.from("Drop it."), "sent back", at(12), { captureStatus: "ok" }));
    store.handle.prepare("UPDATE diff_comment SET consumed_by = 'leak-v2' WHERE id = ?").run(comment);

    // The reader itself, asked by a caller that takes out nothing.
    const bare = await taskConversationOf(conversationReader(Buffer.alloc(32, 7)), { store, evidenceRoot, family: store.taskFamilyOf("leak", null, true)!, now: at(100), viewer: "ana", ownNotesOnly: false, before: null,
      localRunner: "desk", runVisible: () => true, commands: () => false });
    if (!bare.ok) throw new Error(bare.reason);
    for (const page of [bare.page, (await read(ana, "leak")).page]) {
      expect(page.items.map(one => one.kind)).toEqual(expect.arrayContaining(["request", "question", "answer", "message", "agent", "files", "revision"]));
      expect(JSON.stringify(page).replace(/\p{Cf}/gu, "")).not.toContain(secret.slice(4, 24));
      expect(JSON.stringify(page)).not.toMatch(/\\u001b|\u200b/);
    }
  });

  test("a log cut or written over in place ends the older pages, and what was counted in it", async () => {
    const run = start(file("over", 0), 1), lines = (word: string, count: number) => Array.from({ length: count }, (_, i) => say(2, `${word} ${i} ${"x".repeat(900)}`));
    const path = liveLogPath(evidenceRoot, run), inode = () => statSync(path).ino;
    live(run, lines("first", 300));
    const kept = inode(), { page } = await read(ana, "over");
    // The same file, so its name, inode and birth stay: as long as before, longer, and shorter.
    for (const count of [300, 400, 20]) {
      live(run, lines("other", count));
      expect(inode()).toBe(kept);
      await expect(read(ana, "over", page.older!)).rejects.toMatchObject({ code: "invalid_cursor" });
      const { items } = await whole(ana, "over");
      expect(items.filter(one => one.kind === "agent")).toHaveLength(count);
      expect(JSON.stringify(items)).not.toContain("first");
      live(run, lines("first", 300));
      page.older = (await read(ana, "over")).page.older;
    }
  });

  test("a watch ends when its log is another one, instead of sending the new one after the old", async () => {
    const run = start(file("watched", 0), 1), sent: string[] = [];
    live(run, [say(2, "first")]);
    const { page } = await read(ana, "watched");
    live(run, [say(3, "other")]);
    writeFileSync(liveLogPath(evidenceRoot, run), "");
    const ended = await new Promise<string>(resolve => {
      const watch = reads.runWatchSubscribe!(ana, { run, cursor: page.live!.cursor! }, record => { sent.push(record.toString("utf8")); }, reason => { resolve(reason ?? "over"); });
      if (!watch.ok) resolve(watch.message);
    });
    expect({ ended, sent }).toEqual({ ended: "over", sent: [] });
  });

  test("records that say a time still to come stay in place while time passes", async () => {
    // An agent's clock an hour ahead: every page reads later than the one before it.
    const run = start(file("ahead", 0), 1), count = 200;
    live(run, Array.from({ length: count }, (_, i) => say(7_200 + i, `line ${i} ${"x".repeat(200)}`)));
    const said: number[][] = [];
    let before: string | undefined;
    do {
      const { page } = await read(ana, "ahead", before);
      said.push(page.items.flatMap(one => one.kind === "agent" ? [Number(one.text.split(" ")[1])] : []));
      for (const one of page.items) expect(Date.parse(one.at)).toBeLessThanOrEqual(T0 + 3_600_000);
      before = page.older ?? undefined;
      clockAt += 600_000;
    } while (before !== undefined);
    expect(said.reverse().flat()).toEqual(Array.from({ length: count }, (_, i) => i));
  });

  test("a run nobody may see gives neither its review's words nor a receipt, and losing one ends the page", async () => {
    const { run, second } = story();
    const hidden = new Set<number>();
    const ask = () => taskConversationOf(conversationReader(Buffer.alloc(32, 7)), { store, evidenceRoot, family: store.taskFamilyOf("fix-total", null, true)!, now: at(3_600), viewer: "ana", ownNotesOnly: false, before: null,
      localRunner: "desk", runVisible: one => !hidden.has(one.id), commands: () => false });
    const reviewer = Number(store.handle.prepare("SELECT MAX(id) + 1 AS id FROM run").get()!["id"]);
    store.handle.prepare(`INSERT INTO run (id, task_ref, lease_id, runner, role, provider, started_at, finished_at, outcome) SELECT ?, task_ref, 'review', runner, 'reviewer', provider, finished_at, finished_at, 'no-change' FROM run WHERE id = ?`).run(reviewer, run);
    store.handle.prepare("UPDATE diff_comment SET reviewer_run = ?, note = 'The reviewer said so.' WHERE run = ?").run(reviewer, run);
    const open = await ask();
    if (!open.ok) throw new Error(open.reason);
    expect(JSON.stringify(open.page)).toContain("The reviewer said so.");
    // The run that is only the page's agent and live run counts too.
    for (const one of [reviewer, second, run]) {
      hidden.add(one);
      expect(open.stillAllowed()).toBe(false);
      hidden.delete(one);
    }
    expect(open.stillAllowed()).toBe(true);
    hidden.add(reviewer);
    const less = await ask();
    if (!less.ok) throw new Error(less.reason);
    expect(JSON.stringify(less.page)).not.toContain("The reviewer said so.");
    expect(less.page.items.find(one => one.kind === "revision")).toMatchObject({ notes: [], more: 1 });
  });

  test("more runs than a page holds, all ended at one instant, are all there", async () => {
    const ref = file("many", 0), first = start(ref, 1);
    store.finishRun(first, { outcome: "failed", reason: "check-failed", now: at(50) });
    const copy = store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, role, branch, worktree, provider, started_at, finished_at, outcome, reason) SELECT task_ref, ?, 'laptop', role, branch, worktree, provider, ?, finished_at, outcome, reason FROM run WHERE id = ?`);
    for (let i = 0; i < 1_299; i += 1) copy.run(`lease-${i}`, at(2 + (i % 40)).toISOString(), first);
    const { items } = await whole(ana, "many");
    for (const kind of ["started", "ended"]) expect(new Set(items.flatMap(one => one.kind === kind && "run" in one ? [one.run] : [])).size).toBe(1_300);
    expect(new Set(items.map(one => one.key)).size).toBe(items.length);
  });

  test("opening a task of many long runs reads one page's worth, not a log for each", async () => {
    const ref = file("runs", 0), first = start(ref, 1), runs = [first];
    const copy = store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, role, branch, worktree, provider, started_at, finished_at, provider_started_at, outcome) SELECT task_ref, ?, runner, role, branch, worktree, provider, ?, ?, ?, 'built' FROM run WHERE id = ?`);
    store.finishRun(first, { outcome: "built", committed: true, now: at(90) });
    for (let i = 1; i < 14; i += 1) runs.push(Number(copy.run(`lease-${i}`, at(100 * i).toISOString(), at(100 * i + 90).toISOString(), at(100 * i).toISOString(), first).lastInsertRowid));
    for (const [index, run] of runs.entries()) {
      live(run, Array.from({ length: 300 }, (_, i) => say(100 * index + 2 + Math.floor(i / 5), `run ${index} line ${i} ${"x".repeat(2_000)}`)));
      store.recordOutcomeFacts(run, { handoff: `Handed in ${index}.` });
    }
    const opened = await counted(() => read(ana, "runs"));
    expect(opened.value.page.items.length).toBeGreaterThan(0);
    expect(opened.bytes).toBeLessThan(1_600 * 1024);
    const { items } = await whole(ana, "runs");
    expect(items.filter(one => one.kind === "agent" && one.handedIn)).toHaveLength(14);
    expect(items.filter(one => one.kind === "agent" && !one.handedIn)).toHaveLength(14 * 300);
  });

  // Asked without a server between: a page of any size, at any instant.
  const asking = (task: string, over: Partial<ConversationAsk> = {}): ConversationAsk => ({ store, evidenceRoot, family: store.taskFamilyOf(task, null, true)!, now: new Date(clockAt), viewer: "ana", ownNotesOnly: false, before: null,
    localRunner: "desk", runVisible: () => true, commands: () => false, ...over });
  const paged = async (reader: ReturnType<typeof conversationReader>, ask: ConversationAsk, size = PAGE) => {
    const got = await taskConversationOf(reader, ask, size);
    if (!got.ok) throw new Error(got.reason);
    return got.page;
  };
  /** One more run of a task, as the store keeps it. */
  const another = (ref: number, first: number, from: number, to: number | null, lease: string, runner = "desk") => Number(store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, role, branch, worktree, provider, started_at, finished_at, provider_started_at, outcome)
    SELECT ?, ?, ?, role, branch, worktree, provider, ?, ?, ?, ? FROM run WHERE id = ?`).run(ref, lease, runner, at(from).toISOString(), to === null ? null : at(to).toISOString(), at(from).toISOString(), to === null ? null : "built", first).lastInsertRowid);
  const append = (run: number, ...records: object[]) => writeFileSync(liveLogPath(evidenceRoot, run), records.map(one => `${JSON.stringify(one)}\n`).join(""), { flag: "a" });

  test("pages of any size hold what one reading holds, once and in the same order, whatever the clocks say and whatever is written meanwhile", async () => {
    // Enough for every kind of task below. To look further, raise `seeds` and move `first`.
    const seeds = 40, first = 1;
    let pages = 0, logs = 0, things = 0;
    for (let seed = first; seed < first + seeds; seed += 1) {
      // mulberry32: the same task for the same seed.
      let state = seed * 0x9e3779b9;
      const random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
      const upTo = (n: number) => Math.floor(random() * n), some = (chance: number) => random() < chance;
      clockAt = T0 + 1_000_000;
      const name = `random-${seed}`, root = file(name, 0), versions = [root], rows: string[] = [], open: number[] = [], said = new Map<number, string[]>(), handed = new Set<number>();
      const run0 = start(root, 1);
      if (some(0.4)) {
        const next = file(`${name}-v2`, 300);
        store.markRevision(next, name, storeEvidence(store, evidenceRoot, run0, "revision-brief", "brief.md", Buffer.from("Again."), "sent back", at(300), { captureStatus: "ok" }));
        versions.push(next);
      }
      const word = (run: number) => { const list = said.get(run) ?? []; said.set(run, list); const one = `run ${run} line ${list.length}`; list.push(one); return one; };
      // Mostly right, at times stuck, an hour ahead, a day behind, or no time at all.
      const clocked = (around: number, record: object) => ({ ...record, at: some(0.9) ? at(around + upTo(30)).toISOString() : some(0.4) ? at(around + 3_600).toISOString() : some(0.5) ? at(around - 86_400).toISOString() : "" });
      const padding = some(0.15) ? "x".repeat(900) : some(0.3) ? "x".repeat(150) : "";
      const lines = (run: number, from: number, to: number, count: number) => Array.from({ length: count }, (_, i): object[] => {
        const around = from + Math.floor((to - from) * i / count), id = `s${(said.get(run)?.length ?? 0) + 1}`;
        if (some(0.6)) return [clocked(around, say(0, `${word(run)} ${padding}`))];
        if (some(0.2)) return [clocked(around, { k: "progress", t: ["Still going"] })];
        return [clocked(around, step(0, id, "read", `src/${word(run).replaceAll(" ", "-")}.ts`)), ...(some(0.8) ? [clocked(around, done(0, id))] : [])];
      }).flat();
      const runs = 1 + upTo(some(0.1) ? 20 : 4), working = some(0.1) ? 0.8 : 0.25;
      for (let i = 0; i < runs; i += 1) {
        const from = upTo(600), to = i === 0 || some(working) ? null : from + upTo(300);
        const run = i === 0 ? run0 : another(versions[upTo(versions.length)]!, run0, from, to, `lease-${seed}-${i}`);
        live(run, lines(run, i === 0 ? 1 : from, to ?? 900, upTo(some(0.2) ? 300 : 40)));
        logs += 1;
        if (to === null) open.push(run);
        // What it handed in repeats its last words, which are then shown once, there.
        else if (said.has(run) && some(0.3)) { store.recordOutcomeFacts(run, { handoff: `Done. ${(said.get(run) ?? []).slice(-1 - upTo(60)).join(" ")} All of it.` }); handed.add(run); }
      }
      const note = store.handle.prepare("INSERT INTO task_steer (task_ref, author, note, created_at, authorship_state) VALUES (?, 'ana', ?, ?, 'verified')");
      const plan = store.handle.prepare(`INSERT INTO agent_question (run, task_ref, attempt_key, key, question, asked_at) VALUES (?, ?, 'k', ?, ?, ?)`);
      // Together, at the very moment of the newest page, or dated after it.
      const ahead = some(0.3), instant = () => (ahead && some(0.2) ? new Date(clockAt + (some(0.3) ? 0 : 1_000 * upTo(3_000))) : at(some(0.3) ? 100 * upTo(9) : upTo(900))).toISOString();
      const decision = store.handle.prepare(`INSERT INTO decision (run, urgency, recap, question, options, recommendation, created_at) VALUES (?, 'blocking', 'r', ?, '[{"id":"a","label":"60 points"}]', 'a', ?)`);
      const answer = store.handle.prepare("UPDATE decision SET state = 'answered', choice = 'a', answered_at = ?, answered_by = 'ana', answered_via = 'phone' WHERE id = ?");
      let undecided: number | null = null;
      for (let i = upTo(4); i > 0; i -= 1) {
        const words = `decision ${seed} ${i}`;
        undecided = Number(decision.run(run0, words, instant()).lastInsertRowid);
        rows.push(words);
        if (i > 1) answer.run(instant(), undecided);
      }
      for (let i = upTo(some(0.2) ? 150 : 15); i > 0; i -= 1) { const words = `note ${seed} ${i}`; note.run(versions[upTo(versions.length)]!, words, instant()); rows.push(words); }
      for (let i = upTo(5); i > 0; i -= 1) { const words = `question ${seed} ${i}`; plan.run(run0, root, words, words, instant()); rows.push(words); }

      const sealing = Buffer.alloc(32, 7), size = { items: 1 + upTo(12), bytes: 2_000 + upTo(46_000), reads: PAGE.reads, passed: some(0.3) ? 1 + upTo(20) : PAGE.passed };
      // Whether a question is answered yet may change from page to page; that it is there may not.
      const seen = (one: ConversationItem) => [one.key, one.at, "text" in one ? one.text : "", one.kind === "step" ? [one.target, one.endedAt, one.ok] : null];
      const all = (await paged(conversationReader(sealing), asking(`${name}`), { items: Infinity, bytes: Infinity, reads: Infinity, passed: Infinity })).items;
      // It holds everything there is, each run's words in the order they were written.
      const texts = all.flatMap(one => one.kind === "agent" ? [one.text.trim().replace(/ x+$/, "")] : one.kind === "step" ? [one.target!.slice(4, -3).replaceAll("-", " ")] : []);
      for (const [run, list] of said) {
        const shown = texts.filter(one => one.startsWith(`run ${run} `));
        expect([seed, shown]).toEqual([seed, handed.has(run) ? list.slice(0, shown.length) : list]);
        if (handed.has(run)) expect([seed, texts.filter(one => one.startsWith("Done. ") && one.includes(`${list.at(-1)!} `) && list.slice(shown.length).every(line => one.includes(line)))]).toEqual([seed, [expect.any(String)]]);
      }
      expect([seed, all.flatMap(one => one.kind === "message" || one.kind === "question" ? [one.text] : []).sort()]).toEqual([seed, rows.sort()]);
      if (runs <= 6) expect([seed, all.map(one => one.at)]).toEqual([seed, all.map(one => one.at).sort()]);

      // The same, a page at a time, while everything goes on.
      const reader = conversationReader(sealing), got: ConversationItem[][] = [];
      let before: string | null = null, more = 0;
      const goOn = () => {
        clockAt += some(0.3) ? 0 : 1_000 * (1 + upTo(400));
        const second = Math.floor((clockAt - T0) / 1_000);
        for (const run of open) if (some(0.5)) append(run, ...Array.from({ length: 1 + upTo(20) }, () => some(0.7) ? clocked(second, say(0, `later ${more += 1} ${padding}`)) : clocked(second, done(0, `s${1 + upTo(20)}`))));
        if (some(0.3)) note.run(root, `later note ${more += 1}`, new Date(clockAt).toISOString());
        if (open.length > 0 && some(0.1)) { const run = open.pop()!; store.handle.prepare("UPDATE run SET finished_at = ?, outcome = 'built' WHERE id = ?").run(new Date(clockAt).toISOString(), run); store.recordOutcomeFacts(run, { handoff: "later handed in" }); }
        if (undecided !== null && some(0.2)) { answer.run(new Date(clockAt).toISOString(), undecided); undecided = null; }
        if (versions.length === 1 && some(0.05)) {
          const next = file(`${name}-later`, second);
          store.markRevision(next, name, storeEvidence(store, evidenceRoot, run0, "revision-brief", "later.md", Buffer.from("Again."), "sent back", new Date(clockAt), { captureStatus: "ok" }));
          versions.push(next);
        }
        if (some(0.1)) live(another(root, run0, second, null, `later-${seed}-${more += 1}`), [clocked(second, say(0, "later run"))]);
      };
      do {
        const page = await paged(reader, asking(name, { before }), size);
        got.push(page.items);
        before = page.older;
        if (++pages > 1_000_000 || got.length > 4_000) throw new Error(`seed ${seed}: the pages never end`);
        goOn();
      } while (before !== null);
      const joined = got.reverse().flat();
      expect([seed, joined.map(seen)]).toEqual([seed, all.map(seen)]);
      things += all.length;
    }
    process.stderr.write(`paging: ${seeds} tasks, ${logs} logs, ${things} things in ${pages} pages\n`);
  }, 1_800_000);

  test("what a build writes while its page is made is in the live window, and on no page twice", async () => {
    // Few things in its last 64 KB, so the page goes back over and over, while the file grows by more than each stretch.
    const run = start(file("growing", 0), 1), output = (second: number, id: number) => ({ ...done(second, `s${id}`), out: Array.from({ length: 15 }, () => "x".repeat(380)) });
    live(run, Array.from({ length: 60 }, (_, i) => [say(2 + i, `line ${i}`), output(2 + i, 900 + i)]).flat());
    let written = 0;
    cost.during = () => { if (written < 60) append(run, ...Array.from({ length: 12 }, () => [say(100 + written, `new ${written += 1}`), output(100 + written, 990 + written)]).flat()); };
    try {
      const { items } = await whole(ana, "growing");
      expect(items.flatMap(one => one.kind === "agent" ? [one.text] : [])).toEqual(Array.from({ length: 60 }, (_, i) => `line ${i}`));
    } finally { cost.during = null; }
    expect(written).toBe(60);
  });

  test("more runs at once than are read side by side still show every line once, each run's in order", async () => {
    const ref = file("wide", 0), first = start(ref, 1), runs = [first, ...Array.from({ length: 11 }, (_, i) => another(ref, first, 1, 500 + i, `wide-${i}`))];
    store.handle.prepare("UPDATE run SET finished_at = ?, outcome = 'built' WHERE id = ?").run(at(499).toISOString(), first);
    for (const run of runs) live(run, Array.from({ length: 60 }, (_, i) => say(2 + 8 * i, `${run} ${i}`)));
    const texts = (await whole(ana, "wide")).items.flatMap(one => one.kind === "agent" ? [one.text] : []);
    expect(texts).toHaveLength(12 * 60);
    for (const run of runs) expect(texts.filter(one => one.startsWith(`${run} `))).toEqual(Array.from({ length: 60 }, (_, i) => `${run} ${i}`));
  });

  test("more runs working at once than are read side by side lose no line, and none written meanwhile joins an older page", async () => {
    // Each ends many steps at once, so a place for all of them carries as much as it can.
    const ref = file("crowd", 0), first = start(ref, 1), runs = [first, ...Array.from({ length: 19 }, (_, i) => another(ref, first, 1 + i, null, `crowd-${i}`))];
    for (const run of runs) live(run, [...Array.from({ length: 30 }, (_, i) => say(30 + 8 * i, `${run} ${i}`)), ...Array.from({ length: 14 }, (_, i) => step(300, `s${90_000 + i}`, "read", `src/${run}-${i}.ts`)), ...Array.from({ length: 14 }, (_, i) => done(400 + i, `s${90_000 + i}`))]);
    const all: ConversationItem[] = [];
    let before: string | undefined;
    do {
      const { page } = await read(ana, "crowd", before);
      all.unshift(...page.items);
      before = page.older ?? undefined;
      expect(before?.length ?? 0).toBeLessThanOrEqual(4_096);
      for (const run of runs) append(run, say(500, `${run} later`));
    } while (before !== undefined);
    for (const run of runs) {
      expect(all.flatMap(one => one.kind === "agent" && one.run === run ? [one.text] : [])).toEqual(Array.from({ length: 30 }, (_, i) => `${run} ${i}`));
      expect(all.flatMap(one => one.kind === "step" && one.run === run ? [[one.target, one.ok]] : [])).toEqual(Array.from({ length: 14 }, (_, i) => [`src/${run}-${i}.ts`, true]));
    }
  });

  test("a place in many logs full of step endings still fits the cursor a page takes", async () => {
    // Endings of steps that never began, under the longest names: nothing the recorder writes, but a build can.
    clockAt = T0 + 40_000_000;
    const ref = file("endings", 0), first = start(ref, 1), runs = [first, ...Array.from({ length: 19 }, (_, i) => another(ref, first, 1 + i, null, `endings-${i}`))];
    for (const run of runs) live(run, [...Array.from({ length: 10 }, (_, i) => say(30 + i, `${run} ${i}`)), ...Array.from({ length: 20 }, (_, i) => done(39_900 + i, `s${999_999_800 + i}`))]);
    let longest = 0, before: string | null = null;
    const all: ConversationItem[] = [], reader = conversationReader(Buffer.alloc(32, 7));
    do {
      const page = await paged(reader, asking("endings", { before, viewer: "a".repeat(100) }));
      all.unshift(...page.items);
      before = page.older;
      longest = Math.max(longest, before?.length ?? 0);
    } while (before !== null);
    expect(longest).toBeLessThanOrEqual(4_096);
    for (const run of runs) expect(all.flatMap(one => one.kind === "agent" && one.run === run ? [one.text] : [])).toEqual(Array.from({ length: 10 }, (_, i) => `${run} ${i}`));
  });

  test("a task with many versions, each with questions still open and runs still working, pages to its beginning", async () => {
    clockAt = T0 + 1_000_000;
    store.handle.prepare("INSERT INTO sqlite_sequence (name, seq) SELECT 'decision', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'decision')").run();
    store.handle.prepare("UPDATE sqlite_sequence SET seq = 9000000 WHERE name = 'decision'").run();
    const root = file("many", 0), first = start(root, 1), runs = [first], questions: number[] = [];
    const ask = (run: number, second: number) => questions.push(Number(store.handle.prepare(`INSERT INTO decision (run, urgency, recap, question, options, recommendation, created_at) VALUES (?, 'blocking', 'r', 'Which?', '[{"id":"a","label":"A"}]', 'a', ?)`).run(run, at(second).toISOString()).lastInsertRowid));
    ask(first, 2);
    const brief = storeEvidence(store, evidenceRoot, first, "revision-brief", "brief.md", Buffer.from("Again."), "sent back", at(3), { captureStatus: "ok" });
    for (let version = 2; version <= 60; version += 1) {
      const ref = file(`many-v${version}`, 10 * version);
      store.markRevision(ref, "many", brief);
      for (let i = 0; i < 6; i += 1) {
        const run = another(ref, first, 10 * version + 1, i === 5 ? null : 10 * version + 3, `many-${version}-${i}`);
        runs.push(run);
        ask(run, 10 * version + 2);
      }
    }
    const all: ConversationItem[] = [], reader = conversationReader(Buffer.alloc(32, 7));
    let before: string | null = null, longest = 0, answered = false;
    do {
      const page = await paged(reader, asking("many", { before, viewer: "a".repeat(100) }));
      all.unshift(...page.items);
      longest = Math.max(longest, page.older?.length ?? 0);
      before = page.older;
      // The newest question is answered meanwhile, by a clock that has gone back: its answer still joins no older page.
      if (!answered) store.handle.prepare("UPDATE decision SET state = 'answered', choice = 'a', answered_at = ?, answered_by = 'ana', answered_via = 'phone' WHERE id = ?").run(at(5).toISOString(), questions.at(-1)!);
      answered = true;
    } while (before !== null);
    expect(longest).toBeGreaterThan(0);
    expect(longest).toBeLessThanOrEqual(4_096);
    expect(all.filter(one => one.kind === "question")).toHaveLength(questions.length);
    expect(all.filter(one => one.kind === "started").map(one => one.kind === "started" ? one.run : 0)).toEqual(runs);
    expect(all.filter(one => one.kind === "answer")).toEqual([]);
  });

  test("each table gives a page its rows through an index in the page's own order", () => {
    const plans = Object.fromEntries(Object.entries(CONVERSATION_SQL).map(([name, sql]) =>
      [name, (store.handle.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1, at(0).toISOString(), 1) as { detail: string }[]).map(row => row.detail)]));
    // Rows of the place's own instant are the ones it may look at again.
    const typed = "SEARCH typed USING INDEX sqlite_autoindex_typed_by_person_2 (steer=?) LEFT-JOIN";
    expect(plans).toMatchObject({
      started: ["SEARCH run USING INDEX run_task_started (task_ref=? AND started_at<?)"],
      finished: ["SEARCH run USING INDEX run_task_finished (task_ref=? AND finished_at<?)"],
      plan: ["SEARCH plan_revision USING INDEX plan_revision_task (task_ref=? AND created_at<?)"],
      asked: ["SEARCH agent_question USING INDEX agent_question_task (task_ref=? AND asked_at<?)"],
      message: ["SEARCH task_steer USING INDEX task_steer_task (task_ref=? AND created_at<?)", typed],
    });
    // A decision names no task, so these two sort what the task's own runs asked, and nothing else.
    for (const name of ["question", "answer"]) {
      expect(plans[name]![0]).toMatch(/^SEARCH run USING COVERING INDEX \w+ \(task_ref=\?\)$/);
      expect(plans[name]!.slice(1)).toEqual(["SEARCH decision USING INDEX decision_run (run=?)", "USE TEMP B-TREE FOR ORDER BY"]);
    }
  });

  test("a page of the longest task reads as many rows and bytes as one of a short task, first page or later", async () => {
    const grow = (name: string, notes: number, attempts: number, megabytes: number) => {
      const ref = file(name, 0), first = start(ref, 1), line = (i: number) => `${i} ${"word ".repeat(300)}`;
      store.transact(() => {
        const insert = store.handle.prepare("INSERT INTO task_steer (task_ref, author, note, created_at, authorship_state) VALUES (?, 'ana', ?, ?, 'verified')");
        for (let i = 0; i < notes; i += 1) insert.run(ref, `note ${i}`, at(10 + Math.floor(i * 100_000 / notes)).toISOString());
        for (let i = 1; i < attempts; i += 1) { const run = another(ref, first, 10 + i * 100, 60 + i * 100, `${name}-${i}`); if (i > attempts - 4) live(run, [say(20 + i * 100, `attempt ${i}`)]); }
      });
      store.handle.prepare("UPDATE run SET finished_at = ?, outcome = 'built' WHERE id = ?").run(at(5).toISOString(), first);
      const last = another(ref, first, 90_000, null, `${name}-last`);
      live(last, Array.from({ length: Math.floor(megabytes * 1_000_000 / 1_570) }, (_, i) => say(90_001 + i * 3, line(i))));
    };
    clockAt = T0 + 200_000_000;
    grow("short", 100, 4, 0.4); grow("longest", 5_000, 200, 4);
    const prepare = store.handle.prepare.bind(store.handle);
    let rows = 0;
    const watch = vi.spyOn(store.handle, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql), all = statement.all.bind(statement);
      return Object.assign(statement, { all: (...given: never[]) => { const got = all(...given); rows += got.length; return got; } });
    });
    const spent: Record<string, Record<string, { rows: number; bytes: number; ms: number }>> = {};
    try {
      for (const name of ["short", "longest"]) {
        const reader = conversationReader(Buffer.alloc(32, 7)), { older } = await paged(reader, asking(name));
        // The second page walks the newest log from its start, once.
        const { older: later } = await paged(reader, asking(name, { before: older }));
        const measure = async (before: string | null, using: () => ReturnType<typeof conversationReader>) => {
          let best = Infinity;
          for (let i = 0; i < 7; i += 1) { const own = using(); rows = 0; cost.bytes = 0; const began = performance.now(); await paged(own, asking(name, { before })); best = Math.min(best, performance.now() - began); }
          return { rows, bytes: cost.bytes, ms: Math.round(best * 10) / 10 };
        };
        spent[name] = { first: await measure(null, () => conversationReader(Buffer.alloc(32, 7))), later: await measure(later, () => reader) };
      }
    } finally { watch.mockRestore(); }
    process.stderr.write(`a short and the longest task: ${JSON.stringify(spent)}\n`);
    for (const page of ["first", "later"]) {
      const short = spent["short"]![page]!, longest = spent["longest"]![page]!;
      expect(longest.rows).toBeLessThan(600);
      expect(longest.bytes).toBeLessThan(700 * 1024);
      expect(longest.bytes).toBeLessThan(short.bytes * 1.5 + 64 * 1024);
      expect(longest.ms).toBeLessThan(short.ms * 3 + 20);
    }
  });

  test("a run, a note, an answer and a revision that come after the newest page are on no older one, whatever their time says", async () => {
    // Finished in the newest page's own millisecond; or before something already there that is dated later.
    for (const [index, later] of [0, 10_000].entries()) {
      clockAt = T0 + 600_000;
      const name = `meanwhile-${index}`, ref = file(name, 0), run = start(ref, 1);
      live(run, Array.from({ length: 60 }, (_, i) => say(2 + i, `line ${i}`)));
      const note = store.handle.prepare("INSERT INTO task_steer (task_ref, author, note, created_at, authorship_state) VALUES (?, 'ana', ?, ?, 'verified')");
      if (later > 0) note.run(ref, "dated ahead", new Date(clockAt + 60_000).toISOString());
      const asked = Number(store.handle.prepare(`INSERT INTO decision (run, urgency, recap, question, options, recommendation, created_at) VALUES (?, 'blocking', 'r', 'Which?', '[{"id":"a","label":"60 points"}]', 'a', ?)`).run(run, at(5).toISOString()).lastInsertRowid);
      // Its last lines alone fill it, so no row has moved it back past the present.
      const first = (await read(ana, name)).page;
      expect(first.items).toHaveLength(40);
      clockAt += later;
      const now = new Date(clockAt).toISOString();
      store.handle.prepare("UPDATE run SET finished_at = ?, outcome = 'built' WHERE id = ?").run(now, run);
      store.recordOutcomeFacts(run, { handoff: "Handed in meanwhile." });
      note.run(ref, "written meanwhile", now);
      store.handle.prepare("UPDATE decision SET state = 'answered', choice = 'a', answered_at = ?, answered_by = 'ana', answered_via = 'phone' WHERE id = ?").run(now, asked);
      const next = file(`${name}-2`, (clockAt - T0) / 1_000);
      store.markRevision(next, name, storeEvidence(store, evidenceRoot, run, "revision-brief", "brief.md", Buffer.from("Again."), "sent back", new Date(clockAt), { captureStatus: "ok" }));
      const items = [...first.items];
      for (let before = first.older; before !== null;) { const { page } = await read(ana, name, before); items.unshift(...page.items); before = page.older; }
      expect(items.flatMap(one => one.kind === "agent" ? [one.text] : [])).toEqual(Array.from({ length: 60 }, (_, i) => `line ${i}`));
      expect(items.flatMap(one => one.kind === "agent" || one.kind === "step" ? [] : [one.kind])).toEqual(["request", "started", "question", ...(later > 0 ? ["message"] : [])]);
      // Opened again, they are there.
      expect((await read(ana, `${name}-2`)).page.items.map(one => one.kind)).toEqual(expect.arrayContaining(["agent", "message", "answer", "ended", "revision"]));
    }
  });

  test("runs that show nothing cost a page no more when there are thousands of them", async () => {
    const spent: Record<string, [number, number][]> = {};
    for (const [kind, role, began] of [["reviews", "reviewer", true], ["never started", "builder", false]] as const) for (const count of [100, 2_000]) {
      const name = `idle-${role}-${count}`, ref = file(name, 0), first = start(ref, 1);
      const insert = store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, role, branch, worktree, provider, started_at, finished_at, provider_started_at, outcome) SELECT ?, ?, 'desk', ?, ?, ?, provider, ?, ?, ?, 'no-change' FROM run WHERE id = ?`);
      store.transact(() => { for (let i = 0; i < count; i += 1) insert.run(ref, `${name}-${i}`, role, role === "reviewer" ? null : "b", role === "reviewer" ? null : repoA, at(10 + 2 * i).toISOString(), at(11 + 2 * i).toISOString(), began ? at(10 + 2 * i).toISOString() : null, first); });
      store.handle.prepare("UPDATE run SET finished_at = ?, outcome = 'built' WHERE id = ?").run(at(5).toISOString(), first);
      const prepare = store.handle.prepare.bind(store.handle);
      let rows = 0, asked = 0;
      const watch = vi.spyOn(store.handle, "prepare").mockImplementation((sql: string) => {
        const statement = prepare(sql), all = statement.all.bind(statement);
        return Object.assign(statement, { all: (...given: never[]) => { const got = all(...given); rows += got.length; asked += 1; return got; } });
      });
      try {
        const reader = conversationReader(Buffer.alloc(32, 7));
        let before: string | null = null;
        for (let page = 0; page < 3; page += 1) { rows = asked = 0; before = (await paged(reader, asking(name, { before }))).older; (spent[`${kind} ${count}`] ??= []).push([rows, asked]); }
      } finally { watch.mockRestore(); }
    }
    process.stderr.write(`rows and queries of three pages: ${JSON.stringify(spent)}\n`);
    for (const kind of ["reviews", "never started"]) for (const [page, [rows, asked]] of spent[`${kind} 2000`]!.entries()) {
      expect(rows).toBeLessThanOrEqual(spent[`${kind} 100`]![page]![0] + 41);
      expect(asked).toBeLessThanOrEqual(spent[`${kind} 100`]![page]![1] + 1);
    }
  });

  test("a log whose last line is longer than a window isn't read from its start for a first page", async () => {
    const run = start(file("endless", 0), 1);
    live(run, Array.from({ length: 1_500 }, (_, i) => say(2 + i, `line ${i} ${"x".repeat(2_000)}`)));
    writeFileSync(liveLogPath(evidenceRoot, run), `{"k":"say","t":["${"z".repeat(100 * 1024)}`, { flag: "a" });
    const first = await counted(() => read(ana, "endless"));
    expect(first.value.page).toMatchObject({ items: [], older: expect.any(String) });
    expect(first.bytes).toBeLessThan(200 * 1024);
    expect((await whole(ana, "endless")).items.filter(one => one.kind === "agent")).toHaveLength(1_500);
  });

  test("a log changed between pages ends the older ones even when the page between doesn't come to it", async () => {
    // Two runs half read. The next page is all the later one's.
    const ref = file("two", 0), first = start(ref, 1), second = another(ref, first, 2, 5_000, "two-2");
    store.handle.prepare("UPDATE run SET finished_at = ?, outcome = 'built' WHERE id = ?").run(at(5_001).toISOString(), first);
    live(first, [...Array.from({ length: 50 }, (_, i) => say(2 + i, `early ${i}`)), say(4_999, "early last")]);
    live(second, Array.from({ length: 200 }, (_, i) => say(3_000 + i, `late ${i}`)));
    const { page } = await read(ana, "two");
    expect(JSON.stringify(page.items)).toContain("early last");
    live(first, [...Array.from({ length: 50 }, (_, i) => say(2 + i, `other ${i}`)), say(4_999, "other last")]);
    await expect(read(ana, "two", page.older!)).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  test("a watch ends when its log is written over in place, even by a longer one", async () => {
    const run = start(file("rewritten", 0), 1), sent: string[] = [];
    live(run, [say(2, "first")]);
    const { page } = await read(ana, "rewritten");
    live(run, Array.from({ length: 50 }, (_, i) => say(3, `other ${i}`)));
    const ended = await new Promise<string>(resolve => {
      const watch = reads.runWatchSubscribe!(ana, { run, cursor: page.live!.cursor! }, record => { sent.push(record.toString("utf8")); }, reason => { resolve(reason ?? "over"); });
      if (!watch.ok) resolve(watch.message);
    });
    expect({ ended, sent }).toEqual({ ended: "over", sent: [] });
  });

  test("hidden rows in a row end a page early and never hide what comes before them", async () => {
    const ref = file("others", 0), insert = store.handle.prepare("INSERT INTO task_steer (task_ref, author, note, created_at, authorship_state) VALUES (?, ?, ?, ?, 'verified')");
    insert.run(ref, "ana", "mine", at(5).toISOString());
    for (let i = 0; i < 1_000; i += 1) insert.run(ref, "bea", `hers ${i}`, at(10 + i).toISOString());
    const first = (await read(ana, "others")).page;
    expect(first).toMatchObject({ items: [], older: expect.any(String) });
    expect((await whole(ana, "others")).items.map(one => one.kind)).toEqual(["request", "message"]);
  });

  test("a malformed line before the part a first page reads leaves it as unsure about keys as reading the file would", async () => {
    // Each gives the reader nothing, so what it did to a key block is unknown. With no words after it, names stay hidden.
    for (const [index, line] of [{ k: "done", at: at(3).toISOString() }, { k: "done", at: at(3).toISOString(), id: "s1", ok: true, out: null }, { k: "say", at: at(3).toISOString(), t: [] }].entries()) {
      const run = start(file(`malformed-${index}`, 0), 1), steps = (from: number, count: number) => Array.from({ length: count }, (_, i) => step(4, `s${from + i}`, "read", `src/part-${from + i}-${"d".repeat(120)}.ts`));
      live(run, [...steps(1, 1_500), line, ...steps(2_000, 900)]);
      const { page } = await read(ana, `malformed-${index}`), known = conversationReader(Buffer.alloc(32, 7));
      const exact = await paged(known, asking(`malformed-${index}`, { before: (await paged(known, asking(`malformed-${index}`))).older }));
      expect([index, page.items.some(one => one.kind === "step" && one.target?.includes("part-"))]).toEqual([index, exact.items.some(one => one.kind === "step" && one.target?.includes("part-"))]);
    }
  });

  test("a line weighs only what the reader could read", () => {
    const at = "2026-12-20T10:00:00.000Z", lines: unknown[] = [
      { k: "say", at, t: ["héllo", "x"] }, { k: "say", at: "later", t: ["x"] }, { k: "say", at, t: [1] }, { k: "done", at, id: "s1", ok: true, out: ["abc"] }, { k: "done", at, id: "s1", ok: true },
      { k: "step", at, id: "s1", kind: "read", target: "a.ts", why: "To see", item: 1 }, { k: "step", at, id: "x1", kind: "read" }, { k: "step", at, id: "s1", kind: "nope" }, { k: "step", at, id: "s1", kind: "read", target: 4 },
      { k: "step", at, id: "s1", kind: "read", why: "y".repeat(121) }, { k: "step", at, id: "s1", kind: "read", item: 13 }, { k: "step", at, id: "s1", kind: "read", item: 1.5 }, { k: "progress", at, t: ["On it"] }, { k: "progress", at, t: [""] },
      { k: "done", at }, { k: "done", at, id: "s1" }, { k: "done", at, id: "s1", ok: 1 }, { k: "done", at, id: "s1", ok: true, out: null }, { k: "done", at, id: "s1", ok: true, out: Array(21).fill("x") }, { k: "say", at, t: [] }, { k: "say", at, t: Array(401).fill("x") }, { k: "reviewer", at, t: [] },
      { k: "start", at }, { k: "open", at, detail: "base" }, { k: "open", at }, { k: "later", at }, null, [], "x", { k: "say", at, t: ["z".repeat(9_000)] }];
    for (const line of lines.map(one => JSON.stringify(one)).concat("", "{")) expect([line, liveLineText(line) === null]).toEqual([line, parseLiveRecord(line) === null]);
    expect(lines.slice(0, 6).map(one => liveLineText(JSON.stringify(one))?.text)).toEqual([7, undefined, undefined, 3, 0, 0]);
  });
});
