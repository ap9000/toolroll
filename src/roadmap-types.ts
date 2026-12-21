/**
 * Zod-free Roadmap domain types and constants shared by server, browser, CLI, and contract modules.
 * Browser bundles import only from here (never from `src/contracts/roadmap.ts`), keeping Zod out of browser chunks.
 */

export const ROADMAP_COLUMN_ROLES = ["inbox", "next_up", "in_progress", "done", "custom"] as const;
export type RoadmapColumnRole = (typeof ROADMAP_COLUMN_ROLES)[number];

export const ROADMAP_CREATED_VIA = [
  "console", "cli", "mac", "companion", "tui", "lead",
  "mcp-person", "mcp-coordinator", "auto-review", "auto-handoff", "import",
] as const;
export type RoadmapCreatedVia = (typeof ROADMAP_CREATED_VIA)[number];

export const ROADMAP_PROVENANCE = ["person", "lead", "agent", "external"] as const;
export type RoadmapProvenance = (typeof ROADMAP_PROVENANCE)[number];

export const ROADMAP_DEP_KINDS = ["blocks", "relates"] as const;
export type RoadmapDepKind = (typeof ROADMAP_DEP_KINDS)[number];

export const ROADMAP_TASK_RELATIONS = ["promoted", "follow-up", "related", "moved-from"] as const;
export type RoadmapTaskRelation = (typeof ROADMAP_TASK_RELATIONS)[number];

export const ROADMAP_EVENT_KINDS = [
  "created", "updated", "moved", "labeled", "dep_changed",
  "commented", "linked", "promoted", "synced", "archived", "restored",
] as const;
export type RoadmapEventKind = (typeof ROADMAP_EVENT_KINDS)[number];

export const ROADMAP_PRIORITIES = [0, 1, 2, 3] as const;
export type RoadmapPriority = (typeof ROADMAP_PRIORITIES)[number];

export const ROADMAP_DEFAULT_COLUMNS = Object.freeze([
  { id: "inbox", name: "Inbox", role: "inbox" as const, position: 1000 },
  { id: "next_up", name: "Next up", role: "next_up" as const, position: 2000 },
  { id: "in_progress", name: "In progress", role: "in_progress" as const, position: 3000 },
  { id: "done", name: "Done", role: "done" as const, position: 4000 },
] as const);

export const ROADMAP_GLOBAL_BOARD_ID = "global";

export const ROADMAP_LIMITS = Object.freeze({
  title: 200,
  body: 8_000,
  bodyBytes: 32_000,
  comment: 4_000,
  commentBytes: 16_000,
  archiveReason: 300,
  linkLabel: 120,
  linkUrl: 2_000,
  maxLinksPerItem: 10,
  maxLabelsPerItem: 16,
  maxCardLabels: 2,
  maxDepsPerItem: 20,
  maxCommentsPerItem: 200,
  maxTasksPerItem: 10,
  maxCardTasks: 2,
  maxConfigBytes: 16_384,
  maxEventDetailBytes: 1_024,
  maxColumnPage: 20,
  maxBoardItems: 100,
  maxBulkItems: 50,
  maxEventsPage: 200,
  maxSchemasPerBoard: 12,
  maxColumnName: 60,
  maxViewName: 80,
  idempotencyTtlMs: 7 * 86_400_000,
  maxImportBytes: 131_072,
  maxImportItems: 50,
});

export const ROADMAP_QUOTAS = Object.freeze({
  leadPerHour: 20,
  mcpPersonPerHour: 30,
  activeNonPersonPerRepo: 50,
  activeNonPersonPerInstall: 200,
  activePerCoordinatorCid: 25,
  windowMs: 3_600_000,
  pruneQuotaAgeMs: 24 * 3_600_000,
  pruneEventAgeMs: 90 * 86_400_000,
  pruneEventMaxRows: 50_000,
});

