/** The console must never pay for a Work projection. Count executions, including cached statements and temp fills,
 * on both sides of the real worker boundary. A blocked SQLite statement, not a timer, proves independent progress. */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse, type Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { Duplex } from "node:stream";
import { serverRequest } from "../test/server-request.js";
import { seedWorkspaceHistory } from "../test/workspace-history.js";
import { mintApiToken } from "./api-tokens.js";
import * as paths from "./trusted-path.js";
import { activatePendingDevice, savePendingDevice, revokePairedDeviceRecord } from "./companion/store.js";
import { readExecutorOf, ReadExecutorError } from "./read-executor.js";
import { DEFAULT_LIVENESS_MS } from "./runner.js";
import { syncProjectIdentities } from "./project-identity.js";
import { fileTaskProposal } from "./proposal.js";
import { addApprover, propose } from "./scope.js";
import { createDecisionServer, phoneReadsOf } from "./serve.js";
import { PersistentSessions, SESSION_COOKIE } from "./server/session.js";
import { openStore, type Store } from "./store.js";
import * as index from "./work-index.js";
import { MARKER } from "./worktree.js";

const probe = vi.hoisted(() => ({
  // 0: builds, 1: heavy executions, 2: stop at the next build, 3: stopped.
  worker: new Int32Array(new SharedArrayBuffer(16)),
  install(sqlite: typeof import("node:sqlite"), counts: Int32Array) {
    const restore: (() => void)[] = [];
    for (const [target, key] of [
      [sqlite.StatementSync.prototype, "run"], [sqlite.StatementSync.prototype, "get"],
      [sqlite.StatementSync.prototype, "all"], [sqlite.StatementSync.prototype, "iterate"], [sqlite.DatabaseSync.prototype, "exec"],
    ] as const) {
      const original = Reflect.get(target, key);
      Reflect.set(target, key, function (this: StatementSync, ...args: unknown[]) {
        const sql = key === "exec" ? String(args[0]) : this.sourceSQL;
        const builds = /ranked AS MATERIALIZED/i.test(sql);
        if (builds || /so_work_ranked_|WITH RECURSIVE admitted AS MATERIALIZED|SELECT finished_at FROM run WHERE outcome/i.test(sql)) Atomics.add(counts, 1, 1);
        if (builds) {
          Atomics.add(counts, 0, 1);
          if (Atomics.load(counts, 2)) {
            Atomics.store(counts, 3, 1);
            Atomics.notify(counts, 3);
            Atomics.wait(counts, 2, 1);
          }
        }
        return Reflect.apply(original, this, args);
      });
      restore.push(() => { Reflect.set(target, key, original); });
    }
    return () => { for (const reset of restore) reset(); };
  },
}));

vi.mock("node:worker_threads", async importOriginal => {
  const threads = await importOriginal<typeof import("node:worker_threads")>();
  return { ...threads, Worker: class extends threads.Worker {
    constructor(file: string | URL, options?: import("node:worker_threads").WorkerOptions) {
      if (typeof file === "string" && options?.eval && file.includes("read-executor-worker.ts")) {
        // Install before the reader compiles its first statement, without a test hook in the shipped worker.
        const setup = `({${probe.install.toString()}}).install(require("node:sqlite"), require("node:worker_threads").workerData.probe);`;
        super(setup + file, { ...options, workerData: { ...options.workerData, probe: probe.worker } });
      } else super(file, options);
    }
  } };
});

