/**
 * Wire budgets (docs/TESTING.md). Measure the HTTP document, in-place navigation and live updates
 * on the seeded world. The document gate counts the server's Brotli response and the parsed DOM.
 * WIRE_WRITE_CEILINGS=1 adds new limits and tightens existing ones with the standard headroom.
 */
import { afterAll, beforeAll, expect, inject, test, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brotliDecompressSync, gzipSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import { Window } from "happy-dom";
import { background, installSqlCounter, newTally, projectionTotal, tallyRequests, withTally, type Tally } from "./wire-probe.js";
import { seeded, seedWireWorld, WIRE_NOW, type WireWorld } from "../wire-world.js";
import type { BrowserProjectState, BrowserWorkspace } from "../../src/browser-workspace.js";
import { applyLiveDelta, chatRoomFor, parseLiveRevision, sequenceLiveEvent } from "../../src/browser/live-delta.js";
import { parseWorkspaceText } from "../../src/browser/workspace-client.js";
import { acquire } from "../../src/claim.js";
import { isLiveDelta, type LiveDelta } from "../../src/live-delta.js";
import { approve, propose } from "../../src/scope.js";
import { LIVE_FRAMES_HEADER } from "../../src/server/live.js";
import type { DecisionServer } from "../../src/serve.js";
import { writesSoFar } from "../../src/sqlite-telemetry.js";
import type { Store } from "../../src/store.js";
import { formatReport, violationsOf } from "../../scripts/wire-report.mjs";

declare module "vitest" {
  interface ProvidedContext {
    wire: { out: string | undefined; debug: string | undefined; tasks: string | undefined; write: boolean; sha: string | undefined };
  }
}
const options = inject("wire");

// Even outside the request tally, saving a slow response's timeline invalidates the next read's
// owner-mode cache. Keep real timings, but never let crossing one second change the seeded database.
vi.mock("../../src/latency-timeline.js", async original => ({
  ...await original<typeof import("../../src/latency-timeline.js")>(), keepSlowRequest: () => {},
}));

// Projection calls: the reads behind every list and the chrome, counted where another module calls them.
vi.mock("../../src/work-index.js", async importOriginal => (await import("./wire-probe.js")).counted(await importOriginal<Record<string, unknown>>(), "workIndex",
  ["workIndexPage", "workIndexTask", "workCountsByProject", "workStateRows", "workOutcomeRows", "workReadyForReview", "workTidyRows"]));
vi.mock("../../src/assignment.js", async importOriginal => (await import("./wire-probe.js")).counted(await importOriginal<Record<string, unknown>>(), "assignment",
  ["assignmentOf", "assignmentChecksForRun"]));
vi.mock("../../src/browser-workspace.js", async importOriginal => (await import("./wire-probe.js")).counted(await importOriginal<Record<string, unknown>>(), "workspace",
  ["browserCrewOf"]));

// Times on the pages read in UTC wherever this runs (when-html.ts reads the machine's zone).
process.env["TZ"] = "UTC";
const HERE = import.meta.dirname;
const ROOT = join(HERE, "..", "..");
const CEILINGS_FILE = join(HERE, "wire-ceilings.json");
const OUT = options.out ?? join(ROOT, "evidence", "wire-budgets.json");
/** How long a live probe listens after its one write: the workspace room speaks at once, the summary room after 1 s. */
const LIVE_LISTEN_MS = 3_000;
/** Development only: a smaller world (WIRE_TASKS) and a progress log (WIRE_DEBUG=<file>). A smaller world's numbers are
 * printed, never held to the ceilings, and never written as them. */
const DEV_TASKS = options.tasks === undefined ? undefined : Number(options.tasks);
const debug = (line: string) => { const file = options.debug; if (file) appendFileSync(file, `${new Date(performance.timeOrigin + performance.now()).toISOString()} ${line}\n`); };

type Unit = "bytes" | "count" | "ms";
type Row = { id: string; scenario: string; metric: string; unit: Unit; observed: number; gated: boolean };
const rows: Row[] = [];
const gate = (scenario: string, metric: string, unit: Exclude<Unit, "ms">, observed: number) => rows.push({ id: `${scenario} | ${metric}`, scenario, metric, unit, observed, gated: true });
const info = (scenario: string, metric: string, unit: Unit, observed: number) => rows.push({ id: `${scenario} | ${metric}`, scenario, metric, unit, observed: Math.round(observed * 10) / 10, gated: false });

/** The engine API's reads over their server-time bar (gated after the report is written). */
const slowEngine: string[] = [];
let root: string, store: Store, server: DecisionServer, world: WireWorld, port: number;
let probe: ReturnType<typeof tallyRequests>;
const cookies: Record<string, string> = {};
const realRandom = Math.random;
let threadWindowGets = 0;

type Answer = { status: number; body: string; sentBytes: number; headers: IncomingHttpHeaders; tally: Tally; ms: number; heap: number };
function send(path: string, headers: Record<string, string>, method = "GET", body?: string): Promise<Answer> {
  if (method === "GET" && path.startsWith("/engine/chat/thread/")) threadWindowGets++;
  const tally = newTally();
  probe.expect(tally);
  debug(`${method} ${path}`);
  const heapBefore = process.memoryUsage().heapUsed, started = performance.now();
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, connection: "close", ...headers } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk as Buffer));
      response.on("end", () => setImmediate(() => {
        const ms = performance.now() - started, heap = process.memoryUsage().heapUsed - heapBefore;
        const sent = Buffer.concat(chunks);
        debug(`  ${response.statusCode} ${sent.length} B, ${tally.statements} statements, ${JSON.stringify(tally.projections)}, ${Math.round(ms)} ms`);
        try {
          const decoded = response.headers["content-encoding"] === "br" ? brotliDecompressSync(sent) : sent;
          resolve({ status: response.statusCode!, body: decoded.toString("utf8"), sentBytes: sent.length, headers: response.headers, tally, ms, heap });
        } catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
      }));
    });
    request.on("error", reject);
    request.end(body);
  });
}
const APP_WORK = { "x-toolroll-work": "1" };
const documentRead = (path: string, who: string) => send(path, { cookie: cookies[who]!, accept: "text/html", "accept-encoding": "br" });
const inPlaceRead = (path: string, who: string) => send(`${path}${path.includes("?") ? "&" : "?"}format=workspace`, { cookie: cookies[who]!, accept: "application/json", "x-toolroll-read": "navigate", ...APP_WORK });

/**
 * Bytes as any machine would count them. The world lives in this machine's temp folder and the console on a free port,
 * and both reach the pages (project paths, links); each is counted as a fixed stand-in of fixed length, so a byte
 * count never depends on where the run happened.
 */
function wireBytes(text: string): number {
  const swaps: [string, string][] = [[root, ROOT_STAND_IN], [encodeURIComponent(root), encodeURIComponent(ROOT_STAND_IN)], [`127.0.0.1:${port}`, "127.0.0.1:65000"]];
  let out = text;
  for (const [from, to] of swaps) out = out.split(from).join(to);
  return Buffer.byteLength(out);
}
const ROOT_STAND_IN = "/home/toolroll/wire-world";