export const ROADMAP_AGENT_CREATED_VIA: ReadonlySet<RoadmapCreatedVia> = new Set([
  "lead", "mcp-person", "mcp-coordinator", "auto-review", "auto-handoff",
]);

export const ROADMAP_LABEL_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const ROADMAP_ITEM_ID_RE = /^rm-([1-9][0-9]{0,9})$/;
export const ROADMAP_COLUMN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const ROADMAP_SCHEMA_ID_RE = /^[a-z][a-z0-9-]{0,31}@[1-9][0-9]{0,3}$/;

export function formatRoadmapItemId(id: number): string {
  return `rm-${id}`;
}

export function parseRoadmapItemId(raw: string): number | null {
  const match = ROADMAP_ITEM_ID_RE.exec(raw.trim());
  if (match === null) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export type RoadmapMarkdownInline =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; label: string; url: string };

export type RoadmapMarkdownBlock =
  | { kind: "paragraph"; lines: RoadmapMarkdownInline[][] }
  | { kind: "list"; ordered: boolean; items: { value?: number; pieces: RoadmapMarkdownInline[] }[] }
  | { kind: "code"; lang: string; code: string };

export type RoadmapActor = {
  person: string;
  agent: string | null;
};

export type RoadmapLabel = {
  k: string;
  v: string;
};

export type RoadmapLink = {
  label: string;
  url: string;
};

export type RoadmapStatusTone = "" | "needs" | "ask" | "live" | "done" | "failed";

export const ROADMAP_QUEUE_TIERS = ["now", "p0", "p1", "p2"] as const;
export type RoadmapQueueTier = (typeof ROADMAP_QUEUE_TIERS)[number];

export const ROADMAP_QUEUE_APPROVALS = ["draft", "proposed", "approved", "deferred"] as const;
export type RoadmapQueueApproval = (typeof ROADMAP_QUEUE_APPROVALS)[number];

export const ROADMAP_QUEUE_BUILD_STATES = ["queued", "in_progress", "in_pr", "merged", "blocked"] as const;
export type RoadmapQueueBuildState = (typeof ROADMAP_QUEUE_BUILD_STATES)[number];

export const ROADMAP_QUEUE_EFFORTS = ["small", "medium", "large"] as const;
export type RoadmapQueueEffort = (typeof ROADMAP_QUEUE_EFFORTS)[number];

export type RoadmapQueueMeta = {
  tier: RoadmapQueueTier | null;
  track: string | null;
  soWhat: string | null;
  effort: RoadmapQueueEffort | null;
  approval: RoadmapQueueApproval | null;
  buildState: RoadmapQueueBuildState | null;
  waitingOn: string | null;
  pageId: string | null;
};

export const ROADMAP_TASK_PR_STATES = [
  "opening", "running", "waiting", "ready", "failing", "merged", "closed", "failed", "passed",
] as const;
export type RoadmapTaskPrState = (typeof ROADMAP_TASK_PR_STATES)[number];

export type RoadmapTaskPrStatus = {
  prNumber: number | null;
  prUrl: string | null;
  state: RoadmapTaskPrState;
  label: string;
  tone: RoadmapStatusTone;
  ciState: "passed" | "running" | "failed" | null;
  passedCount: number;
  failedCount: number;
  pendingCount: number;
  failedNames: string[];
};

export type RoadmapLinkedTask = {
  taskId: string;
  title: string;
  relation: RoadmapTaskRelation;
  state: string;
  statusWord: string;
  statusTone: RoadmapStatusTone;
  needsYou: boolean;
  href: string;
  pr?: RoadmapTaskPrStatus;
};