const now = new Date("2026-09-21T00:00:00Z");
let dir: string, store: Store, server: Server, repos: string[], admitted: string[], restore: () => void;
let identityGeneration = 0, elapsed = 0;
const local = new Int32Array(new SharedArrayBuffer(16));
const cookie = (id: string) => `${SESSION_COOKIE}=${id.repeat(64)}`;
const get = (path: string, id = "a") => serverRequest(server, path, { cookie: cookie(id) });
function release() {
  Atomics.store(probe.worker, 2, 0);
  Atomics.notify(probe.worker, 2);
}
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "work-budget-")));
  store = openStore(join(dir, "orders.db"));
  repos = admitted = seedWorkspaceHistory(store, dir, now, 120, 2);
  const owner = addApprover(store, "alex", now);
  if (!owner.ok || !addApprover(store, "bea", now, { name: "alex", token: owner.token }).ok) throw Error("accounts");
  expect(store.setAccountProjects("bea", [repos[1]!], "alex", now).ok).toBe(true);
  for (const [id, account, project] of [["a", "alex", null], ["b", "bea", repos[1]!]] as const) {
    store.saveWebSession({ idHash: PersistentSessions.hash(id.repeat(64)), account, csrf: "c".repeat(64), role: "approver",
      generation: store.approverGeneration(account)!, createdAt: Date.now(), lastSeen: Date.now(), project, projectRevision: 0,
      ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });
  }
  elapsed = 0;
  probe.worker.fill(0);
  local.fill(0);
  restore = probe.install({ DatabaseSync, StatementSync } as typeof import("node:sqlite"), local);
  vi.spyOn(paths, "boundedAcl");
  server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), configDir: dir, clock: () => new Date(now.getTime() + elapsed), repos,
    identities: { ...syncProjectIdentities(), generation: () => identityGeneration },
    admittedRepos: () => admitted, allowedHosts: ["127.0.0.1:4180"], readWorkers: 1 });
  for (const key of ["workIndexPage", "workStateRows", "workCountsByProject", "workIndexTask"] as const) vi.spyOn(index, key);
});
afterEach(async () => {
  release();
  await new Promise<void>(done => server.close(() => done()));
  restore();
  store.close();
  rmSync(dir, { recursive: true, force: true });
  expect.soft({ builds: local[0], heavy: local[1] }).toEqual({ builds: 0, heavy: 0 });
  for (const key of ["workIndexPage", "workStateRows", "workCountsByProject", "workIndexTask"] as const)
    expect.soft(vi.mocked(index[key]).mock.calls.length, key).toBe(0);
  expect.soft(paths.boundedAcl).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

test("cold and repeated rows, unseen cursor, all shadow views, workspace, Board, Deck, Done and restricted scope", async () => {
  const first = await get("/work/rows?view=all");
  expect(first.status).toBe(200);
  expect.soft(probe.worker[0], "cold worker builds").toBeGreaterThan(0);
  const page = JSON.parse(first.body);
  expect(page.rows).toHaveLength(40);
  const cursor = new URL(page.next, "http://local").searchParams.get("cursor")!;
  expect(cursor).toBeTruthy();
  const next = JSON.parse((await get("/work/rows?cursor=" + encodeURIComponent(cursor))).body);
  expect(next.rows).toHaveLength(40);
  // The unmaterialized API is an independent oracle for rank and cursor, on the reader only.
  const reader = readExecutorOf(store)!;
  const access = { principal: "operator" as const, repos, viewer: "alex", includeUnplaced: true };
  const raw = await reader.workIndexPage(now, access, { view: "all", limit: 40 });
  expect(page.rows.map((one: { id: string }) => one.id)).toEqual(raw.items.map(one => one.rootId));
  expect(cursor).toBe(raw.nextCursor);
  const second = await reader.workIndexPage(now, access, { view: "all", limit: 40, cursor });
  expect(next.rows.map((one: { id: string }) => one.id)).toEqual(second.items.map(one => one.rootId));
  await expect(reader.snapshot({ now: now.toISOString(), chrome: null, pages: [{ access, options: { cursor: "bad" } }] }))
    .rejects.toBeInstanceOf(index.WorkIndexCursorError);
  for (const path of ["/work/rows?view=all", "/work/rows?view=needs-you", "/work/rows?view=ready", "/work/rows?view=running",
    "/", "/?format=workspace", "/?view=board&format=workspace", "/?view=deck", "/?view=done", "/?view=order", "/?state=failed&request=1", "/engine/decide/deck"]) {
    expect((await get(path)).status, path).toBe(200);
  }
  for (const path of ["/?view=order", "/?format=workspace", "/?layout=board", "/?project=" + encodeURIComponent(repos[1]!)]) {
    const answer = await get(path, "b");
    expect.soft(answer.status, path).toBe(200);
    expect.soft(answer.body.includes(repos[0]!), path).toBe(false);
  }
  const order = await get("/?view=order&format=workspace", "b");
  expect(order.status).toBe(200);
  // Admission rewrites the instance queue to Board before the worker gets its options.
  const view = JSON.parse(order.body).view;
  expect(view.kind).toBe("work");
  expect(view.list.rows.length).toBeGreaterThan(0);
  expect(order.body.includes(repos[0]!)).toBe(false);
  const limited = await get("/work/rows", "b");
  expect(limited.status).toBe(200);
  expect(JSON.parse(limited.body).rows.every((row: { id: string }) => Number(row.id.slice(6)) % 2 === 1)).toBe(true);
  expect((await get("/?state=bad")).status).toBe(400);
  expect((await get("/work/rows?cursor=bad")).status).toBe(400);
  expect((await get("/engine/decide/deck?cursor=bad")).status).toBe(400);
});

// Start the thread without projecting anything. A slow thread start inside an HTTP request writes
// a latency timeline, which would violate the no-writes premise of these cases.
async function listJobs() {
  const reader = readExecutorOf(store)!;
  await reader.snapshot({ now: now.toISOString(), pages: [], chrome: null });
  return vi.spyOn(reader, "snapshot");
}

test("unchanged Work visits use no worker jobs or console projection, including HTML after workspace", async () => {
  const calls = await listJobs();
  for (const [path, id] of [
    ["/?format=workspace", "a"], ["/?layout=board", "a"], ["/?view=done", "a"],
    ["/work/rows?view=all", "a"], ["/work/rows?view=needs-you", "a"],
    ["/work/rows?view=ready", "a"], ["/work/rows?view=running", "a"], ["/work/rows?view=all", "b"],
  ] as const) {
    calls.mockClear();
    const first = await get(path, id);
    expect(first.status).toBe(200);
    expect(calls, path).toHaveBeenCalledTimes(1);
    const counts = [...probe.worker];
    calls.mockClear();
    elapsed++;
    const second = await get(path, id);
    expect(second.status).toBe(200);
    if (path.startsWith("/work/rows")) expect(JSON.parse(second.body)).toEqual(JSON.parse(first.body));
    if (id === "b") expect(second.body).not.toContain(repos[0]!);
    if (path === "/?format=workspace") {
      expect((await get("/")).status).toBe(200);
      const tag = second.headers.get("etag");
      expect(tag).toBeTruthy();
      const conditional = await serverRequest(server, path, { cookie: cookie(id), "if-none-match": tag! });
      expect(conditional.status).toBe(304);
      expect(conditional.body).toBe("");
    }
    expect.soft(calls.mock.calls.length, path).toBe(0);
    expect.soft([...probe.worker], path).toEqual(counts);
  }
});

test("a kept list expires at the original heartbeat and age, and is never used for reconciliation", async () => {
  store.handle.prepare("INSERT INTO runner(name,host,credential_hash,capacity,registered_at,heartbeat_at) VALUES ('runner','host','hash',1,?,?)")
    .run(now.toISOString(), new Date(now.getTime() - DEFAULT_LIVENESS_MS + 100).toISOString());
  const calls = await listJobs();
  for (const [tick, jobs] of [[0, 1], [99, 1], [100, 2], [100, 3], [101, 4], [5000, 4], [5102, 5], [1, 6]] as const) {
    elapsed = tick;
    expect((await get("/work/rows?view=running")).status).toBe(200);
    expect(calls.mock.calls.length, String(tick)).toBe(jobs);
  }
  for (const key of ["request", "task", "result"]) expect((await get("/work/rows?view=running&" + key + "=1")).status).toBe(200);
  expect(calls).toHaveBeenCalledTimes(9);
});

test("a commit during a fill is never kept, the next visit sees it, and placement and scope still gate every hit", async () => {
  const reader = readExecutorOf(store)!, snapshot = reader.snapshot.bind(reader);
  const calls = await listJobs();
  const other = new DatabaseSync(join(dir, "orders.db"));
  try {
    calls.mockImplementationOnce(async job => {
      const answer = await snapshot(job);
      other.exec("UPDATE task SET title='During fill'");
      return answer;
    });
    const path = "/work/rows";
    // The first visit serves its own consistent read (taken before the commit landed) and does not keep it;
    // the next visit reads again and sees the commit, then later identical visits reuse that newer read.
    expect((await get(path)).body).not.toContain("During fill");
    expect((await get(path)).body).toContain("During fill");
    expect((await get(path)).body).toContain("During fill");
    expect(calls).toHaveBeenCalledTimes(2);
    other.exec("UPDATE task SET title='Since fill'");
    expect((await get(path)).body).toContain("Since fill");
    expect(calls).toHaveBeenCalledTimes(3);
    identityGeneration++;
    expect((await get(path)).status).toBe(200);
    expect(calls).toHaveBeenCalledTimes(4);
    admitted = [repos[1]!];
    const limited = JSON.parse((await get(path)).body);
    expect(limited.rows.length).toBeGreaterThan(0);
    expect(limited.rows.every((row: { id: string }) => Number(row.id.slice(6)) % 2 === 1)).toBe(true);
    store.handle.prepare("UPDATE task_ref SET repo=? WHERE repo=?").run(repos[0]!, repos[1]!);
    expect(JSON.parse((await get(path)).body).rows).toEqual([]);
    expect(calls).toHaveBeenCalledTimes(6);
  } finally { other.close(); }
});

test("a missing workspace marker is an external fact even when the database stays unchanged", async () => {
  store.handle.exec("UPDATE task SET state='done' WHERE id='scale-00000'");
  store.handle.prepare("UPDATE run SET worktree=? WHERE id=3").run(dir);
  const calls = await listJobs();
  expect((await get("/work/rows")).status).toBe(200);
  writeFileSync(join(dir, MARKER), "unreadable");
  expect((await get("/work/rows")).status).toBe(200);
  expect(calls).toHaveBeenCalledTimes(2);
});

test("the worker's three-minute runner cutoff and the age printed on a row both bound sharing", async () => {
  store.handle.prepare("INSERT INTO runner(name,host,credential_hash,capacity,registered_at,heartbeat_at) VALUES ('runner','host','hash',1,?,?)")
    .run(now.toISOString(), new Date(now.getTime() - 180_000 + 50).toISOString());
  const calls = await listJobs();
  store.handle.prepare("UPDATE task SET updated_at = ? WHERE id='scale-00003'").run(new Date(now.getTime() - 29_000).toISOString());
  for (const [tick, jobs] of [[0, 1], [49, 1], [50, 2], [999, 2], [1000, 3]] as const) {
    elapsed = tick;
    expect((await get("/work/rows")).status).toBe(200);
    expect.soft(calls.mock.calls.length, String(tick)).toBe(jobs);
  }
});

test("a list that crosses the Work runner cutoff while on the reader is retried", async () => {
  store.handle.prepare("INSERT INTO runner(name,host,credential_hash,capacity,registered_at,heartbeat_at) VALUES ('runner','host','hash',1,?,?)")
    .run(now.toISOString(), new Date(now.getTime() - 180_000 + 50).toISOString());
  const reader = readExecutorOf(store)!, snapshot = reader.snapshot.bind(reader);
  const calls = await listJobs();
  calls.mockImplementationOnce(async job => {
    const value = await snapshot(job);
    elapsed = 50;
    return value;
  });
  expect((await get("/work/rows")).status).toBe(200);
  expect(calls).toHaveBeenCalledTimes(2);
});

test("a legacy first result retires setup once the worker answer stands", async () => {
  const reader = readExecutorOf(store)!;
  const calls = vi.spyOn(reader, "snapshot");
  store.handle.exec("UPDATE run SET outcome='built' WHERE id=1");
  expect(store.installationFact("first-success-at")).toBeNull();
  const shown = await get("/?format=workspace");
  expect(JSON.parse(shown.body).view.setup).toBeNull();
  expect(store.installationFact("first-success-at")).toBe(now.toISOString());
  expect(calls).toHaveBeenCalledTimes(1);
});

test("an empty console's first visit uses the reader before opening Chat", async () => {
  store.handle.exec("DELETE FROM artifact; DELETE FROM run; DELETE FROM task; DELETE FROM task_ref");
  const reader = readExecutorOf(store)!;
  const calls = vi.spyOn(reader, "snapshot");
  const reply = await get("/");
  expect(reply.status).toBe(303);
  expect(reply.headers.get("location")).toBe("/chat");
  expect(calls).toHaveBeenCalledTimes(1);
});

test("a real plan uses the browser preview, then rechecks the session after that second wait", async () => {
  for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", now);
  const id = "check-plan", title = "Validate the delivery address";
  fileTaskProposal(store, { id, title, repo: repos[0]!, filedVia: "cli", planning: "skip" }, now);
  propose(store, { taskId: id, goal: title, touches: ["checkout.ts"], acceptance: [{ id: "c1", statement: "Validates addresses", how: null, evidence: ["manual-review"] }], now });
  const reader = readExecutorOf(store)!, snapshot = reader.snapshot.bind(reader);
  let revoke = false, previews = 0;
  vi.spyOn(reader, "snapshot").mockImplementation(async job => {
    const answer = await snapshot(job);
    if (job.work?.kind === "deck" && job.work.previews?.has(id)) {
      previews++;
      if (revoke) store.dropWebSession(PersistentSessions.hash("a".repeat(64)));
    }
    return answer;
  });
  const first = await get("/engine/decide/deck");
  expect(first.status).toBe(200);
  expect(JSON.parse(first.body).cards).toContainEqual(expect.objectContaining({ kind: "plan", taskId: id }));
  expect(previews).toBe(1);
  revoke = true;
  const refused = await get("/engine/decide/deck");
  expect(refused.status).toBe(303);
  expect(refused.body).not.toContain(title);
});

test("the paired phone's list and deck use its own admission and keep cursor errors distinct", async () => {
  const { id, recoveryGeneration } = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId: "dev_bea", accountName: "bea", deviceName: "Bea's iPhone", phoneStaticPub: Buffer.alloc(32, 1),
    deviceRelayPub: Buffer.alloc(32, 2), devicePsk: Buffer.alloc(32, 3), recoveryGeneration, accountGeneration: store.accountOf("bea")!.generation, createdAt: now.toISOString() });
  expect(activatePendingDevice(store, "dev_bea", now)).toBe("activated");
  const who = { kind: "paired-device" as const, deviceId: "dev_bea", accountName: "bea", workspaceId: id, recoveryGeneration, requestFromThisComputer: false as const };
  const phone = phoneReadsOf(server)!;
  const rows = await phone.workRows(who, {});
  expect(rows).toMatchObject({ spend: null, limits: null });
  expect(JSON.stringify(rows)).not.toContain(repos[0]!);
  expect(await phone.decideDeck!(who, {})).toBeTruthy();
  await expect(phone.workRows(who, { cursor: "bad" })).rejects.toMatchObject({ code: "invalid_cursor" });
  await expect(phone.decideDeck!(who, { cursor: "bad" })).rejects.toMatchObject({ code: "invalid_cursor" });
  expect(probe.worker[0]).toBeGreaterThan(0);
  const reader = readExecutorOf(store)!, snapshot = reader.snapshot.bind(reader);
  vi.spyOn(reader, "snapshot").mockImplementationOnce(async job => {
    const answer = await snapshot(job);
    identityGeneration++;
    return answer;
  }).mockImplementationOnce(async job => {
    const answer = await snapshot(job);
    revokePairedDeviceRecord(store.handle, "dev_bea", now);
    return answer;
  });
  await expect(phone.decideDeck!(who, {})).rejects.toMatchObject({ code: "standing_revoked" });
  await expect(phone.workRows(who, {})).rejects.toMatchObject({ code: "standing_revoked" });
});

