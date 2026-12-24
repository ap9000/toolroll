/**
 * Bounded, read-only Roadmap projections for Web, Engine API, CLI, and SSE rooms.
 *
 * Invariants:
 * - Strictly read-only (zero writes on GET/read paths, honoring adapter-inventory's quiet-GET contract).
 * - Filters by admitted canonical repos BEFORE counting, grouping, windowing, event reads, or SSE fingerprinting.
 *   Global (`repo IS NULL`) items require unrestricted access (`access.repos === null`).
 * - Cards omit `body` and cap chips/linked tasks (≤2 + overflow count).
 * - Linked task badges read canonical `taskWorkSummaryOf` (`workStatusOf` + `completionStands`), setting `needsYou`
 *   only when a linked task actually waits on the viewer.
 */
import { projectName } from "./project.js";
import { newestPullRequestOf } from "./pull-request-flow.js";
import { ciName, RELEASE_CI_SEEN_ACTION, type ReleaseCiSnapshot } from "./release-refusal.js";
import { parseRoadmapMarkdown, safeRoadmapUrl } from "./roadmap-markdown.js";
import { ROADMAP_BUILTIN_SCHEMAS, sanitizeRoadmapFilterSpec } from "./contracts/roadmap.js";
import { readStoredItemFields, type RoadmapSchemaFieldHistory } from "./roadmap-schemas.js";
import {
  formatRoadmapItemId,
  parseRoadmapItemId,
  ROADMAP_DEFAULT_COLUMNS,
  ROADMAP_DEFAULT_DISPLAY_OPTIONS,
  ROADMAP_GLOBAL_BOARD_ID,
  ROADMAP_GROUPING_VALUES,
  ROADMAP_LABEL_SEGMENT_RE,
  ROADMAP_LIMITS,
  ROADMAP_ORDERING_VALUES,
  ROADMAP_QUEUE_APPROVALS,
  ROADMAP_QUEUE_BUILD_STATES,
  ROADMAP_QUEUE_EFFORTS,
  ROADMAP_QUEUE_TIERS,
  ROADMAP_SCHEMA_FIELD_KINDS,
  type RoadmapBoardOption,
  type RoadmapBoardRead,
  type RoadmapBoardSummary,
  type RoadmapCard,
  type RoadmapColumnPageRead,
  type RoadmapColumnRole,
  type RoadmapColumnSummary,
  type RoadmapColumnView,
  type RoadmapCommentView,
  type RoadmapCreatedVia,
  type RoadmapDepKind,
  type RoadmapDepView,
  type RoadmapDisplayOptions,
  type RoadmapEventKind,
  type RoadmapEventView,
  type RoadmapEventsRead,
  type RoadmapFilterSpec,
  type RoadmapGroupView,
  type RoadmapGrouping,
  type RoadmapIngestNotice,
  type RoadmapItemDetailRead,
  type RoadmapLabel,
  type RoadmapLink,
  type RoadmapLinkedTask,
  type RoadmapOrdering,
  type RoadmapPriority,
  type RoadmapProjectOption,
  type RoadmapProvenance,
  type RoadmapSavedViewRead,
  type RoadmapSavedViewSpec,
  type RoadmapSchemaDef,
  type RoadmapSchemaFieldKind,
  type RoadmapSchemaRead,
  type RoadmapQueueApproval,
  type RoadmapQueueBuildState,
  type RoadmapQueueEffort,
  type RoadmapQueueMeta,
  type RoadmapQueueTier,
  type RoadmapRankedItem,
  type RoadmapRankedRead,
  type RoadmapStatusTone,
  type RoadmapTaskPrState,
  type RoadmapTaskPrStatus,
  type RoadmapTaskRelation,
  type RoadmapViewsRead,
} from "./roadmap-types.js";
import type { Store } from "./store.js";
import { taskWorkSummaryOf } from "./work-summary.js";

export type RoadmapViewerAccess = {
  person: string;
  /** `null` = unrestricted instance-wide access; array = exact canonical repo paths this viewer may see. */
  repos: readonly string[] | null;
  /** When `repos` is a bounded list from a server ceiling (not a project-limited account), allow `repo IS NULL` items. */
  includeUnscoped?: boolean | undefined;
  canEdit: boolean;
  canPromote?: boolean;
};

type BoardConfigParsed = {
  agentInboxColumnId: string;
  statusSync: boolean;
  schemas: RoadmapSchemaDef[];
  schemaHistory: RoadmapSchemaFieldHistory;
  defaultDisplay: RoadmapDisplayOptions | null;
};

function parseDisplayOptionsOrNull(raw: unknown): RoadmapDisplayOptions | null {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  return {
    layout: r["layout"] === "list" ? "list" : "board",
    grouping: typeof r["grouping"] === "string" && ["column", "priority", "project", "label", "actor"].includes(r["grouping"])
      ? (r["grouping"] as RoadmapDisplayOptions["grouping"]) : ROADMAP_DEFAULT_DISPLAY_OPTIONS.grouping,
    groupLabelKey: typeof r["groupLabelKey"] === "string" ? r["groupLabelKey"].slice(0, 32) : ROADMAP_DEFAULT_DISPLAY_OPTIONS.groupLabelKey,
    subGrouping: typeof r["subGrouping"] === "string" && ["none", "column", "priority", "project", "actor"].includes(r["subGrouping"])
      ? (r["subGrouping"] as RoadmapDisplayOptions["subGrouping"]) : ROADMAP_DEFAULT_DISPLAY_OPTIONS.subGrouping,
    ordering: typeof r["ordering"] === "string" && ["manual", "priority", "updated", "created", "due"].includes(r["ordering"])
      ? (r["ordering"] as RoadmapDisplayOptions["ordering"]) : ROADMAP_DEFAULT_DISPLAY_OPTIONS.ordering,
    orderCompletedByRecency: r["orderCompletedByRecency"] === true,
    showCompleted: r["showCompleted"] === "hide" ? "hide" : "all",
    showSubItems: r["showSubItems"] !== false,
    showEmptyGroups: r["showEmptyGroups"] !== false,
    properties: Array.isArray(r["properties"])
      ? (r["properties"].filter(p => typeof p === "string") as RoadmapDisplayOptions["properties"])
      : [...ROADMAP_DEFAULT_DISPLAY_OPTIONS.properties],
  };
}

