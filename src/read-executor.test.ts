/** Heavy reads on read-only worker connections (read-executor.ts): same pages, same errors, a free request loop. */
import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyLedgerChain } from "./ledger-chain.js";
import { openStore, type Store } from "./store.js";
import { createDecisionServer } from "./serve.js";
import { mintApiToken } from "./api-tokens.js";
import { ReadExecutor, ReadExecutorError, attachReadExecutor, proveReadOnly, readExecutorOf } from "./read-executor.js";
import { workCountsByProject, workIndexPage, WorkIndexCursorError } from "./work-index.js";
import { projectSummaryOf } from "./console-chrome.js";
import { addApprover } from "./scope.js";
import { serverRequest } from "../test/server-request.js";
import { PersistentSessions, SESSION_COOKIE } from "./server/session.js";

let dir: string, store: Store, file: string, project: string;
const stamp = "2026-10-07T10:00:00.000Z";
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-read-executor-")));
  file = join(dir, "orders.db");
  project = join(dir, "project");
  mkdirSync(project);
  store = openStore(file);
  store.transact(() => {
    store.handle.prepare("INSERT INTO project(path,name,added_at,last_opened_at) VALUES(?,?,?,?)").run(project, "Read project", stamp, stamp);
    const task = store.handle.prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES(?,?,?,?,?)");
    const ref = store.handle.prepare("INSERT INTO task_ref(backend,external_id,repo) VALUES('built-in',?,?)");
    const run = store.handle.prepare("INSERT INTO run(task_ref,lease_id,runner,started_at,phase,branch,worktree) VALUES(?,?,'reader-agent',?,'build','reader',?)");
    for (let i = 0; i < 60; i++) {
      task.run(`read-task-${i}`, `Read task ${i}`, i < 5 ? "running" : i < 10 ? "done" : "queued", stamp, stamp);
      const id = ref.run(`read-task-${i}`, i % 7 === 0 ? null : project).lastInsertRowid;
      if (i < 5) run.run(id, `read-lease-${i}`, stamp, project);
    }
  });
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const now = new Date("2026-10-07T12:00:00.000Z");
const access = { principal: "operator" as const, repos: null, includeUnplaced: true };

test("a worker's read-only page equals the in-process page, page by page and per view", async () => {
  const reads = new ReadExecutor(file, 2);
  try {
    for (const view of ["all", "needs-you", "running", "completed"] as const) {
      let cursor: string | null = null;
      do {
        const options = { view, limit: 7, cursor };
        const local = workIndexPage(store, now, access, options);
        expect(await reads.workIndexPage(now, access, options)).toEqual(local);
        cursor = local.nextCursor;
      } while (cursor !== null);
    }
    const limited = { principal: "operator" as const, repos: [project], includeUnplaced: false };
    expect(await reads.workIndexPage(now, limited, { state: "queued", limit: 100 })).toEqual(workIndexPage(store, now, limited, { state: "queued", limit: 100 }));
    // The same cursor refusal, as the same error class the CLI turns into a usage message.
    await expect(reads.workIndexPage(now, access, { cursor: "not-a-cursor" })).rejects.toBeInstanceOf(WorkIndexCursorError);
  } finally { await reads.close(); }
});

test("the console's chrome on a worker equals it in process, for each reader's own scope", async () => {
  const reads = new ReadExecutor(file, 2);
  try {
    const projects = [{ path: project, name: "Read project" }];
    for (const one of [{ ...access, viewer: "alex" }, { principal: "operator" as const, repos: [project], includeUnplaced: false, viewer: "robin" }]) {
      expect(await reads.workCounts(now, one)).toEqual(workCountsByProject(store, now, one));
      expect(await reads.projectSummary(now, one, one.viewer, projects, undefined)).toEqual(projectSummaryOf(store, now, one, one.viewer, projects, undefined));
    }
  } finally { await reads.close(); }
});