test("a failed reader refuses the entire read without a local retry or validator", async () => {
  const reader = readExecutorOf(store)!;
  vi.spyOn(reader, "snapshot").mockRejectedValue(new ReadExecutorError("internal reader failure"));
  for (const path of ["/work/rows", "/?format=workspace", "/engine/decide/deck"]) {
    const answer = await get(path);
    expect.soft(answer.status, path).toBe(503);
    expect.soft(answer.headers.has("retry-after")).toBe(true);
    expect.soft(answer.headers.has("etag")).toBe(false);
    expect.soft(/scale-|internal reader failure/.test(answer.body)).toBe(false);
  }
});

test.each(["ceiling", "session", "invalidation"])("after the worker answers, recheck %s", async change => {
  const reader = readExecutorOf(store)!, snapshot = reader.snapshot.bind(reader);
  vi.spyOn(reader, "snapshot").mockImplementationOnce(async job => {
    const value = await snapshot(job);
    if (change === "ceiling") admitted = [];
    else if (change === "session") store.dropWebSession(PersistentSessions.hash("a".repeat(64)));
    else {
      store.handle.exec("UPDATE task SET title='Changed title'");
      store.handle.exec("UPDATE task SET title='Committed title'");
    }
    return value;
  });
  const result = await get("/work/rows");
  expect(result.status).toBe(change === "session" ? 303 : change === "ceiling" ? 403 : 200);
  if (change === "invalidation") expect(result.body).toContain("Committed title");
  else expect(result.body).not.toContain("scale-");
});

