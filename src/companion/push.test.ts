import { phoneNeedsCount } from "./counts.js";
import { openingFor, recordThreadOpening } from "../thread-opening.js";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { captureRunLiveDetail, openStore, type Store } from "../store.js";
import { workIndexPage } from "../work-index.js";
import { attemptKeyOf, ingestStatus, recordAgentTurn } from "../agent-board.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { FLUSH_MS } from "../request-budget.js";
import { pushPass } from "../push.js";
import {
  APNS_PRODUCTION_AUTHORITY,
  APNS_SANDBOX_AUTHORITY,
  DEFAULT_APNS_BUNDLE_ID,
  DEFAULT_APNS_TEAM_ID,
  type ApnsRequest,
  type ApnsResponse,
} from "../apns-push.js";
import type { PresenceSnapshot } from "../presence-hold.js";
import { CompanionDaemonEngine, PUSH_REGISTER_FEATURE } from "./daemon.js";
import { retireCompanionOnRestore } from "./store.js";
import {
  ApnsPushCoordinator,
  createCompanionPush,
  listActivePushTokens,
  runAlertOf,
  setStoreApnsCoordinator,
} from "./push.js";
import { EngineWire, PairingPhone, PhoneSession, type PairedPhone } from "../../test/companion-phone.js";

const dirs: string[] = [];
const stores: Store[] = [];
const engines: CompanionDaemonEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()!.handleRelayDisconnected();
  while (stores.length > 0) stores.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const BINDING = "owner:s";
const ALERT_TOKEN = "a".repeat(64);
const LA_TOKEN = "b".repeat(128);

function makePem(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

function setupHarness(nowRef: { value: number }) {
  const dir = mkdtempSync(join(tmpdir(), "toolroll-companion-push-"));
  dirs.push(dir);
  const store = openStore(join(dir, "toolroll.db"));
  stores.push(store);
  const added = addApprover(store, "owner", new Date(nowRef.value));
  if (!added.ok) throw new Error("approver");
  const push = createCompanionPush({ store, nowMs: () => nowRef.value });
  const engine = new CompanionDaemonEngine({
    store,
    nowMs: () => nowRef.value,
    paths: () => [{ kind: "direct", url: "ws://192.168.1.20:4199/v1/direct" }],
    handlers: {
      deviceHello: p => ({ deviceId: p.deviceId }),
      workRows: () => ({ rows: [] }),
      taskSteps: () => ({ steps: [] }),
      taskDiff: () => ({ files: [] }),
      taskApprovalRead: () => ({ terms: [] }),
      runWindowRead: () => ({}),
    },
    push,
  });
  engines.push(engine);

  const pair = async (name = "owner"): Promise<PairedPhone> => {
    const started = engine.startPairing(name, BINDING, store.accountOf(name)!.generation);
    if (!started.ok) throw new Error(started.error);
    const phone = await PairingPhone.scan(started.qr, EngineWire.open(engine, "pair", started.qr.pairSessionId));
    await phone.ready();
    await engine.confirmPairing(started.qr.pairSessionId, BINDING);
    const outcome = await phone.answer(1);
    if (outcome === null || !outcome.ok) throw new Error("no outcome");
    const paired = phone.paired(outcome.result);
    await phone.done(paired.deviceId);
    await phone.answer(3);
    return paired;
  };

  return { dir, store, engine, pair, ownerToken: added.token };
}

describe("companion push.register.v1 RPC & token lifecycle", () => {
  test("advertises push.register.v1, stores/updates/unregisters alert and liveactivity tokens, never echoes raw token, wipes on revoke/restore", async () => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { store, engine, pair } = setupHarness(nowRef);
    const phone = await pair();
    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));

    const hello = await session.call("device.hello");
    expect(hello).toMatchObject({ ok: true, result: { features: [PUSH_REGISTER_FEATURE] } });

    // Register alert token (sandbox: true)
    const regAlert = await session.call("push.register.v1", {
      kind: "alert",
      tokenHex: ALERT_TOKEN.toUpperCase(),
      sandbox: true,
    });
    expect(regAlert).toEqual({
      ok: true,
      result: { ok: true, registered: true, kind: "alert", activityId: null, sandbox: true },
    });
    // Ensure raw token is never echoed back
    expect(JSON.stringify(regAlert)).not.toContain(ALERT_TOKEN);

    // Register liveactivity token
    const regLa = await session.call("push.register.v1", {
      kind: "liveactivity",
      tokenHex: LA_TOKEN,
      activityId: "act-1",
      sandbox: false,
    });
    expect(regLa).toEqual({
      ok: true,
      result: { ok: true, registered: true, kind: "liveactivity", activityId: "act-1", sandbox: false },
    });

    const active = listActivePushTokens(store);
    expect(active).toHaveLength(2);
    expect(active.find(t => t.kind === "alert")).toMatchObject({
      deviceId: phone.deviceId,
      tokenHex: ALERT_TOKEN,
      sandbox: true,
    });
    expect(active.find(t => t.kind === "liveactivity")).toMatchObject({
      deviceId: phone.deviceId,
      tokenHex: LA_TOKEN,
      activityId: "act-1",
      sandbox: false,
    });

    // Reject malformed token
    const bad = await session.call("push.register.v1", { kind: "alert", tokenHex: "not-hex" });
    expect(bad).toMatchObject({ ok: false, code: "invalid_params" });

    // Reject liveactivity without activityId
    const missingAct = await session.call("push.register.v1", { kind: "liveactivity", tokenHex: LA_TOKEN });
    expect(missingAct).toMatchObject({ ok: false, code: "invalid_params" });

    // Unregister liveactivity token
    const unreg = await session.call("push.register.v1", {
      action: "unregister",
      kind: "liveactivity",
      activityId: "act-1",
    });
    expect(unreg).toEqual({
      ok: true,
      result: { ok: true, registered: false, removed: 1, kind: "liveactivity", activityId: "act-1" },
    });
    expect(listActivePushTokens(store, { kind: "liveactivity" })).toHaveLength(0);

    // Revoking device deletes its push tokens
    engine.revokeDevice(phone.deviceId, "removed");
    expect(store.handle.prepare("SELECT * FROM companion_push_token").all()).toEqual([]);

    // Restore wipes push tokens (ADR 0001)
    const phone2 = await pair();
    const s2 = await PhoneSession.connect(phone2, EngineWire.open(engine, "device", phone2.deviceId));
    await s2.call("device.hello");
    await s2.call("push.register.v1", { kind: "alert", tokenHex: ALERT_TOKEN });
    expect(store.handle.prepare("SELECT * FROM companion_push_token").all()).toHaveLength(1);
    retireCompanionOnRestore(store.handle);
    expect(store.handle.prepare("SELECT * FROM companion_push_token").all()).toEqual([]);
  });
});