/** Compact card shape used by Board and Grouped List views. Intentionally omits `body` to keep payloads bounded. */
export type RoadmapCard = {
  id: string;
  version: number;
  boardId: string;
  columnId: string;
  parentItemId: string | null;
  parentTitle: string | null;
  repo: string | null;
  projectName: string | null;
  schemaId: string;
  title: string;
  priority: RoadmapPriority;
  assignee: string | null;
  dueAt: string | null;
  labels: RoadmapLabel[];
  extraLabelsCount: number;
  linkedTasks: RoadmapLinkedTask[];
  extraTasksCount: number;
  needsYou: boolean;
  subItemsTotal: number;
  subItemsDone: number;
  blockedByCount: number;
  commentsCount: number;
  createdVia: RoadmapCreatedVia;
  contentProvenance: RoadmapProvenance;
  actor: RoadmapActor;
  position: number;
  queue?: RoadmapQueueMeta;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  archivedAt: string | null;
};

export type RoadmapRankedItem = RoadmapCard & {
  rank: number;
  columnName: string;
  columnRole: RoadmapColumnRole;
};

export type RoadmapRankedRead = {
  version: 1;
  board: RoadmapBoardSummary;
  items: RoadmapRankedItem[];
  totalCount: number;
  canEdit: boolean;
};

export type RoadmapQueueDiff = {
  itemId: string;
  title: string;
  before: { rank: number | null; columnId: string; position: number; tier: RoadmapQueueTier | null; approval: RoadmapQueueApproval | null };
  after: { rank: number | null; columnId: string; position: number; tier: RoadmapQueueTier | null; approval: RoadmapQueueApproval | null };
};

export type RoadmapColumnSummary = {
  id: string;
  name: string;
  role: RoadmapColumnRole;
  wipLimit: number | null;
  position: number;
};

export type RoadmapColumnView = RoadmapColumnSummary & {
  totalCount: number;
  shownCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  items: RoadmapCard[];
};

export type RoadmapGroupView = {
  id: string;
  name: string;
  role: RoadmapColumnRole | null;
  wipLimit: number | null;
  isColumn: boolean;
  totalCount: number;
  shownCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  items: RoadmapCard[];
};

export type RoadmapBoardSummary = {
  id: string;
  repo: string | null;
  name: string;
  agentInboxColumnId: string;
  statusSync: boolean;
};

export type RoadmapProjectOption = {
  path: string;
  name: string;
};

export type RoadmapBoardRead = {
  version: 1;
  board: RoadmapBoardSummary;
  columns: RoadmapColumnView[];
  groups?: RoadmapGroupView[];
  projects: RoadmapProjectOption[];
  latestSeq: number;
  canEdit: boolean;
  totalCount: number;
  shownCount: number;
};

export type RoadmapColumnPageRead = {
  version: 1;
  boardId: string;
  columnId: string;
  items: RoadmapCard[];
  totalCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  reset?: boolean;
};

export type RoadmapDepView = {
  itemId: string;
  title: string;
  columnId: string;
  kind: RoadmapDepKind;
  direction: "outbound" | "inbound";
};

export type RoadmapCommentView = {
  id: number;
  body: string;
  blocks: RoadmapMarkdownBlock[];
  actor: RoadmapActor;
  contentProvenance: RoadmapProvenance;
  createdAt: string;
};

export type RoadmapEventDetailValue = string | number | boolean | null;

export type RoadmapEventView = {
  seq: number;
  boardId: string;
  itemId: string | null;
  repo: string | null;
  kind: RoadmapEventKind;
  actor: RoadmapActor;
  detail: Record<string, string>;
  createdAt: string;
};

type RoadmapItemDetail = RoadmapCard & {
  body: string;
  bodyBlocks: RoadmapMarkdownBlock[];
  links: RoadmapLink[];
  allLabels: RoadmapLabel[];
  allLinkedTasks: RoadmapLinkedTask[];
  fields: Record<string, string>;
  retiredFieldValues?: Record<string, string>;
  sourceRef: string | null;
  archiveReason: string | null;
  archivedBy: string | null;
};

