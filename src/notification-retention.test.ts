/**
 * The fixed notification retention (notification-retention.ts): settled progress updates and undeliverable legacy
 * receipts go after 30 days, whole key families at a time, never one a delivery, a claim, a push, a chat batch or an
 * open task still needs; bounded and idempotent. Isolated fixtures only.
 */
import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEGACY_NOTIFICATION_DESTINATION, openStore, type Store } from "./store.js";
import { sweepRetention } from "./retention.js";
import { LEGACY_DESTINATION, LEGACY_SETTLED_RECEIPT, lifecycleWords, notificationLifecyclePreview, sweepNotificationLifecycle } from "./notification-retention.js";

let dir: string, store: Store;
const NOW = new Date("2026-11-29T12:00:00.000Z");
const OLD = new Date("2026-10-01T12:00:00.000Z");
const RECENT = new Date("2026-11-25T12:00:00.000Z");
const REPO = "/repo/shop";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-note-retention-"));
  mkdirSync(join(dir, "evidence"));
  store = openStore(join(dir, "orders.db"));
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

let serial = 0;
/** A placed task; `finished`: cancelled (needs nothing kept), else left queued (open work). */
function task(finished: boolean, at = OLD): { id: string; ref: number } {
  const id = `t-${++serial}`;
  store.createTask({ id, title: id }, at);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, REPO);
  if (finished) store.setTaskState(id, "cancelled", at);
  return { id, ref };
}
/** A lifecycle ping in its exact key shape, as noteLifecycle writes one. */
function ping(ref: number, kind: string, identity: string, ordinal: number, at = OLD, key = `life:${kind}:${identity}:${ordinal}`): number {
  store.enqueueNotification({ dedupeKey: key, kind, subject: `${kind} ${ordinal}`, body: "routine progress", source: { taskRef: ref } }, at);
  return Number(store.handle.prepare("SELECT id FROM notification WHERE dedupe_key = ?").get(key)!["id"]);
}
const deliver = (notification: number, destination: string, fields: Record<string, string | null>) => {
  const columns = Object.keys(fields);
  store.handle.prepare(`INSERT OR REPLACE INTO notification_delivery (notification, destination${columns.map(one => `, ${one}`).join("")}) VALUES (?, ?${columns.map(() => ", ?").join("")})`)
    .run(notification, destination, ...Object.values(fields));
};
const delivered = (notification: number) => deliver(notification, "telegram:1:2:3:1", { delivered_at: OLD.toISOString(), receipt: "telegram:1:2:3" });
const NOTHING = { settled: 0, pings: 0, legacyCleared: 0, bytes: 0, more: false, deferred: { families: 0, pings: 0 } };
const keys = () => store.handle.prepare("SELECT dedupe_key FROM notification ORDER BY id").all().map(row => String(row["dedupe_key"]));