test("an expired token or rotated account cannot receive a successful read", async () => {
  const reader = readExecutorOf(store)!, snapshot = reader.snapshot.bind(reader);
  const token = mintApiToken();
  store.createApiToken({ id: token.id, account: "alex", name: "operator", secretHash: token.hash, access: "act", projects: null,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, new Date());
  const headers = { authorization: "Bearer " + token.token };
  for (const path of ["/work/rows", "/", "/?view=order", "/engine/decide/deck"])
    expect((await serverRequest(server, path, headers)).status, path).toBe(200);
  store.handle.exec("UPDATE task SET title='Before token expiry' WHERE id='scale-00001'");
  vi.spyOn(reader, "snapshot").mockImplementationOnce(async job => {
    const answer = await snapshot(job);
    store.handle.prepare("UPDATE credential SET expires_at = ? WHERE id = ?").run(new Date(0).toISOString(), token.id);
    return answer;
  }).mockImplementationOnce(async job => {
    const answer = await snapshot(job);
    store.handle.exec("UPDATE approver SET generation=generation+1 WHERE name='alex'");
    return answer;
  });
  expect((await serverRequest(server, "/work/rows", headers)).status).toBe(403);
  expect((await get("/?format=workspace")).status).toBe(303);
});

test("even a conditional read refuses continuous churn after the final uncached job", async () => {
  const tag = (await get("/?format=workspace")).headers.get("etag");
  expect(tag).toBeTruthy();
  store.handle.exec("UPDATE task SET title='Before churn' WHERE id='scale-00001'");
  const reader = readExecutorOf(store)!, snapshot = reader.snapshot.bind(reader);
  const calls = vi.spyOn(reader, "snapshot").mockImplementation(async job => {
    const answer = await snapshot(job);
    store.handle.exec("UPDATE task SET title=title || ' changed' WHERE id='scale-00001'");
    return answer;
  });
  const reply = await serverRequest(server, "/?format=workspace", { cookie: cookie("a"), "if-none-match": tag! });
  expect(reply.status).toBe(503);
  expect(reply.headers.get("retry-after")).toBe("1");
  expect(calls).toHaveBeenCalledTimes(3);
});

test("a direct revision change on the console connection reaches the next Work document", async () => {
  expect((await get("/")).status).toBe(200);
  // The wire budget moves only the workspace cursor, without a task write or another connection.
  store.handle.exec("UPDATE service_cursor SET value=value+1 WHERE key='workspace-content:v1'");
  const calls = vi.spyOn(readExecutorOf(store)!, "snapshot");
  expect((await get("/")).status).toBe(200);
  expect(calls).toHaveBeenCalledTimes(1);
});

test("the exact inclusive heartbeat endpoint can be read at that instant, never carried across it", async () => {
  store.handle.prepare("INSERT INTO runner(name,host,credential_hash,capacity,registered_at,heartbeat_at) VALUES ('runner','host','hash',1,?,?)")
    .run(now.toISOString(), new Date(now.getTime() - DEFAULT_LIVENESS_MS).toISOString());
  const reader = readExecutorOf(store)!;
  const calls = vi.spyOn(reader, "snapshot");
  expect((await get("/?format=workspace")).status).toBe(200);
  expect(calls).toHaveBeenCalledTimes(1);
  expect((await calls.mock.results[0]!.value).expiresAt).toBe(now.getTime());
});

test("Work retries on the pool when a full queue clears", async () => {
  const reader = readExecutorOf(store)!;
  const snapshot = reader.snapshot.bind(reader);
  const stop = new AbortController();
  const job = { now: now.toISOString(), chrome: null, pages: [] };
  const queued = Array.from({ length: 1_001 }, () => snapshot(job, stop.signal).catch(() => null));
  const calls = vi.spyOn(reader, "snapshot").mockImplementationOnce(async (...args) => {
    try { return await snapshot(...args); }
    finally { stop.abort(); }
  });
  try {
    expect((await get("/work/rows")).status).toBe(200);
    expect(calls).toHaveBeenCalledTimes(2);
  } finally {
    stop.abort();
    await Promise.all(queued);
  }
});

test("health and a live change progress during a blocked cold read, including a new summary after invalidation", async () => {
  const frames: string[] = [];
  let received = () => {};
  const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { frames.push(chunk.toString()); done(); received(); } });
  Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
  const request = new IncomingMessage(socket as Socket);
  request.method = "GET";
  request.url = "/live?room=workspace&room=summary";
  request.headers = { host: "127.0.0.1:4180", cookie: cookie("a"), accept: "text/event-stream" };
  const response = new ServerResponse(request);
  response.assignSocket(socket as Socket);
  server.emit("request", request, response);
  const untilFrame = (part: string) => new Promise<void>(done => {
    received = () => { if (frames.join("").includes(part)) done(); };
    received();
  });
  try {
    await untilFrame('"room":"summary"');
    expect.soft(probe.worker[0]).toBeGreaterThan(0);
    frames.length = 0;
    Atomics.store(probe.worker, 2, 1);
    const pending = get("/work/rows?state=failed");
    await Promise.race([Atomics.waitAsync(probe.worker, 3, 0).value, pending.then(() => { throw Error("answered without a worker barrier"); })]);
    expect(Atomics.load(probe.worker, 3)).toBe(1);
    // A disconnected queued read settles and leaves the queue even with the only worker blocked.
    const reader = readExecutorOf(store)!;
    const queued = Array.from({ length: 1_000 }, () => {
      const stop = new AbortController();
      const job = reader.snapshot({ now: now.toISOString(), chrome: null, pages: [] }, stop.signal);
      return { stop, refused: job.catch((error: unknown) => error) };
    });
    try {
      const busy = await get("/work/rows");
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("1");
    } finally { for (const { stop } of queued) stop.abort(); }
    const results = await Promise.all(queued.map(one => one.refused));
    expect(results.every(error => error instanceof ReadExecutorError)).toBe(true);
    store.handle.exec("UPDATE task SET title='Live change'");
    expect((await get("/healthz")).status).toBe(200);
    await untilFrame('"room":"workspace"');
    expect(Atomics.load(probe.worker, 2)).toBe(1);
    release();
    expect((await pending).status).toBe(200);
    await untilFrame("Live change");
  } finally { release(); response.destroy(); socket.destroy(); }
});
