import { MAX_PAGE_BYTES, type PageBlockCapabilities, type PageBlockRow, type PageBlocks, type PageBlocksRequest } from "./contracts/canvas-page.js";
import { pageBlocksRequest, pageFileStands, pageProjectId, pageReferences, readPage, roadmapEmbed } from "./pages.js";
import { readPageRoadmap } from "./roadmap-reads.js";
import { storedTaskHeadlines } from "./flow-card-task.js";
import { withPageSnapshot } from "./work-reads.js";
import { pageFolderId } from "./page-history.js";
import type { Store } from "./store.js";

const MAX_ROWS = 60;
const MAX_BYTES = 48 * 1024;
type Block = { line: number; limit: number } & ({ source: "tasks" } | { source: "roadmap"; board: string });

/** One complete reference per line. Indexes count only recognized blocks.
 * Shared examples for native parsers live in test/fixtures/page-blocks.json. */
export function parsePageBlocks(body: string) {
  const blocks: Block[] = [];
  if (body.length > MAX_PAGE_BYTES || Buffer.byteLength(body) > MAX_PAGE_BYTES) return { blocks, truncated: true };
  for (const { line, content, standalone } of pageReferences(body)) {
    if (!standalone) continue;
    const tasks = /^live:tasks limit=([1-9]|1[0-9]|20)$/.exec(content);
    const roadmap = roadmapEmbed(content);
    if (!tasks && roadmap?.view !== "list") continue;
    if (blocks.length === 6) return { blocks, truncated: true };
    blocks.push(tasks ? { line, source: "tasks", limit: Number(tasks[1]) }
      : { line, source: "roadmap", board: roadmap!.board, limit: 20 });
  }
  return { blocks, truncated: false };
}

// Cap the index walk BEFORE filtering out other backends, archived tasks or
// missing tasks. Newest project references first, even on a very sparse board.
// Never join a foreign backend's external ID to a built-in task.
function recentTasks(store: Store, repo: string, now: Date, limit: number, root?: string) {
  const candidates = store.handle.prepare(`SELECT t.id, substr(t.title,1,401) title, archived.task_ref archived
    FROM (SELECT id, external_id, backend FROM task_ref INDEXED BY task_ref_repo
      WHERE repo=? ORDER BY id DESC LIMIT 101) r
    LEFT JOIN task t ON r.backend='built-in' AND t.id=r.external_id
    LEFT JOIN task_archive archived ON archived.task_ref=r.id`).all(repo);
  const visible = candidates.slice(0, 100).flatMap(task =>
    task.archived == null && typeof task.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(task.id)
      ? [{ id: task.id, title: String(task.title) }] : []);
  const selected = visible.slice(0, limit);
  const headlines = storedTaskHeadlines(store, selected.map(task => task.id), repo, now, root);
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

/** Synchronous projection of the saved body after the transport has checked
 * standing, physical identity and digest. No client-provided filters or SQL. */
export function readPageBlocks(store: Store, repo: string, body: string, request: PageBlocksRequest, now: Date, root?: string): PageBlocks | null {
  const { project, slug, digest, blocks: requested } = request;
  if (!pageBlocksRequest(request, slug) || requested === "capabilities") return null;
  const parsed = parsePageBlocks(body);
  const indexes = requested.split(",").map(Number);
  if (indexes.some(i => !parsed.blocks[i])) return null;
  const result: PageBlocks = { project, slug, digest, requested, readAt: now.toISOString(), truncated: parsed.truncated,
    blocks: indexes.map(index => {
      const { source, line } = parsed.blocks[index]!;
      return { index, line, source, state: "ok", rows: [], truncated: false };
    }) };
  // Reserve all metadata first, including the longer unavailable state.
  let bytes = Buffer.byteLength(JSON.stringify({ ok: true, result })) + result.blocks.length * ("unavailable".length - "ok".length);
  let remaining = MAX_ROWS;
  let tasks: ReturnType<typeof recentTasks> | undefined;
  const boards = new Map<string, ReturnType<typeof readPageRoadmap>>();
  for (const output of result.blocks) {
    const block = parsed.blocks[output.index]!;
    if (!remaining) { output.truncated = true; continue; }
    let rows: PageBlockRow[];
    if (block.source === "tasks") {
      // Read each selected task once, sharing the task page's indexed family and receipt reads.
      tasks ??= withPageSnapshot(store, () => recentTasks(store, repo, now,
        Math.max(...indexes.map(i => parsed.blocks[i]!.source === "tasks" ? parsed.blocks[i]!.limit : 0)), root));
      rows = tasks.rows;
      output.truncated = tasks.truncated;
    } else {
      if (!boards.has(block.board)) {
        boards.set(block.board, readPageRoadmap(store, { repos: [repo], includeUnscoped: false }, repo, block.board, 20));
      }
      const board = boards.get(block.board);
      if (!board) { output.state = "unavailable"; continue; }
      rows = board.rows.map(({ id, title, columnName }) => ({ id, title, status: columnName }));
      output.truncated = board.truncated;
    }
    for (const row of rows) {
      const size = Buffer.byteLength(JSON.stringify(row)) + (output.rows.length ? 1 : 0);
      if (!remaining || output.rows.length === block.limit || bytes + size > MAX_BYTES) { output.truncated = true; break; }
      bytes += size;
      remaining--;
      output.rows.push(row);
    }
  }
  result.truncated ||= result.blocks.some(b => b.truncated);
  return result;
}

/** Called immediately after loading this module. The caller revalidates the
 * original principal and current project admission, including after the wait. */
export function refreshPageBlocks(store: Store, repo: string, request: PageBlocksRequest, now: Date,
  check: () => void, folder: string, root?: string): PageBlocks | PageBlockCapabilities | null {
  const current = () => {
    check();
    return pageFolderId(repo) === folder && pageProjectId(repo) === request.project;
  };
  if (!current()) return null;
  const { slug, digest } = request;
  const read = readPage(repo, slug);
  if (!read.ok || read.page.digest !== digest || !current()) return null;
  const result: PageBlocks | PageBlockCapabilities | null = request.blocks === "capabilities"
    ? { state: "supported", sources: ["tasks", "roadmap"] }
    : readPageBlocks(store, repo, read.page.body, request, now, root);
  return pageFileStands(repo, slug, digest) && current() ? result : null;
}
