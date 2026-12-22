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
import { openStore, type WalCheckpointOptions } from "./store.js";
import { WORKSPACE_REVISION_KEY } from "./workspace-revision.js";

function consoleWorld(walCheckpoint: WalCheckpointOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "console-writes-"));
  const file = join(root, "orders.db");
  const store = openStore(file, { walCheckpoint });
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
  return { store, file, server, close, token, send, advance: () => new Date(now += 61_000).toISOString() };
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

test("the ledger reads its own refusal and closing twice saves the last one", async () => {
  const { store, token, file, send, close } = consoleWorld();
  const bearer = token("act");
  expect((await send(bearer)).status).toBe(403);
  const page = await send(bearer, "/ledger?format=json&source=request", "GET");
  expect(page.status).toBe(200);
  expect(JSON.parse(page.body).entries).toMatchObject([{ outcome: "refused" }, { outcome: "requested" }]);
  const lock = new DatabaseSync(file);
  lock.exec("BEGIN IMMEDIATE");
  let closing: Promise<void>;
  try {
    expect((await send(bearer)).status).toBe(403);
    closing = close();
  } finally { lock.exec("ROLLBACK"); lock.close(); }
  await closing;
  await close();
  store.close();
  const again = openStore(file);
  try {
    expect(again.actionLedger({ repos: null, source: "request" }).map(row => row.outcome)).toEqual(["refused", "requested", "refused", "requested"]);
  } finally { again.close(); }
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
  const { store, send, token } = consoleWorld({ maxFrames: 1 });
  const writer = store.requestWriter!;
  const worker = writer.start()!;
  const head = store.ledgerHeadId();
  const entry = { actor: "alex", at: new Date().toISOString(), source: "request" as const, action: "console request",
    repo: null, taskId: null, runId: null, detail: "x\n\t" + "y".repeat(310) };
  const count = point === "overflow" ? 2049 : 2;
  // Withhold the acknowledgement from the parent, even if the worker committed.
  worker.removeAllListeners("message");
  const saved = new Promise<void>(resolve => worker.on("message", message => { if (message === "saved") resolve(); }));
  const exiting = point === "before" ? worker.terminate() : null;
  for (let i = 0; i < count; i++) writer.enqueue({ kind: "refusal", rows: [{ ...entry, outcome: "requested" }, { ...entry, outcome: "refused" }] });
  if (point === "after") {
    await saved;
    expect(store.ledgerHeadId()).toBe(head + 2);
    await worker.terminate();
  }
  await exiting;
  await writer.drain();
  expect(writer.running).toBe(false);
  expect(store.walCheckpointerActive()).toBe(true);
  const rows = store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE id > ? ORDER BY id LIMIT ?").all(head, count * 2 + 1);
  expect(rows.map(row => row["outcome"])).toEqual(Array.from({ length: count }, () => ["requested", "refused"]).flat());
  expect(rows[0]?.["detail"]).toBe("x " + "y".repeat(298));
  expect((await send(token("password"))).status).toBe(403);
  expect(store.ledgerHeadId()).toBe(head + 2 * count + 2);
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
  disableNodeAutoCheckpoint(store.handle);
  events.length = 0;
  store.setServiceCursor("test", 1, new Date());
  await flush();
  expect(events).toEqual([]);
  const reader = new DatabaseSync(file);
  try {
    reader.exec("BEGIN; SELECT value FROM service_cursor WHERE key='test'");
    enableNodeBatchedCheckpoint(store.handle);
    store.handle.exec("CREATE TABLE burst AS SELECT randomblob(32768) AS payload");
    await Promise.all([pressure, restart]);
    expect(events).toContain("PASSIVE");
    expect(main).not.toHaveBeenCalled();
    expect(() => store.setServiceCursor("test", 2, new Date())).toThrow(WalBackpressureError);
    const before = statSync(file + "-wal").size;
    const cleared = new Promise<void>(resolve => worker.on("message", message => { if (message === "clear") resolve(); }));
    reader.exec("ROLLBACK");
    await cleared;
    expect(statSync(file + "-wal").size).toBeLessThan(before);
    store.setServiceCursor("test", 2, new Date());
    expect(main).not.toHaveBeenCalled();
    await worker.terminate();
    store.setServiceCursor("test", 3, new Date());
    expect(main).toHaveBeenCalled();
  } finally { reader.close(); }
});
