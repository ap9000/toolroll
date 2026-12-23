import { EventEmitter, once } from "node:events";
import { Worker } from "node:worker_threads";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vitest";
import { serverRequest } from "../test/server-request.js";
import { mintApiToken } from "./api-tokens.js";
import { disableNodeAutoCheckpoint, enableNodeBatchedCheckpoint } from "./db-tuning.js";
import { RequestBudget, setLimitOverride } from "./request-budget.js";
import { WalBackpressureError, WalCheckpointer } from "./wal-checkpointer.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { evaluateRoutePolicy } from "./server/route-policy.js";
import { ROUTES } from "./server/route-table.js";
import { openStore, shortWriterWait, type WalCheckpointOptions } from "./store.js";
import { WORKSPACE_REVISION_KEY } from "./workspace-revision.js";

function replyFrom(worker: Worker, expected: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const exit = () => reject(Error("Writer exited before " + expected));
    const receive = (reply: unknown) => {
      if (reply !== expected) return;
      worker.off("message", receive);
      worker.off("exit", exit);
      resolve();
    };
    worker.on("message", receive);
    worker.once("exit", exit);
  });
}

function consoleWorld(walCheckpoint: WalCheckpointOptions = {}, writerOptions: { busyTimeoutMs?: number } = { busyTimeoutMs: 1 }) {
  const root = mkdtempSync(join(tmpdir(), "console-writes-"));
  const file = join(root, "orders.db");
  const store = openStore(file, { walCheckpoint });
  const timers = new EventEmitter();
  // A wait's limit never passes by the clock: a test ends the wait itself, with the function waiting() gives it.
  store.attachRequestWriter({ ...writerOptions, setTimer: run => {
    timers.emit("waiting", run);
    return {} as NodeJS.Timeout;
  } });
  const at = new Date();
  const alex = addApprover(store, "alex", at);
  if (!alex.ok) throw Error("bootstrap");
  let now = at.getTime();
  const server = createDecisionServer({ store, configDir: root, evidenceRoot: join(root, "evidence"), repo: root,
    allowedHosts: ["127.0.0.1:4180"], readWorkers: 0, requestBudgetClock: () => now, clock: () => new Date(now) });
  const close = () => new Promise<void>(resolve => server.close(() => resolve()));
  onTestFinished(async () => {
    await close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const password = alex.token;
  function token(kind: "password" | "act" | "read" | "oauth") {
    if (kind === "password") return "alex:" + password;
    const api = mintApiToken();
    const expiresAt = new Date(at.getTime() + 86_400_000).toISOString();
    const row = { id: api.id, account: "alex", name: kind, secretHash: api.hash, expiresAt };
    if (kind === "oauth") {
      store.registerOAuthClient({ id: "client", name: "Client", redirectUris: ["http://localhost/callback"], source: "test" }, at, 10, 10);
      store.createOAuthGrant("code", { ...row, access: "act" }, { client: "client", account: "alex",
        generation: store.accountOf("alex")!.generation, projects: [root], resource: "http://127.0.0.1:4180/mcp",
        accessExpiresAt: expiresAt, refreshHash: "refresh" }, at);
    } else store.createApiToken({ ...row, access: kind, projects: null, by: "alex" }, at);
    return api.token;
  }
  const identity = store.workspaceIdentity();
  const remote = { "x-toolroll-client": "terminal-remote", "x-toolroll-workspace": identity.id, "x-toolroll-recovery": identity.recoveryGeneration };
  const send = (bearer: string, path = "/settings/advanced", method = "POST") =>
    serverRequest(server, path, { ...(path.startsWith("/api/handoff/") ? remote : {}), authorization: "Bearer " + bearer, "content-type": "application/x-www-form-urlencoded" }, { method, body: "" });
  const waiting = () => once(timers, "waiting").then(([expire]) => expire as () => void);
  return { store, file, server, close, token, password, send, waiting, advance: () => new Date(now += 61_000).toISOString() };
}

test.each(["password", "read", "act", "oauth"] as const)("%s refusals finish with the writer lock held", async kind => {
  const { store, file, token, send, advance } = consoleWorld();
  const bearer = token(kind);
  const head = store.ledgerHeadId(), revision = store.serviceCursor(WORKSPACE_REVISION_KEY);
  const expected: { at: string; outcome: string }[] = [];
  const other = new DatabaseSync(file);
  // Fail any accidental main-thread write immediately, even one that changes no rows.
  store.handle.exec("PRAGMA busy_timeout = 0");
  other.exec("BEGIN IMMEDIATE");
  try {
    for (const route of ROUTES) {
      if (!["POST", "PATCH", "PUT", "DELETE"].includes(route.method)) continue;
      // Public hooks and sign-in forms do not admit bearers. These adapters explicitly reject one.
      if (route.stage === "edge" && route.id !== "edge.password-set" && route.scope !== "step-up" && !route.callers.includes("bearer")) continue;
      const policy = evaluateRoutePolicy(route, { caller: "bearer", capability: kind === "read" ? "read" : "act", token: kind !== "password" }, () => true);
      if (policy.ok && !(kind === "oauth" && route.stage === "console")) continue;
      const at = advance();
      const reply = await send(bearer, route.sample, route.method);
      expect(reply.status, route.id).toBe(403);
      if (route.stage === "console" && kind !== "oauth") expected.push({ at, outcome: "requested" }, { at, outcome: "refused" });
    }
    expect(other.isTransaction).toBe(true);
  } finally {
    other.exec("ROLLBACK");
    other.close();
  }
  await store.requestWriter!.drain();
  expect(store.serviceCursor(WORKSPACE_REVISION_KEY)).toBe(revision);
  expect(store.handle.prepare("SELECT at, outcome FROM action_ledger WHERE id > ? ORDER BY id LIMIT ?").all(head, expected.length + 1)).toEqual(expected);
  expect(store.ledgerChain({ full: true })).toMatchObject({ ok: true, unsealed: 0 });
});

test("the ledger waits for a locked refusal and reads both rows", async () => {
  const { store, file, send, token, waiting } = consoleWorld();
  const bearer = token("act");
  const lock = new DatabaseSync(file);
  lock.exec("BEGIN IMMEDIATE");
  try {
    expect((await send(bearer)).status).toBe(403);
    const wait = waiting();
    const page = send(bearer, "/ledger?format=json&source=request", "GET");
    expect(await Promise.race([wait, page])).toBeTypeOf("function");
    expect(store.requestWriter!.pending).toBe(true);
    lock.exec("ROLLBACK");
    const result = await page;
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body).entries).toMatchObject([{ outcome: "refused" }, { outcome: "requested" }]);
  } finally { lock.close(); }
});