test("a worker reads committed writes, never writes, and fails rather than falling back", async () => {
  const reads = new ReadExecutor(file, 1);
  try {
    expect((await reads.workIndexPage(now, access, { limit: 100 })).totals.all).toBe(60);
    store.handle.prepare("UPDATE task SET title='Renamed after commit' WHERE id='read-task-20'").run();
    const page = await reads.workIndexPage(now, access, { limit: 100 });
    expect(page.items.find(item => item.rootId === "read-task-20")?.title).toBe("Renamed after commit");
  } finally { await reads.close(); }
  // A file that is not this schema's database: one terminal error, no in-process answer.
  const missing = new ReadExecutor(join(dir, "missing.db"), 1);
  try { await expect(missing.workIndexPage(now, access, {})).rejects.toThrow(/read-only at the current schema/); }
  finally { await missing.close(); }
});

test("close fails queued and running reads once and refuses new ones", async () => {
  const reads = new ReadExecutor(file, 1);
  const queued = [reads.workIndexPage(now, access, {}), reads.workIndexPage(now, access, {}), reads.workIndexPage(now, access, {})];
  const settled = Promise.allSettled(queued);
  await reads.close();
  for (const result of await settled) expect(result.status === "rejected" && result.reason instanceof ReadExecutorError).toBe(true);
  await expect(reads.workIndexPage(now, access, {})).rejects.toThrow(/closing/);
  const detach = attachReadExecutor(store, reads);
  expect(readExecutorOf(store)).toBe(reads);
  detach();
  expect(readExecutorOf(store)).toBeNull();
});