/** "After any change": the workspace revision moves (a cache-metadata row only; live-bus.ts), so every revision-keyed
 * cache the server holds reads again, as it does after a real write. */
function bump(): void {
  store.handle.exec(`INSERT INTO service_cursor(key,value,updated_at) VALUES ('workspace-content:v1',1,'${WIRE_NOW.toISOString()}')
    ON CONFLICT(key) DO UPDATE SET value=service_cursor.value+1`);
}

/** Parse inert HTML so comments, escaped diffs and script contents cannot count as elements. */
function documentStats(html: string): { elements: number; workspaceBytes: number } {
  const window = new Window({ settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableIframePageLoading: true } });
  try {
    const document = new window.DOMParser().parseFromString(html, "text/html");
    const json = document.getElementById("standing-orders-workspace-data")?.textContent;
    if (!json) throw Error("no workspace JSON in the document");
    JSON.parse(json);
    return { elements: document.querySelectorAll("*").length, workspaceBytes: wireBytes(json) };
  } finally { window.close(); }
}

/** The rows a page carries: its view's own list rows, the chrome's rows, and the conversation's messages. */
function rowsOf(ws: BrowserWorkspace): { view: number; chrome: number; messages: number } {
  const view = ws.view;
  let viewRows = 0;
  if (view?.kind === "tasks") viewRows = view.rows.length + (view.board ?? []).reduce((sum, column) => sum + column.rows.length, 0);
  else if (view?.kind === "home") viewRows = view.groups.reduce((sum, group) => sum + group.rows.length, 0) + view.working.length + view.finishedToday.rows.length;
  else if (view?.kind === "work") viewRows = view.needs.reduce((sum, group) => sum + group.rows.length, 0) + view.list.rows.length + (view.list.board ?? []).reduce((sum, column) => sum + column.rows.length, 0);
  else if (view?.kind === "task") viewRows = (view.thread?.length ?? 0) + view.sections.length + view.lead.length + (view.result?.attempts.length ?? 0) + (view.result?.selected.mismatch?.rows.length ?? 0);
  else if (view?.kind === "result") viewRows = view.results.length;
  else if (view?.kind === "roadmap") viewRows = view.board.columns.reduce((sum, col) => sum + col.items.length, 0);
  const chrome = ws.crew.length + ws.projects.length + (ws.chats?.length ?? 0) + ws.navigation.length + (ws.projectStates?.length ?? 0)
    + ((ws as { needsYouByProject?: unknown[] }).needsYouByProject?.length ?? 0) + ws.notices.length;
  const messages = (ws.conversation?.messages.length ?? 0) + (ws.conversation?.previous?.messages.length ?? 0);
  return { view: viewRows, chrome, messages };
}

/** The rooms a page's one live stream joins, as the app decides them (browser/app.tsx, live-task.tsx, live-reply.tsx). */
function roomsOf(ws: BrowserWorkspace): string[] {
  if (ws.sensitive) return [];
  const rooms: string[] = [];
  const view = ws.view;
  if (ws.conversation !== null || ws.refreshSeconds !== undefined || view?.kind === "home" || view?.kind === "work" || view?.kind === "agents") rooms.push("workspace");
  if (view?.kind === "task" && view.live) rooms.push(view.live.room);
  if (ws.projectStates !== undefined) rooms.push("summary");
  if (ws.conversation !== null) {
    const chat = ws.conversation, query = new URLSearchParams();
    if (chat.taskId) query.set("task", chat.taskId);
    else if (chat.project) query.set("project", chat.project);
    rooms.push(query.toString() === "" ? "chat" : `chat?${query}`);
  }
  return rooms;
}

const PAGES = [
  { name: "Work", path: "/" },
  { name: "Work (state filter: failed)", path: "/?state=failed" },
  { name: "Work (board)", path: "/?view=board" },
  { name: "Roadmap", path: "/roadmap" },
  { name: "Result", path: "" /* filled from the world */ },
  { name: "Chat", path: "/chat" },
] as const;
const pathOf = (page: (typeof PAGES)[number]) => page.name === "Result" ? `/t/${encodeURIComponent(world.resultTask)}?tab=result` : page.path;

beforeAll(async () => {
  // Fixed randomness for anything the server draws from Math.random; fixed clock for every Date it reads.
  Math.random = seeded(7);
  // Freeze periodic writes such as the request-budget flush. Leave one-shot timers running
  // so the live bus still delivers changes after a write.
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: WIRE_NOW });
  installSqlCounter();
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-wire-")));
  const { openStore } = await import("../../src/store.js");
  const { createDecisionServer } = await import("../../src/serve.js");
  store = openStore(join(root, "config", "orders.db"));
  const seededAt = performance.now();
  world = seedWireWorld(store, root, { ...(DEV_TASKS === undefined ? {} : { tasks: DEV_TASKS }), progress: debug });
  debug("seeded");
  info("World", "seed time", "ms", performance.now() - seededAt);
  const refuse = async (): Promise<never> => { throw Error("the wire budgets never call a model or the network"); };
  // Startup work has its own tally, separate from requests.
  server = withTally(background, () => createDecisionServer({
    store, evidenceRoot: world.evidenceRoot, repos: world.repos, clock: () => new Date(WIRE_NOW), connectionHome: root, toolHome: root, fenceAvailable: () => false,
    connectionProbe: async () => ({ code: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "", timedOut: false, notFound: false }),
    modelCatalogFetcher: refuse as typeof fetch, chatFetcher: refuse as typeof fetch, subscriptionChatRunner: refuse,
    modelRunner: async () => ({ code: 1, stdout: "", stderr: "" }),
    firstTaskRunner: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, notFound: true }),
    ghList: async () => ({ ok: false, reason: "gh-missing", message: "gh is not installed" }) as never,
  }));
  probe = tallyRequests(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  port = (server.address() as { port: number }).port;
  for (const [who, token] of Object.entries(world.people)) {
    const login = await send("/login", { "content-type": "application/x-www-form-urlencoded", origin: `http://127.0.0.1:${port}` }, "POST", new URLSearchParams({ name: who, token }).toString());
    if (login.status !== 303) throw Error(`sign-in for ${who}: ${login.status}`);
    cookies[who] = String(login.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
  }
}, 600_000);