test("server close drains the locked refusal before returning, even when closed twice", async () => {
  const { store, file, server, close, send, token } = consoleWorld();
  shortWriterWait(store, 0);
  const bearer = token("password");
  const worker = store.requestWriter!.start()!;
  await replyFrom(worker, "ready");
  const lock = new DatabaseSync(file);
  lock.exec("BEGIN IMMEDIATE");
  try {
    expect((await send(bearer)).status).toBe(403);
    const closed = once(server, "close");
    const closing = close();
    await closed;
    const first = await Promise.race([closing.then(() => "closed"), replyFrom(worker, "busy").then(() => "busy")]);
    expect(first).toBe("busy");
    lock.exec("ROLLBACK");
    await closing;
    expect(lock.prepare("SELECT outcome FROM action_ledger WHERE source='request' ORDER BY id LIMIT 3").all())
      .toEqual([{ outcome: "requested" }, { outcome: "refused" }]);
    expect(store.requestWriter).toBeNull();
    await close();
  } finally { lock.close(); }
});

test("a busy timeout retries on the same thread and saves the refusal once", async () => {
  const { store, file, token, send } = consoleWorld();
  store.handle.exec("PRAGMA busy_timeout = 0");
  const writer = store.requestWriter!;
  const worker = writer.start()!;
  await replyFrom(worker, "ready");
  const lock = new DatabaseSync(file);
  lock.exec("BEGIN IMMEDIATE");
  try {
    const busy = replyFrom(worker, "busy");
    expect((await send(token("password"))).status).toBe(403);
    await busy;
    expect(writer.pending).toBe(true);
    lock.exec("ROLLBACK");
    await writer.drain();
    expect(writer.start()).toBe(worker);
    expect(lock.prepare("SELECT outcome FROM action_ledger WHERE source='request' ORDER BY id LIMIT 3").all())
      .toEqual([{ outcome: "requested" }, { outcome: "refused" }]);
  } finally { lock.close(); }
});