export function parseBoardConfig(raw: string | null | undefined, columns: readonly RoadmapColumnSummary[]): BoardConfigParsed {
  const defaultInbox = columns.find(c => c.role === "inbox")?.id ?? columns[0]?.id ?? "inbox";
  let parsed: Record<string, unknown> = {};
  if (typeof raw === "string" && raw.trim() !== "") {
    try {
      const value = JSON.parse(raw) as unknown;
      if (value !== null && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch { /* fall back to defaults */ }
  }
  const configuredInbox = typeof parsed["agentInboxColumnId"] === "string" && columns.some(c => c.id === parsed["agentInboxColumnId"])
    ? parsed["agentInboxColumnId"] : defaultInbox;
  const statusSync = parsed["statusSync"] === true;
  const schemas = Array.isArray(parsed["schemas"]) ? (parsed["schemas"] as RoadmapSchemaDef[]).slice(0, ROADMAP_LIMITS.maxSchemasPerBoard) : [];
  const schemaHistory: RoadmapSchemaFieldHistory = {};
  if (parsed["schemaHistory"] !== null && typeof parsed["schemaHistory"] === "object" && !Array.isArray(parsed["schemaHistory"])) {
    for (const [sid, rawFields] of Object.entries(parsed["schemaHistory"] as Record<string, unknown>)) {
      if (rawFields === null || typeof rawFields !== "object" || Array.isArray(rawFields)) continue;
      const fieldsMap: Record<string, RoadmapSchemaFieldKind> = {};
      for (const [fname, fkind] of Object.entries(rawFields as Record<string, unknown>)) {
        if (typeof fkind === "string" && (ROADMAP_SCHEMA_FIELD_KINDS as readonly string[]).includes(fkind)) {
          fieldsMap[fname] = fkind as RoadmapSchemaFieldKind;
        }
      }
      if (Object.keys(fieldsMap).length > 0) schemaHistory[sid] = fieldsMap;
    }
  }
  const defaultDisplay = parseDisplayOptionsOrNull(parsed["defaultDisplay"]);
  return { agentInboxColumnId: configuredInbox, statusSync, schemas, schemaHistory, defaultDisplay };
}

/** Whether `repo` (null = global/unscoped) is visible under `access`. */
export function repoVisibleTo(access: Pick<RoadmapViewerAccess, "repos" | "includeUnscoped">, repo: string | null): boolean {
  if (access.repos === null) return true;
  if (repo === null) return access.includeUnscoped === true;
  return access.repos.includes(repo);
}

/** SQL WHERE fragment and bind parameters enforcing repo admission BEFORE counting/pagination. */
function repoFilterSql(access: Pick<RoadmapViewerAccess, "repos" | "includeUnscoped">, columnExpr: string, extraRepo?: string | null): { clause: string; params: (string | number)[] } {
  if (extraRepo !== undefined && extraRepo !== null && extraRepo !== "") {
    if (!repoVisibleTo(access, extraRepo)) return { clause: "1 = 0", params: [] };
    return { clause: `${columnExpr} = ?`, params: [extraRepo] };
  }
  if (access.repos === null) return { clause: "1 = 1", params: [] };
  const allowNull = access.includeUnscoped === true;
  if (access.repos.length === 0) return allowNull ? { clause: `${columnExpr} IS NULL`, params: [] } : { clause: "1 = 0", params: [] };
  const placeholders = access.repos.map(() => "?").join(", ");
  return allowNull
    ? { clause: `(${columnExpr} IS NULL OR ${columnExpr} IN (${placeholders}))`, params: [...access.repos] }
    : { clause: `${columnExpr} IN (${placeholders})`, params: [...access.repos] };
}

function visibleProjectsOf(store: Store, access: Pick<RoadmapViewerAccess, "repos">): RoadmapProjectOption[] {
  const rows = store.handle.prepare("SELECT path FROM project ORDER BY path ASC").all() as { path: string }[];
  const out: RoadmapProjectOption[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const path = String(row.path);
    if (seen.has(path) || !repoVisibleTo(access, path)) continue;
    seen.add(path);
    out.push({ path, name: projectName(path) });
  }
  if (access.repos !== null) {
    for (const path of access.repos) {
      if (seen.has(path)) continue;
      seen.add(path);
      out.push({ path, name: projectName(path) });
    }
  }
  return out;
}

function readBoardAndColumns(store: Store, boardId: string, access: Pick<RoadmapViewerAccess, "repos" | "includeUnscoped">): {
  board: RoadmapBoardSummary;
  columns: RoadmapColumnSummary[];
  allColumnNames: Map<string, string>;
  customSchemas: RoadmapSchemaDef[];
  defaultDisplay: RoadmapDisplayOptions | null;
  latestSeq: number;
  seeded: boolean;
} | null {
  const evRf = repoFilterSql(access, "re.repo");
  const row = store.handle.prepare(
    `SELECT id, repo, name, config_json,
            (SELECT COALESCE(MAX(re.seq), 0) FROM roadmap_event re WHERE re.board_id = roadmap_board.id AND ${evRf.clause}) AS latest_seq
     FROM roadmap_board WHERE id = ?`,
  ).get(...evRf.params, boardId) as Record<string, unknown> | undefined;
  if (row === undefined) {
    if (boardId !== ROADMAP_GLOBAL_BOARD_ID) return null;
    const columns: RoadmapColumnSummary[] = ROADMAP_DEFAULT_COLUMNS.map(c => ({ id: c.id, name: c.name, role: c.role, wipLimit: null, position: c.position }));
    return {
      board: { id: ROADMAP_GLOBAL_BOARD_ID, repo: null, name: "Roadmap", agentInboxColumnId: "inbox", statusSync: false },
      columns,
      allColumnNames: new Map(columns.map(c => [c.id, c.name])),
      customSchemas: [],
      defaultDisplay: null,
      latestSeq: 0,
      seeded: false,
    };
  }
  const boardRepo = row["repo"] == null ? null : String(row["repo"]);
  if (boardRepo !== null && !repoVisibleTo(access, boardRepo)) return null;
  const colRows = store.handle.prepare(
    "SELECT id, name, role, wip_limit, position, archived_at FROM roadmap_column WHERE board_id = ? ORDER BY position ASC, id ASC",
  ).all(boardId) as Record<string, unknown>[];
  const allColumnNames = new Map<string, string>();
  const columns: RoadmapColumnSummary[] = [];
  for (const c of colRows) {
    const id = String(c["id"]);
    const name = String(c["name"]);
    allColumnNames.set(id, name);
    if (c["archived_at"] == null) {
      columns.push({
        id,
        name,
        role: String(c["role"]) as RoadmapColumnRole,
        wipLimit: c["wip_limit"] == null ? null : Number(c["wip_limit"]),
        position: Number(c["position"]),
      });
    }
  }
  const cfg = parseBoardConfig(row["config_json"] == null ? null : String(row["config_json"]), columns);
  return {
    board: {
      id: String(row["id"]),
      repo: boardRepo,
      name: String(row["name"]),
      agentInboxColumnId: cfg.agentInboxColumnId,
      statusSync: cfg.statusSync,
    },
    columns,
    allColumnNames,
    customSchemas: cfg.schemas,
    defaultDisplay: cfg.defaultDisplay,
    latestSeq: Number(row["latest_seq"] ?? 0),
    seeded: true,
  };
}

function mapStatusTone(workTone: string, needsYou: boolean): RoadmapStatusTone {
  if (needsYou) return "needs";
  switch (workTone) {
    case "live": return "live";
    case "done": return "done";
    case "problem": return "failed";
    case "attention":
    case "ready": return "ask";
    default: return "";
  }
}

const QUEUE_TIER_SET: ReadonlySet<string> = new Set(ROADMAP_QUEUE_TIERS);
const QUEUE_APPROVAL_SET: ReadonlySet<string> = new Set(ROADMAP_QUEUE_APPROVALS);
const QUEUE_BUILD_STATE_SET: ReadonlySet<string> = new Set(ROADMAP_QUEUE_BUILD_STATES);
const QUEUE_EFFORT_SET: ReadonlySet<string> = new Set(ROADMAP_QUEUE_EFFORTS);

function extractRoadmapQueueMeta(schemaId: string, rawFieldsJson: unknown): RoadmapQueueMeta | undefined {
  if (schemaId !== "roadmap@1" || typeof rawFieldsJson !== "string" || rawFieldsJson.trim() === "") return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(rawFieldsJson); } catch { return undefined; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const tier = typeof obj["tier"] === "string" && QUEUE_TIER_SET.has(obj["tier"]) ? (obj["tier"] as RoadmapQueueTier) : null;
  const track = typeof obj["track"] === "string" && obj["track"].trim() !== "" ? obj["track"].trim() : null;
  const soWhat = typeof obj["so_what"] === "string" && obj["so_what"].trim() !== "" ? obj["so_what"].trim() : null;
  const effort = typeof obj["effort"] === "string" && QUEUE_EFFORT_SET.has(obj["effort"]) ? (obj["effort"] as RoadmapQueueEffort) : null;
  const approval = typeof obj["approval"] === "string" && QUEUE_APPROVAL_SET.has(obj["approval"]) ? (obj["approval"] as RoadmapQueueApproval) : null;
  const buildState = typeof obj["build_state"] === "string" && QUEUE_BUILD_STATE_SET.has(obj["build_state"]) ? (obj["build_state"] as RoadmapQueueBuildState) : null;
  const waitingOn = typeof obj["waiting_on"] === "string" && obj["waiting_on"].trim() !== "" ? obj["waiting_on"].trim() : null;
  const pageId = typeof obj["page_id"] === "string" && obj["page_id"].trim() !== "" ? obj["page_id"].trim() : null;
  if (tier === null && track === null && soWhat === null && effort === null && approval === null && buildState === null && waitingOn === null && pageId === null) {
    return undefined;
  }
  return { tier, track, soWhat, effort, approval, buildState, waitingOn, pageId };
}

function readLatestReleaseCi(store: Store, taskId: string): ReleaseCiSnapshot | null {
  const row = store.handle.prepare(
    "SELECT detail, at FROM action_ledger WHERE task_id = ? AND action = ? ORDER BY id DESC LIMIT 1",
  ).get(taskId, RELEASE_CI_SEEN_ACTION) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(String(row["detail"])); } catch { return null; }
  const one = parsed as { v?: unknown; candidate?: unknown; state?: unknown; failed?: unknown; runs?: unknown };
  if (
    one.v !== 1 ||
    typeof one.candidate !== "string" ||
    !["passed", "running", "failed"].includes(String(one.state)) ||
    !Array.isArray(one.failed) ||
    !Array.isArray(one.runs)
  ) {
    return null;
  }
  return {
    candidate: one.candidate,
    at: String(row["at"]),
    state: one.state as ReleaseCiSnapshot["state"],
    failed: one.failed.map(ciName),
    runs: one.runs.map(run => {
      const r = run as Record<string, unknown>;
      return {
        id: typeof r["id"] === "number" ? r["id"] : null,
        name: ciName(r["name"]),
        status: ciName(r["status"]),
        conclusion: r["conclusion"] == null ? null : ciName(r["conclusion"]),
      };
    }),
  };
}

/** Live PR + CI pill status for a linked task, computed directly from store publications & release CI ledger. */
function readTaskLivePrStatus(store: Store, taskId: string): RoadmapTaskPrStatus | undefined {
  const prView = newestPullRequestOf(store, [taskId]);
  const ci = readLatestReleaseCi(store, taskId);
  if (prView === null && ci === null) return undefined;

  let passedCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  const failedNames: string[] = [];
  if (ci !== null) {
    for (const run of ci.runs) {
      if (run.status !== "completed") {
        pendingCount += 1;
      } else if (run.conclusion === "success" || run.conclusion === "neutral" || run.conclusion === "skipped") {
        passedCount += 1;
      } else {
        failedCount += 1;
        if (failedNames.length < 5) failedNames.push(run.name);
      }
    }
    for (const name of ci.failed) {
      if (failedNames.length < 5 && !failedNames.includes(name)) failedNames.push(name);
    }
    if (failedCount === 0 && ci.failed.length > 0) failedCount = ci.failed.length;
  }

  const prPrefix = prView?.prNumber != null ? `PR #${prView.prNumber}` : null;
  const ciState: RoadmapTaskPrStatus["ciState"] =
    ci !== null ? ci.state
    : prView?.state === "ready" || prView?.state === "merged" ? "passed"
    : prView?.state === "failing" ? "failed"
    : prView?.state === "running" || prView?.state === "opening" ? "running"
    : null;

  let state: RoadmapTaskPrState;
  let tone: RoadmapStatusTone;
  let suffix: string;
  if (prView?.state === "merged") {
    state = "merged";
    tone = "done";
    suffix = "Merged";
  } else if (prView?.state === "closed") {
    state = "closed";
    tone = "";
    suffix = "Closed";
  } else if (ciState === "failed" || prView?.state === "failing" || prView?.state === "failed") {
    state = ci !== null ? "failing" : (prView?.state ?? "failing");
    tone = "failed";
    suffix = failedCount > 0 ? `CI ${failedCount} failed` : "CI failed";
  } else if (ciState === "running" || prView?.state === "running" || prView?.state === "opening") {
    state = prView?.state === "opening" ? "opening" : "running";
    tone = "live";
    suffix = pendingCount > 0 ? `CI ${pendingCount} running` : "CI running";
  } else if (prView?.state === "ready" || ciState === "passed") {
    state = prView !== null ? "ready" : "passed";
    tone = "done";
    suffix = prView !== null ? "CI passed" : (passedCount > 0 ? `CI ${passedCount} passed` : "CI passed");
  } else {
    state = prView?.state ?? "waiting";
    tone = "needs";
    suffix = prView?.label ?? "Waiting for checks";
  }

  const label = prPrefix !== null ? `${prPrefix} · ${suffix}` : suffix;
  return {
    prNumber: prView?.prNumber ?? null,
    prUrl: prView?.prUrl ?? null,
    state,
    label,
    tone,
    ciState,
    passedCount,
    failedCount,
    pendingCount,
    failedNames,
  };
}

function hydrateCards(
  store: Store,
  access: RoadmapViewerAccess,
  now: Date,
  rawRows: readonly Record<string, unknown>[],
  doneColumnIds: ReadonlySet<string>,
): { cards: RoadmapCard[]; allLabelsByItem: Map<number, RoadmapLabel[]>; allTasksByItem: Map<number, RoadmapLinkedTask[]> } {
  const allLabelsByItem = new Map<number, RoadmapLabel[]>();
  const allTasksByItem = new Map<number, RoadmapLinkedTask[]>();
  if (rawRows.length === 0) return { cards: [], allLabelsByItem, allTasksByItem };

  const ids = rawRows.map(r => Number(r["id"]));
  const placeholders = ids.map(() => "?").join(", ");

  // 1. Batch labels
  const labelRows = store.handle.prepare(
    `SELECT item_id, k, v FROM roadmap_item_label WHERE item_id IN (${placeholders}) ORDER BY item_id ASC, k ASC, v ASC`,
  ).all(...ids) as { item_id: number; k: string; v: string }[];
  for (const row of labelRows) {
    const id = Number(row.item_id);
    const list = allLabelsByItem.get(id) ?? [];
    list.push({ k: String(row.k), v: String(row.v) });
    allLabelsByItem.set(id, list);
  }

  // 2. Batch parent titles (only repo-visible parents)
  const parentIds = [...new Set(rawRows.map(r => r["parent_item_id"] == null ? null : Number(r["parent_item_id"])).filter((v): v is number => v !== null))];
  const parentTitles = new Map<number, string>();
  if (parentIds.length > 0) {
    const pPlaceholders = parentIds.map(() => "?").join(", ");
    const pRows = store.handle.prepare(`SELECT id, title, repo FROM roadmap_item WHERE id IN (${pPlaceholders})`).all(...parentIds) as Record<string, unknown>[];
    for (const p of pRows) {
      const pRepo = p["repo"] == null ? null : String(p["repo"]);
      if (repoVisibleTo(access, pRepo)) parentTitles.set(Number(p["id"]), String(p["title"]));
    }
  }

  // 3–5. Batch sub-item totals/done (repo-filtered), inbound blocked-by counts (repo-filtered), and comment counts in one query.
  const subRepo = repoFilterSql(access, "repo");
  const depRepo = repoFilterSql(access, "s.repo");
  const doneIds = [...doneColumnIds];
  const doneSumExpr = doneIds.length === 0
    ? "0"
    : `SUM(CASE WHEN column_id IN (${doneIds.map(() => "?").join(", ")}) THEN 1 ELSE 0 END)`;
  const metricRows = store.handle.prepare(
    `SELECT 'sub' AS kind, parent_item_id AS item_id, COUNT(*) AS n, ${doneSumExpr} AS aux
     FROM roadmap_item
     WHERE parent_item_id IN (${placeholders}) AND archived_at IS NULL AND ${subRepo.clause}
     GROUP BY parent_item_id
     UNION ALL
     SELECT 'blocked' AS kind, d.dst_item_id AS item_id, COUNT(*) AS n, 0 AS aux
     FROM roadmap_item_dep d
     JOIN roadmap_item s ON s.id = d.src_item_id AND s.archived_at IS NULL AND ${depRepo.clause}
     WHERE d.dst_item_id IN (${placeholders}) AND d.kind = 'blocks'
     GROUP BY d.dst_item_id
     UNION ALL
     SELECT 'comment' AS kind, item_id, COUNT(*) AS n, 0 AS aux
     FROM roadmap_item_comment
     WHERE item_id IN (${placeholders}) AND archived_at IS NULL
     GROUP BY item_id`,
  ).all(
    ...doneIds, ...ids, ...subRepo.params,
    ...depRepo.params, ...ids,
    ...ids,
  ) as { kind: string; item_id: number; n: number; aux: number }[];
  const subCounts = new Map<number, { total: number; done: number }>();
  const blockedCounts = new Map<number, number>();
  const commentCounts = new Map<number, number>();
  for (const r of metricRows) {
    const itemId = Number(r.item_id);
    if (r.kind === "sub") subCounts.set(itemId, { total: Number(r.n), done: Number(r.aux) });
    else if (r.kind === "blocked") blockedCounts.set(itemId, Number(r.n));
    else if (r.kind === "comment") commentCounts.set(itemId, Number(r.n));
  }

  // 6. Batch linked tasks + canonical status via taskWorkSummaryOf (once per unique taskId)
  const linkRows = store.handle.prepare(
    `SELECT lt.item_id, lt.task_id, lt.relation, t.title, t.state, tr.repo
     FROM roadmap_item_task lt
     JOIN task t ON t.id = lt.task_id
     LEFT JOIN task_ref tr ON tr.backend = 'built-in' AND tr.external_id = t.id
     WHERE lt.item_id IN (${placeholders})
     ORDER BY lt.created_at DESC, lt.task_id ASC`,
  ).all(...ids) as Record<string, unknown>[];

  const summaryCache = new Map<string, ReturnType<typeof taskWorkSummaryOf>>();
  const prStatusCache = new Map<string, RoadmapTaskPrStatus | undefined>();
  const workAccess = access.repos === null
    ? { principal: "operator" as const, repos: null }
    : { principal: "operator" as const, repos: [...access.repos] };
  for (const lr of linkRows) {
    const taskId = String(lr["task_id"]);
    const taskRepo = lr["repo"] == null ? null : String(lr["repo"]);
    if (!repoVisibleTo(access, taskRepo)) continue;
    let summary = summaryCache.get(taskId);
    if (summary === undefined) {
      summary = taskWorkSummaryOf(store, taskId, now, workAccess);
      summaryCache.set(taskId, summary);
    }
    const views = summary?.status.views ?? [];
    const needsYou = views.includes("needs-you");
    const statusWord = summary?.status.label ?? String(lr["state"]);
    const statusTone = mapStatusTone(summary?.status.tone ?? "", needsYou);
    let prStatus: RoadmapTaskPrStatus | undefined;
    if (prStatusCache.has(taskId)) {
      prStatus = prStatusCache.get(taskId);
    } else {
      prStatus = readTaskLivePrStatus(store, taskId);
      prStatusCache.set(taskId, prStatus);
    }
    const linked: RoadmapLinkedTask = {
      taskId,
      title: String(lr["title"]),
      relation: String(lr["relation"]) as RoadmapTaskRelation,
      state: String(lr["state"]),
      statusWord,
      statusTone,
      needsYou,
      href: `/t/${encodeURIComponent(taskId)}`,
      ...(prStatus !== undefined ? { pr: prStatus } : {}),
    };
    const itemId = Number(lr["item_id"]);
    const list = allTasksByItem.get(itemId) ?? [];
    list.push(linked);
    allTasksByItem.set(itemId, list);
  }

  const cards: RoadmapCard[] = rawRows.map(row => {
    const id = Number(row["id"]);
    const repo = row["repo"] == null ? null : String(row["repo"]);
    const parentIdNum = row["parent_item_id"] == null ? null : Number(row["parent_item_id"]);
    const allLabels = allLabelsByItem.get(id) ?? [];
    const allTasks = allTasksByItem.get(id) ?? [];
    const shownLabels = allLabels.slice(0, ROADMAP_LIMITS.maxCardLabels);
    const shownTasks = allTasks.slice(0, ROADMAP_LIMITS.maxCardTasks);
    const subs = subCounts.get(id) ?? { total: 0, done: 0 };
    return {
      id: formatRoadmapItemId(id),
      version: Number(row["version"]),
      boardId: String(row["board_id"]),
      columnId: String(row["column_id"]),
      parentItemId: parentIdNum === null ? null : formatRoadmapItemId(parentIdNum),
      parentTitle: parentIdNum === null ? null : (parentTitles.get(parentIdNum) ?? null),
      repo,
      projectName: repo === null ? null : projectName(repo),
      schemaId: String(row["schema_id"]),
      title: String(row["title"]),
      priority: Number(row["priority"]) as RoadmapPriority,
      assignee: row["assignee"] == null ? null : String(row["assignee"]),
      dueAt: row["due_at"] == null ? null : String(row["due_at"]),
      labels: shownLabels,
      extraLabelsCount: Math.max(0, allLabels.length - shownLabels.length),
      linkedTasks: shownTasks,
      extraTasksCount: Math.max(0, allTasks.length - shownTasks.length),
      needsYou: allTasks.some(t => t.needsYou),
      subItemsTotal: subs.total,
      subItemsDone: subs.done,
      blockedByCount: blockedCounts.get(id) ?? 0,
      commentsCount: commentCounts.get(id) ?? 0,
      createdVia: String(row["created_via"]) as RoadmapCreatedVia,
      contentProvenance: String(row["content_provenance"]) as RoadmapProvenance,
      actor: {
        person: String(row["actor_person"]),
        agent: row["actor_agent"] == null ? null : String(row["actor_agent"]),
      },
      position: Number(row["position"]),
      ...(() => {
        const queue = extractRoadmapQueueMeta(String(row["schema_id"]), row["fields_json"]);
        return queue !== undefined ? { queue } : {};
      })(),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
      completedAt: row["completed_at"] == null ? null : String(row["completed_at"]),
      archivedAt: row["archived_at"] == null ? null : String(row["archived_at"]),
    };
  });

  return { cards, allLabelsByItem, allTasksByItem };
}

const START_CURSOR = Buffer.from(JSON.stringify({ s: 1 }), "utf8").toString("base64url");
const PRIORITY_GROUP_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "3": "High",
  "2": "Medium",
  "1": "Low",
  "0": "None",
});