afterAll(async () => {
  Math.random = realRandom;
  if (server?.listening) { server.closeAllConnections?.(); await new Promise<void>(resolve => server.close(() => resolve())); }
  vi.useRealTimers();
  store?.close();
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

test("wire budgets: what the browser receives today stays within its committed ceilings", async () => {
  const c = world.counts;
  info("World", "tasks", "count", c.tasks); info("World", "runs", "count", c.runs); info("World", "artifacts on disk", "count", c.artifacts);
  info("World", "artifact bytes on disk", "bytes", c.artifactBytes); info("World", "ledger rows", "count", c.ledger); info("World", "lead messages", "count", c.leadMessages);

  // ---- every page, as the operator; Work and its board as the project-limited viewer ----
  const viewers: [string, string, readonly (typeof PAGES)[number][]][] = [
    ["alex", "operator", PAGES],
    // A project-limited viewer's Work, its board, and Roadmap (their own project's rows only).
    ["sam", "project-limited viewer", PAGES.filter(page => page.name === "Work" || page.name === "Work (board)" || page.name === "Roadmap")],
  ];
  const opened: Record<string, BrowserWorkspace> = {};
  for (const [who, label, pages] of viewers) {
    for (const page of pages) {
      const path = pathOf(page), scenario = `${label} · ${page.name}`;
      // The document load: the HTTP page with its embedded workspace.
      bump();
      const doc = await documentRead(path, who);
      expect(doc.status, `${scenario} document (${String(doc.headers.location ?? "")})`).toBe(200);
      expect(doc.headers["content-encoding"], scenario).toBe("br");
      const stats = documentStats(doc.body);
      gate(`${scenario} · document`, "Brotli bytes", "bytes", doc.sentBytes);
      gate(`${scenario} · document`, "DOM elements", "count", stats.elements);
      info(`${scenario} · document`, "pre-compression bytes", "bytes", wireBytes(doc.body));
      gate(`${scenario} · document`, "embedded workspace bytes", "bytes", stats.workspaceBytes);
      gate(`${scenario} · document`, "SQL statements", "count", doc.tally.statements);
      gate(`${scenario} · document`, "projection calls", "count", projectionTotal(doc.tally));
      info(`${scenario} · document`, "server time", "ms", doc.ms);
      // The in-place read (pages change in place), after a change, then again at once.
      bump();
      const writesBeforeRead = writesSoFar();
      const cold = await inPlaceRead(path, who);
      expect(cold.status, `${scenario} in-place read`).toBe(200);
      const ws = JSON.parse(cold.body) as BrowserWorkspace;
      if (options.debug) writeFileSync(`${options.debug}.${who}-${page.name.replace(/[^a-z]+/gi, "-")}.json`, cold.body);
      gate(`${scenario} · in-place read, cold`, "bytes", "bytes", wireBytes(cold.body));
      const counted = rowsOf(ws);
      gate(`${scenario} · in-place read, cold`, "view rows", "count", counted.view);
      gate(`${scenario} · in-place read, cold`, "chrome rows", "count", counted.chrome);
      if (counted.messages > 0) gate(`${scenario} · in-place read, cold`, "conversation messages", "count", counted.messages);
      info(`${scenario} · in-place read, cold`, "server time", "ms", cold.ms);
      info(`${scenario} · in-place read, cold`, "heap delta", "bytes", cold.heap);
      const warm = await inPlaceRead(path, who);
      expect(warm.status).toBe(200);
      // A write here turned the viewer's warm Roadmap read back into a cold one.
      if (who === "sam" && page.name === "Roadmap") expect(writesSoFar(), "Roadmap reads must leave the cache warm").toBe(writesBeforeRead);
      if (who === "sam" && page.name === "Roadmap") {
        gate(`${scenario} · in-place read, cold`, "SQL statements", "count", cold.tally.statements);
        gate(`${scenario} · in-place read, warm`, "SQL statements", "count", warm.tally.statements);
      } else {
        gate(`${scenario} · in-place read`, "SQL statements", "count", Math.max(cold.tally.statements, warm.tally.statements));
      }
      gate(`${scenario} · in-place read`, "projection calls", "count", Math.max(projectionTotal(cold.tally), projectionTotal(warm.tally)));
      info(`${scenario} · in-place read, warm`, "server time", "ms", warm.ms);
      opened[`${who} ${page.name}`] = ws;
    }
  }

  // The world reads as a busy team's: a full first page, things waiting, a Ready result, a long conversation, and a
  // viewer who sees only their own project. (A broken seed fails here rather than shrinking every number.)
  const work = opened["alex Work"]!.view, result = opened["alex Result"]!.view;
  expect(work?.kind === "work" && work.list.rows.length).toBe(40);
  expect(work?.kind === "work" && work.needs.length).toBeGreaterThan(0);
  expect(result?.kind === "task" && result.result?.selected.taskId).toBe(`${world.resultTask}-r2`);
  // Chat v2 (V2-A2): the page carries its last 20 messages, SSR older cursor and extras with 0 thread-window GETs on open.
  expect(opened["alex Chat"]!.conversation?.messages.length).toBe(20);
  expect(opened["alex Chat"]!.conversation?.older, "Chat open carries SSR older cursor without a thread GET").not.toBeNull();
  expect(threadWindowGets, "Chat open performs 0 GET /engine/chat/thread requests").toBe(0);
  const samWork = opened["sam Work"]!.view;
  expect(samWork?.kind === "work" && samWork.list.rows.length > 0 && samWork.list.rows.every(row => row.project === null || row.project === world.samProject.split("/").pop())).toBe(true);
  const alexRoadmap = opened["alex Roadmap"]!.view;
  expect(alexRoadmap?.kind === "roadmap" && alexRoadmap.board.totalCount).toBe(120);
  expect(alexRoadmap?.kind === "roadmap" && alexRoadmap.board.shownCount).toBe(80);
  const samRoadmap = opened["sam Roadmap"]!.view;
  expect(samRoadmap?.kind === "roadmap" && samRoadmap.board.columns.flatMap(c => c.items).every(card => card.repo === world.samProject)).toBe(true);

  // ---- the engine API's reads (solo-workbench plan A0): what a terminal client reads instead of a page ----
  // Cheap by design: each reads the fast reads it needs, never the page it mirrors (the Result document above is 2 MB).
  // This console has no local runner, so the LiveSession read is its admission and an "off" window.
  const resultRun = store.runsFor(store.lookupRef(`${world.resultTask}-r2`)!.id).find(run => run.role === "builder" && run.finishedAt !== null)!.id;
  const task = encodeURIComponent(world.resultTask);
  const engine: [string, string, string][] = [
    ["alex", "operator", "/work/rows"],
    ["sam", "project-limited viewer", "/work/rows"],
    // Work's Completed rows, with landed work among them (the wire world seeds it): its landing words read in one statement.
    ["alex", "operator", "/work/rows?view=completed"],
    ["alex", "operator", `/t/${task}/steps`],
    ["alex", "operator", `/t/${task}/diff`],
    ["alex", "operator", `/t/${task}/diff?run=${resultRun}&file=0`],
    ["alex", "operator", `/agents/live/run/${resultRun}?file=main`],
    ["alex", "operator", "/engine/roadmap"],
    ["sam", "project-limited viewer", "/engine/roadmap"],
    ["alex", "operator", "/engine/roadmap/items/rm-1"],
    // Each once asked the same question per model, project or finished task (0.9.190): their read counts stay bounded.
    ["alex", "operator", "/engine/decide/deck"],
    ["alex", "operator", "/engine/models"],
    ["alex", "operator", "/engine/commands"],
    ["alex", "operator", "/spend?format=workspace"],
  ];
  const ENGINE_SERVER_MS = 300;
  const ENGINE_NAMES: Record<string, string> = {
    "/work/rows": "work rows",
    "/work/rows?view=completed": "completed work rows",
    "/engine/roadmap": "roadmap board",
    "/engine/roadmap/items/rm-1": "roadmap item detail",
    "/engine/decide/deck": "decision cards",
    "/engine/models": "model settings",
    "/engine/commands": "command menu",
    "/spend?format=workspace": "spend page",
    steps: "step cards",
    diff: "result files",
    file: "one result file",
    live: "live session",
  };
  for (const [who, label, path] of engine) {
    const name = ENGINE_NAMES[path] ?? (path.includes("file=0") ? ENGINE_NAMES["file"]! : path.endsWith("/diff") ? ENGINE_NAMES["diff"]! : path.endsWith("/steps") ? ENGINE_NAMES["steps"]! : ENGINE_NAMES["live"]!);
    const scenario = `${label} · Engine · ${name}`;
    bump();
    const headers = { cookie: cookies[who]!, accept: "application/json", ...(path.startsWith("/spend") ? { "x-toolroll-read": "navigate", ...APP_WORK } : {}) };
    const answer = await send(path, headers);
    expect(answer.status, `${scenario} (${answer.body.slice(0, 200)})`).toBe(200);
    // Work's Completed rows include landed work (the wire world seeds it): its landing words are inside the budget.
    if (path === "/work/rows?view=completed") expect(answer.body).toContain('"landed":"Landed on main (');
    gate(scenario, "bytes", "bytes", wireBytes(answer.body));
    gate(scenario, "SQL statements", "count", answer.tally.statements);
    gate(scenario, "projection calls", "count", projectionTotal(answer.tally));
    info(scenario, "server time", "ms", answer.ms);
    // Server time, gated for the engine's own reads (the plan's 300 ms bar): the better of this read and one more, so a
    // busy runner's one slow turn doesn't fail it. Work's rows are the Work projection's own cost (reported, not gated
    // here: B2a gates Work's server time).
    // The decision cards, command menu and Spend carry that projection too: their reads are gated, their time reported.
    if (!["/work/rows", "/engine/decide/deck", "/engine/commands", "/spend"].some(one => path.startsWith(one))) {
      const again = await send(path, headers);
      const best = Math.min(answer.ms, again.ms);
      info(scenario, "server time, better of two", "ms", best);
      if (best > ENGINE_SERVER_MS) slowEngine.push(`${scenario}: ${Math.round(best)} ms (bar ${ENGINE_SERVER_MS} ms)`);
    }
  }

  // ---- one live-room change: four open pages, one task moves ----
  await liveChange(opened);

  // ---- Roadmap live room fingerprint SQL cost (isolated from workspace/task writes) ----
  const { roadmapFingerprint } = await import("../../src/roadmap-reads.js");
  const fpTally = newTally();
  const fp = withTally(fpTally, () => roadmapFingerprint(store, { repos: null, includeUnscoped: true }));
  expect(fp).not.toBeNull();
  gate("Live change · Roadmap · fingerprint", "SQL statements", "count", fpTally.statements);

  // ---- Roadmap phone SSR timing (reported, matching other pages; Engine API reads carry the 300 ms bar) ----
  const phoneFirst = await send("/roadmap", { cookie: cookies["alex"]!, accept: "text/html", "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148" });
  const phoneSecond = await send("/roadmap", { cookie: cookies["alex"]!, accept: "text/html", "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148" });
  expect(phoneFirst.status).toBe(200);
  const phoneBestMs = Math.min(phoneFirst.ms, phoneSecond.ms);
  info("operator · Roadmap (phone) · document", "server time, better of two", "ms", phoneBestMs);

  // ---- the browser bundle every page loads ----
  const manifest = join(ROOT, "dist", "browser", "manifest.json");
  expect(existsSync(manifest), "the build's browser bundle (test/ensure-build.ts builds it)").toBe(true);
  const manifestJson = JSON.parse(readFileSync(manifest, "utf8")) as {
    assets: Record<string, { file: string }>;
    chunks?: Record<string, { bytes: number; gzip?: { bytes: number } }>;
  };
  const bundle = join(ROOT, "dist", "browser", manifestJson.assets["workspace.js"]!.file);
  const bytes = readFileSync(bundle);
  gate("Browser bundle · workspace.js", "gzip bytes", "bytes", gzipSync(bytes, { level: 9 }).length);
  info("Browser bundle · workspace.js", "raw bytes", "bytes", bytes.length);
  const roadmapChunk = Object.keys(manifestJson.chunks ?? {}).find(name => name.startsWith("chunk-roadmap-view.") && name.endsWith(".js"));
  expect(roadmapChunk, "lazy Roadmap chunk in manifest.json").toBeDefined();
  const roadmapBytes = readFileSync(join(ROOT, "dist", "browser", roadmapChunk!));
  gate("Browser bundle · chunk-roadmap-view.js", "gzip bytes", "bytes", gzipSync(roadmapBytes, { level: 9 }).length);
  info("Browser bundle · chunk-roadmap-view.js", "raw bytes", "bytes", roadmapBytes.length);

  // ---- ceilings ----
  const ceilings: Record<string, number> = existsSync(CEILINGS_FILE) ? JSON.parse(readFileSync(CEILINGS_FILE, "utf8")).ceilings : {};
  if (options.write && DEV_TASKS === undefined) {
    const next = Object.fromEntries(rows.filter(row => row.gated).map(row => [row.id, Math.min(ceilings[row.id] ?? Infinity, ceilingFor(row))]));
    writeFileSync(CEILINGS_FILE, `${JSON.stringify({ schemaVersion: 1, note: "Wire budget ceilings (test/perf/wire.wire.test.ts). See the raise rule in docs/TESTING.md \"Wire budgets\".", ceilings: next }, null, 2)}\n`);
    Object.assign(ceilings, next);
  }
  const report = {
    schemaVersion: 1, sha: options.sha ?? null, generatedAt: WIRE_NOW.toISOString(),
    rows: rows.map(row => ({ ...row, ceiling: row.gated ? ceilings[row.id] ?? null : null })),
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
  console.log(formatReport(report, null));
  if (DEV_TASKS === undefined) expect(violationsOf(report)).toEqual([]);
  expect(slowEngine, "the engine API's reads over their server-time bar").toEqual([]);
}, 900_000);

/** Today's margin over a measured value: bytes +5% (at least 512 B), counts +10% (at least 2). */
function ceilingFor(row: Row): number {
  if (row.unit === "bytes") return row.observed + Math.max(512, Math.ceil(row.observed * 0.05));
  return row.observed + Math.max(2, Math.ceil(row.observed * 0.1));
}

type Frame = { event: string; room: string | null; bytes: number; data: Record<string, unknown> };
type Stream = { frames: Frame[]; close: () => void; status: number };
function openStream(rooms: string[], who: string): Promise<Stream> {
  const query = new URLSearchParams(rooms.map(room => ["room", room]));
  probe.expect(newTally());
  return new Promise((resolve, reject) => {
    const frames: Frame[] = [];
    let buffer = "";
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      path: `/live?${query}`,
      headers: { host: `127.0.0.1:${port}`, cookie: cookies[who]!, accept: "text/event-stream", [LIVE_FRAMES_HEADER]: "1" },
    }, response => {
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        buffer += chunk;
        for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
          const frame = buffer.slice(0, end + 2);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(frame)?.[1] ?? "comment";
          let data: Record<string, unknown> = {};
          try {
            const parsed: unknown = JSON.parse(/^data: (.*)$/m.exec(frame)?.[1] ?? "{}");
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
          } catch { /* a comment */ }
          const room = typeof data["room"] === "string" ? data["room"] : null;
          frames.push({ event, room, bytes: wireBytes(frame), data });
        }
      });
      resolve({ frames, status: response.statusCode!, close: () => { request.destroy(); } });
    });
    // A reset before headers must reject the join. Once joined, destroying the
    // stream in finally cannot change the already-resolved promise.
    request.on("error", reject);
    request.end();
  });
}
/** The address a page re-reads itself at (browser/workspace-client.ts readWorkspace): its refreshUrl, as workspace data. */
function refreshOf(ws: BrowserWorkspace): string {
  const url = new URL(ws.refreshUrl, "http://wire.local");
  url.searchParams.set("format", "workspace");
  url.searchParams.delete("request");
  return url.pathname + url.search;
}
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** What a page is told: every event except transport keep-alives (`comment` / framed `tick`). */
const told = (frames: readonly Frame[]) => frames.filter(one => one.event !== "comment" && one.event !== "tick");
/** Listen until the streams and the work being watched are quiet: at least LIVE_LISTEN_MS, then until 1.5 s pass with no
 * new event and no statement run in `work` (a busy world's summary read takes longer than the listen), at most a minute. */
