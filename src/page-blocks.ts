import { MAX_PAGE_BYTES, type PageBlockCapabilities, type PageBlockRow, type PageBlocks, type PageBlocksRequest } from "./contracts/canvas-page.js";
import { pageBlocksRequest, pageFileStands, pageProjectId, pageReferences, readPage, ROADMAP_EMBED } from "./pages.js";
import { readPageRoadmap } from "./roadmap-reads.js";
import { headlineOf, stageOfCode } from "./task-status.js";
import { COMPLETER_ACTOR, COMPLETION_ACTION } from "./result-completion.js";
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
    const roadmap = ROADMAP_EMBED.exec(content);
    if (!tasks && roadmap?.[2] !== "list") continue;
    if (blocks.length === 6) return { blocks, truncated: true };
    blocks.push(tasks ? { line, source: "tasks", limit: Number(tasks[1]) }
      : { line, source: "roadmap", board: roadmap![1]!, limit: 20 });
  }
  return { blocks, truncated: false };
}

/** The block reports the saved task state, without running the dispatch
 * planner. Use the shared code table for every headline, including holds. */
function taskHeadline(task: Record<string, unknown>, now: Date) {
  let code = String(task.state);
  const hold = task.until == null || String(task.until) > now.toISOString() ? task.owner_kind : null;
  if (hold && code !== "cancelled" && code !== "failed") {
    if (hold === "operator" || hold === "stop") code = "stopped";
    else if (hold === "backoff") code = "retry-scheduled";
    else if (hold === "decision") code = "waiting-decision";
    else code = "held";
  } else if (code === "done") {
    if (typeof task.completer === "string" && COMPLETER_ACTOR.test(task.completer)) code = "complete";
    else code = task.check_status === "failed" ? "checks-failed" : "ready-to-check";
  } else if (code === "queued" && task.plan === "drafted") code = "needs-approval";
  return headlineOf(stageOfCode(code, { planning: task.plan === "requested", operatorHold: false }));
}

// Cap the index walk BEFORE filtering out other backends, archived tasks or
// missing tasks. Newest project references first, even on a very sparse board.
// Never join a foreign backend's external ID to a built-in task.
function recentTasks(store: Store, repo: string, now: Date) {
  const candidates = store.handle.prepare(`SELECT t.id, substr(t.title,1,401) title, t.state, r.plan, archived.task_ref archived,
      checks.status check_status, h.owner_kind, h.until,
      CASE WHEN receipt.repo=r.repo AND receipt.at>=t.updated_at AND receipt.at>=result.finished_at
        AND length(receipt.outcome)=64 AND receipt.outcome NOT GLOB '*[^a-f0-9]*' THEN receipt.actor END completer
    FROM (SELECT id, external_id, backend, plan, repo FROM task_ref INDEXED BY task_ref_repo
      WHERE repo=? ORDER BY id DESC LIMIT 101) r
    LEFT JOIN task t ON r.backend='built-in' AND t.id=r.external_id
    LEFT JOIN task_archive archived ON archived.task_ref=r.id
    LEFT JOIN run result ON result.id=(SELECT id FROM run INDEXED BY work_result
      WHERE task_ref=r.id AND finished_at IS NOT NULL AND role IN ('builder','scout') ORDER BY id DESC LIMIT 1)
    LEFT JOIN run_check checks ON checks.run=result.id
    LEFT JOIN hold h ON h.id=(SELECT id FROM hold INDEXED BY hold_by_task WHERE task_ref=r.id ORDER BY id DESC LIMIT 1)
    LEFT JOIN action_ledger receipt ON receipt.id=(SELECT id FROM action_ledger INDEXED BY work_completion
      WHERE task_id=t.id AND action=? AND source='work' AND run_id=result.id ORDER BY id DESC LIMIT 1)`).all(repo, COMPLETION_ACTION);
  const rows: PageBlockRow[] = [];
  let truncated = candidates.length > 100;
  for (const task of candidates.slice(0, 100)) {
    if (task.archived != null || typeof task.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(task.id)) continue;
    if (rows.length === 20) { truncated = true; break; }
    const title = String(task.title);
    const status = taskHeadline(task, now);
    const characters = Array.from(title);
    if (characters.length > 400) truncated = true;
    rows.push({ id: task.id, title: characters.length > 400 ? characters.slice(0, 399).join("") + "…" : title, status });
  }
  return { rows, truncated };
}

/** Synchronous projection of the saved body after the transport has checked
 * standing, physical identity and digest. No client-provided filters or SQL. */
export function readPageBlocks(store: Store, repo: string, body: string, request: PageBlocksRequest, now: Date): PageBlocks | null {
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
      tasks ??= recentTasks(store, repo, now);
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
  check: () => void): PageBlocks | PageBlockCapabilities | null {
  check();
  const { slug, project, digest } = request;
  if (pageProjectId(repo) !== project) return null;
  const read = readPage(repo, slug);
  if (!read.ok || read.page.digest !== digest) return null;
  check();
  const result: PageBlocks | PageBlockCapabilities | null = request.blocks === "capabilities"
    ? { state: "supported", sources: ["tasks", "roadmap"] }
    : readPageBlocks(store, repo, read.page.body, request, now);
  if (!pageFileStands(repo, slug, digest) || pageProjectId(repo) !== project) return null;
  check();
  return result;
}