type DecodedCursor =
  | { o: "manual"; df: 0 | 1; p: number; r: string; i: number; q?: number }
  | { o: "priority"; df: 0 | 1; pr: number; p: number; r: string; i: number; q?: number }
  | { o: "updated"; df: 0 | 1; u: string; r: string; i: number; q?: number }
  | { o: "created"; df: 0 | 1; c: string; r: string; i: number; q?: number }
  | { o: "due"; df: 0 | 1; dn: 0 | 1; d: string; p: number; r: string; i: number; q?: number };

function encodeOrderedCursor(
  card: RoadmapCard,
  idNum: number,
  ordering: RoadmapOrdering,
  orderCompletedByRecency: boolean,
  doneCols: ReadonlySet<string>,
  boardSeq: number,
): string {
  const df: 0 | 1 = orderCompletedByRecency && doneCols.has(card.columnId) ? 1 : 0;
  const r = card.completedAt ?? card.updatedAt;
  if (ordering === "manual" && df === 0) {
    return Buffer.from(JSON.stringify({ p: card.position, i: idNum, q: boardSeq }), "utf8").toString("base64url");
  }
  const payload =
    ordering === "priority"
      ? { o: "priority", df, pr: card.priority, p: card.position, r, i: idNum, q: boardSeq }
      : ordering === "updated"
        ? { o: "updated", df, u: card.updatedAt, r, i: idNum, q: boardSeq }
        : ordering === "created"
          ? { o: "created", df, c: card.createdAt, r, i: idNum, q: boardSeq }
          : ordering === "due"
            ? { o: "due", df, dn: card.dueAt === null ? 1 : 0, d: card.dueAt ?? "", p: card.position, r, i: idNum, q: boardSeq }
            : { o: "manual", df, p: card.position, r, i: idNum, q: boardSeq };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeOrderedCursor(raw: string | null | undefined, ordering: RoadmapOrdering): DecodedCursor | null {
  if (!raw || raw.length > 400) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed["s"] === 1) return null;
    const id = parsed["i"];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
    const df: 0 | 1 = parsed["df"] === 1 ? 1 : 0;
    const r = typeof parsed["r"] === "string" ? parsed["r"] : "";
    const qRaw = parsed["q"];
    const q = typeof qRaw === "number" && Number.isSafeInteger(qRaw) && qRaw >= 0 ? qRaw : undefined;
    const o = typeof parsed["o"] === "string" ? parsed["o"] : "manual";
    if (o !== ordering) return null;
    if (o === "manual") {
      const p = parsed["p"];
      if (typeof p === "number" && Number.isFinite(p)) return { o: "manual", df, p, r, i: id, ...(q !== undefined ? { q } : {}) };
    } else if (o === "priority") {
      const pr = parsed["pr"], p = parsed["p"];
      if (typeof pr === "number" && Number.isInteger(pr) && typeof p === "number" && Number.isFinite(p)) {
        return { o: "priority", df, pr, p, r, i: id, ...(q !== undefined ? { q } : {}) };
      }
    } else if (o === "updated") {
      if (typeof parsed["u"] === "string") return { o: "updated", df, u: parsed["u"], r, i: id, ...(q !== undefined ? { q } : {}) };
    } else if (o === "created") {
      if (typeof parsed["c"] === "string") return { o: "created", df, c: parsed["c"], r, i: id, ...(q !== undefined ? { q } : {}) };
    } else if (o === "due") {
      const dn: 0 | 1 = parsed["dn"] === 1 ? 1 : 0;
      const d = parsed["d"], p = parsed["p"];
      if (typeof d === "string" && typeof p === "number" && Number.isFinite(p)) {
        return { o: "due", df, dn, d, p, r, i: id, ...(q !== undefined ? { q } : {}) };
      }
    }
  } catch { /* invalid cursor */ }
  return null;
}

function sanitizeGroupLabelKey(raw: string | null | undefined): string {
  const clean = (raw ?? "").trim().toLowerCase();
  return clean !== "" && ROADMAP_LABEL_SEGMENT_RE.test(clean) ? clean : "area";
}

function normalizeGrouping(raw: string | null | undefined): RoadmapGrouping {
  return typeof raw === "string" && (ROADMAP_GROUPING_VALUES as readonly string[]).includes(raw)
    ? (raw as RoadmapGrouping)
    : "column";
}

function normalizeOrdering(raw: string | null | undefined): RoadmapOrdering {
  return typeof raw === "string" && (ROADMAP_ORDERING_VALUES as readonly string[]).includes(raw)
    ? (raw as RoadmapOrdering)
    : "manual";
}

function groupKeySql(groupBy: RoadmapGrouping, labelKey: string): { expr: string; params: (string | number)[] } {
  switch (groupBy) {
    case "priority":
      return { expr: "CAST(i.priority AS TEXT)", params: [] };
    case "project":
      return { expr: "COALESCE(i.repo, '__none__')", params: [] };
    case "label":
      return {
        expr: "COALESCE((SELECT ? || '=' || MIN(gl.v) FROM roadmap_item_label gl WHERE gl.item_id = i.id AND gl.k = ?), ?)",
        params: [labelKey, labelKey, `__no_${labelKey}__`],
      };
    case "actor":
      return {
        expr: "CASE WHEN i.actor_agent IS NOT NULL AND i.actor_agent <> '' THEN i.actor_agent || ' via ' || i.actor_person ELSE i.actor_person END",
        params: [],
      };
    case "column":
    default:
      return { expr: "i.column_id", params: [] };
  }
}