async function quiet(streams: Stream[], work: Tally): Promise<void> {
  const count = () => streams.reduce((sum, one) => sum + told(one.frames).length, 0) + work.statements;
  await settle(LIVE_LISTEN_MS);
  for (let waited = LIVE_LISTEN_MS, seen = count(); waited < 60_000; waited += 1_500) {
    await settle(1_500);
    if (count() === seen) return;
    seen = count();
  }
}

/** Normalize only the per-request random CSRF-independent `conversation.requestId` before comparing patched state with a fresh read. */
function normalizeWorkspace(ws: BrowserWorkspace): BrowserWorkspace {
  if (ws.conversation === null) return ws;
  return { ...ws, conversation: { ...ws.conversation, requestId: "<req>" } };
}

type LivePage = {
  name: string;
  path: string;
  ws: BrowserWorkspace;
  tag: string | null;
  stream: Stream;
  cursors: Map<string, number>;
};

async function openLivePages(specs: readonly { name: string; path: string; ws?: BrowserWorkspace }[], recordOpened: boolean): Promise<LivePage[]> {
  bump();
  const primed: { name: string; path: string; ws: BrowserWorkspace; tag: string | null }[] = [];
  for (const spec of specs) {
    const baseUrl = spec.ws ? refreshOf(spec.ws) : `${spec.path}${spec.path.includes("?") ? "&" : "?"}format=workspace`;
    const read = await send(baseUrl, { cookie: cookies["alex"]!, accept: "application/json", ...APP_WORK });
    expect(read.status, `${spec.name} baseline read`).toBe(200);
    const ws = parseWorkspaceText(read.body) as BrowserWorkspace;
    const tag = typeof read.headers.etag === "string" ? read.headers.etag : null;
    primed.push({ name: spec.name, path: spec.path, ws, tag });
  }
  const pages: LivePage[] = [];
  for (const one of primed) {
    const rooms = roomsOf(one.ws);
    if (recordOpened) info(`Live change · ${one.name}`, "rooms joined", "count", rooms.length);
    const stream = await openStream(rooms, "alex");
    expect(stream.status, `${one.name} live stream`).toBe(200);
    pages.push({ ...one, stream, cursors: new Map() });
  }
  await quiet(pages.map(p => p.stream), newTally());
  for (const page of pages) {
    const frames = told(page.stream.frames);
    debug(`live opened ${page.name}: ${frames.map(one => `${one.event}@${one.room} ${one.bytes}`).join(", ")}`);
    if (recordOpened) {
      gate(`Live change · ${page.name} · stream opened`, "events", "count", frames.length);
      gate(`Live change · ${page.name} · stream opened`, "bytes", "bytes", frames.reduce((sum, one) => sum + one.bytes, 0));
    }
    let openingMismatch = false;
    for (const frame of frames) {
      const sequenced = sequenceLiveEvent(page.cursors, frame.event, frame.room, frame.data);
      if (frame.event === "change" && frame.room === "workspace" && sequenced["anchor"] === true) {
        const rev = typeof sequenced["revision"] === "string"
          ? sequenced["revision"]
          : (typeof sequenced["at"] === "string" && parseLiveRevision(sequenced["at"]) !== null ? sequenced["at"] : undefined);
        if (rev === undefined || rev !== page.ws.liveRevision) openingMismatch = true;
      } else if (frame.event === "turn" && frame.room !== null && frame.room.startsWith("chat") && sequenced["anchor"] === true) {
        const chat = page.ws.conversation;
        if (chat !== null && chat.past == null && chat.sessionId > 0) {
          if (sequenced["version"] !== chat.version || sequenced["sessionId"] !== chat.sessionId || sequenced["cursorGap"] === true) {
            openingMismatch = true;
          }
        }
      }
    }
    expect(openingMismatch, `${page.name} opening anchor matches baseline snapshot (H2)`).toBe(false);
    page.stream.frames.length = 0;
  }
  return pages;
}