test("close keeps retrying a held lock until its limit, then reports it and keeps the batch", async () => {
  const { store, file, server, advance, waiting } = consoleWorld({}, {});
  const writer = store.requestWriter!;
  const worker = writer.start()!;
  await replyFrom(worker, "ready");
  const wait = store.handle.prepare("PRAGMA busy_timeout").get();
  const release = new Int32Array(new SharedArrayBuffer(4));
  const lock = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new (require("node:sqlite").DatabaseSync)(workerData.file);
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    Atomics.wait(workerData.release, 0, 0);
    db.close();
  `, { eval: true, env: {}, workerData: { file, release } });
  const exited = once(lock, "exit");
  try {
    await once(lock, "message");
    let busy = 0, retried!: () => void;
    const retries = new Promise<void>(resolve => { retried = resolve; });
    worker.on("message", reply => { if (reply === "busy" && ++busy === 4) retried(); });
    writer.enqueue({ kind: "usage", id: "a", minute: "[1]", day: "[]", noted: "{}", at: Date.parse(advance()) });
    const limit = waiting();
    const closed = new Promise<Error | undefined>(resolve => server.close(resolve));
    const expire = await limit;
    await retries;
    expect(writer.running).toBe(true);
    expire();
    expect(await closed).toMatchObject({ errcode: 5 });
    expect(store.requestWriter).toBeNull();
    expect(writer.running).toBe(false);
    expect(writer.pendingUsage("a")).toBeDefined();
    expect(store.handle.prepare("PRAGMA busy_timeout").get()).toEqual(wait);
  } finally {
    Atomics.store(release, 0, 1);
    Atomics.notify(release, 0);
    await exited;
  }
  await writer.drain();
  expect(store.handle.prepare("SELECT minute FROM request_budget_usage WHERE token_id='a'").get()).toEqual({ minute: "[1]" });
});

test("signed-out and refused requests never wait behind pending saves", async () => {
  const { store, file, server, send, token, waiting } = consoleWorld();
  const bearer = token("read");
  const lock = new DatabaseSync(file);
  store.handle.exec("PRAGMA busy_timeout = 0");
  lock.exec("BEGIN IMMEDIATE");
  try {
    expect((await send(bearer)).status).toBe(403);
    const waited = waiting().then(() => "waited");
    const paths = ["/ledger", "/ledger?format=csv", "/ledger/export", "/metrics", "/settings/monitoring",
      "/settings/sessions", "/t/one/evidence", "/people?person=alex", "/t/one?tab=record"];
    for (const path of paths) {
      expect(await Promise.race([serverRequest(server, path), waited]), path).toMatchObject({ status: 303 });
      const denied = serverRequest(server, path, { authorization: "Bearer " + bearer, "x-standing-orders-project": "/outside" });
      expect(await Promise.race([denied, waited]), path).toMatchObject({ status: expect.toBeOneOf([403, 404]) });
    }
    for (const path of ["/ledger/checkpoint", "/settings/data", "/settings/backups/now"]) {
      expect(await Promise.race([serverRequest(server, path, {}, { method: "POST" }), waited]), path).toMatchObject({ status: 401 });
      expect(await Promise.race([send(bearer, path), waited]), path).toMatchObject({ status: 403 });
    }
    expect(store.requestWriter!.pending).toBe(true);
    expect(lock.isTransaction).toBe(true);
  } finally { lock.close(); }
});

test("a stalled save permits the saved ledger page but no partial export", async () => {
  const { file, token, send, server, waiting } = consoleWorld();
  const bearer = token("act");
  const lock = new DatabaseSync(file);
  lock.exec("BEGIN IMMEDIATE");
  try {
    expect((await send(bearer)).status).toBe(403);
    for (const path of ["/ledger?format=json&source=request", "/ledger?format=csv", "/ledger/export", "/api/cli"]) {
      const wait = waiting();
      const page = path === "/api/cli" ? serverRequest(server, path, { authorization: "Bearer " + bearer, "content-type": "application/json" },
        { method: "POST", body: JSON.stringify({ argv: ["audit"] }) }) : send(bearer, path, "GET");
      const expire = await Promise.race([wait, page]);
      if (typeof expire !== "function") throw Error(path + " answered before the deadline: " + expire.status);
      expire();
      const result = await page;
      if (path.includes("json")) {
        expect(result.status).toBe(200);
        expect(JSON.parse(result.body).entries).toEqual([]);
      } else if (path === "/api/cli") {
        expect(result.status).toBe(503);
        expect(JSON.parse(result.body)).toMatchObject({ code: "audit-unavailable" });
      } else expect(result).toMatchObject({ status: 503, body: "Try again shortly." });
    }
  } finally { lock.close(); }
});

test.each([
  ["GET", "/ledger?format=json"], ["POST", "/ledger/checkpoint"], ["POST", "/settings/data"], ["POST", "/settings/backups/now"],
])("a sign-out during the wait refuses %s %s", async (method, path) => {
  const { store, server, password, waiting } = consoleWorld();
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const login = await serverRequest(server, "/login", form, { method: "POST", body: new URLSearchParams({ name: "alex", token: password }).toString() });
  const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
  const session = store.webSessions("alex")[0]!;
  const writer = store.requestWriter!;
  const worker = writer.start()!;
  await replyFrom(worker, "ready");
  // Hold the acknowledgement so sign-out and the POST's request audit can still commit.
  worker.removeAllListeners("message");
  writer.enqueue({ kind: "prune", cutoff: 0 });
  try {
    const wait = waiting();
    const head = store.ledgerHeadId();
    const page = serverRequest(server, path,
      { ...form, cookie }, { method, body: new URLSearchParams({ csrf: session.csrf }).toString() });
    expect(await Promise.race([wait, page])).toBeTypeOf("function");
    store.dropWebSession(session.idHash);
    writer.stop();
    const result = await page;
    if (method === "GET") {
      expect(result.status).toBe(303);
      expect(result.headers.get("location")).toMatch(/^\/login/);
    } else {
      const rows = store.handle.prepare("SELECT outcome FROM action_ledger WHERE source='request' AND id > ? ORDER BY id LIMIT 3").all(head);
      expect({ status: result.status, rows }).toEqual({ status: 401, rows: [{ outcome: "requested" }, { outcome: "refused" }] });
    }
    expect(store.ledgerCheckpoints(1)).toEqual([]);
  } finally { writer.stop(); }
});

test("a terminal header on a ledger read gives the same answer after a save", async () => {
  const { store, server, token, waiting } = consoleWorld();
  const bearer = token("act");
  const read = () => serverRequest(server, "/ledger?format=json", { authorization: "Bearer " + bearer, "x-toolroll-client": "terminal-remote" });
  const writer = store.requestWriter!;
  store.handle.prepare("UPDATE credential SET last_used_at=? WHERE kind='person'").run(new Date().toISOString());
  expect(writer.pending).toBe(false);
  expect((await read()).status).toBe(200);
  const worker = writer.start()!;
  worker.removeAllListeners("message");
  writer.enqueue({ kind: "prune", cutoff: 0 });
  const wait = waiting();
  const page = read();
  try { expect(await Promise.race([wait, page])).toBeTypeOf("function"); }
  finally { writer.stop(); }
  expect((await page).status).toBe(200);
});

test("an evicted token cannot spend its pending usage again", async () => {
  const { store, token, file, send, close } = consoleWorld();
  const bearer = token("act"), id = bearer.split("_")[1]!;
  setLimitOverride(store, id, { readPerMinute: null, actPerMinute: 2, perDay: null }, "alex", new Date());
  const others = store.transact(() => Array.from({ length: 1024 }, () => token("read")));
  // Keep the test about eviction, below the queue bound even while every save is waiting.
  store.handle.prepare("UPDATE credential SET last_used_at=? WHERE kind='person'").run(new Date().toISOString());
  const lock = new DatabaseSync(file);
  lock.exec("BEGIN IMMEDIATE");
  try {
    for (const key of [bearer, ...others, bearer]) expect((await send(key)).status).toBe(403);
    expect(store.requestWriter!.pendingUsage(id)).toBeDefined();
    expect((await send(bearer)).status).toBe(429);
    expect(store.handle.prepare("SELECT 1 FROM request_budget_usage WHERE token_id=?").get(id)).toBeUndefined();
  } finally { lock.exec("ROLLBACK"); lock.close(); }
  await store.requestWriter!.drain();
  expect(store.requestWriter!.running).toBe(true);
  await close();
  expect(new RequestBudget({ store }).admit(id, "api")).toMatchObject({ status: 429 });
  expect(store.actionLedger({ repos: null, source: "api" })).toMatchObject([{ action: "remote request limit reached", outcome: "refused" }]);
});

test.each(["before", "after", "overflow"])("synchronous recovery writes each pair once (%s)", async point => {
  const { store, send, token, file } = consoleWorld({ maxFrames: 1 });
  const writer = store.requestWriter!;
  const worker = writer.start()!;
  const head = store.ledgerHeadId();
  const entry = { actor: "alex", at: new Date().toISOString(), source: "request" as const, action: "console request",
    repo: null, taskId: null, runId: null, detail: "x\n\t" + "y".repeat(310) };
  const count = point === "overflow" ? 2049 : 2;
  await replyFrom(worker, "ready");
  // Keep the first batch outstanding until recovery examines its exact ledger ids.
  worker.removeAllListeners("message");
  const lock = new DatabaseSync(file);
  try {
    if (point === "before") lock.exec("BEGIN IMMEDIATE");
    const first = replyFrom(worker, point === "before" ? "busy" : "saved");
    const enqueue = () => writer.enqueue({ kind: "refusal", rows: [{ ...entry, outcome: "requested" }, { ...entry, outcome: "refused" }] });
    enqueue();
    await first;
    expect(store.ledgerHeadId()).toBe(point === "before" ? head : head + 2);
    for (let i = 1; i < count; i++) enqueue();
    if (point === "before") worker.prependOnceListener("exit", () => lock.exec("ROLLBACK"));
    if (point !== "overflow") {
      await worker.terminate();
      expect(writer.running).toBe(true);
      const replacement = writer.start()!;
      expect(replacement).not.toBe(worker);
      await replyFrom(replacement, "ready");
      await replacement.terminate();
    }
  } finally { lock.close(); }
  await writer.drain();
  expect(writer.running).toBe(false);
  expect(store.walCheckpointerActive()).toBe(true);
  const rows = store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE id > ? ORDER BY id LIMIT ?").all(head, count * 2 + 1);
  expect(rows.map(row => row["outcome"])).toEqual(Array.from({ length: count }, () => ["requested", "refused"]).flat());
  expect(rows[0]?.["detail"]).toBe("x " + "y".repeat(298));
  expect((await send(token("password"))).status).toBe(403);
  expect(store.ledgerHeadId()).toBe(head + 2 * count + 2);
});

test("a stopped worker cannot commit its held batch after replacement", async () => {
  const { store } = consoleWorld();
  const writer = store.requestWriter!;
  const old = writer.start()!;
  await replyFrom(old, "ready");
  const usage = { kind: "usage" as const, id: "token", minute: "[1]", day: "[]", noted: "{}", at: 1 };
  const row = { actor: "alex", at: new Date().toISOString(), source: "request" as const, action: "console request",
    repo: null, taskId: null, runId: null };
  // Hold the second batch just before the worker checks its stop flag. Let termination lag behind recovery.
  const sent = replyFrom(old, "saved");
  writer.enqueue({ kind: "prune", cutoff: 0 });
  const post = vi.spyOn(old, "postMessage").mockImplementationOnce(() => {});
  writer.enqueue(usage);
  writer.enqueue({ kind: "refusal", rows: [{ ...row, outcome: "requested" }, { ...row, outcome: "refused" }] });
  await sent;
  const batch = post.mock.calls[0]![0];
  post.mockRestore();
  const terminate = vi.spyOn(old, "terminate").mockResolvedValue(0);
  try {
    old.emit("exit", 1);
    expect(writer.running).toBe(true);
    expect(writer.start()).not.toBe(old);
    writer.enqueue({ ...usage, minute: "[1,2]", at: 2 });
    await writer.drain();
    const exited = once(old, "exit");
    old.postMessage(batch);
    old.postMessage("close");
    await exited;
    expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE source='request' ORDER BY id LIMIT 3").all())
      .toEqual([{ outcome: "requested" }, { outcome: "refused" }]);
    expect(store.handle.prepare("SELECT minute FROM request_budget_usage WHERE token_id=?").get(usage.id)).toEqual({ minute: "[1,2]" });
  } finally {
    terminate.mockRestore();
    await old.terminate();
  }
});

test("a failed overflow retains the usage that filled the queue and rejects more evictions", async () => {
  const { store, file, token } = consoleWorld();
  const writer = store.requestWriter!;
  const id = token("act").split("_")[1]!;
  const other = token("act").split("_")[1]!;
  setLimitOverride(store, id, { readPerMinute: null, actPerMinute: 1, perDay: null }, "alex", new Date());
  const budget = new RequestBudget({ store, tracked: 1 });
  expect(budget.admit(id, "api").ok).toBe(true);
  store.handle.exec("PRAGMA busy_timeout = 0");
  const lock = new DatabaseSync(file);
  lock.exec("BEGIN IMMEDIATE");
  try {
    for (let i = 0; i < 2047; i++) writer.enqueue({ kind: "prune", cutoff: 0 });
    expect(budget.admit(other, "api")).toMatchObject({ status: 503 });
    const kept = writer.pendingUsage(id);
    expect(kept).toBeDefined();
    expect(budget.admit(other, "api")).toMatchObject({ status: 503 });
    expect(budget.size).toBe(1);
    expect(writer.pendingUsage(id)).toBe(kept);
  } finally { lock.close(); }
  await writer.drain();
  expect(new RequestBudget({ store }).admit(id, "api")).toMatchObject({ status: 429 });
});

test("a failed save closes the store and preserves SQLite's rollback reason", async () => {
  const { store, close } = consoleWorld();
  await close();
  store.handle.exec("CREATE TRIGGER fail_usage BEFORE INSERT ON request_budget_usage BEGIN SELECT RAISE(ROLLBACK, 'save refused'); END");
  const writer = store.attachRequestWriter()!;
  writer.stop();
  expect(() => writer.enqueue({ kind: "usage", id: "a", minute: "[]", day: "[]", noted: "{}", at: 1 })).toThrow("save refused");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    store.close();
    store.close();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[1]).toMatchObject({ message: "save refused" });
  } finally { log.mockRestore(); }
  expect(store.isClosed).toBe(true);
  expect(store.walCheckpointerActive()).toBe(false);
  expect(() => store.handle.prepare("SELECT 1").get()).toThrow();
});

test("only an unanswered notice and an oversized WAL replace the writer", async () => {
  let now = 0;
  const { store } = consoleWorld({ clock: () => now, maxFrames: 8, pressureFrames: 16, maxWalFrames: 32 });
  const writer = store.requestWriter!;
  const worker = writer.start()!;
  await replyFrom(worker, "ready");
  // Hold commit notices at the port, as if the thread were stuck in SQLite.
  const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(() => {});
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  const commit = (i: number) => store.setServiceCursor("burst", i, new Date(now));
  try {
    for (let i = 0; i < 5_000; i++) commit(i);
    now = 5_000;
    commit(5_000);
    await turn();
    expect(writer.start()).toBe(worker);
    now++;
    commit(5_001);
    expect(writer.start()).toBe(worker);
    await turn();
    expect(writer.running).toBe(true);
    const replacement = writer.start()!;
    expect(replacement).not.toBe(worker);
    await replyFrom(replacement, "ready");
    store.handle.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    commit(5_002);
    now += 5_001;
    commit(5_003);
    await turn();
    expect(writer.start()).toBe(replacement);
    store.handle.exec("CREATE TABLE burst AS SELECT randomblob(262144) AS payload");
    await turn();
    expect(writer.running).toBe(false);
    expect(store.localCheckpointerActive()).toBe(true);
  } finally { post.mockRestore(); }
});

test("a pinned WAL still blocks writes after the writer dies", async () => {
  let pressed!: () => void;
  const pressure = new Promise<void>(resolve => { pressed = resolve; });
  const { file, store, send, token } = consoleWorld({ maxFrames: 1, pressureFrames: 2, maxWalFrames: 3, pressureRestartBusyMs: 0,
    onPressure: event => { if (event.action === "backpressure") pressed(); } });
  const bearer = token("password");
  const writer = store.requestWriter!;
  const worker = writer.start()!;
  await replyFrom(worker, "ready");
  const reader = new DatabaseSync(file);
  try {
    reader.exec("BEGIN; SELECT id FROM action_ledger LIMIT 1");
    store.handle.exec("CREATE TABLE burst AS SELECT randomblob(32768) AS payload");
    await pressure;
    writer.enqueue({ kind: "prune", cutoff: 0 });
    expect((await send(bearer, "/ledger/export", "GET")).status).toBe(503);
    expect((await send(bearer, "/ledger?format=json", "GET")).status).toBe(200);
    await worker.terminate();
    expect(store.localCheckpointerActive()).toBe(true);
    expect(() => store.setServiceCursor("test", 2, new Date())).toThrow(WalBackpressureError);
  } finally { reader.close(); }
  await writer.drain();
  expect(writer.running).toBe(true);
  store.setServiceCursor("test", 2, new Date());
});

test("only the writer checkpoints, yields to the engine and clears backpressure when readers leave", async () => {
  const events: string[] = [];
  let pressed!: () => void, escalated!: () => void;
  const restart = new Promise<void>(resolve => { escalated = resolve; });
  const pressure = new Promise<void>(resolve => { pressed = resolve; });
  const { file, store } = consoleWorld({ maxFrames: 1, pressureFrames: 2, maxWalFrames: 3, pressureRestartBusyMs: 0,
    onCheckpoint: event => { events.push(event.mode); if (event.mode === "RESTART" && event.busy) escalated(); },
    onPressure: event => { if (event.action === "backpressure") pressed(); } });
  const writer = store.requestWriter!;
  const worker = writer.start()!;
  const main = vi.spyOn(WalCheckpointer.prototype, "onCommit");
  onTestFinished(() => { main.mockRestore(); });
  const flush = async () => { writer.enqueue({ kind: "prune", cutoff: 0 }); await writer.drain(); };
  expect(store.walCheckpointerActive()).toBe(true);
  expect(store.localCheckpointerActive()).toBe(false);
  disableNodeAutoCheckpoint(store.handle);
  expect(store.walCheckpointerActive()).toBe(false);
  events.length = 0;
  store.setServiceCursor("test", 1, new Date());
  await flush();
  expect(events).toEqual([]);
  const reader = new DatabaseSync(file);
  try {
    reader.exec("BEGIN; SELECT value FROM service_cursor WHERE key='test'");
    enableNodeBatchedCheckpoint(store.handle);
    expect(store.walCheckpointerActive()).toBe(true);
    store.handle.exec("CREATE TABLE burst AS SELECT randomblob(32768) AS payload");
    await Promise.all([pressure, restart]);
    expect(events).toContain("PASSIVE");
    expect(main).not.toHaveBeenCalled();
    expect(() => store.setServiceCursor("test", 2, new Date())).toThrow(WalBackpressureError);
    const before = statSync(file + "-wal").size;
    const cleared = replyFrom(worker, "clear");
    reader.exec("ROLLBACK");
    await cleared;
    expect(statSync(file + "-wal").size).toBeLessThan(before);
    store.setServiceCursor("test", 2, new Date());
    expect(main).not.toHaveBeenCalled();
    await worker.terminate();
    await writer.start()!.terminate();
    store.setServiceCursor("test", 3, new Date());
    expect(main).toHaveBeenCalled();
  } finally { reader.close(); }
});
