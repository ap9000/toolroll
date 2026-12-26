import { dashboardRows, type DashboardRead } from "./page-dashboard.js";
import { parsePageBlocks } from "./contracts/page-blocks.js";
export { parsePageBlocks } from "./contracts/page-blocks.js";
import { type PageBlockCapabilities, type PageBlockRow, type PageBlocks, type PageBlocksRequest } from "./contracts/canvas-page.js";
import { pageBlocksRequest, pageFileStands, pageProjectId, readPage } from "./pages.js";
import { readPageRoadmap } from "./roadmap-reads.js";
import { readExecutorOf } from "./read-executor.js";
import { workIndexHeadlines } from "./work-index.js";
import { WORKSPACE_PLACEMENT_KEY } from "./workspace-revision.js";
import { pageFolderId } from "./page-history.js";
import type { Store } from "./store.js";

const MAX_ROWS = 60;
const MAX_BYTES = 48 * 1024;

// Cap the index walk BEFORE filtering out other backends, archived tasks or
// missing tasks. Newest project references first, even on a very sparse board.
// Never join a foreign backend's external ID to a built-in task.
async function recentTasks(store: Store, repo: string, now: Date, limit: number, viewer: string | null,
  revision: string, root?: string, signal?: AbortSignal) {
  const reader = readExecutorOf(store);
  const placement = store.handle.prepare("SELECT value FROM service_cursor WHERE key=?");
  const before = placement.get(WORKSPACE_PLACEMENT_KEY)?.value;
  const candidates = store.handle.prepare(`SELECT t.id, substr(t.title,1,401) title, archived.task_ref archived
    FROM (SELECT id, external_id, backend FROM task_ref INDEXED BY task_ref_repo
      WHERE repo=? ORDER BY id DESC LIMIT 101) r
    LEFT JOIN task t ON r.backend='built-in' AND t.id=r.external_id
    LEFT JOIN task_archive archived ON archived.task_ref=r.id`).all(repo);
  const visible = candidates.slice(0, 100).flatMap(task =>
    task.archived == null && typeof task.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(task.id)
      ? [{ id: task.id, title: String(task.title) }] : []);
  const selected = visible.slice(0, limit);
  const ids = selected.map(task => task.id);
  // Display as of readAt. Only the read worker may open receipts. In-memory
  // stores have no worker and use the list's store-only reading.
  const headlines = reader && root !== undefined && ids.length
    ? await reader.pageTaskStatus(now, ids, repo, viewer, root, signal, revision)
    : workIndexHeadlines(store, now, ids, repo, viewer);
  if (before !== placement.get(WORKSPACE_PLACEMENT_KEY)?.value) return null;
  // Only the fenced demo can show its synthetic results from the store alone.
  if (!reader && root !== undefined && [...headlines.values()].includes("Ready") && !store.isDemo()) return null;
  const rows: PageBlockRow[] = [];
  let truncated = candidates.length > 100 || visible.length > limit;
  for (const task of selected) {
    const { title } = task;
    const status = headlines.get(task.id);
    if (!status) { truncated = true; continue; }
    const characters = Array.from(title);
    if (characters.length > 400) truncated = true;
    rows.push({ id: task.id, title: characters.length > 400 ? characters.slice(0, 399).join("") + "…" : title, status });
  }
  return { rows, truncated };
}

/** Bounded projection of the saved body after the transport has checked
 * standing, physical identity and digest. No client-provided filters or SQL. */