test("settled progress updates of finished tasks older than 30 days go, whole families; anything still needed keeps its family", () => {
  const done = task(true), open = task(false), other = task(true);
  // Finished task, every delivery settled (delivered or skipped): the whole family goes.
  const a1 = ping(done.ref, "run-phase", "r901", 1), a2 = ping(done.ref, "run-phase", "r901", 2);
  delivered(a1); deliver(a2, "telegram:1:2:3:1", { receipt: "skipped:quiet" });
  // One unsettled delivery keeps its whole family, the settled sibling included.
  const b1 = ping(done.ref, "run-phase", "r902", 1), b2 = ping(done.ref, "run-phase", "r902", 2);
  delivered(b1); deliver(b2, "telegram:1:2:3:1", { attempts: "1", last_error: "offline" });
  // A family with a ping younger than 30 days keeps its old ones (the producer counts the family).
  const c1 = ping(done.ref, "run-phase", "r903", 1), c2 = ping(done.ref, "run-phase", "r903", 2, RECENT);
  delivered(c1); delivered(c2);
  // Delivered but claimed right now; a push still pending; a chat batch from the window naming it.
  const claimed = ping(other.ref, "run-started", "r904", 1);
  deliver(claimed, "telegram:1:2:3:1", { delivered_at: OLD.toISOString(), claim_owner: "w-1", claim_expires_at: new Date(NOW.getTime() + 60_000).toISOString() });
  const pushed = ping(other.ref, "run-started", "r905", 1);
  delivered(pushed);
  const subscription = Number(store.handle.prepare(`INSERT INTO push_subscription (endpoint, p256dh, auth, approver, approver_generation, ua_words, vapid_fingerprint, starts_after_notification, created_at)
    VALUES ('https://push.example/1', 'k', 'a', 'alex', 1, 'phone', 'f', 0, ?)`).run(OLD.toISOString()).lastInsertRowid);
  store.handle.prepare("INSERT INTO push_delivery (notification, subscription, state, created_at) VALUES (?, ?, 'pending', ?)").run(pushed, subscription, OLD.toISOString());
  const batched = ping(other.ref, "run-finished", "r906", 1);
  delivered(batched);
  const batch = Number(store.handle.prepare("INSERT INTO chat_batch (destination, opened_at) VALUES ('telegram:1:2:3:1', ?)").run(RECENT.toISOString()).lastInsertRowid);
  store.handle.prepare("INSERT INTO chat_batch_item (batch, task_ref, run, joined_at, notification) VALUES (?, ?, NULL, ?, ?)").run(batch, other.ref, RECENT.toISOString(), batched);
  // An open task's progress stays, settled or not.
  const opened = ping(open.ref, "run-started", "r910", 1);
  delivered(opened);
  // Not the category: a lifecycle kind under a malformed key, and an unknown kind in the key shape. Each keeps its own
  // family too (the malformed one shares no exact family; the unknown kind's family is its own).
  ping(done.ref, "run-phase", "r907", 1, OLD, "life:run-phase:r907:x:1");
  ping(done.ref, "run-later", "r908", 1);
  // A ping that shares an exact family with a malformed row (kind mismatch) never goes: the family isn't whole.
  const d1 = ping(done.ref, "run-phase", "r909", 1);
  delivered(d1);
  store.enqueueNotification({ dedupeKey: "life:run-phase:r909:2", kind: "build-failed", subject: "s", body: "b", source: { taskRef: done.ref } }, OLD);

  const before = new Set(keys());
  const swept = sweepNotificationLifecycle(store, NOW);
  const gone = [...before].filter(key => !keys().includes(key));
  // Every task's own filed ping (created by createTask/placeTask) goes too when its task is finished and nothing is paired.
  expect(gone.filter(key => key.includes(":r9"))).toEqual(["life:run-phase:r901:1", "life:run-phase:r901:2"]);
  for (const kept of [b1, b2, c1, c2, claimed, pushed, batched, opened, d1]) expect(store.handle.prepare("SELECT 1 FROM notification WHERE id = ?").get(kept)).toBeDefined();
  expect(keys()).toEqual(expect.arrayContaining(["life:run-phase:r907:x:1", "life:run-later:r908:1", "life:run-phase:r909:2"]));
  expect(swept.pings).toBe(gone.length);
  expect(store.handle.prepare("SELECT COUNT(*) AS n FROM notification_delivery WHERE notification IN (?, ?)").get(a1, a2)!["n"]).toBe(0);
  // Idempotent: the same moment again removes nothing.
  expect(sweepNotificationLifecycle(store, NOW)).toEqual(NOTHING);

  // Once the failed delivery settles, its whole family goes.
  deliver(b2, "telegram:1:2:3:1", { delivered_at: NOW.toISOString(), receipt: "telegram:9" });
  expect(sweepNotificationLifecycle(store, NOW).pings).toBe(2);
  expect(keys().filter(key => key.includes(":r902:"))).toEqual([]);
});