export type RoadmapItemDetailRead = {
  version: 1;
  item: RoadmapItemDetail;
  columns: RoadmapColumnSummary[];
  subItems: RoadmapCard[];
  deps: RoadmapDepView[];
  comments: RoadmapCommentView[];
  activity: RoadmapEventView[];
  projects: RoadmapProjectOption[];
  canEdit: boolean;
  canPromote: boolean;
};

export type RoadmapEventsRead = {
  version: 1;
  boardId: string;
  events: RoadmapEventView[];
  latestSeq: number;
};

export const ROADMAP_SCHEMA_FIELD_KINDS = ["text", "number", "enum", "date", "person"] as const;
export type RoadmapSchemaFieldKind = (typeof ROADMAP_SCHEMA_FIELD_KINDS)[number];

export type RoadmapSchemaField = {
  name: string;
  kind: RoadmapSchemaFieldKind;
  required: boolean;
  values?: string[];
};

export type RoadmapSchemaDef = {
  id: string;
  title: string;
  fields: RoadmapSchemaField[];
};

export type RoadmapSchemaRead = {
  version: 1;
  board: RoadmapBoardSummary;
  columns: RoadmapColumnSummary[];
  allowedRepos: RoadmapProjectOption[];
  schemas: RoadmapSchemaDef[];
  labelConvention: string;
  limits: {
    title: number;
    body: number;
    comment: number;
    maxLabelsPerItem: number;
    maxDepsPerItem: number;
    maxLinksPerItem: number;
    maxBulkItems: number;
  };
};

export type RoadmapPromoteAcceptance = {
  id: string;
  statement: string;
  how: string | null;
  evidence: string[];
};

export type RoadmapPromotePreviewRead = {
  version: 1;
  itemId: string;
  itemVersion: number;
  boardId: string;
  proposalDigest: string;
  repo: string | null;
  title: string;
  goal: string;
  outOfScope: string | null;
  touches: string[];
  acceptance: RoadmapPromoteAcceptance[];
  contentProvenance: RoadmapProvenance;
  createdVia: RoadmapCreatedVia;
  quarantined: boolean;
  planning: "auto" | "required" | "skip";
  deliverable: "branch" | "report";
  checks: "full" | "quick" | "off" | null;
  existingTaskIds: string[];
  requiresAdditionalAck: boolean;
  allowAdditionalTask: boolean;
  projects: RoadmapProjectOption[];
};

export type RoadmapPromotedRead = {
  version: 1;
  ok: boolean;
  error: string | null;
  message: string | null;
  itemId: string;
  taskId: string | null;
  taskHref: string | null;
  replayed: boolean;
};

export type RoadmapMutatedRead = {
  version: 1;
  ok: boolean;
  error: string | null;
  message: string | null;
  itemId: string | null;
  itemVersion: number | null;
  seq: number | null;
  affected: number;
  replayed: boolean;
};

const ROADMAP_PROVENANCE_RANK: Readonly<Record<RoadmapProvenance, number>> = Object.freeze({
  person: 0,
  lead: 1,
  agent: 2,
  external: 3,
});

/** Monotonic taint: non-person edits raise provenance; human edits never lower it. */
export function raiseProvenance(existing: RoadmapProvenance, incoming: RoadmapProvenance): RoadmapProvenance {
  return ROADMAP_PROVENANCE_RANK[incoming] > ROADMAP_PROVENANCE_RANK[existing] ? incoming : existing;
}

export const ROADMAP_DISPLAY_PROPERTIES = [
  "id", "status", "actor", "priority", "due", "labels", "links", "source", "created", "updated", "linked_task",
] as const;
export type RoadmapDisplayProperty = (typeof ROADMAP_DISPLAY_PROPERTIES)[number];

export const ROADMAP_GROUPING_VALUES = ["column", "priority", "project", "label", "actor"] as const;
export type RoadmapGrouping = (typeof ROADMAP_GROUPING_VALUES)[number];