function baseOrderBySql(ordering: RoadmapOrdering, prefix: string): string {
  switch (ordering) {
    case "priority":
      return `${prefix}priority DESC, ${prefix}position ASC, ${prefix}id ASC`;
    case "updated":
      return `${prefix}updated_at DESC, ${prefix}id DESC`;
    case "created":
      return `${prefix}created_at DESC, ${prefix}id DESC`;
    case "due":
      return `CASE WHEN ${prefix}due_at IS NULL THEN 1 ELSE 0 END ASC, COALESCE(${prefix}due_at, '') ASC, ${prefix}position ASC, ${prefix}id ASC`;
    case "manual":
    default:
      return `${prefix}position ASC, ${prefix}id ASC`;
  }
}

function baseCursorWhereSql(cursor: DecodedCursor, prefix: string): { sql: string; params: (string | number)[] } {
  switch (cursor.o) {
    case "priority":
      return {
        sql: `(${prefix}priority < ? OR (${prefix}priority = ? AND ${prefix}position > ?) OR (${prefix}priority = ? AND ${prefix}position = ? AND ${prefix}id > ?))`,
        params: [cursor.pr, cursor.pr, cursor.p, cursor.pr, cursor.p, cursor.i],
      };
    case "updated":
      return {
        sql: `(${prefix}updated_at < ? OR (${prefix}updated_at = ? AND ${prefix}id < ?))`,
        params: [cursor.u, cursor.u, cursor.i],
      };
    case "created":
      return {
        sql: `(${prefix}created_at < ? OR (${prefix}created_at = ? AND ${prefix}id < ?))`,
        params: [cursor.c, cursor.c, cursor.i],
      };
    case "due": {
      const dnExpr = `CASE WHEN ${prefix}due_at IS NULL THEN 1 ELSE 0 END`;
      const dExpr = `COALESCE(${prefix}due_at, '')`;
      return {
        sql: `(${dnExpr} > ? OR (${dnExpr} = ? AND ${dExpr} > ?) OR (${dnExpr} = ? AND ${dExpr} = ? AND ${prefix}position > ?) OR (${dnExpr} = ? AND ${dExpr} = ? AND ${prefix}position = ? AND ${prefix}id > ?))`,
        params: [cursor.dn, cursor.dn, cursor.d, cursor.dn, cursor.d, cursor.p, cursor.dn, cursor.d, cursor.p, cursor.i],
      };
    }
    case "manual":
    default:
      return {
        sql: `(${prefix}position > ? OR (${prefix}position = ? AND ${prefix}id > ?))`,
        params: [cursor.p, cursor.p, cursor.i],
      };
  }
}

export type ReadRoadmapBoardOptions = {
  boardId?: string;
  repo?: string | null;
  columnId?: string | null;
  columns?: readonly string[];
  priorities?: readonly RoadmapPriority[];
  provenances?: readonly RoadmapProvenance[];
  actor?: string | null;
  createdVia?: readonly RoadmapCreatedVia[];
  schemas?: readonly string[];
  blocked?: "only" | "unblocked" | null;
  hasSubItems?: boolean;
  due?: "overdue" | "week" | "has" | "none" | null;
  hasLinks?: "any" | "needs-you" | "none" | null;
  where?: readonly { k: string; v: string }[];
  query?: string | null;
  includeArchived?: boolean;
  perColumnLimit?: number;
  groupBy?: RoadmapGrouping;
  groupLabelKey?: string | null;
  ordering?: RoadmapOrdering;
  orderCompletedByRecency?: boolean;
  showCompleted?: "all" | "hide";
  showSubItems?: boolean;
  showEmptyGroups?: boolean;
};