test("remote task list: identical output through the worker, and the request loop stays free while it reads", async () => {
  store.saveApprover("reader", "unused-password", now);
  const token = mintApiToken();
  store.createApiToken({ id: token.id, account: "reader", name: "reader-laptop", secretHash: token.hash, access: "read", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), by: "reader" }, new Date());
  const serve = async (readWorkers: number) => {
    const server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), configDir: dir, readWorkers });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address !== "object") throw new Error("listen");
    const list = async (argv: string[]) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/cli`, { method: "POST", headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" }, body: JSON.stringify({ argv }) });
      return { status: response.status, body: await response.json() as { exitCode: number; stdout: string } };
    };
    return { server, list, attached: readExecutorOf(store) };
  };
  const commands = [["task", "list", "--limit", "40", "--json"], ["task", "list", "--view", "running"], ["task", "list", "--cursor", "bad", "--json"], ["task", "list", "--state", "done", "--json"]];
  const inProcess = await serve(0);
  expect(inProcess.attached).toBeNull();
  const expected = [];
  try { for (const argv of commands) expected.push(await inProcess.list(argv)); }
  finally { await new Promise(resolve => inProcess.server.close(resolve)); }
  expect(expected[0]!.body.exitCode).toBe(0);
  expect(expected[2]!.body.stdout).toContain("Invalid page cursor");

  const offloaded = await serve(2);
  expect(offloaded.attached).toBeInstanceOf(ReadExecutor);
  try {
    for (const [index, argv] of commands.entries()) expect(await offloaded.list(argv)).toEqual(expected[index]);
    // The loop stays free while a read is outstanding, proven by events rather than a wall-clock budget (a 1 s
    // event-loop-delay cap failed at 2 s on a loaded CI runner): one list's worker read is held open, and while it is
    // held a timer fires and 24 more lists are answered through the worker, identical to the in-process pages.
    const executor = offloaded.attached!;
    const read = executor.workIndexPage.bind(executor);
    let calls = 0;
    let entered!: () => void, release!: () => void;
    const held = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    executor.workIndexPage = async (...args) => {
      const page = read(...args);
      if (calls++ === 0) { entered(); await gate; }
      return page;
    };
    let heldAnswered = false;
    const first = offloaded.list(commands[0]!).then(result => { heldAnswered = true; return result; });
    await held;
    await new Promise(resolve => setTimeout(resolve, 0));
    const results = await Promise.all(Array.from({ length: 24 }, () => offloaded.list(commands[0]!)));
    expect(heldAnswered).toBe(false);
    for (const result of results) expect(result).toEqual(expected[0]);
    expect(calls).toBe(25);
    release();
    expect(await first).toEqual(expected[0]);
  } finally { await new Promise(resolve => offloaded.server.close(resolve)); }
  // Close detaches the executor from the store, so later local commands read in-process again.
  expect(readExecutorOf(store)).toBeNull();
});

test.each(["session ended", "account revoked", "project access removed", "console ceiling narrowed"])("chrome prefetch rechecks authority after the worker returns: %s", async change => {
  const added = addApprover(store, "alex", now);
  if (!added.ok) throw new Error("account fixture");
  expect(addApprover(store, "admin", now, { name: "alex", token: added.token }).ok).toBe(true);
  const sessionId = "a".repeat(64), at = Date.now();
  store.saveWebSession({ idHash: PersistentSessions.hash(sessionId), account: "alex", csrf: "b".repeat(64), role: "approver",
    generation: store.approverGeneration("alex")!, createdAt: at, lastSeen: at, project, projectRevision: 0, ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });
  let admitted = [project];
  const server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repos: [project], admittedRepos: () => admitted, allowedHosts: ["127.0.0.1:4180"], readWorkers: 1 });
  let release!: () => void;
  try {
    const reads = readExecutorOf(store)!;
    // The page visit's chrome is one snapshot read on the worker (work-snapshots.ts): hold it there.
    const read = reads.snapshot.bind(reads);
    let entered!: () => void;
    const held = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    reads.snapshot = async (...args) => { const value = await read(...args); entered(); await resume; return value; };
    const response = serverRequest(server, "/t/read-task-1?format=workspace", { cookie: `${SESSION_COOKIE}=${sessionId}` });
    await Promise.race([held, response.then(result => { throw new Error(`answered before prefetch: ${result.status} ${result.body}`); })]);
    if (change === "session ended") store.dropWebSession(PersistentSessions.hash(sessionId));
    else if (change === "account revoked") expect(store.revokeAccount("alex", "admin", now).ok).toBe(true);
    else if (change === "project access removed") expect(store.setAccountProjects("alex", [], "admin", now).ok).toBe(true);
    else admitted = [];
    release();
    const result = await response;
    expect(result.status).toBe(change === "console ceiling narrowed" ? 404 : 303);
    if (change !== "console ceiling narrowed") expect(result.headers.get("location")).toContain("/login");
    expect(result.headers.has("etag")).toBe(false);
    expect(result.body).not.toContain('"title":"Read task 1"');
  } finally { release?.(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("chrome completed before another worker job is revalidated at render after an approval state changes", async () => {
  const added = addApprover(store, "alex", now);
  if (!added.ok) throw new Error("account fixture");
  const sessionId = "a".repeat(64), at = Date.now();
  store.saveWebSession({ idHash: PersistentSessions.hash(sessionId), account: "alex", csrf: "b".repeat(64), role: "approver",
    generation: store.approverGeneration("alex")!, createdAt: at, lastSeen: at, project, projectRevision: 0, ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });
  const server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repos: [project], allowedHosts: ["127.0.0.1:4180"], readWorkers: 2, clock: () => now });
  let release!: () => void;
  try {
    const reads = readExecutorOf(store)!;
    // The visit's chrome is one snapshot read on a worker (work-snapshots.ts): the first one read is held until the
    // approval states below changed; any newer one reads at once.
    const snapshot = reads.snapshot.bind(reads);
    let entered!: () => void, first = true;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    reads.snapshot = async (...args) => { const value = await snapshot(...args); if (first) { first = false; entered(); await resume; } return value; };
    const response = serverRequest(server, `/?project=${encodeURIComponent(project)}&view=board&format=workspace`, { cookie: `${SESSION_COOKIE}=${sessionId}` });
    await Promise.race([waiting, response.then(result => { throw new Error(`answered before prefetch: ${result.status}`); })]);
    // Cancel the tasks whose unapproved plans contribute Needs you. The next page must not retain their old asks.
    for (let i = 10; i < 60; i++) expect(store.cancelTask(`read-task-${i}`, now).ok).toBe(true);
    release();
    const result = await response;
    expect(result.status).toBe(200);
    const workspace = JSON.parse(result.body);
    const current = projectSummaryOf(store, now, { ...access, repos: [project], viewer: "alex" }, "alex", [{ path: project, name: "Read project" }], join(dir, "evidence"));
    const counts = workCountsByProject(store, now, { ...access, repos: [project], viewer: "alex" });
    // Each row carries its project's Needs-you count, read as current as the rest.
    expect(workspace.projectStates).toEqual(current.map(one => ({ ...one, needsYou: counts.find(row => row.repo === one.path)?.totals["needs-you"] ?? 0 })));
    expect(workspace.navigation.find((one: { label: string }) => one.label === "Home").count).toBe(counts.filter(one => one.repo === project).reduce((n, one) => n + one.totals["needs-you"], 0) + 1); // + the setup step: no builder here
  } finally { release?.(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("read cache isolates different project scopes, clones results, and invalidates immediately on commit", async () => {
  const otherProject = join(dir, "other-project");
  mkdirSync(otherProject);
  store.transact(() => {
    store.handle.prepare("INSERT INTO project(path,name,added_at,last_opened_at) VALUES(?,?,?,?)").run(otherProject, "Other", stamp, stamp);
    store.handle.prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES(?,?,?,?,?)").run("other-only-1", "Secret other task", "queued", stamp, stamp);
    store.handle.prepare("INSERT INTO task_ref(backend,external_id,repo) VALUES('built-in',?,?)").run("other-only-1", otherProject);
  });
  const reads = new ReadExecutor(file, 2);
  try {
    const scopeA = { principal: "operator" as const, repos: [project], includeUnplaced: false };
    const scopeB = { principal: "operator" as const, repos: [otherProject], includeUnplaced: false };
    const [a1, a2, b1] = await Promise.all([
      reads.workIndexPage(now, scopeA, { limit: 100 }),
      reads.workIndexPage(now, scopeA, { limit: 100 }),
      reads.workIndexPage(now, scopeB, { limit: 100 }),
    ]);
    expect(a1).toEqual(a2);
    expect(a1.items.some(one => one.rootId === "other-only-1")).toBe(false);
    expect(b1.items.map(one => one.rootId)).toEqual(["other-only-1"]);

    // Mutating a returned object must not pollute the cache for subsequent callers.
    a1.items[0]!.title = "MUTATED_BY_CALLER";
    const a3 = await reads.workIndexPage(now, scopeA, { limit: 100 });
    expect(a3.items[0]!.title).not.toBe("MUTATED_BY_CALLER");

    // Any committed write invalidates the completed cache immediately via PRAGMA data_version.
    store.handle.prepare("UPDATE task SET title='Fresh after commit' WHERE id='other-only-1'").run();
    const b2 = await reads.workIndexPage(now, scopeB, { limit: 100 });
    expect(b2.items[0]!.title).toBe("Fresh after commit");
  } finally { await reads.close(); }
});

test("a worker connection must refuse writes: a read-only one passes, a writable one is refused (and nothing is written)", async () => {
  const { openStoreReadOnly } = await import("./store.js");
  const readOnly = openStoreReadOnly(file)!;
  try { expect(() => proveReadOnly(readOnly.handle)).not.toThrow(); } finally { readOnly.close(); }
  expect(() => proveReadOnly(store.handle)).toThrow(/not proved read-only/);
  // A writable database the probe can't even address (no service_cursor) is refused too: only SQLITE_READONLY proves it.
  const { DatabaseSync } = await import("node:sqlite");
  const bare = new DatabaseSync(join(dir, "bare.db"));
  try { expect(() => proveReadOnly(bare as unknown as Parameters<typeof proveReadOnly>[0])).toThrow(/not proved read-only/); } finally { bare.close(); }
});

/** A browser session for alex on `project`, and a server with one read worker on this store, its clock `clock`. */
function snapshotServer(clock: () => Date) {
  const added = addApprover(store, "alex", now);
  if (!added.ok) throw new Error("account fixture");
  const sessionId = "a".repeat(64), at = Date.now();
  store.saveWebSession({ idHash: PersistentSessions.hash(sessionId), account: "alex", csrf: "b".repeat(64), role: "approver",
    generation: store.approverGeneration("alex")!, createdAt: at, lastSeen: at, project, projectRevision: 0, ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });
  const server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repos: [project], allowedHosts: ["127.0.0.1:4180"], readWorkers: 1, clock });
  return { server, cookie: `${SESSION_COOKIE}=${sessionId}` };
}

test("Audit checks the worker's head and new entries before replying, and remembers a break", async () => {
  const { server, cookie } = snapshotServer(() => now);
  try {
    const reads = readExecutorOf(store)!, walk = reads.verifyLedger.bind(reads);
    let walks = 0;
    reads.verifyLedger = async (...args) => {
      walks++;
      const report = await walk(...args);
      expect(report).toEqual(verifyLedgerChain(store.handle, undefined, report.checkedAt));
      store.recordAction({ at: stamp, actor: "alex", repo: project, taskId: null, runId: null, action: "during read", outcome: "ok", source: "work" });
      return report;
    };
    const page = async () => {
      const response = await serverRequest(server, "/ledger?format=json", { cookie });
      expect(response.status).toBe(200);
      return JSON.parse(response.body) as { chain: { through: number }; entries: { action: string }[] };
    };
    const first = await page();
    expect(first.entries[0]?.action).toBe("during read");
    expect(first.chain).toMatchObject({ ok: true, through: store.ledgerChain().through });
    store.handle.exec("DROP TRIGGER ledger_seal_no_update");
    store.handle.prepare("UPDATE ledger_seal SET hash = ? WHERE id = ?").run("0".repeat(64), first.chain.through);
    expect((await page()).chain).toMatchObject({ ok: false, problem: { id: first.chain.through } });
    expect(walks).toBe(1);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("a full worker walk reports tampering even if the ledger is repaired before the next read", async () => {
  const reads = new ReadExecutor(file, 1);
  try {
    store.sealLedger();
    store.handle.exec("DROP TRIGGER action_ledger_no_update");
    const change = store.handle.prepare("UPDATE action_ledger SET detail = ? WHERE id = 1");
    const original = store.handle.prepare("SELECT detail FROM action_ledger WHERE id = 1").get()!;
    change.run("altered");
    const pending = store.prepareLedgerChain(reads);
    expect(pending).not.toBeNull();
    expect(store.prepareLedgerChain(reads)).toBe(pending);
    await pending;
    change.run(original["detail"]);
    expect(verifyLedgerChain(store.handle).ok).toBe(true);
    expect(store.ledgerChain({ full: true })).toMatchObject({ ok: false, problem: { id: 1 } });
  } finally { await reads.close(); }
});

test("Audit rechecks the session after the ledger walk", async () => {
  const { server, cookie } = snapshotServer(() => now);
  try {
    const reads = readExecutorOf(store)!, walk = reads.verifyLedger.bind(reads);
    reads.verifyLedger = async (...args) => {
      const report = await walk(...args);
      store.dropWebSession(PersistentSessions.hash("a".repeat(64)));
      return report;
    };
    const response = await serverRequest(server, "/ledger?format=json", { cookie });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toContain("/login");
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("a chat validator issued over a snapshot one revision behind is never a 304 at the newer revision", async () => {
  // The server's clock stands still: the kept snapshot is as fresh as the test says, however long a cold worker takes to
  // read it (the first /chat visit reads its landing pages on the worker). LAGGED_MS itself: work-snapshots.test.ts.
  const at = Date.now();
  const { server, cookie } = snapshotServer(() => new Date(at));
  let release!: () => void;
  try {
    const reads = readExecutorOf(store)!, read = reads.snapshot.bind(reads);
    let hold = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    reads.snapshot = async job => { if (hold) await held; return await read(job); };
    // A page move (`x-toolroll-read: navigate`) may be served one revision behind; a recovery read after a live change
    // (no header: "poll") never is (it must hold the write it recovers from), so this test moves between pages.
    const visit = (more: Record<string, string> = {}) => serverRequest(server, "/chat?format=workspace", { cookie, "x-toolroll-read": "navigate", ...more });
    // Teach /chat its pages and keep a snapshot at this revision; every later worker read then waits.
    // (Its pages settle over the first visits: what one visit reads through the chrome cache, the next learns.)
    for (let i = 0; i < 4; i++) expect((await visit()).status).toBe(200);
    hold = true;
    // An ordinary write (no task moved between projects): the kept snapshot is one revision behind and may serve.
    store.recordAction({ at: new Date().toISOString(), actor: "alex", repo: project, taskId: null, runId: null, action: "test note", outcome: "ok", source: "work" });
    const lagged = await Promise.race([visit(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the visit waited for a held worker read instead of the kept snapshot")), 5_000))]); // guard: bound fails fast instead of hanging on the held read; the answer is the fact
    expect(lagged.status).toBe(200);
    const again = await visit({ "if-none-match": lagged.headers.get("etag")! });
    expect(again.status).toBe(200);
  } finally { release?.(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("Home's early validator never outlives a hold that began while its snapshot was read", async () => {
  let at = Date.now();
  const { server, cookie } = snapshotServer(() => new Date(at));
  try {
    const reads = readExecutorOf(store)!, read = reads.snapshot.bind(reads);
    let armed = false, until = 0;
    // The next worker read starts after a short hold on a queued task commits (the revision and the boundary move).
    reads.snapshot = async job => {
      if (armed) { armed = false; until = at + 5_000; store.hold(store.lookupRef("read-task-20")!.id, "Back in five seconds", new Date(until), new Date(at)); }
      return await read(job);
    };
    const HOME = `/?project=${encodeURIComponent(project)}&view=all&format=workspace`;
    for (let i = 0; i < 2; i++) expect((await serverRequest(server, HOME, { cookie })).status).toBe(200);
    // The kept snapshot ages out, so this visit waits for a worker read, during which the hold begins.
    at += 6_000; armed = true;
    const during = await serverRequest(server, HOME, { cookie });
    expect(during.status).toBe(200);
    expect(until).toBeGreaterThan(0);
    // Past the hold's end its rows read again (the hold is gone), never a 304 holding the held page.
    at = until + 1;
    const after = await serverRequest(server, HOME, { cookie, "if-none-match": during.headers.get("etag")! });
    expect(after.status).toBe(200);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("L1: /chat?lead and /chat?proposal skip personal Chat landing prefetch while cold /chat prefetches landing views", async () => {
  let at = Date.now();
  const { server, cookie } = snapshotServer(() => new Date(at));
  try {
    const reads = readExecutorOf(store)!, read = reads.snapshot.bind(reads);
    const pageCounts: number[] = [];
    reads.snapshot = async (job, ...rest) => {
      pageCounts.push(job.pages.length);
      return await read(job, ...rest);
    };

    // Cold /chat?lead=... and /chat?proposal=... enter the team handler without consuming personal landing views,
    // so they must not enqueue personal landing pages on the read worker.
    await serverRequest(server, "/chat?lead=lead-1&format=workspace", { cookie });
    at += 10_000; // expire cached chrome snapshot so the next request is also a cold worker read
    await serverRequest(server, "/chat?proposal=1&format=workspace", { cookie });
    expect(pageCounts).toEqual([0, 0]);

    // Plain cold /chat still prefetches its personal landing views (catch-up, home views, crew).
    at += 10_000;
    await serverRequest(server, "/chat?format=workspace", { cookie });
    expect(pageCounts[2]).toBeGreaterThan(0);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
