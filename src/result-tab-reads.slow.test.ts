/**
 * The Result tab reads each fact once per request (work-reads.ts): its statement count is pinned here, in the ordinary
 * suite, so a change that makes the page re-read what it already read fails a PR's own checks instead of only the
 * advisory wire budgets job.
 *
 * Why it is pinned: 0.9.135 added owner mode's per-check "has anything changed?" read. The request's saved reads treated
 * every read they couldn't save as a possible write and dropped everything saved, about 21 times per request, so the
 * task page's facts were built three times and the Result tab ran ~1,000 statements (0.9.134: ~630). Owner mode's check
 * also cost a statement each time it was asked.
 */
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { background, installSqlCounter, newTally, tallyRequests, withTally, type Tally } from "../test/perf/wire-probe.js";
import { histories } from "../test/result-histories.js";
import { seeded, seedWireWorld, WIRE_NOW, type WireWorld } from "../test/wire-world.js";
import { WorkSnapshots } from "./work-snapshots.js";
import { ownerModeSetting } from "./owner-mode.js";
import { openStore, type Store } from "./store.js";
import { createDecisionServer, type DecisionServer } from "./serve.js";

const RESULT_READ_CEILING = 214;

let root: string, store: Store, server: DecisionServer, world: WireWorld, port: number, cookie = "";
let now = WIRE_NOW;
let probe: ReturnType<typeof tallyRequests>;
const realRandom = Math.random;

function send(path: string, headers: Record<string, string>, method = "GET", body?: string): Promise<{ status: number; body: string; headers: import("node:http").IncomingHttpHeaders; tally: Tally; sql: string[]; duplicates: string[] }> {
  const tally = newTally();
  const seen = new Map<string, number>(), sql: string[] = [], duplicates: string[] = [];
  let phase = 0;
  tally.observeSql = (statement, args) => {
    // A request has three independent reads: admission, recheck after the
    // worker and the transaction. Never ignore a repeat within any of them.
    if (statement === "BEGIN") phase = 2;
    const key = JSON.stringify([statement, args]);
    const prior = seen.get(key);
    if (statement === "PRAGMA data_version" && prior === 0) phase = 1;
    if (prior !== undefined) {
      const recheck = /^(PRAGMA data_version|SELECT generation FROM approver |SELECT \* FROM web_session |SELECT \* FROM task_ref WHERE backend |SELECT credential_hash, password_set, role, generation, revoked_at, projects_json FROM approver )/.test(statement);
      const snapshot = phase === 2 && /^(SELECT value FROM installation_fact |SELECT \* FROM project ORDER BY |SELECT name, role, projects_json FROM approver |SELECT mode, updated_by, updated_at FROM owner_mode )/.test(statement);
      // The worker rechecks the revision when its answer arrives, and
      // the transaction pins it independently even on a cache hit.
      const revision = statement.startsWith("SELECT CAST(value AS TEXT) AS value FROM service_cursor");
      if (!(prior < phase && (recheck || snapshot || revision)) && !(phase === 0 && revision)) duplicates.push(statement);
    }
    seen.set(key, phase);
    sql.push(statement);
  };
  probe.expect(tally);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, connection: "close", ...headers } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk as Buffer));
      response.on("end", () => setImmediate(() => resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString("utf8"), headers: response.headers, tally, sql, duplicates })));
    });
    request.on("error", reject);
    request.end(body);
  });
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: WIRE_NOW });
  installSqlCounter();
  await startWorld(3);
}, 300_000);

async function startWorld(resultVersions: number, busy = false) {
  Math.random = seeded(7);
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-result-reads-")));
  store = openStore(join(root, "config", "orders.db"));
  world = seedWireWorld(store, root, { tasks: busy ? 1378 : 300, resultVersions, busy });
  const refuse = async (): Promise<never> => { throw Error("this test never calls a model or the network"); };
  server = withTally(background, () => createDecisionServer({
    store, evidenceRoot: world.evidenceRoot, repos: world.repos, clock: () => new Date(now), connectionHome: root, toolHome: root, fenceAvailable: () => false,
    connectionProbe: async () => ({ code: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "", timedOut: false, notFound: false }),
    modelCatalogFetcher: refuse as typeof fetch, chatFetcher: refuse as typeof fetch, subscriptionChatRunner: refuse,
    modelRunner: async () => ({ code: 1, stdout: "", stderr: "" }),
    firstTaskRunner: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, notFound: true }),
    ghList: async () => ({ ok: false, reason: "gh-missing", message: "gh is not installed" }) as never,
  }));
  probe = tallyRequests(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  cookie = await loginAs("alex");
}