export const ROADMAP_SUBGROUPING_VALUES = ["none", "column", "priority", "project", "actor"] as const;
export type RoadmapSubGrouping = (typeof ROADMAP_SUBGROUPING_VALUES)[number];

export const ROADMAP_ORDERING_VALUES = ["manual", "priority", "updated", "created", "due"] as const;
export type RoadmapOrdering = (typeof ROADMAP_ORDERING_VALUES)[number];

export type RoadmapDisplayOptions = {
  layout: "board" | "list";
  grouping: RoadmapGrouping;
  groupLabelKey: string;
  subGrouping: RoadmapSubGrouping;
  ordering: RoadmapOrdering;
  orderCompletedByRecency: boolean;
  showCompleted: "all" | "hide";
  showSubItems: boolean;
  showEmptyGroups: boolean;
  properties: RoadmapDisplayProperty[];
};

export const ROADMAP_DEFAULT_DISPLAY_OPTIONS: RoadmapDisplayOptions = Object.freeze({
  layout: "board",
  grouping: "column",
  groupLabelKey: "area",
  subGrouping: "none",
  ordering: "manual",
  orderCompletedByRecency: false,
  showCompleted: "all",
  showSubItems: true,
  showEmptyGroups: true,
  properties: ["id", "status", "actor", "priority", "due", "labels", "created", "linked_task"] as RoadmapDisplayProperty[],
});

export type RoadmapFilterSpec = {
  q?: string;
  columns?: string[];
  priorities?: RoadmapPriority[];
  labels?: string[];
  provenances?: RoadmapProvenance[];
  actor?: string;
  createdVia?: RoadmapCreatedVia[];
  blocked?: "only" | "unblocked";
  hasSubItems?: boolean;
  due?: "overdue" | "week" | "has" | "none";
  repo?: string;
  hasLinks?: "any" | "needs-you" | "none";
  schemas?: string[];
  includeArchived?: boolean;
};

export type RoadmapSavedViewSpec = {
  display: RoadmapDisplayOptions;
  filter: RoadmapFilterSpec;
};

export type RoadmapSavedViewRead = {
  id: string;
  boardId: string;
  name: string;
  owner: string | null;
  shared: boolean;
  isDefault: boolean;
  spec: RoadmapSavedViewSpec;
  updatedAt: string;
};

export type RoadmapBoardOption = {
  id: string;
  repo: string | null;
  name: string;
  itemCount: number;
};

export type RoadmapIngestNotice = {
  cappedCount: number;
  failedCount: number;
  latestNote: string | null;
};

export type RoadmapViewsRead = {
  version: 1;
  boardId: string;
  views: RoadmapSavedViewRead[];
  defaultDisplay: RoadmapDisplayOptions | null;
  boards: RoadmapBoardOption[];
  schemas: RoadmapSchemaDef[];
  ingestNotice: RoadmapIngestNotice | null;
};

export type RoadmapFilterPreviewRead = {
  version: 1;
  prompt: string;
  explanation: string;
  filter: RoadmapFilterSpec;
  matchCount: number;
  unrecognized: string[];
};

export type RoadmapImportPreviewItem = {
  index: number;
  title: string;
  body: string;
  columnId: string;
  columnName: string;
  priority: RoadmapPriority;
  labels: RoadmapLabel[];
  schemaId: string;
  valid: boolean;
  problem: string | null;
};

export type RoadmapImportPreviewRead = {
  version: 1;
  boardId: string;
  repo: string | null;
  applied: boolean;
  items: RoadmapImportPreviewItem[];
  validCount: number;
  invalidCount: number;
  createdIds: string[];
  warnings: string[];
};

export type RoadmapSplitBoardRead = {
  version: 1;
  ok: boolean;
  error: string | null;
  message: string | null;
  boardId: string | null;
  repo: string | null;
  name: string | null;
  movedItems: number;
  alreadyExisted: boolean;
};