describe("PresenceHold -> APNs Alert -> Silent Withdrawal -> Live Activity -> Auto-Prune", () => {
  test.each([false, true])("away from Mac delivers an alert and resolving sends a silent withdrawal (encrypted %s)", async encrypted => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { dir, store, engine, pair } = setupHarness(nowRef);
    const phone = await pair();
    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await session.call("device.hello");
    await session.call("push.register.v1", { kind: "alert", tokenHex: ALERT_TOKEN, sandbox: false });

    const requests: ApnsRequest[] = [];
    const coordinator = new ApnsPushCoordinator({
      store, encrypted,
      config: {
        keyId: "KEYID12345",
        teamId: DEFAULT_APNS_TEAM_ID,
        bundleId: DEFAULT_APNS_BUNDLE_ID,
        privateKeyPem: makePem(),
      },
      clock: () => nowRef.value,
      probe: () => ({ screenLocked: true, idleMs: 600_000 }),
      transport: async req => {
        requests.push(req);
        return { status: 200, apnsId: `id-${requests.length}`, reason: null };
      },
    });
    setStoreApnsCoordinator(store, coordinator);

    // Enqueue a decision notification after pairing
    nowRef.value += 1_000;
    store.enqueueNotification(
      { dedupeKey: "dec:1", kind: "decision", subject: "Approve deploy", body: "Deploy v2?", pushClass: "decision", link: "/d/1" },
      new Date(nowRef.value),
    );
    const notif = store.listNotifications("pending")[0]!;
    await session.call("push.register.v1", { kind: "alert", tokenHex: ALERT_TOKEN, onlyWhenNeeded: true });
    expect(listActivePushTokens(store, { kind: "alert" })).toMatchObject([{ onlyWhenNeeded: true }]);
    store.enqueueNotification({ dedupeKey: "progress:1", kind: "check-progress", subject: "Checks", body: "Working" }, new Date(nowRef.value));


    const report = await pushPass(store, { configDir: dir, clock: () => new Date(nowRef.value), apns: coordinator });
    expect(report.apns).toMatchObject({ sent: 1, held: 0, withdrawn: 0 });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.authority).toBe(APNS_PRODUCTION_AUTHORITY);
    expect(requests[0]!.headers["apns-push-type"]).toBe("alert");
    if (encrypted) {
      expect(requests[0]!.headers["apns-collapse-id"]).toMatch(/^[\w-]{22}$/);
      expect(JSON.parse(requests[0]!.body)).toEqual({
        aps: { "mutable-content": 1, alert: { title: "Toolroll", body: "Update from your Mac" } },
        tr_v: 1, tr_mid: phone.qr.machineId, tr_ct: expect.stringMatching(/^[A-Za-z0-9+/]{1403}=$/),
      });
    } else expect(requests[0]!.headers["apns-collapse-id"]).toBe(String(notif.id));

    // User answers on Mac/Web -> resolveEpisode triggers immediate silent withdrawal!
    nowRef.value += 2_000;
    store.resolveEpisode("dec:1", new Date(nowRef.value));
    // Flush microtasks for immediate async withdrawal
    await new Promise(resolve => setImmediate(resolve));

    expect(requests).toHaveLength(2);
    expect(requests[1]!.headers["apns-push-type"]).toBe("background");
    expect(requests[1]!.headers["apns-priority"]).toBe("5");
    if (encrypted) {
      expect(requests[1]!.headers["apns-collapse-id"]).toMatch(/^[\w-]{22}$/);
      expect(JSON.parse(requests[1]!.body)).toEqual({
        aps: { "content-available": 1 }, tr_v: 1, tr_mid: phone.qr.machineId, tr_ct: expect.any(String),
      });
    } else {
      expect(requests[1]!.headers["apns-collapse-id"]).toBe(String(notif.id));
      expect(JSON.parse(requests[1]!.body)).toMatchObject({
        aps: { "content-available": 1 },
        withdrawId: String(notif.id),
      });
    }
  });

  test.each(["owner", "someone-else"])("decision 65 reaches the phone after 64 unresolved asks for %s", async recipient => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { store, engine, pair } = setupHarness(nowRef);
    const phone = await pair();
    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await session.call("device.hello");
    await session.call("push.register.v1", { kind: "alert", tokenHex: ALERT_TOKEN });
    const delivered: string[] = [];
    const coordinator = new ApnsPushCoordinator({
      store, config: { keyId: "KEYID12345", teamId: DEFAULT_APNS_TEAM_ID, bundleId: DEFAULT_APNS_BUNDLE_ID, privateKeyPem: makePem() },
      clock: () => nowRef.value, probe: () => ({ screenLocked: true, idleMs: 600_000 }),
      transport: async req => {
        delivered.push(store.notificationById(Number(req.headers["apns-collapse-id"]))!.dedupeKey);
        return { status: 200, apnsId: "ok", reason: null };
      },
    });
    const now = new Date(++nowRef.value);
    for (let i = 1; i <= 64; i++) {
      store.enqueueNotification({ dedupeKey: `ask:${i}`, kind: "lead-ask", recipient, subject: "Reply", body: "", pushClass: "attention" }, now);
    }
    await coordinator.pass();
    expect(delivered).toHaveLength(recipient === "owner" ? 64 : 0);
    delivered.length = 0;
    store.enqueueNotification({ dedupeKey: "decision:65", kind: "decision", recipient: "owner", subject: "Approve", body: "", pushClass: "decision" }, now);
    await coordinator.pass();
    await coordinator.pass();
    expect(delivered).toEqual(["decision:65"]);
  });

  test.each([false, true])("a blocker reaches only an opted-in alert preview (showTitles %s)", async showTitles => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { store, engine, pair } = setupHarness(nowRef);
    const phone = await pair();
    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await session.call("device.hello");
    await session.call("push.register.v1", { kind: "alert", tokenHex: ALERT_TOKEN, onlyWhenNeeded: false });
    const bodies: string[] = [], alerts: string[] = [];
    const coordinator = new ApnsPushCoordinator({
      store, config: { keyId: "KEYID12345", teamId: DEFAULT_APNS_TEAM_ID, bundleId: DEFAULT_APNS_BUNDLE_ID, privateKeyPem: makePem(), showTitles },
      clock: () => nowRef.value, probe: () => ({ screenLocked: true, idleMs: 600_000 }),
      transport: async req => {
        alerts.push(req.body);
        bodies.push(JSON.parse(req.body).aps.alert.body);
        return { status: 200, apnsId: "ok", reason: null };
      },
    });
    const now = new Date(++nowRef.value);
    store.createTask({ id: "t-watch", title: "Check the clock" }, now);
    const taskRef = store.refFor("built-in", "t-watch").id;
    store.placeTask(taskRef, "/projects/shop");
    const run = store.startRun({ taskRef, leaseId: "lease", runner: "worker", branch: "timer", worktree: "/projects/shop", now,
      route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });
    const attemptKey = attemptKeyOf(store, run)!;
    recordAgentTurn(store, { run, attemptKey, state: "busy", at: now });
    captureRunLiveDetail(store, run, true, now);
    const started = store.listNotifications("pending").find(row => row.run === run && row.kind === "run-started")!;
    for (const text of ["Status: Git push origin fake", "2/4 · Echo fake", "Basic: ZmFrZUZha2VGYWtl", "echo private-command"]) {
      store.handle.prepare("UPDATE agent_now SET intent_text=?, intent_at=? WHERE run=?").run(text, now.toISOString(), run);
      expect(runAlertOf(store, started, now)?.detailedBody).not.toContain(text);
    }
    await coordinator.pass();
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.join(" ")).not.toContain("private-command");
    store.setRunPhase(run, "agent-running", new Date(++nowRef.value));
    ingestStatus(store, run, attemptKey, { nextOffset: 1, lines: [{ status: "blocked", note: "waiting on CI token" }] }, now);
    await coordinator.pass();
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.some(body => body.includes("waiting on CI token"))).toBe(showTitles);
    for (const raw of alerts) {
      const payload = JSON.parse(raw);
      expect(payload.taskScope).toBe(createHash("sha256").update(phone.deviceId + ":" + payload.notificationId).digest("hex").slice(0, 24));
      expect(payload).not.toHaveProperty("alertScope");
    }
    expect(bodies.join(" ")).not.toMatch(/Work (started|finished|in progress)/);
    expect(bodies.some(body => body.endsWith(" · just now"))).toBe(true);
    store.enqueueNotification({ dedupeKey: "clock-ask", kind: "task-ask", subject: "Timing",
      body: "Keep the clock?", pushClass: "attention", source: { taskRef } }, now);
    await coordinator.pass();
    const id = store.listNotifications("pending").find(row => row.dedupeKey === "clock-ask")!.id;
    const payload = alerts.map(raw => JSON.parse(raw)).find(one => one.notificationId === String(id));
    expect(payload).toEqual({
      notificationId: String(id), taskId: "t-watch", url: "/n/" + taskRef,
      taskScope: createHash("sha256").update(phone.deviceId + ":" + id).digest("hex").slice(0, 24),
      aps: { alert: showTitles ? { title: "Timing", body: "Keep the clock?" } : { title: "Toolroll", body: "#" + taskRef + " has a question" },
        sound: "default", category: "TOOLROLL_DECISION", "interruption-level": "time-sensitive", "thread-id": "toolroll",
        badge: phoneNeedsCount(store, "owner", now) },
    });
    store.enqueueNotification({ dedupeKey: "flow-card:3:teammate-q:9:owner", kind: "flow-card", subject: "Question",
      body: "A prefix without its original", pushClass: "attention", source: { taskRef } }, new Date(++nowRef.value));
    await coordinator.pass();
    expect(bodies.join(" ")).not.toContain("A prefix without its original");
    expect(bodies.some(body => body.includes("contents are hidden"))).toBe(showTitles);
    const start = bodies.length;
    store.enqueueNotification({ dedupeKey: "flow-card:3:legacy:owner", kind: "flow-card", subject: "Question",
      body: "Refund receipt? Why: ghp_" + "fixture42".repeat(4), pushClass: "attention", source: { taskRef } }, new Date(++nowRef.value));
    const legacy = "flow-card:3:legacy:owner";
    expect(store.handle.prepare("SELECT body FROM notification WHERE dedupe_key=?").get(legacy)?.["body"]).toContain("contents are hidden");
    store.handle.prepare("UPDATE notification SET body=? WHERE dedupe_key=?").run("Refund receipt? Why: [redacted: github-token]", legacy);
    await coordinator.pass();
    expect(bodies.length).toBeGreaterThan(start);
    expect(bodies.slice(start).join(" ")).not.toMatch(/Refund receipt|ghp_/);
    expect(bodies.slice(start).some(body => body.includes("contents are hidden"))).toBe(showTitles);
  });

  test("opening a shared ask withdraws only this person's copies and preserves later alerts across restart", async () => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { dir, store, engine, pair, ownerToken } = setupHarness(nowRef);
    const now = new Date(nowRef.value);
    expect(addApprover(store, "bea", now, { name: "owner", token: ownerToken }).ok).toBe(true);
    const other = "c".repeat(64);
    for (const tokenHex of [ALERT_TOKEN, "b".repeat(64), other]) {
      const phone = await pair(tokenHex === other ? "bea" : "owner");
      const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
      await session.call("device.hello");
      expect((await session.call("push.register.v1", { kind: "alert", tokenHex })).ok).toBe(true);
    }
    const requests: ApnsRequest[] = [];
    let away = true, failOne = false, active = 0, peak = 0;
    const start = (database = store) => new ApnsPushCoordinator({
      store: database, config: { keyId: "KEYID12345", teamId: DEFAULT_APNS_TEAM_ID, bundleId: DEFAULT_APNS_BUNDLE_ID, privateKeyPem: makePem() },
      clock: () => nowRef.value, probe: () => ({ screenLocked: away, idleMs: away ? 600_000 : 0 }),
      transport: async req => {
        requests.push(req);
        if (JSON.parse(req.body).withdrawId) {
          peak = Math.max(peak, ++active);
          await Promise.resolve();
          active--;
          if (failOne) {
            failOne = false;
            return { status: 503, apnsId: null, reason: "ServiceUnavailable" };
          }
        }
        return { status: 200, apnsId: "ok", reason: null };
      },
    });
    const coordinator = start();
    store.createTask({ id: "t-share", title: "Upload" }, now);
    const taskRef = store.refFor("built-in", "t-share").id;
    store.placeTask(taskRef, "/projects/shop");
    store.setTaskState("t-share", "failed", now);
    expect(phoneNeedsCount(store, "owner", now)).toBe(1);
    const ask = (dedupeKey: string) => store.enqueueNotification({ dedupeKey, kind: "task-ask",
      subject: "Upload?", body: "Confirm upload", pushClass: "attention", source: { taskRef } }, now);
    const load = () => openingFor(store, "owner", "task:t-share", now, null).opening!;
    const open = (token: string) => recordThreadOpening(store, { name: "owner", generation: store.accountOf("owner")!.generation },
      "task:t-share", token, now, {}, () => true, () => true);
    ask("first");
    expect(await coordinator.pass()).toMatchObject({ sent: 3 });
    const scopes = new Set<string>();
    for (const { body } of requests) {
      const payload = JSON.parse(body);
      expect(payload).toMatchObject({ taskScope: expect.stringMatching(/^[0-9a-f]{24}$/), taskId: "t-share", url: "/n/" + taskRef });
      expect(payload).not.toHaveProperty("alertScope");
      scopes.add(payload.taskScope);
    }
    expect(scopes.size).toBe(3);
    const token = load();
    for (let i = 0; i < 2050; i++) load();
    ask("next");
    requests.length = 0;
    expect(open(token)?.changed).toBe(true);
    expect(phoneNeedsCount(store, "owner", now)).toBe(1);
    expect(load().split("|")[1]).not.toBe(token.split("|")[1]);
    expect(phoneNeedsCount(store, "bea", now)).toBe(1);
    expect(open(token)?.changed).toBe(false);
    expect(await coordinator.pass()).toMatchObject({ withdrawn: 2, sent: 3 });
    expect(requests.filter(r => r.path.endsWith(other))).toHaveLength(1);
    expect(requests.filter(r => JSON.parse(r.body).withdrawId).map(r => JSON.parse(r.body).aps.badge)).toEqual([1, 1]);
    away = false;
    ask("held");
    expect(await coordinator.pass()).toMatchObject({ held: 3 });
    expect(open(load())?.changed).toBe(true);
    expect(open(token)?.changed).toBe(false);
    expect(await coordinator.pass()).toMatchObject({ cancelled: 2, withdrawn: 4 });
    expect(store.listNotifications("pending").filter(row => row.kind === "task-ask")).toHaveLength(3);
    away = true;
    requests.length = 0;
    const reopened = openStore(join(dir, "toolroll.db"));
    stores.push(reopened);
    const restarted = start(reopened);
    failOne = true;
    expect(await restarted.pass()).toMatchObject({ sent: 3, withdrawn: 5, failed: 1 });
    expect(requests[0]?.headers["apns-push-type"]).toBe("alert");
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(await restarted.pass()).toMatchObject({ sent: 0, withdrawn: 1 });
    for (const req of requests) expect(req.headers["apns-push-type"]).toBe(req.path.endsWith(other) ? "alert" : "background");
    ask("again");
    expect(await restarted.pass()).toMatchObject({ sent: 3, withdrawn: 0 });
    away = false;
    const replay = start(reopened);
    expect(await replay.pass()).toMatchObject({ held: 6, withdrawn: 6 });
    expect(open(load())?.changed).toBe(true);
    expect(await replay.pass()).toMatchObject({ cancelled: 2, withdrawn: 2 });

    // The device still stands. Only the project has gone out of view.
    requests.length = 0;
    reopened.handle.prepare("UPDATE approver SET projects_json = ? WHERE name='bea'").run(JSON.stringify(["/projects/other"]));
    expect(await restarted.withdrawOpened(now, "bea")).toMatchObject({ withdrawn: 4 });
    const removals = requests.filter(req => req.path.endsWith(other));
    expect(removals).toHaveLength(4);
    for (const request of removals) expect(JSON.parse(request.body)).toEqual({
      withdrawId: expect.any(String), aps: { "content-available": 1, badge: 0 },
    });
    expect(await restarted.withdrawOpened(now, "bea")).toMatchObject({ withdrawn: 0 });
  });

  test("two phones on one account get the same decisions and asks but only one gets progress and completions", async () => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { store, engine, pair } = setupHarness(nowRef);
    const quiet = "b".repeat(64);
    for (const tokenHex of [ALERT_TOKEN, quiet]) {
      const phone = await pair();
      const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
      await session.call("device.hello");
      await session.call("push.register.v1", { kind: "alert", tokenHex, onlyWhenNeeded: tokenHex === quiet });
    }
    const requests: ApnsRequest[] = [];
    const coordinator = new ApnsPushCoordinator({
      store, config: { keyId: "KEYID12345", teamId: DEFAULT_APNS_TEAM_ID, bundleId: DEFAULT_APNS_BUNDLE_ID, privateKeyPem: makePem() },
      clock: () => nowRef.value, probe: () => ({ screenLocked: true, idleMs: 600_000 }),
      transport: async req => { requests.push(req); return { status: 200, apnsId: "ok", reason: null }; },
    });
    nowRef.value += 1000;
    const actions = ["decision", "task-ask", "lead-ask", "budget-alert"] as const;
    const routine = ["check-progress", "run-started", "run-phase", "turn-finished"];
    for (const kind of actions) {
      store.enqueueNotification({ dedupeKey: kind, kind, recipient: "owner", subject: kind, body: "Details",
        pushClass: kind === "decision" ? "decision" : "attention" }, new Date(nowRef.value));
    }
    for (const kind of routine) {
      store.enqueueNotification({ dedupeKey: kind, kind, recipient: "owner", subject: kind, body: "Details" }, new Date(nowRef.value));
    }
    store.enqueueNotification({ dedupeKey: "life:run-finished:r1:1", kind: "run-finished", subject: "Ready", body: "" }, new Date(nowRef.value));
    const needed = [...actions, "run-finished"];
    await coordinator.pass();
    const received = (token: string) => requests.filter(req => req.path.endsWith(token))
      .map(req => store.notificationById(Number(req.headers["apns-collapse-id"]))!.kind).sort();
    expect(received(ALERT_TOKEN)).toEqual([...needed, ...routine].sort());
    expect(received(quiet)).toEqual(needed.sort());
  });

  test("a budget alert opens its month on Spend, through the same line rule as web push", async () => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { dir, store, engine, pair } = setupHarness(nowRef);
    const phone = await pair();
    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await session.call("device.hello");
    await session.call("push.register.v1", { kind: "alert", tokenHex: ALERT_TOKEN, sandbox: false });
    const requests: ApnsRequest[] = [];
    const coordinator = new ApnsPushCoordinator({
      store,
      config: { showTitles: true, keyId: "KEYID12345", teamId: DEFAULT_APNS_TEAM_ID, bundleId: DEFAULT_APNS_BUNDLE_ID, privateKeyPem: makePem() },
      clock: () => nowRef.value,
      probe: () => ({ screenLocked: true, idleMs: 600_000 }),
      transport: async req => {
        requests.push(req);
        return { status: 200, apnsId: `id-${requests.length}`, reason: null };
      },
    });
    nowRef.value += 1_000;
    store.enqueueNotification(
      { dedupeKey: "budget:2026-12:80", kind: "budget-alert", subject: "Spend", body: "80% of the monthly budget", pushClass: "attention", link: "/spend?month=2026-12" },
      new Date(nowRef.value),
    );
    const report = await pushPass(store, { configDir: dir, clock: () => new Date(nowRef.value), apns: coordinator });
    expect(report.apns).toMatchObject({ sent: 1 });
    expect(JSON.parse(requests[0]!.body)).toMatchObject({ url: "/spend?month=2026-12" });
    nowRef.value += 1_000;
    store.enqueueNotification({ dedupeKey: "backup", kind: "backup-failed", subject: "Private project", body: "Private path",
      link: "https://evil.example", source: { installation: true }, pushClass: "attention" }, new Date(nowRef.value));
    await coordinator.pass();
    const payload = JSON.parse(requests[1]!.body);
    expect(payload).toMatchObject({ url: "/?alert=" + payload.notificationId, alertScope: expect.stringMatching(/^[0-9a-f]{24}$/) });
    expect(requests[1]!.body).not.toMatch(/Private|evil|taskId/);
  });

  test("at Mac holds alert; answering before flush produces zero buzz; locking Mac flushes held alert", async () => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { dir, store, engine, pair } = setupHarness(nowRef);
    const phone = await pair();
    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await session.call("device.hello");
    await session.call("push.register.v1", { kind: "alert", tokenHex: ALERT_TOKEN, sandbox: true });

    let presence: PresenceSnapshot = { screenLocked: false, idleMs: 10_000 };
    const requests: ApnsRequest[] = [];
    const coordinator = new ApnsPushCoordinator({
      store,
      config: {
        keyId: "KEYID12345",
        teamId: DEFAULT_APNS_TEAM_ID,
        bundleId: DEFAULT_APNS_BUNDLE_ID,
        privateKeyPem: makePem(),
      },
      clock: () => nowRef.value,
      probe: () => presence,
      transport: async req => {
        requests.push(req);
        return { status: 200, apnsId: `id-${requests.length}`, reason: null };
      },
    });
    setStoreApnsCoordinator(store, coordinator);

    nowRef.value += 1_000;
    store.enqueueNotification(
      { dedupeKey: "dec:held-cancel", kind: "decision", subject: "Q1", body: "B1", pushClass: "decision" },
      new Date(nowRef.value),
    );
    store.enqueueNotification(
      { dedupeKey: "dec:held-flush", kind: "decision", subject: "Q2", body: "B2", pushClass: "decision" },
      new Date(nowRef.value),
    );

    const r1 = await pushPass(store, { configDir: dir, clock: () => new Date(nowRef.value), apns: coordinator });
    expect(r1.apns).toMatchObject({ sent: 0, held: 2 });
    expect(requests).toHaveLength(0);

    // Answer Q1 on Mac while held -> zero buzz!
    nowRef.value += 5_000;
    store.resolveEpisode("dec:held-cancel", new Date(nowRef.value));
    await new Promise(resolve => setImmediate(resolve));
    expect(requests).toHaveLength(0);

    // User locks Mac and walks away -> Q2 flushes immediately!
    nowRef.value += 5_000;
    presence = { screenLocked: true, idleMs: 20_000 };
    const r2 = await pushPass(store, { configDir: dir, clock: () => new Date(nowRef.value), apns: coordinator });
    expect(r2.apns).toMatchObject({ flushed: 1, sent: 0 });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.authority).toBe(APNS_SANDBOX_AUTHORITY);
  });

  test("a push reaches only an account that can open its project, and a held alert is re-proved when it flushes", async () => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { dir, store, engine, pair, ownerToken } = setupHarness(nowRef);
    const second = addApprover(store, "sam", new Date(nowRef.value), { name: "owner", token: ownerToken });
    if (!second.ok) throw new Error("second approver");
    const limited = store.setAccountProjects("owner", ["/repo/a"], "sam", new Date(nowRef.value));
    expect(limited).toEqual({ ok: true });
    const phone = await pair();
    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await session.call("device.hello");
    await session.call("push.register.v1", { kind: "alert", tokenHex: ALERT_TOKEN, sandbox: false });

    let presence: PresenceSnapshot = { screenLocked: false, idleMs: 10_000 };
    const requests: ApnsRequest[] = [];
    const coordinator = new ApnsPushCoordinator({
      store,
      config: { keyId: "KEYID12345", teamId: DEFAULT_APNS_TEAM_ID, bundleId: DEFAULT_APNS_BUNDLE_ID, privateKeyPem: makePem() },
      clock: () => nowRef.value,
      probe: () => presence,
      transport: async req => {
        requests.push(req);
        return { status: 200, apnsId: `id-${requests.length}`, reason: null };
      },
    });
    setStoreApnsCoordinator(store, coordinator);

    // Another project's decision never reaches this phone, held or sent; its own project's is held while at the Mac.
    nowRef.value += 1_000;
    store.enqueueNotification({ dedupeKey: "dec:other", kind: "decision", subject: "Project B secret title", body: "B", pushClass: "decision", source: { project: "/repo/b" } }, new Date(nowRef.value));
    store.enqueueNotification({ dedupeKey: "dec:own", kind: "decision", subject: "Q own", body: "A", pushClass: "decision", source: { project: "/repo/a" } }, new Date(nowRef.value));
    const r1 = await pushPass(store, { configDir: dir, clock: () => new Date(nowRef.value), apns: coordinator });
    expect(r1.apns).toMatchObject({ sent: 0, held: 1 });

    // The phone is retired while its alert is held (an account rotation marks it revoked without removing the token
    // row): when the Mac locks, the held alert is dropped, not sent.
    store.handle.prepare("UPDATE companion_paired_device SET revoked_at = ?, revoked_reason = 'removed' WHERE device_id = ?").run(new Date(nowRef.value).toISOString(), phone.deviceId);
    nowRef.value += 5_000;
    presence = { screenLocked: true, idleMs: 20_000 };
    await pushPass(store, { configDir: dir, clock: () => new Date(nowRef.value), apns: coordinator });
    expect(requests).toHaveLength(0);
    expect(requests.map(one => one.body).join("\n")).not.toContain("Project B secret title");
  });

  test("a withdrawal goes only to a phone that still stands, with its own account's badge", async () => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { dir, store, engine, pair } = setupHarness(nowRef);
    const phone = await pair();
    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await session.call("device.hello");
    await session.call("push.register.v1", { kind: "alert", tokenHex: ALERT_TOKEN, sandbox: false });
    const requests: ApnsRequest[] = [];
    const coordinator = new ApnsPushCoordinator({
      store,
      config: { keyId: "KEYID12345", teamId: DEFAULT_APNS_TEAM_ID, bundleId: DEFAULT_APNS_BUNDLE_ID, privateKeyPem: makePem() },
      clock: () => nowRef.value,
      probe: () => ({ screenLocked: true, idleMs: 600_000 }),
      transport: async req => {
        requests.push(req);
        return { status: 200, apnsId: `id-${requests.length}`, reason: null };
      },
    });
    setStoreApnsCoordinator(store, coordinator);
    nowRef.value += 1_000;
    store.enqueueNotification({ dedupeKey: "dec:w", kind: "decision", subject: "W", body: "W", pushClass: "decision" }, new Date(nowRef.value));
    await pushPass(store, { configDir: dir, clock: () => new Date(nowRef.value), apns: coordinator });
    expect(requests).toHaveLength(1);

    // Retired after the alert was delivered: answering it elsewhere sends that phone nothing more.
    store.handle.prepare("UPDATE companion_paired_device SET revoked_at = ?, revoked_reason = 'removed' WHERE device_id = ?").run(new Date(nowRef.value).toISOString(), phone.deviceId);
    nowRef.value += 1_000;
    expect(await coordinator.withdrawNotification(store.listNotifications("pending")[0]?.id ?? store.notificationById(1)!.id)).toMatchObject({ withdrawn: 0 });
    expect(requests).toHaveLength(1);
  });

  test("Live Activity push & 410 Unregistered auto-prunes token from SQLite", async () => {
    const nowRef = { value: Date.parse("2026-12-01T12:00:00Z") };
    const { dir, store, engine, pair } = setupHarness(nowRef);
    const phone = await pair();
    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await session.call("device.hello");
    await session.call("push.register.v1", {
      kind: "liveactivity",
      tokenHex: LA_TOKEN,
      activityId: "act-42",
      sandbox: false,
    });

    let nextResponse: ApnsResponse = { status: 200, apnsId: "la-1", reason: null };
    const requests: ApnsRequest[] = [];
    const coordinator = new ApnsPushCoordinator({
      store,
      config: {
        keyId: "KEYID12345",
        teamId: DEFAULT_APNS_TEAM_ID,
        bundleId: DEFAULT_APNS_BUNDLE_ID,
        privateKeyPem: makePem(),
      },
      clock: () => nowRef.value,
      transport: async req => {
        requests.push(req);
        return nextResponse;
      },
    });

    setStoreApnsCoordinator(store, coordinator);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const repo = realpathSync(dir);
    let admitted = [repo];
    const server = createDecisionServer({ store, evidenceRoot: dir, configDir: dir, admittedRepos: () => admitted, clock: () => new Date(nowRef.value) });
    try {
      // Let startup see phone access off so the test never opens a listener.
      await vi.advanceTimersByTimeAsync(0);
      const sync = () => vi.advanceTimersByTimeAsync(FLUSH_MS);
      const now = new Date(nowRef.value);
      store.createTask({ id: "t-build", title: "Private title" }, now);
      const taskRef = store.refFor("built-in", "t-build").id;
      store.placeTask(taskRef, repo);
      store.setTaskState("t-build", "running", now);
      store.handle.prepare("INSERT INTO claim (task_ref, runner, lease_id, lease_generation, acquired_at, heartbeat_at, expires_at) VALUES (?, 'worker', 'lease', 1, ?, ?, ?)")
        .run(taskRef, now.toISOString(), now.toISOString(), new Date(nowRef.value + 60_000).toISOString());
      const run = store.startRun({ taskRef, leaseId: "lease", runner: "worker", branch: "timer", worktree: "/projects/shop", now,
        route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });
      store.setRunPhase(run, "agent-running", now);
      store.createTask({ id: "t-hidden", title: "Outside this console" }, now);
      store.placeTask(store.refFor("built-in", "t-hidden").id, "/projects/other");
      store.setTaskState("t-hidden", "failed", now);
      await sync();
      expect(requests).toHaveLength(0);
      store.handle.prepare("INSERT OR REPLACE INTO companion_access (singleton, enabled, changed_by, changed_at) VALUES (1, 1, 'owner', ?)").run(now.toISOString());
      await sync();
      await sync();
      expect(requests).toHaveLength(1);
      expect(JSON.parse(requests[0]!.body).aps).toMatchObject({
        event: "update", "stale-date": nowRef.value / 1000 + 900,
        "content-state": { topTaskId: "t-build", topTitle: null, topStatus: "Writing the change", runningCount: 1, needsCount: 0 },
      });
      nowRef.value += 2_000;
      store.setRunPhase(run, "verifying-proof", new Date(nowRef.value));
      nextResponse = { status: 503, apnsId: null, reason: "ServiceUnavailable" };
      await sync();
      nextResponse = { status: 200, apnsId: "la-2", reason: null };
      await sync();
      expect(requests.slice(1).map(req => JSON.parse(req.body).aps["content-state"].topStatus))
        .toEqual(["Running the checks", "Running the checks"]);
      nowRef.value += 2_000;
      store.createTask({ id: "t-failed", title: "Another task" }, new Date(nowRef.value));
      store.placeTask(store.refFor("built-in", "t-failed").id, repo);
      store.setTaskState("t-failed", "failed", new Date(nowRef.value));
      await sync();
      expect(JSON.parse(requests[3]!.body).aps["content-state"]).toMatchObject({
        needsCount: 1, topNeedsYou: true, topTaskId: "t-failed", runningCount: 1,
      });
      // A task that only waits for the failed one is no second thing to do: the activity says what the phone's list says.
      nowRef.value += 2_000;
      store.createTask({ id: "t-waits", title: "Waits for it" }, new Date(nowRef.value));
      store.placeTask(store.refFor("built-in", "t-waits").id, repo);
      expect(store.addEdge("t-waits", "t-failed")).toEqual({ ok: true });
      await sync();
      expect(workIndexPage(store, new Date(nowRef.value), { principal: "operator", repos: [repo] }, { limit: 1 }).totals["needs-you"]).toBe(2);
      expect(JSON.parse(requests.at(-1)!.body).aps["content-state"]).toMatchObject({ needsCount: 1, topTaskId: "t-failed" });
      requests.length = 4;
      admitted = [];
      nowRef.value += 2_000;
      await sync();
      expect(JSON.parse(requests[4]!.body).aps).toMatchObject({
        event: "end", "content-state": { needsCount: 0, runningCount: 0, topTaskId: null },
      });
      expect(listActivePushTokens(store, { kind: "liveactivity" })).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    requests.length = 0;
    await session.call("push.register.v1", { kind: "liveactivity", tokenHex: LA_TOKEN, activityId: "act-43", sandbox: false });
    const content = {
      needsCount: 0,
      runningCount: 2,
      runningMore: false,
      topTaskId: "task-9",
      topTitle: null,
      topStatus: "Running",
      topNeedsYou: false,
      updatedAt: new Date(nowRef.value),
      workspaceLabel: "Your Mac",
    };

    const okRes = await coordinator.pushLiveActivityUpdate(content);
    expect(okRes).toMatchObject({ sent: 1, pruned: 0, failed: 0 });
    expect(requests[0]!.headers["apns-push-type"]).toBe("liveactivity");
    expect(requests[0]!.headers["apns-topic"]).toBe(`${DEFAULT_APNS_BUNDLE_ID}.push-type.liveactivity`);

    // An invalidation older than the current registration must leave it intact.
    nextResponse = { status: 410, apnsId: null, reason: "Unregistered", timestamp: Date.parse(listActivePushTokens(store)[0]!.updatedAt) - 1 };
    expect(await coordinator.pushLiveActivityUpdate(content)).toMatchObject({ sent: 0, pruned: 0 });
    expect(listActivePushTokens(store, { kind: "liveactivity" })).toHaveLength(1);

    // Now APNs returns 410 Unregistered -> token auto-pruned from SQLite!
    nextResponse = { status: 410, apnsId: null, reason: "Unregistered" };
    const deadRes = await coordinator.pushLiveActivityUpdate(content, { event: "end" });
    expect(deadRes).toMatchObject({ sent: 0, pruned: 1, failed: 0 });
    expect(listActivePushTokens(store, { kind: "liveactivity" })).toEqual([]);
  });
});
