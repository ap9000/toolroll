/**
 * Work snapshots (work-snapshots.ts) against the plain reads: with a real read worker attached, a page visit's chrome
 * and work index pages are read on the worker in one snapshot and served to the next visit of the same address. On a
 * seeded wire world (test/wire-world.ts, fixed clock and randomness) this checks, for the operator, an approver on
 * every project, an approver limited to two projects and a viewer limited to one:
 * - quiet database: the visit served from a snapshot receives byte for byte what the plain reads give (the plain side
 *   uses no snapshot, no request work reads and no chrome cache), and the snapshot really served its pages;
 * - after each write of a mutation sequence (a new task, a hold, a project moved): every part of the very next visit
 *   (the sidebar, the counts, each list) is as it is now or as it was one revision ago (bounded staleness), and within
 *   the staleness bound the visit receives the page exactly as it is now;
 * - an account narrowed between visits never receives a page read for its wider scope (exactly its new access, at
 *   once), and a revoked account is refused as the plain read refuses it;
 * - a hold ending on the clock (a clock boundary) is never served past its end;
 * - a restarted server serves exactly the plain reads.
 * Only per-request tokens are normalized, as in fast-reads.slow.test.ts.
 */
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seeded, seedWireWorld, WIRE_NOW, type WireWorld } from "../test/wire-world.js";
import type { DecisionServer } from "./serve.js";
import type { Store } from "./store.js";

/** `off`: the plain side (no request work reads, no snapshot). `served`: pages a snapshot answered, by side. */
const reads = vi.hoisted(() => ({ off: false, served: { fast: 0, plain: 0 }, taken: { fast: 0, plain: 0 } }));
vi.mock("./work-reads.js", async importOriginal => {
  const real = await importOriginal<typeof import("./work-reads.js")>();
  return {
    ...real,
    withWorkReads: <T>(run: () => T): T => reads.off ? run() : real.withWorkReads(run),
    prefetchedPage: <T>(...args: Parameters<typeof real.prefetchedPage>): T | undefined => {
      const held = real.prefetchedPage<T>(...args);
      if (held !== undefined) reads.served[reads.off ? "plain" : "fast"]++;
      return held;
    },
  };
});
vi.mock("./work-snapshots.js", async importOriginal => {
  const real = await importOriginal<typeof import("./work-snapshots.js")>();
  class Counted extends real.WorkSnapshots {
    override async take(job: Parameters<typeof real.WorkSnapshots.prototype.take>[0]) {
      if (reads.off) return null;
      const snapshot = await super.take(job);
      if (snapshot !== null) reads.taken.fast++;
      return snapshot;
    }
  }
  return { ...real, WorkSnapshots: Counted };
});
/** The plain side reads no chrome from the per-revision cache either. */
vi.mock("./console-chrome.js", async importOriginal => {
  const real = await importOriginal<typeof import("./console-chrome.js")>();
  class Bare extends real.RevisionCache {
    override read<T>(key: string, compute: () => T): T { return reads.off ? compute() : super.read(key, compute); }
    override async fill<T>(key: string, compute: () => Promise<T>): Promise<T | undefined> { return reads.off ? undefined : super.fill(key, compute); }
  }
  return { ...real, RevisionCache: Bare };
});

process.env["TZ"] = "UTC";
/** The world's clock, a second past the instant it was seeded at: the seeded runner's liveness window ends exactly at
 * WIRE_NOW, a clock boundary at which nothing may be kept (workspace-revision.ts expiresAt). */
const NOW = new Date(WIRE_NOW.getTime() + 1_000);
type Answer = { status: number; body: string; headers: IncomingHttpHeaders };
const realRandom = Math.random;
let root: string, store: Store, server: DecisionServer, world: WireWorld, port: number;
const cookies: Record<string, string> = {};
let people: Record<string, string>;