function appendTypedItemFilters(
  store: Store,
  boardId: string,
  whereClauses: string[],
  params: (string | number)[],
  access: Pick<RoadmapViewerAccess, "repos" | "includeUnscoped">,
  opts: ReadRoadmapBoardOptions,
  now: Date,
  doneCols: ReadonlySet<string>,
): void {
  if (opts.showCompleted === "hide" && doneCols.size > 0) {
    const doneList = [...doneCols];
    whereClauses.push(`i.column_id NOT IN (${doneList.map(() => "?").join(", ")})`);
    params.push(...doneList);
  }
  if (opts.showSubItems === false) {
    whereClauses.push("i.parent_item_id IS NULL");
  }
  if (opts.columnId) {
    whereClauses.push("i.column_id = ?");
    params.push(opts.columnId);
  }
  if (opts.columns && opts.columns.length > 0) {
    const ph = opts.columns.map(() => "?").join(", ");
    whereClauses.push(`i.column_id IN (${ph})`);
    params.push(...opts.columns);
  }
  if (opts.priorities && opts.priorities.length > 0) {
    const ph = opts.priorities.map(() => "?").join(", ");
    whereClauses.push(`i.priority IN (${ph})`);
    params.push(...opts.priorities);
  }
  if (opts.provenances && opts.provenances.length > 0) {
    const ph = opts.provenances.map(() => "?").join(", ");
    whereClauses.push(`i.content_provenance IN (${ph})`);
    params.push(...opts.provenances);
  }
  if (opts.createdVia && opts.createdVia.length > 0) {
    const ph = opts.createdVia.map(() => "?").join(", ");
    whereClauses.push(`i.created_via IN (${ph})`);
    params.push(...opts.createdVia);
  }
  if (opts.schemas && opts.schemas.length > 0) {
    const ph = opts.schemas.map(() => "?").join(", ");
    whereClauses.push(`i.schema_id IN (${ph})`);
    params.push(...opts.schemas);
  }
  if (opts.actor && opts.actor.trim() !== "") {
    const a = `%${opts.actor.trim().toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    whereClauses.push("(LOWER(i.actor_person) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(i.actor_agent, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(i.assignee, '')) LIKE ? ESCAPE '\\')");
    params.push(a, a, a);
  }
  if (opts.blocked === "only") {
    const depRf = repoFilterSql(access, "s.repo");
    whereClauses.push(`EXISTS (SELECT 1 FROM roadmap_item_dep d JOIN roadmap_item s ON s.id = d.src_item_id AND s.archived_at IS NULL AND ${depRf.clause} WHERE d.dst_item_id = i.id AND d.kind = 'blocks')`);
    params.push(...depRf.params);
  } else if (opts.blocked === "unblocked") {
    const depRf = repoFilterSql(access, "s.repo");
    whereClauses.push(`NOT EXISTS (SELECT 1 FROM roadmap_item_dep d JOIN roadmap_item s ON s.id = d.src_item_id AND s.archived_at IS NULL AND ${depRf.clause} WHERE d.dst_item_id = i.id AND d.kind = 'blocks')`);
    params.push(...depRf.params);
  }
  if (opts.hasSubItems === true) {
    const subRf = repoFilterSql(access, "sub.repo");
    whereClauses.push(`EXISTS (SELECT 1 FROM roadmap_item sub WHERE sub.parent_item_id = i.id AND sub.archived_at IS NULL AND ${subRf.clause})`);
    params.push(...subRf.params);
  }
  if (opts.due === "overdue") {
    whereClauses.push("i.due_at IS NOT NULL AND i.due_at < ? AND i.completed_at IS NULL");
    params.push(now.toISOString());
  } else if (opts.due === "week") {
    const weekIso = new Date(now.getTime() + 7 * 86_400_000).toISOString();
    whereClauses.push("i.due_at IS NOT NULL AND i.due_at <= ? AND i.completed_at IS NULL");
    params.push(weekIso);
  } else if (opts.due === "has") {
    whereClauses.push("i.due_at IS NOT NULL");
  } else if (opts.due === "none") {
    whereClauses.push("i.due_at IS NULL");
  }
  if (opts.hasLinks === "any") {
    const taskRf = repoFilterSql(access, "tr.repo");
    whereClauses.push(`EXISTS (SELECT 1 FROM roadmap_item_task lt JOIN task t ON t.id = lt.task_id LEFT JOIN task_ref tr ON tr.backend = 'built-in' AND tr.external_id = t.id WHERE lt.item_id = i.id AND ${taskRf.clause})`);
    params.push(...taskRf.params);
  } else if (opts.hasLinks === "none") {
    const taskRf = repoFilterSql(access, "tr.repo");
    whereClauses.push(`NOT EXISTS (SELECT 1 FROM roadmap_item_task lt JOIN task t ON t.id = lt.task_id LEFT JOIN task_ref tr ON tr.backend = 'built-in' AND tr.external_id = t.id WHERE lt.item_id = i.id AND ${taskRf.clause})`);
    params.push(...taskRf.params);
  } else if (opts.hasLinks === "needs-you") {
    const taskRf = repoFilterSql(access, "tr.repo");
    const itemRf = repoFilterSql(access, "ri.repo", opts.repo);
    const archivedSql = opts.includeArchived === true ? "" : " AND ri.archived_at IS NULL";
    const linked = store.handle.prepare(
      `SELECT DISTINCT lt.item_id, lt.task_id
       FROM roadmap_item_task lt
       JOIN roadmap_item ri ON ri.id = lt.item_id
       JOIN task t ON t.id = lt.task_id
       LEFT JOIN task_ref tr ON tr.backend = 'built-in' AND tr.external_id = t.id
       WHERE ri.board_id = ?${archivedSql} AND ${itemRf.clause} AND ${taskRf.clause}`,
    ).all(boardId, ...itemRf.params, ...taskRf.params) as { item_id: number; task_id: string }[];
    const workAccess = access.repos === null
      ? { principal: "operator" as const, repos: null }
      : { principal: "operator" as const, repos: [...access.repos] };
    const summaryCache = new Map<string, boolean>();
    const needsItemIds = new Set<number>();
    for (const row of linked) {
      const tid = String(row.task_id);
      let isNeeds = summaryCache.get(tid);
      if (isNeeds === undefined) {
        const s = taskWorkSummaryOf(store, tid, now, workAccess);
        isNeeds = Boolean(s?.status.views.includes("needs-you"));
        summaryCache.set(tid, isNeeds);
      }
      if (isNeeds) needsItemIds.add(Number(row.item_id));
    }
    if (needsItemIds.size === 0) {
      whereClauses.push("1 = 0");
    } else {
      const ids = [...needsItemIds];
      whereClauses.push(`i.id IN (${ids.map(() => "?").join(", ")})`);
      params.push(...ids);
    }
  }
  if (opts.query && opts.query.trim() !== "") {
    const q = `%${opts.query.trim().toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    whereClauses.push("(LOWER(i.title) LIKE ? ESCAPE '\\' OR ('rm-' || i.id) = LOWER(?))");
    params.push(q, opts.query.trim());
  }
  for (const label of opts.where ?? []) {
    whereClauses.push("EXISTS (SELECT 1 FROM roadmap_item_label l WHERE l.item_id = i.id AND l.k = ? AND l.v = ?)");
    params.push(label.k, label.v);
  }
}

function buildEmptyGroupsForNonColumn(
  groupBy: Exclude<RoadmapGrouping, "column">,
  projects: readonly RoadmapProjectOption[],
  showEmptyGroups: boolean,
): RoadmapGroupView[] {
  if (!showEmptyGroups) return [];
  if (groupBy === "priority") {
    return (["3", "2", "1", "0"] as const).map(id => ({
      id,
      name: PRIORITY_GROUP_LABELS[id]!,
      role: null,
      wipLimit: null,
      isColumn: false,
      totalCount: 0,
      shownCount: 0,
      hasMore: false,
      nextCursor: null,
      items: [],
    }));
  }
  if (groupBy === "project") {
    return [
      ...projects.map(p => ({
        id: p.path,
        name: p.name,
        role: null,
        wipLimit: null,
        isColumn: false,
        totalCount: 0,
        shownCount: 0,
        hasMore: false,
        nextCursor: null,
        items: [],
      })),
      {
        id: "__none__",
        name: "No project",
        role: null,
        wipLimit: null,
        isColumn: false,
        totalCount: 0,
        shownCount: 0,
        hasMore: false,
        nextCursor: null,
        items: [],
      },
    ];
  }
  return [];
}

/** Recent lists seek directly into one board/project pair. Existing Page embeds also need
 * exact column totals and the board's manual order, without hydrating unrelated task cards. */
export function readPageRoadmap(store: Store, access: Pick<RoadmapViewerAccess, "repos" | "includeUnscoped">,
  repo: string, boardId: string, limit: number, layout: "recent" | "columns" = "recent") {
  if (!repo || !boardId || boardId.length > 80 || !Number.isInteger(limit) || limit < 1 ||
      limit > ROADMAP_LIMITS.maxBoardItems || !repoVisibleTo(access, repo)) return null;
  const board = store.handle.prepare("SELECT repo, name FROM roadmap_board WHERE id = ?").get(boardId);
  if (!board && boardId !== ROADMAP_GLOBAL_BOARD_ID) return null;
  if (board && board.repo !== null && board.repo !== repo) return null;
  const columns = board ? store.handle.prepare(`SELECT id, name FROM roadmap_column INDEXED BY roadmap_column_active
    WHERE board_id = ? AND archived_at IS NULL ORDER BY position LIMIT ?`).all(boardId, ROADMAP_LIMITS.maxBoardItems + 1)
    .map(c => ({ id: String(c.id), name: String(c.name) })) : ROADMAP_DEFAULT_COLUMNS.map(({ id, name }) => ({ id, name }));
  let truncated = columns.length > ROADMAP_LIMITS.maxBoardItems;
  if (truncated) columns.pop();
  const names = new Map(columns.map(c => [c.id, c.name]));
  const filter = repoFilterSql(access, "i.repo", repo);
  const totals = new Map<string, number>();
  const where = `FROM roadmap_item i INDEXED BY roadmap_item_board_repo
    WHERE i.board_id = ? AND ${filter.clause} AND i.archived_at IS NULL`;
  // Only the legacy embed counts the entire indexed slice. Rank IDs first, round-robin by
  // column as in readRoadmapBoard. One first-round entry per column carries every total,
  // even when there are more columns than places left on the Page.
  const candidates = !board ? [] : layout === "columns" ? store.handle.prepare(`
    WITH ranked AS (
      SELECT i.id, i.column_id, COUNT(*) OVER (PARTITION BY i.column_id) AS total,
        ROW_NUMBER() OVER (PARTITION BY i.column_id ORDER BY ${baseOrderBySql("manual", "i.")}) AS rn
      ${where} AND i.column_id IN (SELECT value FROM json_each(?))
    ), chosen AS MATERIALIZED (
      SELECT * FROM ranked ORDER BY rn, column_id, id LIMIT ?
    )
    SELECT r.id, r.column_id, r.total, item.title, item.priority, item.updated_at
    FROM chosen r JOIN roadmap_item item ON item.id=r.id
    ORDER BY r.rn, r.column_id, r.id`)
    .all(boardId, ...filter.params, JSON.stringify([...names.keys()]), Math.max(limit, columns.length))
    : store.handle.prepare(`SELECT i.id, i.title, i.column_id, i.priority, i.updated_at ${where}
        ORDER BY i.id DESC LIMIT ?`).all(boardId, ...filter.params, limit + 1);
  if (layout === "columns") {
    for (const item of candidates) totals.set(String(item.column_id), Number(item.total));
    if ([...totals.values()].reduce((sum, total) => sum + total, 0) > limit) truncated = true;
  }
  if (candidates.length > limit) { candidates.length = limit; truncated = true; }
  const rows = candidates.flatMap(i => {
    const column = String(i.column_id), columnName = names.get(column);
    if (columnName === undefined) { truncated = true; return []; }
    return [{ id: formatRoadmapItemId(Number(i.id)), title: String(i.title), column, columnName,
      priority: Number(i.priority), repo, updatedAt: String(i.updated_at) }];
  });
  return { name: board ? String(board.name) : "Roadmap", columns, totals, rows, truncated };
}

/** Bounded board read: filtered ROW_NUMBER() windowing (≤20/group, ≤100 total) + filtered GROUP BY counts over ALL matching items. */
export function readRoadmapBoard(store: Store, access: RoadmapViewerAccess, now: Date, opts: ReadRoadmapBoardOptions = {}): RoadmapBoardRead | null {
  const boardId = opts.boardId ?? ROADMAP_GLOBAL_BOARD_ID;
  const meta = readBoardAndColumns(store, boardId, access);
  if (meta === null) return null;
  const projects = visibleProjectsOf(store, access);
  const perCol = Math.max(1, Math.min(ROADMAP_LIMITS.maxColumnPage, Math.floor(opts.perColumnLimit ?? ROADMAP_LIMITS.maxColumnPage)));
  const groupBy = normalizeGrouping(opts.groupBy);
  const labelKey = sanitizeGroupLabelKey(opts.groupLabelKey);
  const ordering = normalizeOrdering(opts.ordering);
  const orderCompletedByRecency = opts.orderCompletedByRecency === true;
  const showEmptyGroups = opts.showEmptyGroups !== false;

  if (!meta.seeded) {
    const emptyCols = meta.columns.map(c => ({ ...c, totalCount: 0, shownCount: 0, hasMore: false, nextCursor: null, items: [] }));
    return {
      version: 1,
      board: meta.board,
      columns: emptyCols,
      ...(groupBy !== "column" ? { groups: buildEmptyGroupsForNonColumn(groupBy, projects, showEmptyGroups) } : {}),
      projects,
      latestSeq: 0,
      canEdit: access.canEdit,
      totalCount: 0,
      shownCount: 0,
    };
  }

  const doneCols = new Set(meta.columns.filter(c => c.role === "done").map(c => c.id));
  const whereClauses: string[] = ["i.board_id = ?"];
  const params: (string | number)[] = [boardId];
  if (opts.includeArchived !== true) whereClauses.push("i.archived_at IS NULL");

  const rf = repoFilterSql(access, "i.repo", opts.repo);
  whereClauses.push(rf.clause);
  params.push(...rf.params);

  appendTypedItemFilters(store, boardId, whereClauses, params, access, opts, now, doneCols);
  const whereSql = whereClauses.join(" AND ");

  const doneRecencyActive = orderCompletedByRecency && doneCols.size > 0;
  const doneIds = [...doneCols];
  const doneFlagExpr = doneRecencyActive
    ? `CASE WHEN i.column_id IN (${doneIds.map(() => "?").join(", ")}) THEN 1 ELSE 0 END`
    : "0";
  const doneFlagParams: (string | number)[] = doneRecencyActive ? doneIds : [];

  const gk = groupKeySql(groupBy, labelKey);
  const innerOrderBy = doneRecencyActive
    ? `done_flag ASC, CASE WHEN done_flag = 1 THEN done_recency ELSE '' END DESC, CASE WHEN done_flag = 1 THEN id ELSE 0 END DESC, ${baseOrderBySql(ordering, "")}`
    : baseOrderBySql(ordering, "");

  // Filtered counts per group across ALL matching items (GROUP BY after repo filter!)
  const countRows = store.handle.prepare(
    `SELECT ${gk.expr} AS group_key, COUNT(*) AS n FROM roadmap_item i WHERE ${whereSql} GROUP BY group_key`,
  ).all(...gk.params, ...params) as { group_key: string; n: number }[];
  const totalByGroup = new Map<string, number>(countRows.map(r => [String(r.group_key), Number(r.n)]));

  // Filtered ROW_NUMBER() windowing (<=perCol per group, <=100 total; round-robin by rn ASC so no group starves)
  const itemRows = store.handle.prepare(
    `WITH base AS (
       SELECT i.id, i.version, i.board_id, i.column_id, i.parent_item_id, i.repo, i.schema_id,
              i.title, i.priority, i.assignee, i.due_at, i.created_via, i.content_provenance,
              i.actor_person, i.actor_agent, i.position, i.fields_json, i.created_at, i.updated_at,
              i.completed_at, i.archived_at,
              ${gk.expr} AS group_key,
              ${doneFlagExpr} AS done_flag,
              COALESCE(i.completed_at, i.updated_at) AS done_recency
       FROM roadmap_item i
       WHERE ${whereSql}
     ),
     ranked AS (
       SELECT id, version, board_id, column_id, parent_item_id, repo, schema_id,
              title, priority, assignee, due_at, created_via, content_provenance,
              actor_person, actor_agent, position, fields_json, created_at, updated_at,
              completed_at, archived_at, group_key,
              ROW_NUMBER() OVER (PARTITION BY group_key ORDER BY ${innerOrderBy}) AS rn
       FROM base
     )
     SELECT id, version, board_id, column_id, parent_item_id, repo, schema_id,
            title, priority, assignee, due_at, created_via, content_provenance,
            actor_person, actor_agent, position, fields_json, created_at, updated_at,
            completed_at, archived_at, group_key
     FROM ranked
     WHERE rn <= ?
     ORDER BY rn ASC, group_key ASC, id ASC
     LIMIT ?`,
  ).all(...gk.params, ...doneFlagParams, ...params, perCol, ROADMAP_LIMITS.maxBoardItems) as Record<string, unknown>[];

  const { cards } = hydrateCards(store, access, now, itemRows, doneCols);
  const cardsByGroup = new Map<string, RoadmapCard[]>();
  for (let idx = 0; idx < cards.length; idx++) {
    const key = String(itemRows[idx]!["group_key"]);
    const list = cardsByGroup.get(key) ?? [];
    list.push(cards[idx]!);
    cardsByGroup.set(key, list);
  }

  if (groupBy === "column") {
    let totalCount = 0;
    let shownCount = 0;
    const columns: RoadmapColumnView[] = meta.columns.map(col => {
      const colItems = cardsByGroup.get(col.id) ?? [];
      const colTotal = totalByGroup.get(col.id) ?? 0;
      totalCount += colTotal;
      shownCount += colItems.length;
      const hasMore = colTotal > colItems.length;
      const last = colItems[colItems.length - 1];
      const lastIdNum = last ? parseRoadmapItemId(last.id) : null;
      return {
        ...col,
        totalCount: colTotal,
        shownCount: colItems.length,
        hasMore,
        nextCursor: hasMore
          ? (last && lastIdNum !== null ? encodeOrderedCursor(last, lastIdNum, ordering, orderCompletedByRecency, doneCols, meta.latestSeq) : START_CURSOR)
          : null,
        items: colItems,
      };
    });

    return {
      version: 1,
      board: meta.board,
      columns,
      projects,
      latestSeq: meta.latestSeq,
      canEdit: access.canEdit,
      totalCount,
      shownCount,
    };
  }

  // Non-column server-side grouping over ALL matching items with per-group cursors.
  const bucketOrder: { id: string; name: string }[] = [];
  const seenBuckets = new Set<string>();
  const addBucket = (id: string, name: string) => {
    if (seenBuckets.has(id)) return;
    seenBuckets.add(id);
    bucketOrder.push({ id, name });
  };

  if (groupBy === "priority") {
    for (const id of ["3", "2", "1", "0"] as const) addBucket(id, PRIORITY_GROUP_LABELS[id]!);
  } else if (groupBy === "project") {
    for (const p of projects) addBucket(p.path, p.name);
    addBucket("__none__", "No project");
    for (const key of [...totalByGroup.keys()].sort()) {
      if (!seenBuckets.has(key)) addBucket(key, key === "__none__" ? "No project" : projectName(key));
    }
  } else if (groupBy === "label") {
    const noKey = `__no_${labelKey}__`;
    const sortedKeys = [...totalByGroup.keys()].sort((a, b) => {
      if (a === noKey) return 1;
      if (b === noKey) return -1;
      return a.localeCompare(b);
    });
    for (const key of sortedKeys) {
      addBucket(key, key === noKey ? `No ${labelKey}` : key);
    }
  } else {
    for (const key of [...totalByGroup.keys()].sort((a, b) => a.localeCompare(b))) {
      addBucket(key, key);
    }
  }

  let totalCount = 0;
  let shownCount = 0;
  const groups: RoadmapGroupView[] = [];
  for (const bucket of bucketOrder) {
    const groupTotal = totalByGroup.get(bucket.id) ?? 0;
    const groupItems = cardsByGroup.get(bucket.id) ?? [];
    totalCount += groupTotal;
    shownCount += groupItems.length;
    if (!showEmptyGroups && groupTotal === 0) continue;
    const hasMore = groupTotal > groupItems.length;
    const last = groupItems[groupItems.length - 1];
    const lastIdNum = last ? parseRoadmapItemId(last.id) : null;
    groups.push({
      id: bucket.id,
      name: bucket.name,
      role: null,
      wipLimit: null,
      isColumn: false,
      totalCount: groupTotal,
      shownCount: groupItems.length,
      hasMore,
      nextCursor: hasMore
        ? (last && lastIdNum !== null ? encodeOrderedCursor(last, lastIdNum, ordering, orderCompletedByRecency, doneCols, meta.latestSeq) : START_CURSOR)
        : null,
      items: groupItems,
    });
  }

  // Keep column definitions available for Create / Move menus without duplicating cards on the wire.
  const columnStubs: RoadmapColumnView[] = meta.columns.map(col => ({
    ...col,
    totalCount: 0,
    shownCount: 0,
    hasMore: false,
    nextCursor: null,
    items: [],
  }));

  return {
    version: 1,
    board: meta.board,
    columns: columnStubs,
    groups,
    projects,
    latestSeq: meta.latestSeq,
    canEdit: access.canEdit,
    totalCount,
    shownCount,
  };
}

export type ReadRoadmapColumnPageOptions = Omit<ReadRoadmapBoardOptions, "columnId" | "perColumnLimit"> & {
  columnId: string;
  groupKey?: string | null;
  cursor?: string | null;
  limit?: number;
};

/** Cursor-paginated items for one column or server group (GET /engine/roadmap/column/:id?cursor=...), preserving all active filters and sort order. */
export function readRoadmapColumnPage(
  store: Store,
  access: RoadmapViewerAccess,
  now: Date,
  opts: ReadRoadmapColumnPageOptions,
): RoadmapColumnPageRead | null {
  const boardId = opts.boardId ?? ROADMAP_GLOBAL_BOARD_ID;
  const meta = readBoardAndColumns(store, boardId, access);
  if (meta === null) return null;
  const groupBy = normalizeGrouping(opts.groupBy);
  const labelKey = sanitizeGroupLabelKey(opts.groupLabelKey);
  const ordering = normalizeOrdering(opts.ordering);
  const orderCompletedByRecency = opts.orderCompletedByRecency === true;

  const targetKey = groupBy === "column" ? opts.columnId : (opts.groupKey ?? opts.columnId);
  if (groupBy === "column") {
    if (!meta.columns.some(c => c.id === targetKey)) return null;
  } else if (groupBy === "priority") {
    if (!(targetKey in PRIORITY_GROUP_LABELS)) return null;
  } else if (groupBy === "project") {
    if (targetKey !== "__none__" && !repoVisibleTo(access, targetKey)) return null;
  } else if (!targetKey) {
    return null;
  }

  if (!meta.seeded) {
    return { version: 1, boardId, columnId: targetKey, items: [], totalCount: 0, hasMore: false, nextCursor: null };
  }

  const limit = Math.max(1, Math.min(ROADMAP_LIMITS.maxColumnPage, Math.floor(opts.limit ?? ROADMAP_LIMITS.maxColumnPage)));
  const doneCols = new Set(meta.columns.filter(c => c.role === "done").map(c => c.id));
  const whereClauses: string[] = ["i.board_id = ?"];
  const params: (string | number)[] = [boardId];

  if (groupBy === "column") {
    whereClauses.push("i.column_id = ?");
    params.push(targetKey);
  } else {
    const gk = groupKeySql(groupBy, labelKey);
    whereClauses.push(`(${gk.expr}) = ?`);
    params.push(...gk.params, targetKey);
  }

  if (opts.includeArchived !== true) whereClauses.push("i.archived_at IS NULL");
  const rf = repoFilterSql(access, "i.repo", opts.repo);
  whereClauses.push(rf.clause);
  params.push(...rf.params);
  appendTypedItemFilters(store, boardId, whereClauses, params, access, { ...opts, columnId: null }, now, doneCols);
  const whereSql = whereClauses.join(" AND ");

  const countRow = store.handle.prepare(
    `SELECT COUNT(*) AS n FROM roadmap_item i WHERE ${whereSql}`,
  ).get(...params) as { n?: number } | undefined;
  const totalCount = Number(countRow?.n ?? 0);

  const doneRecencyActive = orderCompletedByRecency && doneCols.size > 0;
  const doneIds = [...doneCols];
  const doneFlagExpr = doneRecencyActive
    ? `CASE WHEN i.column_id IN (${doneIds.map(() => "?").join(", ")}) THEN 1 ELSE 0 END`
    : "0";
  const doneFlagParams: (string | number)[] = doneRecencyActive ? doneIds : [];

  const cursor = decodeOrderedCursor(opts.cursor, ordering);
  const staleCursor = cursor !== null && cursor.q !== undefined && cursor.q !== meta.latestSeq;
  let cursorSql = "";
  const cursorParams: (string | number)[] = [];
  if (cursor !== null && !staleCursor) {
    if (!doneRecencyActive) {
      const c = baseCursorWhereSql(cursor, "");
      cursorSql = ` AND ${c.sql}`;
      cursorParams.push(...c.params);
    } else if (cursor.df === 1) {
      cursorSql = " AND (done_flag = 1 AND (done_recency < ? OR (done_recency = ? AND id < ?)))";
      cursorParams.push(cursor.r, cursor.r, cursor.i);
    } else {
      const c = baseCursorWhereSql(cursor, "");
      cursorSql = ` AND (done_flag = 1 OR (done_flag = 0 AND ${c.sql}))`;
      cursorParams.push(...c.params);
    }
  }

  const orderBySql = doneRecencyActive
    ? `done_flag ASC, CASE WHEN done_flag = 1 THEN done_recency ELSE '' END DESC, CASE WHEN done_flag = 1 THEN id ELSE 0 END DESC, ${baseOrderBySql(ordering, "")}`
    : baseOrderBySql(ordering, "");

  const rows = store.handle.prepare(
    `WITH base AS (
       SELECT i.id, i.version, i.board_id, i.column_id, i.parent_item_id, i.repo, i.schema_id,
              i.title, i.priority, i.assignee, i.due_at, i.created_via, i.content_provenance,
              i.actor_person, i.actor_agent, i.position, i.fields_json, i.created_at, i.updated_at,
              i.completed_at, i.archived_at,
              ${doneFlagExpr} AS done_flag,
              COALESCE(i.completed_at, i.updated_at) AS done_recency
       FROM roadmap_item i
       WHERE ${whereSql}
     )
     SELECT id, version, board_id, column_id, parent_item_id, repo, schema_id,
            title, priority, assignee, due_at, created_via, content_provenance,
            actor_person, actor_agent, position, fields_json, created_at, updated_at,
            completed_at, archived_at
     FROM base
     WHERE 1 = 1${cursorSql}
     ORDER BY ${orderBySql}
     LIMIT ?`,
  ).all(...doneFlagParams, ...params, ...cursorParams, limit + 1) as Record<string, unknown>[];

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const { cards } = hydrateCards(store, access, now, pageRows, doneCols);
  const last = cards[cards.length - 1];
  const lastIdNum = last ? parseRoadmapItemId(last.id) : null;
  return {
    version: 1,
    boardId,
    columnId: targetKey,
    items: cards,
    totalCount,
    hasMore,
    nextCursor: hasMore && last && lastIdNum !== null
      ? encodeOrderedCursor(last, lastIdNum, ordering, orderCompletedByRecency, doneCols, meta.latestSeq)
      : null,
    ...(staleCursor ? { reset: true } : {}),
  };
}

function parseLinksJson(raw: unknown): RoadmapLink[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: RoadmapLink[] = [];
    for (const one of parsed) {
      if (one === null || typeof one !== "object") continue;
      const rec = one as Record<string, unknown>;
      const label = typeof rec["label"] === "string" ? rec["label"] : "";
      const url = typeof rec["url"] === "string" ? safeRoadmapUrl(rec["url"]) : null;
      if (label !== "" && url !== null) out.push({ label, url });
    }
    return out.slice(0, ROADMAP_LIMITS.maxLinksPerItem);
  } catch {
    return [];
  }
}

