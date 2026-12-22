/** Direct Chat phone and web push (RM-DC-PUSH): a finished or failed turn writes one notification for the chat's owner
 * into the same ledger task pings use, with fixed words and the thread's /direct-chats/<id> link; a stopped turn writes
 * none; with no live push subscription nothing is paired; the payload carries no title, prompt, reply or error text. */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { openStore } from "../store.js";
import { buildPushPayload } from "../push.js";
import { alertLineOf } from "../push-line.js";
import { readNotification } from "../notification-rows.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { DirectChatHost } from "./direct-host.js";

const T0 = new Date("2026-10-27T12:00:00.000Z");
const dirs: string[] = [];
afterEach(() => cleanTempDirs(dirs));

type Row = { id: number; kind: string; subject: string; body: string; push_class: string | null; link: string | null; recipient: string | null; dedupe_key: string };

function world(options: { launchFails?: boolean } = {}) {
  const root = mkTempDir(dirs, "dc-push-"), repo = makeGitRepo(root, "push-repo"), store = openStore(join(root, "state.db"));
  store.saveApprover("alex", "h".repeat(64), T0);
  const custody = new FakeCustody();
  let logPath = "", pidSeq = 300;
  const host = new DirectChatHost(store, { testOnlyInProcessLaunch: true, stateRoot: join(root, "state"), custody, bootId: () => "boot-1", locateBinary: () => "/fake/claude",
    spawnTurn: i => {
      if (options.launchFails) throw new Error("spawn refused");
      logPath = i.logPath; mkdirSync(dirname(i.logPath), { recursive: true }); writeFileSync(i.logPath, "", { mode: 0o600 });
      const pid = fakePid(pidSeq++); custody.add(pid, pid, "s-" + pid); return { pid, pgid: pid, startIdentity: "s-" + pid };
    } });
  const rows = () => store.handle.prepare("SELECT id, kind, subject, body, push_class, link, recipient, dedupe_key FROM notification WHERE kind LIKE 'direct-chat-%' ORDER BY id").all() as Row[];
  const start = async (prompt = "Review the SECRET-PROMPT site") => {
    const s = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "a".repeat(32), repo, provider: "claude", modelId: "opus", prompt });
    return s;
  };
  const finish = (pid: number | null, lines: unknown[]) => { appendFileSync(logPath, lines.map(l => JSON.stringify(l)).join("\n") + "\n"); if (pid !== null) custody.kill(pid); host.reconcileRunningTurns(); };
  const enroll = (approver = "alex") => store.enrollPushSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/" + approver, p256dh: "B".repeat(87), auth: "a".repeat(22),
    approver, approverGeneration: 1, uaWords: "a phone", vapidFingerprint: "fp-1" } as Parameters<typeof store.enrollPushSubscription>[0], new Date(T0.getTime() - 86_400_000));
  const pairs = () => store.handle.prepare("SELECT p.state, p.last_error, s.approver FROM push_delivery p JOIN push_subscription s ON s.id = p.subscription JOIN notification n ON n.id = p.notification WHERE n.kind LIKE 'direct-chat-%' ORDER BY p.id").all();
  return { store, host, custody, rows, start, finish, enroll, pairs };
}

const DONE = [{ type: "assistant", message: { content: [{ type: "text", text: "Done with the SECRET-REPLY." }] } }, { type: "result", subtype: "success", result: "Done with the SECRET-REPLY." }];
const FAILED = [{ type: "result", subtype: "error_during_execution", is_error: true, result: "SECRET-ERROR blew up" }];