function send(path: string, headers: Record<string, string>, method = "GET", body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, connection: "close", ...headers } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk as Buffer));
      response.on("end", () => resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString("utf8"), headers: response.headers }));
    });
    request.on("error", reject);
    request.end(body);
  });
}
const IN_PLACE = { accept: "application/json", "x-toolroll-read": "navigate", "x-toolroll-work": "1" };
const withFormat = (path: string) => `${path}${path.includes("?") ? "&" : "?"}format=workspace`;
const normalized = (text: string) => text.replace(/(nonce=\\?"|"nonce":")[A-Za-z0-9_\-+/=]+/g, "$1<token>")
  .replace(/(name=\\?"request\\?" value=\\?"|"requestId":"|"request":")[0-9a-f]{32}/g, "$1<request>");
const received = (answer: Answer) => `${answer.status} ${String(answer.headers.location ?? "")}\n${normalized(answer.body)}`;
const asRead = (who: string, json: boolean) => json ? { cookie: cookies[who]!, ...IN_PLACE } : { cookie: cookies[who]!, accept: "text/html" };

async function fast(who: string, path: string, json: boolean): Promise<string> {
  reads.off = false;
  return received(await send(json ? withFormat(path) : path, asRead(who, json)));
}
async function plain(who: string, path: string, json: boolean): Promise<string> {
  reads.off = true;
  try { return received(await send(json ? withFormat(path) : path, asRead(who, json))); } finally { reads.off = false; }
}

async function start(): Promise<void> {
  const { createDecisionServer } = await import("./serve.js");
  const refuse = async (): Promise<never> => { throw Error("these reads never call a model or the network"); };
  server = createDecisionServer({
    store, evidenceRoot: world.evidenceRoot, repos: world.repos, clock: () => new Date(), connectionHome: root, toolHome: root, fenceAvailable: () => false, readWorkers: 1,
    connectionProbe: async () => ({ code: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "", timedOut: false, notFound: false }),
    modelCatalogFetcher: refuse as typeof fetch, chatFetcher: refuse as typeof fetch, subscriptionChatRunner: refuse,
    modelRunner: async () => ({ code: 1, stdout: "", stderr: "" }),
    firstTaskRunner: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, notFound: true }),
    ghList: async () => ({ ok: false, reason: "gh-missing", message: "gh is not installed" }) as never,
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
}
async function stop(): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

beforeAll(async () => {
  Math.random = seeded(7);
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-fast-snapshots-")));
  const { openStore } = await import("./store.js");
  store = openStore(join(root, "config", "orders.db"));
  world = seedWireWorld(store, root, { tasks: 600 });
  const { addApprover } = await import("./scope.js");
  const yesterday = new Date(WIRE_NOW.getTime() - 86_400_000);
  const pat = addApprover(store, "pat", yesterday, { name: "alex", token: world.people.alex });
  if (!pat.ok || !store.setAccountProjects("pat", [world.repos[0]!, world.samProject], "alex", yesterday).ok) throw Error("pat");
  people = { ...world.people, pat: pat.token };
  await start();
  for (const [who, token] of Object.entries(people)) {
    const login = await send("/login", { "content-type": "application/x-www-form-urlencoded", origin: `http://127.0.0.1:${port}` }, "POST", new URLSearchParams({ name: who, token }).toString());
    if (login.status !== 303) throw Error(`sign-in for ${who}: ${login.status}`);
    cookies[who] = String(login.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
  }
}, 300_000);

afterAll(async () => {
  Math.random = realRandom;
  vi.useRealTimers();
  if (server?.listening) await stop();
  store?.close();
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

const ACCOUNTS = ["alex", "robin", "pat", "sam"] as const;
const PAGES = () => ["/", "/?view=needs-you", "/?view=all", "/?view=board", `/t/${encodeURIComponent(world.probeTask)}`, "/projects", "/chat", "/agents", "/settings"];

/** The workspace fields of `got` (an in-place read) that are neither as in `now` nor as in `before`. */
function staleParts(got: string, now: string, before: string): string[] {
  const parse = (text: string) => ({ head: text.slice(0, text.indexOf("\n")), body: JSON.parse(text.slice(text.indexOf("\n") + 1)) as Record<string, unknown> });
  const [g, n, b] = [parse(got), parse(now), parse(before)];
  if (g.head !== n.head && g.head !== b.head) return ["status"];
  return [...new Set([...Object.keys(g.body), ...Object.keys(n.body), ...Object.keys(b.body)])].filter(key => {
    const value = JSON.stringify(g.body[key]);
    return value !== JSON.stringify(n.body[key]) && value !== JSON.stringify(b.body[key]);
  });
}

/** A visit that teaches the address its pages, then the visit served from the snapshot: what it received. */
async function served(who: string, path: string, json: boolean): Promise<string> {
  await fast(who, path, json);
  return await fast(who, path, json);
}

/** Visit until the snapshot read since the last write serves it (the staleness bound): what each visit received. */
async function settled(who: string, path: string, json: boolean, now: string): Promise<string[]> {
  const seen: string[] = [];
  // A lagged snapshot is taken at most LAGGED_MS after it was read; the read since the write lands well inside that.
  for (let visit = 0; visit < 200; visit++) {
    const got = await fast(who, path, json);
    seen.push(got);
    if (got === now) return seen;
    await new Promise(resolve => setTimeout(resolve, 20)); // guard: bound poll interval; the visit receiving the page as it is now is the fact waited on
  }
  return seen;
}

test("with a quiet database, a visit served from a snapshot receives byte for byte what the plain reads give", async () => {
  reads.served = { fast: 0, plain: 0 }; reads.taken = { fast: 0, plain: 0 };
  const differing: string[] = [];
  for (const who of ACCOUNTS) for (const path of PAGES()) for (const json of [false, true]) {
    const got = await served(who, path, json), want = await plain(who, path, json);
    if (got !== want) differing.push(`${who} · ${path} · ${json ? "in place" : "document"}`);
  }
  expect(differing).toEqual([]);
  expect(reads.served.plain).toBe(0);
  expect(reads.served.fast).toBeGreaterThan(0);
  expect(reads.taken.fast).toBeGreaterThan(0);
}, 600_000);

test("after each write, every part of the next visit is as now or one revision ago, and it settles on now", async () => {
  const repo = world.repos[0]!;
  const target = String(store.handle.prepare("SELECT t.id FROM task t JOIN task_ref r ON r.external_id = t.id WHERE r.repo = ? AND t.state = 'queued' ORDER BY t.id LIMIT 1").get(repo)?.["id"]);
  // Each write is one commit (one revision), so "one revision ago" is a page some visit could have seen.
  const writes: [string, () => void][] = [
    ["a new task", () => store.transact(() => { store.createTask({ id: "snap-new", title: "Snapshot new task" }, new Date()); store.placeTask(store.refFor("built-in", "snap-new").id, repo, {}, new Date()); })],
    ["a hold", () => { store.hold(store.lookupRef(target)!.id, "Waiting on the vendor", new Date(Date.now() + 86_400_000), new Date()); }],
    ["a project moved", () => { store.handle.prepare("UPDATE task_ref SET repo = ? WHERE external_id = 'snap-new'").run(world.samProject); }],
  ];
  for (const path of ["/", "/?view=all"]) for (const who of ["alex", "pat"]) await served(who, path, true);
  for (const [name, write] of writes) {
    const before = new Map<string, string>();
    for (const path of ["/", "/?view=all"]) for (const who of ["alex", "pat"]) before.set(`${who} ${path}`, await plain(who, path, true));
    write();
    for (const path of ["/", "/?view=all"]) for (const who of ["alex", "pat"]) {
      const now = await plain(who, path, true);
      const seen = await settled(who, path, true, now);
      expect(seen.at(-1), `${name}: ${who} ${path} settles on now`).toBe(now);
      // A lagged snapshot serves its own parts (the sidebar, the counts, the lists) as they were one revision ago while
      // the rest of the page reads now: each part of every visit is the part as it is now or as it was before the write.
      for (const got of seen) {
        if (staleParts(got, now, before.get(`${who} ${path}`)!).length > 0) for (const [side, text] of [["got", got], ["now", now], ["before", before.get(`${who} ${path}`)!]] as const) writeFileSync(join(process.env["FAST_READS_OUT"] ?? tmpdir(), `snapshots-${name.replace(/\W+/g, "-")}-${who}-${side}.txt`), text);
        expect(staleParts(got, now, before.get(`${who} ${path}`)!), `${name}: ${who} ${path}`).toEqual([]);
      }
    }
  }
}, 600_000);

test("a task moved out of a limited reader's projects is gone from their very next visit (never a lagged snapshot)", async () => {
  const [a, b] = [world.repos[0]!, world.repos[3]!];
  const moving = String(store.handle.prepare("SELECT t.id FROM task t JOIN task_ref r ON r.external_id = t.id WHERE r.repo = ? AND t.state = 'queued' ORDER BY t.id DESC LIMIT 1").get(a)?.["id"]);
  for (const path of ["/", "/?view=all"]) await served("pat", path, true);
  // The move is one revision: the kept snapshot is then one behind, which an ordinary write would let it serve.
  store.handle.prepare("UPDATE task_ref SET repo = ? WHERE external_id = ?").run(b, moving);
  for (const path of ["/", "/?view=all"]) {
    const got = await fast("pat", path, true);
    expect(got, path).toBe(await plain("pat", path, true));
    expect(got.includes(`"${moving}"`), path).toBe(false);
  }
}, 300_000);

test("an account narrowed between visits reads exactly its new access at once; revoked, it is refused as plain reads refuse it", async () => {
  for (const path of ["/", "/?view=all", "/projects"]) await served("pat", path, true);
  expect(store.setAccountProjects("pat", [world.samProject], "alex", new Date()).ok).toBe(true);
  for (const path of ["/", "/?view=all", "/projects"]) for (const json of [true, false]) expect(await fast("pat", path, json), `${path} narrowed`).toBe(await plain("pat", path, json));
  expect(store.revokeAccount("pat", "alex", new Date()).ok).toBe(true);
  const revoked = await fast("pat", "/?view=all", true);
  expect(revoked).toBe(await plain("pat", "/?view=all", true));
  expect(revoked.startsWith("200")).toBe(false);
}, 300_000);

test("a hold ending on the clock is never served past its end", async () => {
  const ref = Number(store.handle.prepare("SELECT r.id FROM task_ref r JOIN task t ON t.id = r.external_id WHERE t.state = 'queued' ORDER BY r.id DESC LIMIT 1").get()?.["id"]);
  const until = new Date(Date.now() + 30_000);
  store.hold(ref, "Back in thirty seconds", until, new Date());
  const held = await served("alex", "/?view=all", true);
  expect(held).toBe(await plain("alex", "/?view=all", true));
  vi.setSystemTime(new Date(until.getTime() + 1));
  try {
    expect(await fast("alex", "/?view=all", true)).toBe(await plain("alex", "/?view=all", true));
  } finally { vi.setSystemTime(NOW); }
}, 300_000);

test("a restarted server serves exactly the plain reads", async () => {
  await stop();
  await start();
  for (const path of ["/", "/?view=needs-you", "/chat"]) expect(await served("alex", path, true), path).toBe(await plain("alex", path, true));
}, 300_000);
