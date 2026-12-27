/** What waits in a Direct Chat: two writers, whose words may change, and a queue file nobody can vouch for. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "../../src/agent-thread/_test-kit.js";
import { DirectChatHost } from "../../src/agent-thread/direct-host.js";
import { addApprover } from "../../src/scope.js";
import { openStore } from "../../src/store.js";
import { fakePid } from "../fake-pid.js";

const NOW = new Date("2026-12-27T10:00:00.000Z"), hex = (c: string) => c.repeat(32);
const dirs: string[] = [], ends: (() => void)[] = [];
afterEach(() => { for (const end of ends.splice(0).reverse()) end(); cleanTempDirs(dirs); });

async function world() {
  const root = mkTempDir(dirs), repo = makeGitRepo(root), store = openStore(join(root, "state.db")), custody = new FakeCustody();
  for (const name of ["alex", "sam"]) addApprover(store, name, NOW);
  const state = join(root, "state"), file = join(state, "direct-chat", "queued-follow-ups.json");
  const pids: number[] = [];
  let now = NOW, broken = false;
  let log = "";
  const open = () => {
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true, stateRoot: state, now: () => now, custody, bootId: () => "boot-1", locateBinary: () => "/fake/claude",
      spawnTurn: ({ logPath }) => {
        if (broken) throw Error("No agent");
        mkdirSync(dirname(logPath), { recursive: true });
        writeFileSync(logPath, "", { mode: 0o600 });
        log = logPath;
        const pid = fakePid(700 + pids.length);
        pids.push(pid);
        custody.add(pid);
        return { pid, pgid: pid, startIdentity: "s1764028800" };
      },
    });
    ends.push(() => host.close());
    return host;
  };
  ends.push(() => store.close());
  const host = open();
  const first = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("a"), repo, provider: "claude", prompt: "Start" });
  if (!first.ok) throw Error(first.error);
  const id = first.thread.id, thread = first.thread;
  const stillAllowed = () => true;
  const wait = (n: string, prompt: string, by: "person" | "lead" | null = "person", at = host) =>
    at.sendMessage({ owner: "alex", threadId: id, requestId: hex(n), prompt, queueIfRunning: true, stillAllowed, ...(by ? { by } : {}) });
  const change = (act: string, args: { id?: string; text?: string; order?: string[]; revision?: string; owner?: string; stillAllowed?: () => boolean } = {}, at = host) =>
    at.changeQueue({ owner: "alex", threadId: id, act, revision: at.queueOf(thread).revision, stillAllowed, ...args });
  const settle = (at = host) => { appendFileSync(log, JSON.stringify({ type: "result", is_error: false, result: "Done." }) + "\n"); custody.kill(pids.at(-1)!); at.reconcileRunningTurns(); };
  const said = (at = host) => at.getThread("alex", id)!.turns.map(one => one.userPrompt);
  return { store, state, file, host, open, id, thread, pids, wait, change, settle, said, later: (ms: number) => { now = new Date(now.getTime() + ms); }, breaks: (yes: boolean) => { broken = yes; } };
}

test("a change and the next turn: whichever came first stands, and the other is told", async () => {
  const w = await world();
  await w.wait("1", "Check tax");
  await w.wait("2", "Check refunds");
  await w.wait("3", "Check fees");
  expect(w.change("edit", { id: hex("1"), text: "Check VAT" })).toMatchObject({ ok: true });
  expect(w.change("remove", { id: hex("2") })).toMatchObject({ ok: true });
  expect(w.change("move", { order: [hex("3"), hex("1")] })).toMatchObject({ ok: true, queue: { items: [{ text: "Check fees" }, { text: "Check VAT" }] } });
  w.settle();
  // The next turn is on its way and not yet written.
  expect(w.pids).toHaveLength(1);
  expect(w.host.queueOf(w.thread).items).toMatchObject([{ state: "sending", canEdit: false, canChange: false }, { state: "sending" }]);
  for (const act of ["edit", "remove"]) expect(w.change(act, { id: hex("1"), text: "Too late" })).toMatchObject({ ok: false, status: 409, code: "sent" });
  expect(w.change("move", { order: [hex("1"), hex("3")] })).toMatchObject({ ok: false });
  // One that joins now isn't part of that turn, so it can still change.
  await w.wait("4", "Then ship");
  expect(w.change("edit", { id: hex("4"), text: "Then stop" })).toMatchObject({ ok: true });
  await w.host.drainPendingCleanups();
  expect(w.said()).toEqual(["Start", "Check fees\n\nCheck VAT"]);
  expect(w.host.queueOf(w.thread).items).toMatchObject([{ id: hex("4"), text: "Then stop", state: "waiting" }]);
  expect(w.change("remove", { id: hex("1") })).toMatchObject({ ok: false, code: "sent", error: "That message already went out." });
});

test("Stop takes the words back before the next turn is written, and only the changed ones go out", async () => {
  const w = await world();
  await w.wait("1", "Delete the old table");
  w.settle();
  expect(w.host.stopThread("alex", w.id)).toMatchObject({ ok: true, stopped: true });
  expect(w.change("edit", { id: hex("1"), text: "Keep the old table" })).toMatchObject({ ok: true, queue: { held: { code: "stopped" } } });
  await w.host.drainPendingCleanups();
  expect(w.said()).toEqual(["Start"]);
  await w.host.sendMessage({ owner: "alex", threadId: w.id, requestId: hex("2"), prompt: "Go on", by: "person" });
  expect(w.said()).toEqual(["Start", "Keep the old table\n\nGo on"]);
});

test("a crash between the two writers sends nothing twice and loses nothing", async () => {
  const w = await world();
  await w.wait("1", "Check tax");
  await w.wait("2", "Check refunds");
  w.change("edit", { id: hex("1"), text: "Check VAT" });
  const before = readFileSync(w.file);
  w.settle();
  // It stops after choosing the messages and before the turn is written.
  const after = w.open();
  expect(after.queueOf(w.thread)).toMatchObject({ held: { code: "restarted" }, items: [{ text: "Check VAT", state: "held", canEdit: true }, { text: "Check refunds" }] });
  expect(w.change("remove", { id: hex("2") }, after)).toMatchObject({ ok: true });
  writeFileSync(w.file, before);
  await w.host.drainPendingCleanups();
  expect(w.said()).toEqual(["Start", "Check VAT\n\nCheck refunds"]);
  // It stops after the turn is written and before the queue file is.
  writeFileSync(w.file, before);
  rmSync(join(w.state, "direct-chat", "carried-requests.json"), { force: true });
  const again = w.open();
  expect(again.queueOf(w.thread).items).toEqual([]);
  for (const act of ["edit", "remove"]) expect(w.change(act, { id: hex("1"), text: "Again" }, again)).toMatchObject({ ok: false, code: "sent" });
  w.settle(again);
  await again.drainPendingCleanups();
  expect(w.said(again)).toHaveLength(2);
});

test("only the owner changes what waits, and nobody edits words in another's name", async () => {
  const w = await world();
  await w.wait("1", "Check tax", "lead");
  await w.wait("2", "Check fees", null);
  await w.wait("3", "Check refunds");
  expect(w.host.queueOf(w.thread).items).toMatchObject([{ from: "lead", canEdit: false, canChange: true }, { from: "other", canEdit: false, canChange: true }, { from: "person", canEdit: true }]);
  for (const act of ["edit", "remove", "move", "dismiss"]) expect(w.change(act, { owner: "sam", id: hex("3"), text: "Mine now", order: [hex("3")] })).toMatchObject({ ok: false, status: 404 });
  for (const n of ["1", "2"]) expect(w.change("edit", { id: hex(n), text: "Mine now" })).toMatchObject({ ok: false, status: 403, code: "not-yours" });
  expect(w.change("move", { order: [hex("3"), hex("1"), hex("2")] })).toMatchObject({ ok: true, queue: { items: [{ from: "person" }, { from: "lead" }, { from: "other" }] } });
  expect(w.change("remove", { id: hex("1") })).toMatchObject({ ok: true });
  // The new words go out only while the sign-in that wrote them still may send.
  let mine = true;
  expect(w.change("edit", { id: hex("3"), text: "Check returns", stillAllowed: () => mine })).toMatchObject({ ok: true });
  mine = false;
  expect(w.change("remove", { id: hex("3"), stillAllowed: () => mine })).toMatchObject({ ok: false, status: 403 });
  w.settle();
  await w.host.drainPendingCleanups();
  expect(w.said()).toEqual(["Start"]);
  expect(w.host.queueOf(w.thread)).toMatchObject({ held: { code: "access" }, items: [{ text: "Check returns" }, { text: "Check fees" }] });
});

test("a change to an older list, a command and a repeated name are refused", async () => {
  const w = await world();
  await w.wait("1", "Check tax");
  const { revision } = w.host.queueOf(w.thread);
  await w.wait("2", "Check fees");
  expect(w.change("move", { order: [hex("2"), hex("1")], revision })).toMatchObject({ ok: false, code: "stale", queue: { items: [{ id: hex("1") }, { id: hex("2") }] } });
  for (const order of [[hex("1")], [hex("1"), hex("1")], [hex("1"), hex("9")], []]) expect(w.change("move", { order })).toMatchObject({ ok: false });
  for (const text of ["", " ", "/secret PAYMENTS_KEY", "/goal ship it", "/model opus", "/usage", "x".repeat(16_001)]) expect(w.change("edit", { id: hex("1"), text })).toMatchObject({ ok: false, status: 400 });
  for (const act of ["now", "standard", "resume"]) expect(w.change(act, { id: hex("1") })).toMatchObject({ ok: false, status: 409, code: "later" });
  expect(w.host.queueOf(w.thread)).toMatchObject({ standard: "next", now: "none", items: [{ text: "Check tax" }, { text: "Check fees" }] });
});

const saved = (more: object = {}) => ({ owner: "alex", requestId: hex("1"), prompt: "Delete the table", queuedAt: NOW.toISOString(), held: null, ...more });
const part = (n: string, more: object = {}) => ({ requestId: hex(n), prompt: "Delete the table", queuedAt: NOW.toISOString(), ...more });
test.each<[string, (id: string) => string]>([
  ["cut off", id => JSON.stringify({ [id]: saved() }).slice(0, 90)],
  ["from a newer version", id => JSON.stringify({ [id]: { ...saved(), v: 99 } })],
  ["another person's", id => JSON.stringify({ [id]: saved({ owner: "sam" }) })],
  ["the same message twice", id => JSON.stringify({ [id]: saved({ parts: [part("1"), part("1")] }) })],
  ["a message without words", id => JSON.stringify({ [id]: saved({ parts: [part("1"), part("2", { prompt: 7 })] }) })],
  ["thousands of messages", id => JSON.stringify({ [id]: saved({ parts: Array.from({ length: 5_000 }, (_, n) => ({ ...part("1"), requestId: n.toString(16).padStart(32, "0") })) }) })],
  ["far too large", id => JSON.stringify({ [id]: saved({ prompt: "x".repeat(9_000_000) }) })],
  ["empty", () => ""],
  ["cut off before it names a chat", () => '{"'],
  ["laid out by a newer version", id => JSON.stringify({ version: 3, chats: { [id]: { messages: ["Delete the table"] } } })],
  ["not a time", id => JSON.stringify({ [id]: saved({ queuedAt: "soon" }) })],
])("a queue file that is %s is never sent, and the chat says so", async (_name, text) => {
  const w = await world();
  w.host.close();
  mkdirSync(dirname(w.file), { recursive: true });
  writeFileSync(w.file, text(w.id));
  const host = w.open();
  w.settle(host);
  await host.drainPendingCleanups();
  expect(host.queueOf(w.thread)).toMatchObject({ items: [], unread: expect.stringContaining("wasn’t sent") });
  // Apps that don't ask for the list show it where a held message would be.
  expect(host.getThread("alex", w.id)!.queuedFollowUp).toMatchObject({ prompt: "A message Toolroll couldn’t read", held: expect.stringContaining("Write it again") });
  expect(w.open().queueOf(w.thread).unread).toBeTruthy();
  expect(readFileSync(w.file + ".unread", "utf8")).toBe(text(w.id));
  const sent = await host.sendMessage({ owner: "alex", threadId: w.id, requestId: hex("2"), prompt: "Go on", by: "person" });
  expect(sent).toMatchObject({ ok: true });
  expect(w.said(host)).toEqual(["Start", "Go on"]);
  expect(w.open().queueOf(w.thread).unread).toBeNull();
  expect(readdirSync(dirname(w.file)).filter(name => name.includes("unread"))).toEqual([]);
});

test("words that can't be read are kept until they're copied, and the copy goes after a day", async () => {
  const w = await world(), text = JSON.stringify({ [w.id]: { ...saved(), v: 99 } });
  w.host.close();
  mkdirSync(w.file + ".unread", { recursive: true });
  writeFileSync(w.file, text);
  const host = w.open();
  expect(host.queueOf(w.thread).unread).toBeTruthy();
  expect(await w.wait("2", "Go on", "person", host)).toMatchObject({ ok: false, error: expect.stringContaining("wasn’t sent") });
  expect(host.queueOf(w.thread).items).toEqual([]);
  expect(readFileSync(w.file, "utf8")).toBe(text);
  rmSync(w.file + ".unread", { recursive: true });
  expect(await w.wait("2", "Go on", null, host)).toMatchObject({ ok: true, queued: true });
  expect(readFileSync(w.file + ".unread", "utf8")).toBe(text);
  const later = w.open();
  later.startPolling(20);
  w.later(23 * 3_600_000);
  await vi.waitFor(() => expect(later.queueOf(w.thread).items).toHaveLength(1));
  expect(existsSync(w.file + ".unread")).toBe(true);
  w.later(2 * 3_600_000);
  await vi.waitFor(() => expect(existsSync(w.file + ".unread")).toBe(false), { timeout: 5_000 });
});

test("a message whose agent didn't start still waits after a restart", async () => {
  const w = await world();
  await w.wait("1", "Check tax");
  await w.wait("2", "Check fees");
  w.host.close();
  const host = w.open();
  w.settle(host);
  await host.drainPendingCleanups();
  const send = (n: string, prompt: string) => host.sendMessage({ owner: "alex", threadId: w.id, requestId: hex(n), prompt, by: "person" });
  w.breaks(true);
  expect(await send("1", "Check tax")).toMatchObject({ ok: false, status: 500 });
  w.breaks(false);
  expect(host.queueOf(w.thread).items).toMatchObject([{ text: "Check tax", canEdit: true }, { text: "Check fees" }]);
  expect(await send("3", "Go on")).toMatchObject({ ok: true });
  expect(w.said(host).at(-1)).toBe("Check tax\n\nCheck fees\n\nGo on");
});

test("41 messages from an older file wait like any other", async () => {
  const w = await world();
  w.host.close();
  mkdirSync(dirname(w.file), { recursive: true });
  writeFileSync(w.file, JSON.stringify({ [w.id]: saved({ parts: Array.from({ length: 41 }, (_, n) => ({ ...part("1"), requestId: n.toString(16).padStart(32, "0") })) }) }));
  const { items, held, unread } = w.open().queueOf(w.thread);
  expect([items.length, held?.code, unread]).toEqual([41, "restarted", null]);
});

test("a message that can't be saved isn't taken", async () => {
  const w = await world();
  w.host.close();
  mkdirSync(dirname(w.file), { recursive: true });
  const chats = Array.from({ length: 7 }, (_, n) => [String(n).repeat(32), saved({ prompt: "x".repeat(580_000), parts: [part("1", { prompt: "x".repeat(580_000) })] })]);
  writeFileSync(w.file, JSON.stringify(Object.fromEntries(chats)));
  const host = w.open(), before = readFileSync(w.file, "utf8").length;
  expect(await w.wait("2", "y".repeat(200_000), "person", host)).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("wasn’t sent") });
  expect(host.queueOf(w.thread).items).toEqual([]);
  expect(readFileSync(w.file, "utf8")).toHaveLength(before);
});

test("an older file is held with its words, and nothing in it counts as the person's own", async () => {
  const w = await world();
  w.host.close();
  mkdirSync(dirname(w.file), { recursive: true });
  writeFileSync(w.file, JSON.stringify({ [w.id]: saved({ requestIds: [hex("1"), hex("2")] }) }));
  const host = w.open();
  w.settle(host);
  await host.drainPendingCleanups();
  expect(host.queueOf(w.thread)).toMatchObject({ unread: null, held: { code: "restarted" }, items: [{ text: "Delete the table", from: "other", state: "held", canEdit: false }, { id: hex("2") }] });
  expect(w.said(host)).toEqual(["Start"]);
});

test("what waits is bounded", async () => {
  const w = await world();
  for (let n = 0; n < 20; n++) expect(await w.host.sendMessage({ owner: "alex", threadId: w.id, requestId: n.toString(16).padStart(32, "0"), prompt: "Check " + n, queueIfRunning: true })).toMatchObject({ ok: true, queued: true });
  expect(await w.wait("e", "One more")).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("20 messages") });
  expect(w.host.queueOf(w.thread).items).toHaveLength(20);
  w.change("remove", { id: "0".repeat(32) });
  expect(await w.wait("e", "x".repeat(300_000))).toMatchObject({ ok: false, status: 409 });
  expect(await w.wait("e", "One more")).toMatchObject({ ok: true, queued: true });
});

test("a removed message's file goes with it, unless another message names it or the folder leads elsewhere", async () => {
  const w = await world();
  const attach = (name: string) => {
    const made = w.host.attachFile({ owner: "alex", threadId: w.id, filename: name, mimeType: "text/plain", bytes: Buffer.from("notes") });
    if (!made.ok) throw Error(made.error);
    return { path: made.cloneRelativePath!, clone: join(w.thread.clonePath, made.cloneRelativePath!), kept: join(w.state, "direct-chat", made.artifact.storagePath) };
  };
  const link = (one: { path: string }) => `Read [Attachment: notes](${one.path})`;
  const alone = attach("a.txt"), shared = attach("b.txt"), away = attach("c.txt");
  await w.wait("1", link(alone) + link(shared));
  await w.wait("2", link(shared));
  await w.wait("3", link(away));
  expect(w.change("remove", { id: hex("1") })).toMatchObject({ ok: true });
  expect([alone, shared].map(one => [existsSync(one.clone), existsSync(one.kept)])).toEqual([[false, false], [true, true]]);
  expect(w.host.getThread("alex", w.id)!.attachments).toHaveLength(2);
  // The agent swaps the folder for a link to one of the person's own.
  const mine = realpathSync(mkTempDir(dirs)), folder = dirname(away.clone), name = away.clone.slice(folder.length + 1);
  writeFileSync(join(mine, name), "keep me");
  rmSync(folder, { recursive: true });
  symlinkSync(mine, folder);
  expect(w.change("remove", { id: hex("3") })).toMatchObject({ ok: true });
  expect(readFileSync(join(mine, name), "utf8")).toBe("keep me");
});