test("a progress update with no delivery at all goes only while no chat is paired", () => {
  const done = task(true);
  const lone = ping(done.ref, "run-started", "r1", 1);
  store.handle.prepare(`INSERT INTO chat_binding (provider, id, installation, team, app, member, channel, approver, generation, created)
    VALUES ('telegram', 1, 'bot', 'team', 'app', 'member', 'chat', 'alex', 1, ?)`).run(OLD.toISOString());
  sweepNotificationLifecycle(store, NOW);
  expect(store.handle.prepare("SELECT 1 FROM notification WHERE id = ?").get(lone)).toBeDefined();
  store.handle.prepare("UPDATE chat_binding SET revoked = ?").run(NOW.toISOString());
  sweepNotificationLifecycle(store, NOW);
  expect(store.handle.prepare("SELECT 1 FROM notification WHERE id = ?").get(lone)).toBeUndefined();
});

test("legacy single-destination receipts are settled, then cleared once 30 days old; a ping they held becomes eligible", () => {
  expect(LEGACY_DESTINATION).toBe(LEGACY_NOTIFICATION_DESTINATION);
  const done = task(true), open = task(false);
  const life = ping(done.ref, "run-finished", "r1", 1);
  delivered(life); deliver(life, LEGACY_DESTINATION, { attempts: "0" });
  store.enqueueNotification({ dedupeKey: "decision:old", kind: "decision", subject: "s", body: "b" }, OLD);
  store.enqueueNotification({ dedupeKey: "decision:new", kind: "decision", subject: "s", body: "b" }, RECENT);
  store.enqueueNotification({ dedupeKey: "incident:claimed", kind: "git-incident", subject: "s", body: "b", source: { taskRef: open.ref } }, OLD);
  const id = (key: string) => Number(store.handle.prepare("SELECT id FROM notification WHERE dedupe_key = ?").get(key)!["id"]);
  deliver(id("decision:old"), LEGACY_DESTINATION, { last_error: "no chat" });
  deliver(id("decision:new"), LEGACY_DESTINATION, {});
  deliver(id("incident:claimed"), LEGACY_DESTINATION, { claim_owner: "w-1", claim_expires_at: new Date(NOW.getTime() + 60_000).toISOString() });
  expect(notificationLifecyclePreview(store, NOW)).toMatchObject({ settle: 3 });

  const swept = sweepNotificationLifecycle(store, NOW);
  expect(swept.settled).toBe(3);
  // The ping goes (its legacy receipt settled in the same pass); the old decision keeps its row, not the receipt.
  expect(store.handle.prepare("SELECT 1 FROM notification WHERE id = ?").get(life)).toBeUndefined();
  expect(keys()).toEqual(expect.arrayContaining(["decision:old", "decision:new", "incident:claimed"]));
  const legacy = () => store.handle.prepare("SELECT n.dedupe_key AS key, d.receipt AS receipt FROM notification_delivery d JOIN notification n ON n.id = d.notification WHERE d.destination = ? ORDER BY n.id")
    .all(LEGACY_DESTINATION).map(row => [String(row["key"]), row["receipt"]]);
  expect(legacy()).toEqual([["decision:new", LEGACY_SETTLED_RECEIPT], ["incident:claimed", null]]);
  expect(swept.legacyCleared).toBe(1);
  // Idempotent; and the claimed one is settled once its claim lapses.
  expect(sweepNotificationLifecycle(store, NOW)).toEqual(NOTHING);
  const later = new Date(NOW.getTime() + 120_000);
  expect(sweepNotificationLifecycle(store, later)).toMatchObject({ settled: 1, legacyCleared: 1 });
  expect(legacy()).toEqual([["decision:new", LEGACY_SETTLED_RECEIPT]]);
});

test("each step is bounded: whole families up to the batch, the rest on the next pass", () => {
  const done = task(true);
  for (let run = 1; run <= 5; run++) for (let ordinal = 1; ordinal <= 2; ordinal++) delivered(ping(done.ref, "run-phase", `r${run}`, ordinal));
  // Leave only the fixture's families in play.
  store.handle.prepare("DELETE FROM notification WHERE dedupe_key NOT LIKE 'life:run-phase:r%'").run();
  const first = sweepNotificationLifecycle(store, NOW, 3);
  expect(first).toMatchObject({ pings: 2, more: true });
  // Families are never split: every family left is whole.
  const families = new Map<string, number>();
  for (const key of keys()) families.set(key.replace(/\d+$/, ""), (families.get(key.replace(/\d+$/, "")) ?? 0) + 1);
  expect([...families.values()].every(count => count === 2)).toBe(true);
  expect(sweepNotificationLifecycle(store, NOW, 4)).toMatchObject({ pings: 4, more: true });
  expect(sweepNotificationLifecycle(store, NOW, 4)).toMatchObject({ pings: 4, more: false });
  expect(keys()).toEqual([]);
});