type StepPageResult = {
  frames: Frame[];
  seenDeltas: { room: string; delta: LiveDelta }[];
  reread: boolean;
  rereadBytes: number;
  rereadStatements: number;
  rereadProjections: number;
  rereadStatus: number | null;
  rereadMs: number;
  threadWindowRequests: number;
  threadWindowBytes: number;
  threadWindowStatements: number;
  threadWindowProjections: number;
};

async function deliverAndVerifyStep(
  pages: LivePage[],
  label: string,
  write: () => void | Promise<void>,
): Promise<{ serverStatements: number; serverProjections: number; byPage: Record<string, StepPageResult> }> {
  const change = newTally();
  const maybe = withTally(change, write);
  if (maybe instanceof Promise) await maybe;
  const own = { statements: change.statements, projections: projectionTotal(change) };
  await quiet(pages.map(p => p.stream), change);
  const heard = Object.fromEntries(pages.map(page => [page.name, [...page.stream.frames]]));
  for (const page of pages) page.stream.frames.length = 0;
  const serverStatements = change.statements - own.statements;
  const serverProjections = projectionTotal(change) - own.projections;
  const byPage: Record<string, StepPageResult> = {};

  for (const page of pages) {
    const frames = told(heard[page.name]!);
    debug(`live ${label} ${page.name}: ${frames.map(one => `${one.event}@${one.room} ${one.bytes}`).join(", ")}`);
    const live = page.ws.view?.kind === "task" ? page.ws.view.live ?? null : null;
    const chatRoom = chatRoomFor(page.ws.conversation);
    const threadGetsBefore = threadWindowGets;
    let needFullReread = false;
    let forceReread = false;
    const seenDeltas: { room: string; delta: LiveDelta }[] = [];

    for (const frame of frames) {
      const sequenced = sequenceLiveEvent(page.cursors, frame.event, frame.room, frame.data);
      if (frame.event === "change" && frame.room === "summary" && Array.isArray(frame.data["at"])) {
        // Mirror `useProjectStates` in `src/browser/app.tsx`: summary room owns live sidebar `projectStates`.
        page.ws = { ...page.ws, projectStates: frame.data["at"] as BrowserProjectState[] };
        continue;
      }
      if (frame.event !== "change" || frame.room === null) continue;
      const watched = frame.room === "workspace"
        || (live !== null && frame.room === live.room)
        || (chatRoom !== null && frame.room === chatRoom);
      if (!watched) continue;
      if (sequenced["anchor"] === true) continue;
      const rawDelta = sequenced["delta"];
      if (!isLiveDelta(rawDelta)) {
        needFullReread = true;
        if (live !== null && frame.room === live.room) forceReread = true;
        continue;
      }
      seenDeltas.push({ room: frame.room, delta: rawDelta });
      const patched = applyLiveDelta(page.ws, rawDelta, {
        room: frame.room,
        ...(typeof sequenced["at"] === "string" ? { at: sequenced["at"] } : {}),
        ...(typeof sequenced["revision"] === "string" ? { revision: sequenced["revision"] } : {}),
      });
      if (!patched.patched) {
        needFullReread = true;
        if (live !== null && frame.room === live.room) forceReread = true;
      } else {
        page.ws = patched.workspace;
      }
    }

    let reread = false, rereadBytes = 0, rereadStatements = 0, rereadProjections = 0, rereadMs = 0;
    let rereadStatus: number | null = null;
    if (needFullReread) {
      const read = await send(refreshOf(page.ws), {
        cookie: cookies["alex"]!,
        accept: "application/json",
        ...APP_WORK,
        ...(!forceReread && page.tag ? { "if-none-match": page.tag } : {}),
      });
      expect(read.status === 200 || read.status === 304, `${label} ${page.name} re-read status`).toBe(true);
      reread = true;
      rereadStatus = read.status;
      rereadBytes = wireBytes(read.body);
      rereadStatements = read.tally.statements;
      rereadProjections = projectionTotal(read.tally);
      rereadMs = read.ms;
      page.tag = typeof read.headers.etag === "string" ? read.headers.etag : page.tag;
      if (read.status === 200) {
        page.ws = parseWorkspaceText(read.body) as BrowserWorkspace;
      } else {
        const rev = read.headers["x-toolroll-revision"];
        if (typeof rev === "string" && parseLiveRevision(rev) !== null) {
          page.ws = { ...page.ws, liveRevision: rev };
        }
      }
    }

    // Current browser behavior: SSR and live `chat-message` deltas carry `older` and `extras` directly,
    // so neither opening Chat nor receiving new live messages fetches `GET /engine/chat/thread/<key>`.
    const threadWindowRequests = threadWindowGets - threadGetsBefore;
    const threadWindowBytes = 0, threadWindowStatements = 0, threadWindowProjections = 0;

    // State-equivalence verification (M4): compare patched/synced page state against a fresh authorized read (out of band).
    const freshRead = await send(refreshOf(page.ws), { cookie: cookies["alex"]!, accept: "application/json", ...APP_WORK });
    expect(freshRead.status, `${label} ${page.name} fresh authorized verification read`).toBe(200);
    const fresh = parseWorkspaceText(freshRead.body) as BrowserWorkspace;
    expect(normalizeWorkspace(page.ws), `${label} · ${page.name} patched state matches fresh authorized read`).toEqual(normalizeWorkspace(fresh));

    byPage[page.name] = {
      frames,
      seenDeltas,
      reread,
      rereadBytes,
      rereadStatements,
      rereadProjections,
      rereadStatus,
      rereadMs,
      threadWindowRequests,
      threadWindowBytes,
      threadWindowStatements,
      threadWindowProjections,
    };
  }
  return { serverStatements, serverProjections, byPage };
}