export async function readPageBlocks(store: Store, repo: string, body: string, request: PageBlocksRequest, now: Date,
  root?: string, viewer: string | null = null, current: () => boolean = () => true, signal?: AbortSignal): Promise<PageBlocks | null> {
  const { project, slug, digest, blocks: requested } = request;
  if (!pageBlocksRequest(request, slug) || requested === "capabilities") return null;
  const parsed = parsePageBlocks(body, requested.startsWith("dashboard:"));
  const indexes = requested.replace(/^dashboard:/, "").split(",").map(Number);
  if (indexes.some(i => !parsed.blocks[i])) return null;
  const result: PageBlocks = { project, slug, digest, requested, readAt: now.toISOString(), truncated: parsed.truncated,
    blocks: indexes.map(index => {
      const { source, line } = parsed.blocks[index]!;
      return { index, line, source, state: "ok", rows: [], truncated: false };
    }) };
  // Reserve all metadata first, including the longer unavailable state.
  let bytes = Buffer.byteLength(JSON.stringify({ ok: true, result })) + result.blocks.length * ("unavailable".length - "ok".length);
  bytes += result.blocks.filter(b => b.source === "spend").length * ',"restricted":true'.length;
  const dashboard = new Map<DashboardRead["source"], PageBlockRow[]>();
  const placement = requested.startsWith("dashboard:") ? store.handle.prepare("SELECT value FROM service_cursor WHERE key=?") : null;
  const before = placement?.get(WORKSPACE_PLACEMENT_KEY)?.value;
  const spending = () => !!viewer && store.isInstanceOperator(viewer);
  let remaining = MAX_ROWS;
  const limit = Math.max(...indexes.map(i => parsed.blocks[i]!.source === "tasks" ? parsed.blocks[i]!.limit : 0));
  let tasks: Awaited<ReturnType<typeof recentTasks>> | undefined;
  const boards = new Map<string, ReturnType<typeof readPageRoadmap>>();
  for (const output of result.blocks) {
    const block = parsed.blocks[output.index]!;
    if (block.source === "spend" && !spending()) { output.restricted = true; continue; }
    if (!remaining) { output.truncated = true; continue; }
    let rows: PageBlockRow[];
    if (block.source === "tasks") {
      if (tasks === undefined) {
        try { tasks = await recentTasks(store, repo, now, limit, viewer, JSON.stringify([project, slug, digest]), root, signal); }
        catch { tasks = null; }
        if (signal?.aborted || !current()) return null;
      }
      if (!tasks) { output.state = "unavailable"; continue; }
      rows = tasks.rows;
      output.truncated = tasks.truncated;
    } else if (block.source === "roadmap") {
      if (!boards.has(block.board)) {
        boards.set(block.board, readPageRoadmap(store, { repos: [repo], includeUnscoped: false }, repo, block.board, 20));
      }
      const board = boards.get(block.board);
      if (!board) { output.state = "unavailable"; continue; }
      rows = board.rows.map(({ id, title, columnName }) => ({ id, title, status: columnName }));
      output.truncated = board.truncated;
    } else {
      if (!viewer) { output.state = "unavailable"; continue; }
      const source = block.source;
      const input = { source, repo, viewer, now: result.readAt };
      const reader = readExecutorOf(store);
      try {
        rows = dashboard.get(source) ?? (reader ? await reader.pageDashboard(input, signal) : dashboardRows(store, input));
        dashboard.set(source, rows);
      } catch {
        if (signal?.aborted || !current()) return null;
        output.state = "unavailable";
        continue;
      }
      if (signal?.aborted || !current()) return null;
    }
    for (const row of rows) {
      const size = Buffer.byteLength(JSON.stringify(row)) + (output.rows.length ? 1 : 0);
      if (!remaining || output.rows.length === block.limit || bytes + size > MAX_BYTES) { output.truncated = true; break; }
      bytes += size;
      remaining--;
      output.rows.push(row);
    }
  }
  if (before !== placement?.get(WORKSPACE_PLACEMENT_KEY)?.value) return null;
  // A role can change while another block is loading. Drop even a previous
  // successful read, including its count and truncation flag.
  for (const block of result.blocks) {
    if (block.source === "spend" && !spending()) {
      Object.assign(block, { restricted: true, rows: [], state: "ok", truncated: false });
    }
  }
  result.truncated ||= result.blocks.some(b => b.truncated);
  return result;
}

/** Called immediately after loading this module. The caller revalidates the
 * original principal and current project admission, including after the wait. */
export async function refreshPageBlocks(store: Store, repo: string, request: PageBlocksRequest, now: Date,
  check: () => void, folder: string, root: string | undefined, viewer: string, signal?: AbortSignal): Promise<PageBlocks | PageBlockCapabilities | null> {
  const current = () => {
    if (signal?.aborted) return false;
    check();
    return pageFolderId(repo) === folder && pageProjectId(repo) === request.project;
  };
  if (!current()) return null;
  const { slug, digest } = request;
  const read = readPage(repo, slug);
  if (!read.ok || read.page.digest !== digest || !current()) return null;
  const result: PageBlocks | PageBlockCapabilities | null = request.blocks === "capabilities"
    ? { state: "supported", sources: ["tasks", "roadmap"], dashboard: true }
    : await readPageBlocks(store, repo, read.page.body, request, now, root, viewer, current, signal);
  return !signal?.aborted && pageFileStands(repo, slug, digest) && current() ? result : null;
}