test("the daily sweep runs the fixed rule whatever the periods and says what it did in one ledger entry", async () => {
  const done = task(true);
  delivered(ping(done.ref, "run-finished", "r1", 1));
  store.setRetentionPeriod("evidence", null, "alex", NOW);
  const swept = (await sweepRetention(store, join(dir, "evidence"), NOW));
  expect(swept.lifecycle?.pings).toBeGreaterThanOrEqual(1);
  const entry = store.actionLedger({ repos: null }).find(one => one.id === swept.ledgerId)!;
  expect(entry).toMatchObject({ action: "retention sweep", outcome: "removed", source: "policy" });
  expect(entry.detail).toMatch(/progress update/);
  // Nothing left: the next day's sweep writes nothing, as before.
  const again = (await sweepRetention(store, join(dir, "evidence"), new Date(NOW.getTime() + 86_400_000)));
  expect(again).toMatchObject({ ledgerId: null, freed: 0 });
});

test("resolved-notification retention never splits a lifecycle family: the producer's next ping isn't dropped (Codex review)", async () => {
  const placed = task(false);
  const held = () => keys().filter(key => key.startsWith(`life:task-held:t${placed.ref}:`));
  // Held and released a month ago (ordinal 1), and again this week (ordinal 2).
  store.hold(placed.ref, "waiting", null, OLD); store.unhold(placed.ref, {}, OLD);
  store.hold(placed.ref, "waiting", null, RECENT); store.unhold(placed.ref, {}, RECENT);
  expect(held()).toEqual([`life:task-held:t${placed.ref}:1`, `life:task-held:t${placed.ref}:2`]);
  // Putting the task away resolves its updates (store.ts archive); here the old one is resolved the same way.
  store.handle.prepare("UPDATE notification SET resolved_at = ? WHERE dedupe_key = ?").run(OLD.toISOString(), `life:task-held:t${placed.ref}:1`);
  store.setRetentionPeriod("notifications", 30, "alex", NOW);
  (await sweepRetention(store, join(dir, "evidence"), NOW));
  // Ordinal 1 stays: deleting it would make the producer count one, number the next ping 2, and collide.
  expect(held()).toHaveLength(2);
  store.hold(placed.ref, "waiting", null, NOW);
  expect(held()).toEqual([1, 2, 3].map(n => `life:task-held:t${placed.ref}:${n}`));
});

test("a family larger than the batch is held over and reported, never deleted in part (Codex review)", () => {
  const done = task(true);
  for (let ordinal = 1; ordinal <= 7; ordinal++) delivered(ping(done.ref, "check-progress", "r50", ordinal));
  for (let ordinal = 1; ordinal <= 2; ordinal++) delivered(ping(done.ref, "run-phase", "r51", ordinal));
  store.handle.prepare("DELETE FROM notification WHERE dedupe_key NOT LIKE 'life:check-progress:r50:%' AND dedupe_key NOT LIKE 'life:run-phase:r51:%'").run();
  const swept = sweepNotificationLifecycle(store, NOW, 2);
  // The small family goes; the family of 7 stays whole and is reported.
  expect(swept).toMatchObject({ pings: 2, deferred: { families: 1, pings: 7 } });
  expect(keys().filter(key => key.startsWith("life:check-progress:r50:"))).toHaveLength(7);
  expect(keys().filter(key => key.startsWith("life:run-phase:r51:"))).toEqual([]);
  expect(lifecycleWords(swept)).toContain("1 progress update family (7 updates) held over");
});