function parseEventDetail(raw: unknown, columnNames?: ReadonlyMap<string, string>): Record<string, string> {
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
      else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
    }
    if (columnNames !== undefined) {
      if (out["toColumnId"] && !out["toColumnName"]) {
        const resolved = columnNames.get(out["toColumnId"]);
        if (resolved) out["toColumnName"] = resolved;
      }
      if (out["fromColumnId"] && !out["fromColumnName"]) {
        const resolved = columnNames.get(out["fromColumnId"]);
        if (resolved) out["fromColumnName"] = resolved;
      }
      if (out["columnId"] && !out["columnName"]) {
        const resolved = columnNames.get(out["columnId"]);
        if (resolved) out["columnName"] = resolved;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function splitEventTaskIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

function filterVisibleEventViews(
  store: Store,
  access: Pick<RoadmapViewerAccess, "repos" | "includeUnscoped">,
  rawRows: readonly Record<string, unknown>[],
  columnNames: ReadonlyMap<string, string>,
): RoadmapEventView[] {
  const mapped: RoadmapEventView[] = rawRows.map(e => ({
    seq: Number(e["seq"]),
    boardId: String(e["board_id"]),
    itemId: e["item_id"] == null ? null : formatRoadmapItemId(Number(e["item_id"])),
    repo: e["repo"] == null ? null : String(e["repo"]),
    kind: String(e["kind"]) as RoadmapEventKind,
    actor: { person: String(e["actor_person"]), agent: e["actor_agent"] == null ? null : String(e["actor_agent"]) },
    detail: parseEventDetail(e["detail_json"], columnNames),
    createdAt: String(e["created_at"]),
  }));
  if (access.repos === null) return mapped;

  const depTargetIds = new Set<number>();
  const taskIds = new Set<string>();
  for (const ev of mapped) {
    if (ev.kind === "dep_changed") {
      const targetRaw = ev.detail["targetItemId"] ?? ev.detail["target"];
      const parsed = targetRaw ? parseRoadmapItemId(targetRaw) : null;
      if (parsed !== null) depTargetIds.add(parsed);
    } else if (ev.kind === "linked" || ev.kind === "promoted") {
      const tid = ev.detail["taskId"];
      if (tid) taskIds.add(tid);
    }
    for (const earlierId of splitEventTaskIds(ev.detail["earlierTasks"])) {
      taskIds.add(earlierId);
    }
  }

  const depRepoMap = new Map<number, string | null>();
  if (depTargetIds.size > 0) {
    const ids = [...depTargetIds];
    const ph = ids.map(() => "?").join(", ");
    const rows = store.handle.prepare(`SELECT id, repo FROM roadmap_item WHERE id IN (${ph})`).all(...ids) as { id: number; repo: string | null }[];
    for (const r of rows) depRepoMap.set(Number(r.id), r.repo == null ? null : String(r.repo));
  }

  const taskRepoMap = new Map<string, string | null>();
  if (taskIds.size > 0) {
    const ids = [...taskIds];
    const ph = ids.map(() => "?").join(", ");
    const rows = store.handle.prepare(
      `SELECT t.id, tr.repo
       FROM task t
       LEFT JOIN task_ref tr ON tr.backend = 'built-in' AND tr.external_id = t.id
       WHERE t.id IN (${ph})`,
    ).all(...ids) as { id: string; repo: string | null }[];
    for (const r of rows) taskRepoMap.set(String(r.id), r.repo == null ? null : String(r.repo));
  }

  const visible: RoadmapEventView[] = [];
  for (const ev of mapped) {
    if (!repoVisibleTo(access, ev.repo)) continue;
    if (ev.kind === "dep_changed") {
      const targetRaw = ev.detail["targetItemId"] ?? ev.detail["target"];
      if (targetRaw) {
        const parsed = parseRoadmapItemId(targetRaw);
        if (parsed === null || !depRepoMap.has(parsed)) continue;
        if (!repoVisibleTo(access, depRepoMap.get(parsed)!)) continue;
      }
    } else if (ev.kind === "linked" || ev.kind === "promoted") {
      const tid = ev.detail["taskId"];
      if (tid) {
        if (!taskRepoMap.has(tid)) continue;
        if (!repoVisibleTo(access, taskRepoMap.get(tid)!)) continue;
      }
    }
    if (Object.prototype.hasOwnProperty.call(ev.detail, "earlierTasks")) {
      const allowed = splitEventTaskIds(ev.detail["earlierTasks"]).filter(
        id => taskRepoMap.has(id) && repoVisibleTo(access, taskRepoMap.get(id)!),
      );
      const nextDetail = { ...ev.detail };
      if (allowed.length > 0) nextDetail["earlierTasks"] = allowed.join(",");
      else delete nextDetail["earlierTasks"];
      visible.push({ ...ev, detail: nextDetail });
      continue;
    }
    visible.push(ev);
  }
  return visible;
}

/** Full detail view for one item (`/roadmap/:id`, `GET /engine/roadmap/items/:id`). */
export function readRoadmapItemDetail(store: Store, access: RoadmapViewerAccess, now: Date, itemIdRaw: string): RoadmapItemDetailRead | null {
  const idNum = parseRoadmapItemId(itemIdRaw);
  if (idNum === null) return null;
  const row = store.handle.prepare("SELECT * FROM roadmap_item WHERE id = ?").get(idNum) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  const repo = row["repo"] == null ? null : String(row["repo"]);
  if (!repoVisibleTo(access, repo)) return null;

  const boardId = String(row["board_id"]);
  const meta = readBoardAndColumns(store, boardId, access);
  if (meta === null) return null;
  const doneCols = new Set(meta.columns.filter(c => c.role === "done").map(c => c.id));
  const { cards, allLabelsByItem, allTasksByItem } = hydrateCards(store, access, now, [row], doneCols);
  const card = cards[0]!;
  const body = String(row["body"] ?? "");

  // Sub-items (repo-filtered!)
  const subRf = repoFilterSql(access, "repo");
  const subRows = store.handle.prepare(
    `SELECT * FROM roadmap_item WHERE parent_item_id = ? AND archived_at IS NULL AND ${subRf.clause} ORDER BY position ASC, id ASC LIMIT 50`,
  ).all(idNum, ...subRf.params) as Record<string, unknown>[];
  const { cards: subItems } = hydrateCards(store, access, now, subRows, doneCols);

  // Dependencies (repo-filtered on the other end, bounded!)
  const otherRf = repoFilterSql(access, "o.repo");
  const outboundRows = store.handle.prepare(
    `SELECT d.dst_item_id AS other_id, d.kind, o.title, o.column_id
     FROM roadmap_item_dep d
     JOIN roadmap_item o ON o.id = d.dst_item_id AND ${otherRf.clause}
     WHERE d.src_item_id = ?
     ORDER BY d.created_at ASC
     LIMIT ?`,
  ).all(...otherRf.params, idNum, ROADMAP_LIMITS.maxDepsPerItem) as Record<string, unknown>[];
  const inboundRows = store.handle.prepare(
    `SELECT d.src_item_id AS other_id, d.kind, o.title, o.column_id
     FROM roadmap_item_dep d
     JOIN roadmap_item o ON o.id = d.src_item_id AND ${otherRf.clause}
     WHERE d.dst_item_id = ?
     ORDER BY d.created_at ASC
     LIMIT ?`,
  ).all(...otherRf.params, idNum, ROADMAP_LIMITS.maxDepsPerItem) as Record<string, unknown>[];
  const deps: RoadmapDepView[] = [
    ...outboundRows.map(r => ({
      itemId: formatRoadmapItemId(Number(r["other_id"])),
      title: String(r["title"]),
      columnId: String(r["column_id"]),
      kind: String(r["kind"]) as RoadmapDepKind,
      direction: "outbound" as const,
    })),
    ...inboundRows.map(r => ({
      itemId: formatRoadmapItemId(Number(r["other_id"])),
      title: String(r["title"]),
      columnId: String(r["column_id"]),
      kind: String(r["kind"]) as RoadmapDepKind,
      direction: "inbound" as const,
    })),
  ];

  // Comments (AST-parsed Markdown)
  const commentRows = store.handle.prepare(
    "SELECT id, body, actor_person, actor_agent, content_provenance, created_at FROM roadmap_item_comment WHERE item_id = ? AND archived_at IS NULL ORDER BY id ASC LIMIT ?",
  ).all(idNum, ROADMAP_LIMITS.maxCommentsPerItem) as Record<string, unknown>[];
  const comments: RoadmapCommentView[] = commentRows.map(c => {
    const text = String(c["body"]);
    return {
      id: Number(c["id"]),
      body: text,
      blocks: parseRoadmapMarkdown(text),
      actor: { person: String(c["actor_person"]), agent: c["actor_agent"] == null ? null : String(c["actor_agent"]) },
      contentProvenance: String(c["content_provenance"]) as RoadmapProvenance,
      createdAt: String(c["created_at"]),
    };
  });

  // Activity log for this item (repo-filtered + relationship targets checked; enrich raw column ids with plain column names)
  const evRf = repoFilterSql(access, "repo");
  const eventRows = store.handle.prepare(
    `SELECT seq, board_id, item_id, repo, kind, actor_person, actor_agent, detail_json, created_at
     FROM roadmap_event WHERE item_id = ? AND ${evRf.clause} ORDER BY seq DESC LIMIT 50`,
  ).all(idNum, ...evRf.params) as Record<string, unknown>[];
  const activity = filterVisibleEventViews(store, access, eventRows.reverse(), meta.allColumnNames);

  const { fields, retiredFieldValues } = readStoredItemFields(row["fields_json"], card.schemaId, meta.customSchemas);
  const hasRetired = Object.keys(retiredFieldValues).length > 0;

  return {
    version: 1,
    item: {
      ...card,
      body,
      bodyBlocks: parseRoadmapMarkdown(body),
      links: parseLinksJson(row["links_json"]),
      allLabels: allLabelsByItem.get(idNum) ?? [],
      allLinkedTasks: allTasksByItem.get(idNum) ?? [],
      fields,
      ...(hasRetired ? { retiredFieldValues } : {}),
      sourceRef: row["source_ref"] == null ? null : String(row["source_ref"]),
      archiveReason: row["archive_reason"] == null ? null : String(row["archive_reason"]),
      archivedBy: row["archived_by"] == null ? null : String(row["archived_by"]),
    },
    columns: meta.columns,
    subItems,
    deps,
    comments,
    activity,
    projects: visibleProjectsOf(store, access),
    canEdit: access.canEdit,
    canPromote: access.canPromote ?? access.canEdit,
  };
}

/** Ordered event log read (drives Activity, CLI `events`/`wait`, and live clients). */
export function readRoadmapEvents(
  store: Store,
  access: RoadmapViewerAccess,
  opts: { boardId?: string; since?: number; where?: readonly { k: string; v: string }[]; columnId?: string | null; limit?: number } = {},
): RoadmapEventsRead {
  const boardId = opts.boardId ?? ROADMAP_GLOBAL_BOARD_ID;
  const since = Math.max(0, Math.floor(opts.since ?? 0));
  const limit = Math.max(1, Math.min(ROADMAP_LIMITS.maxEventsPage, Math.floor(opts.limit ?? 50)));
  const rf = repoFilterSql(access, "e.repo");
  const itemRf = repoFilterSql(access, "i.repo");
  const clauses: string[] = ["e.board_id = ?", "e.seq > ?", rf.clause];
  const params: (string | number)[] = [boardId, since, ...rf.params];
  if (opts.columnId) {
    clauses.push(`EXISTS (SELECT 1 FROM roadmap_item i WHERE i.id = e.item_id AND i.column_id = ? AND ${itemRf.clause})`);
    params.push(opts.columnId, ...itemRf.params);
  }
  for (const label of opts.where ?? []) {
    clauses.push(`EXISTS (SELECT 1 FROM roadmap_item_label l JOIN roadmap_item i ON i.id = l.item_id WHERE l.item_id = e.item_id AND l.k = ? AND l.v = ? AND ${itemRf.clause})`);
    params.push(label.k, label.v, ...itemRf.params);
  }
  const rows = store.handle.prepare(
    `SELECT e.seq, e.board_id, e.item_id, e.repo, e.kind, e.actor_person, e.actor_agent, e.detail_json, e.created_at
     FROM roadmap_event e
     WHERE ${clauses.join(" AND ")}
     ORDER BY e.seq ASC
     LIMIT ?`,
  ).all(...params, limit) as Record<string, unknown>[];

  const colNames = new Map<string, string>();
  if (rows.length > 0) {
    const colRows = store.handle.prepare("SELECT id, name FROM roadmap_column WHERE board_id = ?").all(boardId) as { id: string; name: string }[];
    for (const c of colRows) colNames.set(String(c.id), String(c.name));
  }
  const events = filterVisibleEventViews(store, access, rows, colNames);

  const maxRow = store.handle.prepare(
    `SELECT COALESCE(MAX(e.seq), 0) AS seq FROM roadmap_event e WHERE e.board_id = ? AND ${rf.clause}`,
  ).get(boardId, ...rf.params) as { seq?: number } | undefined;

  return {
    version: 1,
    boardId,
    events,
    latestSeq: Math.max(since, Number(maxRow?.seq ?? 0)),
  };
}

/** Schema discovery endpoint (`GET /engine/roadmap/schema`, `toolroll roadmap schema --json`). */
export function readRoadmapSchema(store: Store, access: RoadmapViewerAccess, opts: { boardId?: string } = {}): RoadmapSchemaRead | null {
  const boardId = opts.boardId ?? ROADMAP_GLOBAL_BOARD_ID;
  const meta = readBoardAndColumns(store, boardId, access);
  if (meta === null) return null;
  const schemas: RoadmapSchemaDef[] = [...ROADMAP_BUILTIN_SCHEMAS];
  for (const custom of meta.customSchemas) {
    if (!schemas.some(s => s.id === custom.id)) schemas.push(custom);
  }
  return {
    version: 1,
    board: meta.board,
    columns: meta.columns,
    allowedRepos: visibleProjectsOf(store, access),
    schemas,
    labelConvention: "key=value (lowercase a-z0-9._-, 1-32 chars each; bare word maps to tag=<word>)",
    limits: {
      title: ROADMAP_LIMITS.title,
      body: ROADMAP_LIMITS.body,
      comment: ROADMAP_LIMITS.comment,
      maxLabelsPerItem: ROADMAP_LIMITS.maxLabelsPerItem,
      maxDepsPerItem: ROADMAP_LIMITS.maxDepsPerItem,
      maxLinksPerItem: ROADMAP_LIMITS.maxLinksPerItem,
      maxBulkItems: ROADMAP_LIMITS.maxBulkItems,
    },
  };
}

/**
 * Fast per-viewer repo-filtered fingerprint for SSE `room=roadmap[:<boardId>]`.
 * Never leaks existence or mutations of items in repositories outside `access.repos` —
 * including the first lazy seed of the default global board.
 */
export function roadmapFingerprint(store: Store, access: Pick<RoadmapViewerAccess, "repos" | "includeUnscoped">, boardId = ROADMAP_GLOBAL_BOARD_ID): string | null {
  const meta = readBoardAndColumns(store, boardId, access);
  if (meta === null) return null;
  const shapeKey = JSON.stringify({
    name: meta.board.name,
    inbox: meta.board.agentInboxColumnId,
    sync: meta.board.statusSync,
    cols: meta.columns.map(c => [c.id, c.name, c.role, c.wipLimit, c.position]),
  });
  if (!meta.seeded) {
    return `${shapeKey}|0:0|0:`;
  }
  const rf = repoFilterSql(access, "repo");
  const ev = store.handle.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq, COUNT(*) AS n FROM roadmap_event WHERE board_id = ? AND ${rf.clause}`).get(boardId, ...rf.params) as Record<string, unknown>;
  const it = store.handle.prepare(`SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), '') AS u FROM roadmap_item WHERE board_id = ? AND ${rf.clause}`).get(boardId, ...rf.params) as Record<string, unknown>;
  return `${shapeKey}|${Number(ev["seq"])}:${Number(ev["n"])}|${Number(it["n"])}:${String(it["u"])}`;
}

/** List all Roadmap boards visible to `access` (always includes the Global board first). */
export function listRoadmapBoards(store: Store, access: Pick<RoadmapViewerAccess, "repos" | "includeUnscoped">): RoadmapBoardOption[] {
  const rows = store.handle.prepare("SELECT id, repo, name FROM roadmap_board ORDER BY CASE WHEN id = 'global' THEN 0 ELSE 1 END, name ASC").all() as Record<string, unknown>[];
  const rf = repoFilterSql(access, "repo");
  const counts = store.handle.prepare(
    `SELECT board_id, COUNT(*) AS n FROM roadmap_item WHERE archived_at IS NULL AND ${rf.clause} GROUP BY board_id`,
  ).all(...rf.params) as { board_id: string; n: number }[];
  const countMap = new Map<string, number>(counts.map(r => [String(r.board_id), Number(r.n)]));
  const out: RoadmapBoardOption[] = [];
  let hasGlobal = false;
  for (const r of rows) {
    const id = String(r["id"]);
    const repo = r["repo"] == null ? null : String(r["repo"]);
    if (repo !== null && !repoVisibleTo(access, repo)) continue;
    if (id === ROADMAP_GLOBAL_BOARD_ID) hasGlobal = true;
    out.push({ id, repo, name: String(r["name"]), itemCount: countMap.get(id) ?? 0 });
  }
  if (!hasGlobal) {
    out.unshift({ id: ROADMAP_GLOBAL_BOARD_ID, repo: null, name: "Roadmap", itemCount: 0 });
  }
  return out;
}

function parseSavedViewSpec(raw: unknown): RoadmapSavedViewSpec {
  const fallback: RoadmapSavedViewSpec = {
    display: { ...ROADMAP_DEFAULT_DISPLAY_OPTIONS, properties: [...ROADMAP_DEFAULT_DISPLAY_OPTIONS.properties] },
    filter: {},
  };
  if (typeof raw !== "string" || raw.trim() === "") return fallback;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    const display = parseDisplayOptionsOrNull(parsed["display"]) ?? fallback.display;
    const filter: RoadmapFilterSpec = sanitizeRoadmapFilterSpec(parsed["filter"]);
    return { display, filter };
  } catch {
    return fallback;
  }
}

/** Read visible saved views (viewer's personal + shared Everyone), board default display, boards, schemas, and recent ingest notices. */
export function readRoadmapViews(
  store: Store,
  access: RoadmapViewerAccess,
  now: Date,
  opts: { boardId?: string } = {},
): RoadmapViewsRead | null {
  const boardId = opts.boardId ?? ROADMAP_GLOBAL_BOARD_ID;
  const meta = readBoardAndColumns(store, boardId, access);
  if (meta === null) return null;

  const viewRows = store.handle.prepare(
    "SELECT id, board_id, name, owner, spec_json, is_default, updated_at FROM roadmap_view WHERE board_id = ? AND (owner IS NULL OR owner = ?) ORDER BY CASE WHEN owner IS NULL THEN 0 ELSE 1 END, position ASC, name ASC",
  ).all(boardId, access.person) as Record<string, unknown>[];

  const views: RoadmapSavedViewRead[] = [];
  for (const v of viewRows) {
    const owner = v["owner"] == null ? null : String(v["owner"]);
    const spec = parseSavedViewSpec(v["spec_json"]);
    if (spec.filter.repo !== undefined && !repoVisibleTo(access, spec.filter.repo)) {
      if (owner === null) continue;
      delete spec.filter.repo;
    }
    views.push({
      id: String(v["id"]),
      boardId: String(v["board_id"]),
      name: String(v["name"]),
      owner,
      shared: owner === null,
      isDefault: Number(v["is_default"]) === 1,
      spec,
      updatedAt: String(v["updated_at"]),
    });
  }

  const schemas: RoadmapSchemaDef[] = [...ROADMAP_BUILTIN_SCHEMAS];
  for (const custom of meta.customSchemas) {
    if (!schemas.some(s => s.id === custom.id)) schemas.push(custom);
  }

  // Surface recent (24h) auto-capture caps or verification failures visibly, strictly scoped to visible projects (plan §4).
  const sinceIso = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  const noticeAccess = access.repos === null
    ? { repos: null, includeUnscoped: true }
    : { repos: access.repos, includeUnscoped: false };
  const noticeRf = repoFilterSql(noticeAccess, "r.rec_repo", meta.board.repo);
  const receiptRows = store.handle.prepare(
    `SELECT r.status, r.note
     FROM (
       SELECT rec.status, rec.note, rec.created_at,
              CASE
                WHEN rec.source_kind = 'build_review' THEN (SELECT br.repo FROM build_review br WHERE CAST(br.run AS TEXT) = rec.source_run_id)
                WHEN rec.source_kind = 'handoff' THEN (SELECT tr.repo FROM run rn JOIN task_ref tr ON tr.id = rn.task_ref AND tr.backend = 'built-in' WHERE CAST(rn.id AS TEXT) = rec.source_run_id)
                ELSE NULL
              END AS rec_repo
       FROM roadmap_ingest_receipt rec
       WHERE rec.status IN ('capped', 'failed') AND rec.created_at > ?
     ) r
     WHERE ${noticeRf.clause}
     ORDER BY r.created_at DESC
     LIMIT 20`,
  ).all(sinceIso, ...noticeRf.params) as { status: string; note: string | null }[];
  let ingestNotice: RoadmapIngestNotice | null = null;
  if (receiptRows.length > 0) {
    const cappedCount = receiptRows.filter(r => r.status === "capped").length;
    const failedCount = receiptRows.filter(r => r.status === "failed").length;
    ingestNotice = {
      cappedCount,
      failedCount,
      latestNote: receiptRows.find(r => r.note)?.note ?? null,
    };
  }

  return {
    version: 1,
    boardId,
    views,
    defaultDisplay: meta.defaultDisplay,
    boards: listRoadmapBoards(store, access),
    schemas,
    ingestNotice,
  };
}

export type ReadRoadmapRankedOptions = {
  boardId?: string;
  columnId?: string | null;
  includeDone?: boolean;
  repo?: string | null;
  query?: string | null;
  tier?: RoadmapQueueTier | null;
  approval?: RoadmapQueueApproval | null;
  buildState?: RoadmapQueueBuildState | null;
  limit?: number;
};

/**
 * Read a board's live ranked queue: row rank (1, 2, 3, ...) is computed purely from position order,
 * never stored or hand-renumbered. Linked task PR/CI pills hydrate live from store publications & release CI.
 */
export function readRoadmapRankedQueue(
  store: Store,
  access: RoadmapViewerAccess,
  now: Date,
  opts: ReadRoadmapRankedOptions = {},
): RoadmapRankedRead | null {
  const boardId = opts.boardId ?? ROADMAP_GLOBAL_BOARD_ID;
  const meta = readBoardAndColumns(store, boardId, access);
  if (meta === null) return null;

  const colMap = new Map<string, RoadmapColumnSummary>(meta.columns.map(c => [c.id, c]));
  const doneCols = new Set(meta.columns.filter(c => c.role === "done").map(c => c.id));
  const limit = Math.max(1, Math.min(opts.limit ?? ROADMAP_LIMITS.maxBoardItems, ROADMAP_LIMITS.maxBoardItems));

  const whereClauses: string[] = ["i.board_id = ?", "i.archived_at IS NULL"];
  const params: unknown[] = [boardId];

  const rf = repoFilterSql(access, "i.repo");
  whereClauses.push(rf.clause);
  params.push(...rf.params);

  if (opts.repo !== undefined && opts.repo !== null && opts.repo.trim() !== "") {
    whereClauses.push("i.repo = ?");
    params.push(opts.repo.trim());
  }
  if (opts.columnId !== undefined && opts.columnId !== null && opts.columnId.trim() !== "") {
    whereClauses.push("i.column_id = ?");
    params.push(opts.columnId.trim());
  } else if (opts.includeDone !== true && doneCols.size > 0) {
    const doneList = [...doneCols];
    whereClauses.push(`i.column_id NOT IN (${doneList.map(() => "?").join(", ")})`);
    params.push(...doneList);
  }
  if (opts.query !== undefined && opts.query !== null && opts.query.trim() !== "") {
    const q = `%${opts.query.trim().toLowerCase()}%`;
    whereClauses.push("(LOWER(i.title) LIKE ? OR LOWER(i.body) LIKE ?)");
    params.push(q, q);
  }

  const colOrderCase = meta.columns.length === 0
    ? "0"
    : `CASE i.column_id ${meta.columns.map((_c, idx) => `WHEN ? THEN ${idx}`).join(" ")} ELSE ${meta.columns.length} END`;
  const colOrderParams = meta.columns.map(c => c.id);

  const rawRows = store.handle.prepare(
    `SELECT i.id, i.version, i.board_id, i.column_id, i.parent_item_id, i.repo, i.schema_id,
            i.title, i.priority, i.assignee, i.due_at, i.created_via, i.content_provenance,
            i.actor_person, i.actor_agent, i.position, i.fields_json, i.created_at, i.updated_at,
            i.completed_at, i.archived_at
     FROM roadmap_item i
     WHERE ${whereClauses.join(" AND ")}
     ORDER BY ${colOrderCase} ASC, i.position ASC, i.id ASC`,
  ).all(...params, ...colOrderParams) as Record<string, unknown>[];

  const { cards } = hydrateCards(store, access, now, rawRows, doneCols);
  const filtered = cards.filter(card => {
    if (opts.tier && card.queue?.tier !== opts.tier) return false;
    if (opts.approval && card.queue?.approval !== opts.approval) return false;
    if (opts.buildState && card.queue?.buildState !== opts.buildState) return false;
    return true;
  });

  const totalCount = filtered.length;
  const items: RoadmapRankedItem[] = filtered.slice(0, limit).map((card, index) => {
    const col = colMap.get(card.columnId);
    return {
      ...card,
      rank: index + 1,
      columnName: col?.name ?? card.columnId,
      columnRole: col?.role ?? "custom",
    };
  });

  return {
    version: 1,
    board: meta.board,
    items,
    totalCount,
    canEdit: access.canEdit,
  };
}
