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
import type { BrowserWorkspace } from "../../src/browser-workspace.js";
import { applyLiveDelta, chatRoomFor } from "../../src/browser/live-delta.js";
import { isLiveDelta, readLiveCursor, type LiveDelta } from "../../src/live-delta.js";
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

type Answer = { status: number; body: string; sentBytes: number; headers: IncomingHttpHeaders; tally: Tally; ms: number; heap: number };
function send(path: string, headers: Record<string, string>, method = "GET", body?: string): Promise<Answer> {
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
  // Chat v2 (V2-A2): the page carries its last 20 messages; earlier ones come through GET /engine/chat/thread/<key>.
  expect(opened["alex Chat"]!.conversation?.messages.length).toBe(20);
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
    const request = httpRequest({ host: "127.0.0.1", port, path: `/live?${query}`, headers: { host: `127.0.0.1:${port}`, cookie: cookies[who]!, accept: "text/event-stream" } }, response => {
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
/** What a page is told: every event but the stream's keep-alive comments (transport, every 15 s, never content). */
const told = (frames: readonly Frame[]) => frames.filter(one => one.event !== "comment");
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

/**
 * What one live-room change costs. Work, the result page and Chat are open (the operator's), each with its
 * one stream; one task in a project every page shows moves state. Counted: the frames each stream receives, the room
 * reads the write sets off on the server, and any whole-workspace re-read a page still needs after applying the
 * typed SSE delta locally (browser/live.ts cursor tracking + browser/live-delta.ts applyLiveDelta: falls back to a
 * full HTTP re-read only on a cursor gap, bare hint, or resync delta).
 */
async function liveChange(opened: Record<string, BrowserWorkspace>): Promise<void> {
  const pages = ["Work", "Result", "Chat"].map(name => {
    const page = PAGES.find(one => one.name === name)!;
    return { name, path: pathOf(page), ws: opened[`alex ${name}`]! };
  });
  // Each page's own ETag, from a re-read of it as it stands now (the app keeps the last one it saw).
  bump();
  const tags: Record<string, string | null> = {};
  for (const page of pages) {
    const read = await send(refreshOf(page.ws), { cookie: cookies["alex"]!, accept: "application/json", ...APP_WORK });
    tags[page.name] = typeof read.headers.etag === "string" ? read.headers.etag : null;
    page.ws = JSON.parse(read.body) as BrowserWorkspace;
  }
  const streams: Record<string, Stream> = {};
  const cursors: Record<string, Map<string, number>> = {};
  try {
    for (const page of pages) {
      const rooms = roomsOf(page.ws);
      info(`Live change · ${page.name}`, "rooms joined", "count", rooms.length);
      streams[page.name] = await openStream(rooms, "alex");
      expect(streams[page.name]!.status, `${page.name} live stream`).toBe(200);
    }
    await quiet(Object.values(streams), newTally());
    for (const page of pages) {
      const frames = told(streams[page.name]!.frames);
      gate(`Live change · ${page.name} · stream opened`, "events", "count", frames.length);
      gate(`Live change · ${page.name} · stream opened`, "bytes", "bytes", frames.reduce((sum, one) => sum + one.bytes, 0));
      const pageCursors = new Map<string, number>();
      for (const frame of frames) {
        if (frame.room === null) continue;
        const cursor = readLiveCursor(frame.data);
        if (cursor !== null) pageCursors.set(frame.room, cursor);
      }
      cursors[page.name] = pageCursors;
      streams[page.name]!.frames.length = 0;
    }
    // The one write: the task moves. What it sets off on the server (the bus's read, each room's fingerprint, the summary
    // snapshot) runs in timers its commit schedules, so in the write's own context: counted there, past the write itself.
    // Keep-alives and each room's 30-second safety net run in the streams' contexts, never counted here.
    const change = newTally();
    withTally(change, () => store.setTaskState(world.probeTask, "cancelled", WIRE_NOW));
    const own = { statements: change.statements, projections: projectionTotal(change) };
    await quiet(Object.values(streams), change);
    // What each page heard by then; any fallback re-reads below may write (a session's bookkeeping) and say more, never counted.
    const heard = Object.fromEntries(pages.map(page => [page.name, [...streams[page.name]!.frames]]));
    gate("Live change · server", "SQL statements after the write (bus and room reads)", "count", change.statements - own.statements);
    gate("Live change · server", "projection calls after the write (bus and room reads)", "count", projectionTotal(change) - own.projections);
    let rereads = 0, rereadBytes = 0, rereadStatements = 0;
    for (const page of pages) {
      debug(`live ${page.name}: ${heard[page.name]!.map(one => `${one.event}@${one.room} ${one.bytes}`).join(", ")}`);
      const frames = told(heard[page.name]!);
      gate(`Live change · ${page.name} · after one write`, "events", "count", frames.length);
      gate(`Live change · ${page.name} · after one write`, "bytes", "bytes", frames.reduce((sum, one) => sum + one.bytes, 0));
      const live = page.ws.view?.kind === "task" ? page.ws.view.live ?? null : null;
      const chatRoom = chatRoomFor(page.ws.conversation);
      const pageCursors = cursors[page.name]!;
      let needFullReread = false;
      let forceReread = false;
      let appliedDelta: LiveDelta | null = null;
      for (const frame of frames) {
        if (frame.event !== "change" || frame.room === null) continue;
        const watched = frame.room === "workspace"
          || (live !== null && frame.room === live.room)
          || (chatRoom !== null && frame.room === chatRoom);
        if (!watched) continue;
        const cursor = readLiveCursor(frame.data);
        const rawDelta = frame.data["delta"];
        if (cursor !== null && isLiveDelta(rawDelta)) {
          const prev = pageCursors.get(frame.room);
          pageCursors.set(frame.room, cursor);
          if (prev !== undefined && cursor !== prev + 1) {
            needFullReread = true;
            if (live !== null && frame.room === live.room) forceReread = true;
            continue;
          }
          const patched = applyLiveDelta(page.ws, rawDelta, {
            room: frame.room,
            ...(typeof frame.data["at"] === "string" ? { at: frame.data["at"] } : {}),
          });
          if (!patched.patched) {
            needFullReread = true;
            if (live !== null && frame.room === live.room) forceReread = true;
          } else {
            page.ws = patched.workspace;
            appliedDelta = rawDelta;
          }
        } else {
          needFullReread = true;
          if (live !== null && frame.room === live.room) forceReread = true;
        }
      }
      // Every open page must actually receive the monotonic typed delta for the moved task, not silent hints.
      expect(appliedDelta?.kind, `${page.name} typed delta kind`).toBe("task-state");
      if (appliedDelta?.kind === "task-state") {
        expect(appliedDelta.tasks.some(item => item.rootId === world.probeTask && item.state === "cancelled"),
          `${page.name} task-state delta names cancelled ${world.probeTask}`).toBe(true);
      }
      if (!needFullReread) {
        gate(`Live change · ${page.name} · re-read`, "re-reads", "count", 0);
        gate(`Live change · ${page.name} · re-read`, "bytes", "bytes", 0);
        gate(`Live change · ${page.name} · re-read`, "SQL statements", "count", 0);
        gate(`Live change · ${page.name} · re-read`, "projection calls", "count", 0);
        continue;
      }
      // Fallback: full workspace re-read (only on cursor gap, resync, or bare hint).
      const read = await send(refreshOf(page.ws),
        { cookie: cookies["alex"]!, accept: "application/json", ...APP_WORK, ...(!forceReread && tags[page.name] ? { "if-none-match": tags[page.name]! } : {}) });
      rereads++; rereadBytes += wireBytes(read.body); rereadStatements += read.tally.statements;
      gate(`Live change · ${page.name} · re-read`, "re-reads", "count", 1);
      gate(`Live change · ${page.name} · re-read`, "bytes", "bytes", wireBytes(read.body));
      info(`Live change · ${page.name} · re-read`, "HTTP status", "count", read.status);
      gate(`Live change · ${page.name} · re-read`, "SQL statements", "count", read.tally.statements);
      gate(`Live change · ${page.name} · re-read`, "projection calls", "count", projectionTotal(read.tally));
      info(`Live change · ${page.name} · re-read`, "server time", "ms", read.ms);
    }
    gate("Live change · all four pages", "full re-reads", "count", rereads);
    gate("Live change · all four pages", "re-read bytes", "bytes", rereadBytes);
    gate("Live change · all four pages", "re-read SQL statements", "count", rereadStatements);
  } finally {
    for (const stream of Object.values(streams)) stream.close();
  }
}