describe("Direct Chat push", () => {
  test("a finished turn pages its owner once, with fixed words and the thread's /direct-chats/<id> link", async () => {
    const w = world();
    try {
      w.enroll();
      const s = await w.start(); expect(s.ok).toBe(true); if (!s.ok) return;
      expect(w.rows()).toEqual([]);
      w.finish(s.turn.pid, DONE);
      expect(w.host.getThread("alex", s.thread.id)!.turns[0]!.status).toBe("completed");
      const rows = w.rows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "direct-chat-finished", push_class: "attention", link: "/direct-chats/" + s.thread.id, recipient: "alex", dedupe_key: "direct-chat:" + s.turn.id });
      w.host.reconcileRunningTurns();
      expect(w.rows()).toHaveLength(1);
      const notification = readNotification(w.store.handle.prepare("SELECT * FROM notification WHERE id = ?").get(rows[0]!.id) as Record<string, unknown>);
      const payload = JSON.parse(buildPushPayload(notification, 1)) as Record<string, unknown>;
      expect(payload).toMatchObject({ title: "Toolroll", body: "a Direct Chat finished", url: "/direct-chats/" + s.thread.id });
      expect(JSON.stringify(payload)).not.toMatch(/SECRET|Review/);
      expect(w.store.seedPushPairs(new Date())).toBe(1);
      expect(w.pairs()).toEqual([{ state: "pending", last_error: null, approver: "alex" }]);
    } finally { w.host.close(); w.store.close(); }
  });

  test("a failed turn pages its owner as a failure, without the error text", async () => {
    const w = world();
    try {
      const s = await w.start(); expect(s.ok).toBe(true); if (!s.ok) return;
      w.finish(s.turn.pid, FAILED);
      expect(w.host.getThread("alex", s.thread.id)!.turns[0]!.status).toBe("failed");
      const rows = w.rows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "direct-chat-failed", push_class: "attention", link: "/direct-chats/" + s.thread.id, recipient: "alex" });
      const notification = readNotification(w.store.handle.prepare("SELECT * FROM notification WHERE id = ?").get(rows[0]!.id) as Record<string, unknown>);
      expect(alertLineOf(notification, null)).toEqual({ body: "a Direct Chat failed", url: "/direct-chats/" + s.thread.id });
      expect(JSON.stringify([rows, alertLineOf(notification, null)])).not.toContain("SECRET");
    } finally { w.host.close(); w.store.close(); }
  });

  test("an agent that never started is a failure too", async () => {
    const w = world({ launchFails: true });
    try {
      const s = await w.start(); expect(s.ok).toBe(false);
      expect(w.rows().map(r => [r.kind, r.push_class])).toEqual([["direct-chat-failed", "attention"]]);
    } finally { w.host.close(); w.store.close(); }
  });

  test("a turn the person stopped pages nobody", async () => {
    const w = world();
    try {
      const s = await w.start(); expect(s.ok).toBe(true); if (!s.ok) return;
      expect(w.host.stopThread("alex", s.thread.id).ok).toBe(true);
      w.custody.kill(s.turn.pid!); w.host.reconcileRunningTurns();
      expect(w.host.getThread("alex", s.thread.id)!.turns[0]!.status).toBe("stopped");
      expect(w.rows()).toEqual([]);
    } finally { w.host.close(); w.store.close(); }
  });

  test("an interrupted turn (ended before any response, not stopped by the person) pages its owner once as a failure, without the error text", async () => {
    const w = world();
    try {
      w.enroll();
      const s = await w.start(); expect(s.ok).toBe(true); if (!s.ok) return;
      w.finish(s.turn.pid, []);
      expect(w.host.getThread("alex", s.thread.id)!.turns[0]!.status).toBe("interrupted");
      const rows = w.rows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "direct-chat-failed", push_class: "attention", link: "/direct-chats/" + s.thread.id, recipient: "alex", dedupe_key: "direct-chat:" + s.turn.id });
      const notification = readNotification(w.store.handle.prepare("SELECT * FROM notification WHERE id = ?").get(rows[0]!.id) as Record<string, unknown>);
      expect(alertLineOf(notification, null)).toEqual({ body: "a Direct Chat failed", url: "/direct-chats/" + s.thread.id });
      expect(JSON.stringify([rows, alertLineOf(notification, null)])).not.toMatch(/SECRET|Review|response/);
      w.host.reconcileRunningTurns();
      expect(w.rows()).toHaveLength(1);
      expect(w.store.seedPushPairs(new Date())).toBe(1);
      expect(w.pairs()).toEqual([{ state: "pending", last_error: null, approver: "alex" }]);
    } finally { w.host.close(); w.store.close(); }
  });

  test("with push off (no subscription) or unsubscribed (retired), nothing is paired for sending", async () => {
    const w = world();
    try {
      const s = await w.start(); expect(s.ok).toBe(true); if (!s.ok) return;
      w.finish(s.turn.pid, DONE);
      expect(w.rows()).toHaveLength(1);
      expect(w.store.seedPushPairs(new Date())).toBe(0);
      expect(w.pairs()).toEqual([]);
    } finally { w.host.close(); w.store.close(); }
    const u = world();
    try {
      const enrolled = u.enroll(); expect(enrolled.ok).toBe(true); if (!enrolled.ok) return;
      u.store.retirePushSubscription(enrolled.id, "gone", new Date());
      const s = await u.start(); expect(s.ok).toBe(true); if (!s.ok) return;
      u.finish(s.turn.pid, DONE);
      expect(u.store.seedPushPairs(new Date())).toBe(0);
      expect(u.pairs()).toEqual([]);
    } finally { u.host.close(); u.store.close(); }
  });

  test("only the chat owner's phone is paged, never another person's", async () => {
    const w = world();
    try {
      w.store.saveApprover("sam", "i".repeat(64), T0);
      w.enroll("alex"); w.enroll("sam");
      const s = await w.start(); expect(s.ok).toBe(true); if (!s.ok) return;
      w.finish(s.turn.pid, DONE);
      w.store.seedPushPairs(new Date());
      expect(w.pairs()).toEqual([{ state: "pending", last_error: null, approver: "alex" }]);
    } finally { w.host.close(); w.store.close(); }
  });

  test("a Direct Chat link that isn't a thread id falls back to the class's own page", () => {
    const base = { id: 9, recipient: "alex", dedupeKey: "direct-chat:x", kind: "direct-chat-finished", subject: "Direct Chat finished", body: "", createdAt: T0.toISOString(),
      pushClass: "attention" as const, resolvedAt: null, scope: "project" as const, project: "/repo", taskRef: null, taskId: null, run: null };
    for (const link of ["/direct-chats/" + "A".repeat(32), "/direct-chats/../settings", "/direct-chats/" + "a".repeat(32) + "/ship", "https://evil.example/", null]) {
      expect(alertLineOf({ ...base, link }, null), String(link)).toEqual({ body: "a Direct Chat finished", url: "/" });
    }
  });
});