async function loginAs(name: keyof WireWorld["people"]): Promise<string> {
  const login = await send("/login", { "content-type": "application/x-www-form-urlencoded", origin: `http://127.0.0.1:${port}` }, "POST",
    new URLSearchParams({ name, token: world.people[name] }).toString());
  if (login.status !== 303) throw Error(`sign-in: ${login.status}`);
  return String(login.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
}

afterAll(async () => {
  Math.random = realRandom;
  vi.useRealTimers();
  await closeWorld();
});

async function closeWorld() {
  if (server?.listening) { server.closeAllConnections?.(); await new Promise<void>(resolve => server.close(() => resolve())); }
  store?.close();
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
}

async function result(id = world.resultTask, session = cookie, query = "tab=result", purpose = "navigate") {
  return send(`/t/${encodeURIComponent(id)}?${query}&format=workspace`, {
    cookie: session, accept: "application/json", "x-toolroll-read": purpose, "x-toolroll-work": "1",
  });
}

/** Owner mode is read again when anything was written since it was last read (owner-mode.ts), which a busy machine can do
 * between a page's check and its read: those repeats say nothing about the task's history. */
function ownerRechecks(sql: readonly string[]): number {
  return ["SELECT mode, updated_by, updated_at FROM owner_mode WHERE id = 1", "SELECT name, role, projects_json FROM approver WHERE revoked_at IS NULL"]
    .reduce((sum, read) => sum + Math.max(0, sql.filter(one => one === read).length - 1), 0);
}

function checkReads(response: Awaited<ReturnType<typeof result>>) {
  expect(response.status).toBe(200);
  expect(response.sql.filter(sql => sql === "BEGIN")).toHaveLength(1);
  expect(response.sql.indexOf("BEGIN")).toBeGreaterThan(0);
  expect(response.sql.at(-1)).toBe("COMMIT");
  expect(response.sql.filter(sql => /^\s*(INSERT|DELETE|UPDATE|REPLACE|CREATE)/i.test(sql))).toEqual([]);
  expect([2, 3]).toContain(response.sql.filter(sql => sql.includes("FROM service_cursor")).length);
  expect(response.duplicates).toEqual([]);
  expect(response.tally.statements).toBeLessThanOrEqual(RESULT_READ_CEILING);
}

test("Result reads one snapshot, once per statement and arguments", async () => {
  const first = await result();
  checkReads(first);
  const again = await result();
  checkReads(again);
  expect(again.tally.statements).toBeLessThanOrEqual(first.tally.statements);
});

test("Result matches the ordinary task workspace for the same run", async () => {
  await compareWorkspace(world.resultTask);
});

async function compareWorkspace(id: string) {
  const response = await result(id);
  checkReads(response);
  const page = JSON.parse(response.body);
  const ordinary = JSON.parse((await result(id, cookie, `run=${page.view.result.selected.build}`)).body);
  // Only the address, active tab and per-render conversation token belong to this navigation.
  expect(page).toEqual({
    ...ordinary, path: page.path, refreshUrl: page.refreshUrl,
    view: { ...ordinary.view, tab: "result" },
    conversation: { ...ordinary.conversation, requestId: page.conversation.requestId },
  });
}

test("more revisions, runs, checks and findings cost no extra statements", async () => {
  checkReads(await result());
  // Both samples start with the same installation-wide preflight cache warm.
  ownerModeSetting(store, now);
  const small = await result();
  await closeWorld();
  await startWorld(9);
  const id = world.resultTask;
  const add = store.handle.prepare(`INSERT INTO finding (family_root, task_id, repo, source, severity, summary, action, sent_by, sent_at)
    VALUES (?, ?, ?, 'person', 'LOW', ?, 'Check the total', 'alex', ?)`);
  for (let i = 0; i < 36; i++) add.run(id, id + "-r8", world.repos[0]!, `Item ${i}`, WIRE_NOW.toISOString());
  checkReads(await result(id));
  ownerModeSetting(store, now);
  const large = await result(id);
  checkReads(small);
  checkReads(large);
  expect(JSON.parse(small.body).view.result.attempts).toHaveLength(3);
  expect(JSON.parse(large.body).view.result.attempts).toHaveLength(9);
  function extra(a: string[], b: string[]) {
    const remaining = [...b];
    return a.filter(key => {
      const i = remaining.indexOf(key);
      if (i < 0) return true;
      remaining.splice(i, 1);
      return false;
    });
  }
  expect(extra(large.sql, small.sql)).toEqual([]);
  expect(large.tally.statements).toBe(small.tally.statements);
});

test("the next Result reflects a committed edit", async () => {
  const before = await result();
  const title = "Reconcile receipt totals";
  expect(JSON.parse(before.body).view.title).not.toBe(title);
  store.handle.prepare("UPDATE task SET title = ? WHERE id IN (?, ?)").run(title, world.resultTask, JSON.parse(before.body).view.id);
  expect(JSON.parse((await result()).body).view.title).toBe(title);
});

async function resultAfterWorker(change: () => void, session = cookie) {
  let answered = false;
  const spy = vi.spyOn(WorkSnapshots.prototype, "take");
  spy.mockImplementationOnce(async function (this: WorkSnapshots, job, exact) {
    spy.mockRestore();
    // No answer is allowed while the revision moves (the page then reads for itself): ask until one arrives.
    const reply = await vi.waitFor(async () => {
      const one = await this.take(job, exact);
      expect(one).not.toBeNull();
      return one;
    }, { timeout: 10_000 });
    if (reply) {
      answered = true;
      change();
    }
    return reply;
  });
  try {
    const response = await result(world.resultTask, session);
    expect(answered).toBe(true);
    return response;
  } finally { spy.mockRestore(); }
}

test("a commit between the worker answer and delivery discards its chrome", async () => {
  const changed = await resultAfterWorker(() => {
    store.handle.prepare("UPDATE task SET title = ? WHERE id = ?").run("Recheck total", world.resultTask);
  });
  expect(changed.status).toBe(200);
  // A different revision requires the local projection under BEGIN.
  expect(changed.sql.some(statement => /^(CREATE TEMP TABLE|INSERT INTO temp\.)/.test(statement))).toBe(true);
});

test("a project restriction and a revocation both protect Result", async () => {
  const denied = await result(world.resultTask, await loginAs("sam"));
  expect(denied.status).toBe(404);
  const robin = await loginAs("robin");
  expect((await result(world.resultTask, robin)).status).toBe(200);
  expect(store.setAccountProjects("robin", [world.samProject], "alex", WIRE_NOW).ok).toBe(true);
  const revoked = await result(world.resultTask, robin);
  expect(revoked.status).toBe(303);
  expect(revoked.sql).not.toContain("BEGIN");
  expect(revoked.headers.location).toMatch(/^\/login/);
  expect((await result(world.resultTask, await loginAs("robin"))).status).toBe(denied.status);

  // Expire a different cookie after its worker answer, before the second proof.
  const session = await loginAs("alex");
  const expired = await resultAfterWorker(() => {
    store.handle.prepare("DELETE FROM web_session WHERE account = 'alex'").run();
  }, session);
  expect(expired.status).toBe(303);
  expect(expired.sql).not.toContain("BEGIN");
});

test("reviewed, repaired and interrupted histories match the ordinary workspace without per-attempt reads", async () => {
  await closeWorld();
  await startWorld(3, true);
  const totals: number[] = [];
  for (const shape of histories) {
    const id = "history-" + shape.runs;
    const family = store.taskFamilyOf(id, null, true)!;
    expect(family.versions.flatMap(task => store.runsFor(task.refId))).toHaveLength(shape.runs);
    await compareWorkspace(id);
    const again = await result(id);
    checkReads(again);
    totals.push(again.tally.statements - ownerRechecks(again.sql));
  }
  expect(totals[0]).toBe(totals[1]);
  expect(totals[2]).toBeLessThanOrEqual(totals[0]!);
});

test("only navigation keeps a Result reader signed in through twelve hours", async () => {
  const passive = await loginAs("robin");
  const id = world.resultTask;
  const lastSeen = (name: string) => store.handle.prepare("SELECT max(last_seen) AS seen FROM web_session WHERE account=?").get(name)?.["seen"];
  const initial = lastSeen("robin");
  for (const hours of [4, 8, 12, 16]) {
    now = new Date(+WIRE_NOW + hours * 3_600_000);
    vi.setSystemTime(now);
    const active = await result(id);
    expect(active.status).toBe(200);
    expect(lastSeen("alex")).toBe(+now);
    const touch = active.sql.findIndex(sql => sql.startsWith("UPDATE web_session"));
    expect(touch).toBeGreaterThanOrEqual(0);
    expect(touch).toBeLessThan(active.sql.indexOf("BEGIN"));
    expect((await result(id)).sql.some(sql => sql.startsWith("UPDATE web_session"))).toBe(false);
    const refresh = await result(id, passive, "tab=result", "poll");
    if (hours <= 12) {
      expect(refresh.status).toBe(200);
      expect(lastSeen("robin")).toBe(initial);
    } else {
      expect(refresh.status).toBe(303);
      expect(refresh.sql).not.toContain("BEGIN");
    }
  }
});

test("a page that may lag one change never leaves its older Crew for the next Result", async () => {
  const crewOf = (response: { status: number; body: string }) => {
    expect(response.status).toBe(200);
    return (JSON.parse(response.body) as { crew: { id: string; title: string }[] }).crew;
  };
  const plan = () => result(world.resultTask, cookie, "tab=plan");
  // Never on an expiry boundary, where the shared cache keeps nothing.
  now = new Date(+now + 5_000);
  vi.setSystemTime(now);
  // Twice: the first visit teaches this address its Crew page, the second has the worker read it ahead.
  await plan();
  const spy = vi.spyOn(WorkSnapshots.prototype, "take");
  const before = crewOf(await plan());
  const older = structuredClone(await spy.mock.results.at(-1)!.value as Awaited<ReturnType<WorkSnapshots["take"]>>);
  const shown = before.find(item => store.getTask(item.id) !== null)!;
  store.handle.prepare("UPDATE task SET title = ? WHERE id = ?").run("Renamed between two pages", shown.id);
  // The one-behind snapshot a page other than Result may take, handed over whatever the background refresh has done.
  expect(older).not.toBeNull();
  spy.mockImplementation(async () => structuredClone(older));
  expect(crewOf(await plan()).find(item => item.id === shown.id)?.title).toBe(shown.title);
  spy.mockRestore();
  expect(crewOf(await result()).find(item => item.id === shown.id)?.title).toBe("Renamed between two pages");
});

test("a recovery read (poll) is never served the one-behind snapshot: it asks for, and shows, the current revision (#651)", async () => {
  const crewOf = (response: { status: number; body: string }) => {
    expect(response.status).toBe(200);
    return (JSON.parse(response.body) as { crew: { id: string; title: string }[] }).crew;
  };
  const plan = (purpose = "navigate") => result(world.resultTask, cookie, "tab=plan", purpose);
  now = new Date(+now + 5_000);
  vi.setSystemTime(now);
  await plan();
  const spy = vi.spyOn(WorkSnapshots.prototype, "take");
  try {
    const before = crewOf(await plan());
    // A page other than Result may take one behind on navigation...
    expect(spy.mock.calls.at(-1)?.[1]).toBe(false);
    const shown = before.find(item => store.getTask(item.id) !== null)!;
    store.handle.prepare("UPDATE task SET title = ? WHERE id = ?").run("Renamed before the recovery read", shown.id);
    // ...a recovery read never: it asks for the exact revision and shows the write it is recovering from.
    const recovered = crewOf(await plan("poll"));
    expect(spy.mock.calls.at(-1)?.[1]).toBe(true);
    expect(recovered.find(item => item.id === shown.id)?.title).toBe("Renamed before the recovery read");
  } finally { spy.mockRestore(); }
});