/**
 * What live-room changes cost across representative workloads (M4):
 * 1. Task cancellation (`world.probeTask`) — Work & Chat honestly re-read (H6), Result stays at 0 re-reads.
 * 2. Chat write (`alex`'s main lead thread, carrying a new pin + decision anchor and advancing the older cursor)
 *    + follow-up read receipt (`POST /engine/chat/thread/<key>/read`, N7) — 0 full workspace re-reads across all
 *    3 pages and 0 `GET /engine/chat/thread/<key>` fetches, with live deltas carrying updated `older` and `extras`.
 * 3. Active Result live build update (`task-now`) — 0 full workspace re-reads across Work, Active Result & Chat.
 * 4. Mixed burst (task cancellation + live build activity + chat message) — server detects mixed categories (H5)
 *    and fails closed cleanly to resync; every page converges to exact equality with a fresh authorized read.
 */
async function liveChange(opened: Record<string, BrowserWorkspace>): Promise<void> {
  const initialSpecs = ["Work", "Result", "Chat"].map(name => {
    const page = PAGES.find(one => one.name === name)!;
    return { name, path: pathOf(page), ws: opened[`alex ${name}`]! };
  });
  const pages = await openLivePages(initialSpecs, true);
  try {
    // ---- Scenario 1: one task cancellation (direct comparison with main's `Live change` ceilings) ----
    const s1 = await deliverAndVerifyStep(pages, "task-cancel", () => {
      store.setTaskState(world.probeTask, "cancelled", WIRE_NOW);
    });
    gate("Live change · server", "SQL statements after the write (bus and room reads)", "count", s1.serverStatements);
    gate("Live change · server", "projection calls after the write (bus and room reads)", "count", s1.serverProjections);
    let rereads = 0, rereadBytes = 0, rereadStatements = 0;
    for (const page of pages) {
      const r = s1.byPage[page.name]!;
      gate(`Live change · ${page.name} · after one write`, "events", "count", r.frames.length);
      gate(`Live change · ${page.name} · after one write`, "bytes", "bytes", r.frames.reduce((sum, one) => sum + one.bytes, 0));
      const taskStateDelta = r.seenDeltas.find(d => d.room === "workspace" && d.delta.kind === "task-state")?.delta;
      expect(taskStateDelta?.kind, `${page.name} received task-state delta`).toBe("task-state");
      if (taskStateDelta?.kind === "task-state") {
        expect(taskStateDelta.tasks.some(item => item.rootId === world.probeTask && item.state === "cancelled"),
          `${page.name} task-state delta names cancelled ${world.probeTask}`).toBe(true);
      }
      // `world.probeTask` is a `needs-decision` task inside `crew` on Work, Result and Chat, so all three
      // pages honestly fall back to an authorized re-read (H6) rather than showing a stale crew/Work/home view.
      expect(r.reread, `${page.name} honestly re-reads when crew task ${world.probeTask} is cancelled`).toBe(true);
      rereads += r.reread ? 1 : 0;
      rereadBytes += r.rereadBytes;
      rereadStatements += r.rereadStatements;
      gate(`Live change · ${page.name} · re-read`, "re-reads", "count", r.reread ? 1 : 0);
      gate(`Live change · ${page.name} · re-read`, "bytes", "bytes", r.rereadBytes);
      if (r.rereadStatus !== null) info(`Live change · ${page.name} · re-read`, "HTTP status", "count", r.rereadStatus);
      gate(`Live change · ${page.name} · re-read`, "SQL statements", "count", r.rereadStatements);
      gate(`Live change · ${page.name} · re-read`, "projection calls", "count", r.rereadProjections);
      if (r.reread) info(`Live change · ${page.name} · re-read`, "server time", "ms", r.rereadMs);
    }
    gate("Live change · all four pages", "full re-reads", "count", rereads);
    gate("Live change · all four pages", "re-read bytes", "bytes", rereadBytes);
    gate("Live change · all four pages", "re-read SQL statements", "count", rereadStatements);

    // ---- Scenario 2: chat write on alex's main lead thread carrying a new pin, decision, and changed older cursor (0 re-reads, 0 thread GETs) ----
    const leadThreadRow = store.handle.prepare(
      "SELECT id FROM lead_thread WHERE approver = 'alex' AND scope_kind = 'lead' ORDER BY id DESC LIMIT 1",
    ).get() as { id: number } | undefined;
    expect(leadThreadRow, "alex main lead thread").toBeDefined();
    const alexSession = store.activeLeadSession("alex");
    expect(alexSession, "alex active lead session").not.toBeNull();
    const chatBeforeS2 = pages.find(p => p.name === "Chat")!.ws.conversation!;
    const olderBeforeS2 = chatBeforeS2.older;
    expect(olderBeforeS2, "Chat starts with non-null SSR older cursor").not.toBeNull();
    expect(chatBeforeS2.extras ?? [], "Chat starts with no extras before live pin/decision").toHaveLength(0);
    let liveProposalId = 0;
    const s2 = await deliverAndVerifyStep(pages, "chat-write", () => {
      store.transact(() => {
        liveProposalId = store.draftLeadProposal({
          thread: leadThreadRow!.id,
          turn: 9001,
          kind: "task",
          payload: { title: "Ship canary rollout", repo: world.repos[0]! },
          ceilingDigest: alexSession!.ceilingDigest,
        }, WIRE_NOW);
        store.promoteLeadProposals(9001);
        const msgId = store.appendLeadMessage({
          thread: leadThreadRow!.id,
          turn: null,
          role: "assistant",
          text: "Checked the latest checks — everything is green.",
        }, WIRE_NOW);
        const threadKey = `lead:${leadThreadRow!.id}`;
        const nowIso = WIRE_NOW.toISOString();
        store.handle.prepare(
          "INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES (?, 'status', NULL, 'Release checks are green.', 1, ?, ?)",
        ).run(threadKey, nowIso, nowIso);
        store.handle.prepare(
          "INSERT INTO decision_anchor (kind, ref, thread_key, under_message_key, created_at) VALUES ('proposal', ?, ?, ?, ?)",
        ).run(String(liveProposalId), threadKey, `lm:${msgId}`, nowIso);
      });
    });
    gate("Live change · chat write · server", "SQL statements after the write", "count", s2.serverStatements);
    gate("Live change · chat write · server", "projection calls after the write", "count", s2.serverProjections);
    const s2Rereads = pages.reduce((n, p) => n + (s2.byPage[p.name]!.reread ? 1 : 0), 0);
    expect(s2Rereads, "chat write needs 0 full workspace re-reads across Work, Result and Chat").toBe(0);
    gate("Live change · chat write · all pages", "full re-reads", "count", s2Rereads);
    const chatWin = s2.byPage["Chat"]!;
    expect(chatWin.threadWindowRequests, "Chat performs 0 GET /engine/chat/thread requests on live message").toBe(0);
    expect(chatWin.threadWindowBytes, "Chat sends 0 thread-window bytes on live message").toBe(0);
    const chatMsgDelta = chatWin.seenDeltas.find(d => d.room === "chat" && d.delta.kind === "chat-message")?.delta;
    expect(chatMsgDelta?.kind, "Chat receives live chat-message delta").toBe("chat-message");
    if (chatMsgDelta?.kind === "chat-message") {
      expect(chatMsgDelta.older, "live chat-message delta carries updated older cursor").not.toBeNull();
      expect(chatMsgDelta.older, "live chat-message delta advances older cursor").not.toBe(olderBeforeS2);
      expect(chatMsgDelta.extras?.some(one => one.kind === "pin" && one.text === "Release checks are green."),
        "live chat-message delta carries new pin").toBe(true);
      expect(chatMsgDelta.extras?.some(one => one.kind === "decision" && one.decisionKind === "proposal" && one.refId === String(liveProposalId)),
        "live chat-message delta carries new decision").toBe(true);
    }
    const chatAfterS2 = pages.find(p => p.name === "Chat")!.ws.conversation!;
    expect(chatAfterS2.older, "patched Chat advances older cursor without a thread GET").not.toBe(olderBeforeS2);
    expect(chatAfterS2.extras?.some(one => one.kind === "pin" && one.text === "Release checks are green."),
      "patched Chat carries new pin without a thread GET").toBe(true);
    expect(chatAfterS2.extras?.some(one => one.kind === "decision" && one.decisionKind === "proposal" && one.refId === String(liveProposalId)),
      "patched Chat carries new decision without a thread GET").toBe(true);
    gate("Live change · chat write · Chat · thread window", "bytes", "bytes", chatWin.threadWindowBytes);
    gate("Live change · chat write · Chat · thread window", "SQL statements", "count", chatWin.threadWindowStatements);
    gate("Live change · chat write · Chat · thread window", "projection calls", "count", chatWin.threadWindowProjections);

    // ---- Scenario 2b (N7): visible full-page Chat's follow-up read receipt (`lead-chat.tsx:418-426`, 1.5 s after message) ----
    const chatAfterMsg = pages.find(p => p.name === "Chat")!.ws;
    const newestChatMsg = chatAfterMsg.conversation!.messages.at(-1)!;
    const readThreadKey = chatAfterMsg.conversation!.threadKey!;
    let readPost!: Answer;
    const s2Read = await deliverAndVerifyStep(pages, "chat-read", async () => {
      readPost = await send(`/engine/chat/thread/${encodeURIComponent(readThreadKey)}/read`, {
        cookie: cookies["alex"]!,
        accept: "application/json",
        "content-type": "application/json",
        "x-csrf-token": chatAfterMsg.csrf,
        origin: `http://127.0.0.1:${port}`,
      }, "POST", JSON.stringify({ key: `lm:${newestChatMsg.id}`, at: newestChatMsg.createdAt }));
      expect(readPost.status, "Chat read receipt POST").toBe(200);
    });
    const s2ReadRereads = pages.reduce((n, p) => n + (s2Read.byPage[p.name]!.reread ? 1 : 0), 0);
    expect(s2ReadRereads, "Chat read receipt needs 0 full workspace re-reads across Work, Result and Chat (N7)").toBe(0);
    expect(s2Read.byPage["Chat"]!.threadWindowBytes, "Chat read receipt does not re-fetch thread window").toBe(0);
    expect(s2Read.byPage["Chat"]!.seenDeltas.some(d => d.room === "chat" && d.delta.kind === "chat-read"),
      "Chat receives narrow chat-read delta (N7)").toBe(true);
    for (const page of pages) {
      expect(s2Read.byPage[page.name]!.seenDeltas.some(d => d.delta.kind === "resync"),
        `${page.name} never resyncs on Chat read receipt (N7)`).toBe(false);
    }
    const s2ReadSseBytes = pages.reduce((sum, p) => sum + s2Read.byPage[p.name]!.frames.reduce((s, f) => s + f.bytes, 0), 0);
    gate("Live change · chat write · Chat · read receipt", "bytes", "bytes", wireBytes(readPost.body) + s2ReadSseBytes);
    gate("Live change · chat write · Chat · read receipt", "SQL statements", "count", readPost.tally.statements + s2Read.serverStatements);
    gate("Live change · chat write · Chat · read receipt", "projection calls", "count", projectionTotal(readPost.tally) + s2Read.serverProjections);
    gate("Live change · chat write · Chat · read receipt", "full re-reads", "count", s2ReadRereads);
  } finally {
    for (const page of pages) page.stream.close();
  }

  // ---- Scenario 3 & 4: active live Result (`task-now`) + mixed burst (`resync`) ----
  const activeId = "wt-active-live";
  store.createTask({ id: activeId, title: "Stream live build updates" }, WIRE_NOW);
  const activeRef = store.refFor("built-in", activeId).id;
  store.placeTask(activeRef, world.repos[0]!, {}, WIRE_NOW);
  const activeScope = propose(store, { taskId: activeId, goal: "Verify active build streaming.", touches: ["src/"], now: WIRE_NOW });
  const activeApproved = approve(store, activeId, "alex", WIRE_NOW, activeScope.digest, world.people.alex);
  expect(activeApproved.ok, "approve active wire task").toBe(true);
  const activeRoute = store.routeAuthorityFor(activeRef, "builder");
  if (activeRoute === null || !activeRoute.ok) throw new Error("route authority for active wire task failed");
  const activeClaim = acquire(store, activeRef, "worker-1", { token: "wire-worker-token", now: WIRE_NOW, ttlMs: 3_600_000 });
  if (!activeClaim.ok) throw new Error(`active wire claim failed: ${activeClaim.reason}`);
  const activeRun = store.startRun({
    taskRef: activeRef,
    leaseId: activeClaim.claim.leaseId,
    runner: "worker-1",
    branch: `toolroll/${activeId}`,
    worktree: `/build-box/checkouts/${activeId}`,
    route: activeRoute.stamp,
    now: WIRE_NOW,
  });
  store.recordRunActivity(activeRun, "edit", WIRE_NOW);
  const attemptKey = String((store.handle.prepare("SELECT attempt_key FROM run WHERE id = ?").get(activeRun) as { attempt_key: string }).attempt_key);
  const nowIso = WIRE_NOW.toISOString();
  store.handle.prepare(
    `INSERT INTO agent_now (task_ref, run, attempt_key, state, state_at, transcript_at, plan_json, plan_at, step_text, step_at)
     VALUES (?, ?, ?, 'busy', ?, ?, ?, ?, ?, ?)`,
  ).run(activeRef, activeRun, attemptKey, nowIso, nowIso, JSON.stringify([{ text: "Edit code", status: "active" }, { text: "Run checks", status: "pending" }]), nowIso, "Editing live delta handler", nowIso);

  const mixedCancelId = "wt-mixed-cancel";
  store.createTask({ id: mixedCancelId, title: "Mixed burst cancellation probe" }, WIRE_NOW);
  store.placeTask(store.refFor("built-in", mixedCancelId).id, world.samProject, {}, WIRE_NOW);

  const activePages = await openLivePages([
    { name: "Work", path: "/" },
    { name: "Active Result", path: `/t/${encodeURIComponent(activeId)}` },
    { name: "Chat", path: "/chat" },
  ], false);
  try {
    // Scenario 3: active Result live build activity + agent_now update -> 0 full workspace re-reads!
    const s3 = await deliverAndVerifyStep(activePages, "active-result", () => {
      store.transact(() => {
        store.recordRunActivity(activeRun, "command", WIRE_NOW);
        store.handle.prepare(
          "UPDATE agent_now SET plan_json = ?, step_text = ?, state_at = ?, transcript_at = ?, plan_at = ?, step_at = ? WHERE run = ?",
        ).run(
          JSON.stringify([{ text: "Edit code", status: "done" }, { text: "Run checks", status: "active" }]),
          "Running focused unit tests",
          nowIso,
          nowIso,
          nowIso,
          nowIso,
          activeRun,
        );
      });
    });
    gate("Live change · active Result · server", "SQL statements after the write", "count", s3.serverStatements);
    gate("Live change · active Result · server", "projection calls after the write", "count", s3.serverProjections);
    const s3Rereads = activePages.reduce((n, p) => n + (s3.byPage[p.name]!.reread ? 1 : 0), 0);
    expect(s3Rereads, "active Result task-now needs 0 full workspace re-reads across Work, Active Result and Chat").toBe(0);
    expect(s3.byPage["Active Result"]!.seenDeltas.some(d => d.room === `task:${activeId}` && d.delta.kind === "task-now"),
      "Active Result receives task-now delta from its task room").toBe(true);
    gate("Live change · active Result · all pages", "full re-reads", "count", s3Rereads);
    gate("Live change · active Result · Active Result · after one write", "bytes", "bytes",
      s3.byPage["Active Result"]!.frames.reduce((sum, one) => sum + one.bytes, 0));

    // Scenario 4: mixed workload (task cancellation + active live-now + chat message in one burst) -> resync & exact convergence!
    const leadThreadId = (store.handle.prepare(
      "SELECT id FROM lead_thread WHERE approver = 'alex' AND scope_kind = 'lead' ORDER BY id DESC LIMIT 1",
    ).get() as { id: number }).id;
    const s4 = await deliverAndVerifyStep(activePages, "mixed-workload", () => {
      store.setTaskState(mixedCancelId, "cancelled", WIRE_NOW);
      store.recordRunActivity(activeRun, "edit", WIRE_NOW);
      store.appendLeadMessage({ thread: leadThreadId, turn: null, role: "assistant", text: "Mixed burst update landed." }, WIRE_NOW);
    });
    const s4Rereads = activePages.reduce((n, p) => n + (s4.byPage[p.name]!.reread ? 1 : 0), 0);
    const s4RereadBytes = activePages.reduce((n, p) => n + s4.byPage[p.name]!.rereadBytes, 0);
    const s4RereadSql = activePages.reduce((n, p) => n + s4.byPage[p.name]!.rereadStatements, 0);
    expect(s4.byPage["Work"]!.seenDeltas.some(d => d.room === "workspace" && d.delta.kind === "resync"),
      "Mixed burst fails closed to workspace resync (H5)").toBe(true);
    gate("Live change · mixed workload · all pages", "full re-reads", "count", s4Rereads);
    gate("Live change · mixed workload · all pages", "re-read bytes", "bytes", s4RereadBytes);
    gate("Live change · mixed workload · all pages", "re-read SQL statements", "count", s4RereadSql);
  } finally {
    for (const page of activePages) page.stream.close();
  }
}
