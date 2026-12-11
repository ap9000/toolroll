/**
 * Paired-device Roadmap RPCs (`roadmap.v1`, Slice 3 of Roadmap plan-v4):
 * serves the exact same Engine API shapes as `/engine/roadmap*` (`src/contracts/engine-api.ts`)
 * under `PairedDevicePrincipal` (`requestFromThisComputer === false`), never over loopback HTTP.
 *
 * Reads (Gate 1 — viewers and approvers, repo-filtered before counting/grouping/pagination):
 *   - `roadmap.board`    → `RoadmapBoardRead` (with 0.9.162 server-side grouping & sorting)
 *   - `roadmap.column`   → `RoadmapColumnPageRead` (column or `_group` cursor pagination)
 *   - `roadmap.item`     → `RoadmapItemDetailRead`
 *   - `roadmap.events`   → `RoadmapEventsRead`
 *   - `roadmap.schema`   → `RoadmapSchemaRead`
 *   - `roadmap.views`    → `RoadmapViewsRead`
 *
 * Writes (approvers only — `deviceActors`, `ActLimits`, `deviceReceipts` idempotency, secret scan):
 *   - `roadmap.item.create`     → `RoadmapMutatedRead`
 *   - `roadmap.item.update`     → `RoadmapMutatedRead`
 *   - `roadmap.move`            → `RoadmapMutatedRead`
 *   - `roadmap.archive`         → `RoadmapMutatedRead` (keeps `fromSwipe` security-finding guard)
 *   - `roadmap.label`           → `RoadmapMutatedRead`
 *   - `roadmap.dep`             → `RoadmapMutatedRead`
 *   - `roadmap.comment`         → `RoadmapMutatedRead`
 *   - `roadmap.promote.preview` → `RoadmapPromotePreviewRead`
 *   - `roadmap.promote`         → `RoadmapPromotedRead` (creates unapproved task; Gate 2 approves it)
 */

import {
  checkEngineResponse,
  ENGINE_API_VERSION,
} from "../contracts/engine-api.js";
import { parseRoadmapLabel } from "../contracts/roadmap.js";
import {
  ActLimits,
  deviceActors,
  deviceReceipts,
  idempotencyKeyOf as keyOf,
  idOf,
  onlyKeys,
  refuse,
  sha256,
  stringOf,
} from "../engine-service.js";
import { scanForSecrets } from "../evidence.js";
import type { VerifiedApprover } from "../principal.js";
import {
  addRoadmapComment,
  createRoadmapItem,
  moveRoadmapItem,
  mutateRoadmapDep,
  mutateRoadmapLabels,
  previewRoadmapPromote,
  promoteRoadmapItem,
  updateRoadmapItem,
  type RoadmapWriteContext,
  type RoadmapWriteResult,
} from "../roadmap.js";
import {
  readRoadmapBoard,
  readRoadmapColumnPage,
  readRoadmapEvents,
  readRoadmapItemDetail,
  readRoadmapSchema,
  readRoadmapViews,
  repoVisibleTo,
  type ReadRoadmapBoardOptions,
  type RoadmapViewerAccess,
} from "../roadmap-reads.js";
import {
  ROADMAP_CREATED_VIA,
  ROADMAP_GLOBAL_BOARD_ID,
  ROADMAP_GROUPING_VALUES,
  ROADMAP_ORDERING_VALUES,
  ROADMAP_PROVENANCE,
  type RoadmapCreatedVia,
  type RoadmapGrouping,
  type RoadmapLabel,
  type RoadmapMutatedRead,
  type RoadmapOrdering,
  type RoadmapPriority,
  type RoadmapPromotedRead,
  type RoadmapProvenance,
} from "../roadmap-types.js";
import type { ServerRuntime } from "../server/runtime.js";
import type { Store } from "../store.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { DURABLE_RECEIPTS_PER_DEVICE } from "./store.js";

export interface CompanionRoadmapHandlers {
  call: (principal: PairedDevicePrincipal, method: string, params: Record<string, unknown>) => Promise<unknown>;
}

type CompanionRoadmapRuntime = Pick<
  ServerRuntime,
  "store" | "clock" | "visible" | "managedRepos" | "admissionList"
>;

export interface CompanionRoadmapDeps {
  runtime: CompanionRoadmapRuntime;
  nowMs?: () => number;
  /** Called after a mutation commits so live UI & `workspace.events` subscribers refresh immediately. */
  onMutated?: (boardId?: string, seq?: number | null) => void;
}

/** Per-device and per-account write limits matching companion chat/work bursts, generous for board drag/triage. */
const ROADMAP_LIMITS = {
  device: { perMinute: 30, perHour: 300 },
  account: { perMinute: 60, perHour: 600 },
} as const;

const ROADMAP_NOT_APPROVER = "Only approvers can edit the Roadmap. Ask an approver to change your role.";

function noSecrets(...texts: Array<string | null | undefined>): void {
  if (texts.some(text => typeof text === "string" && text.length > 0 && scanForSecrets(text).length > 0)) {
    refuse("secret_in_message", "That looks like it contains a password or key, so it wasn't sent or saved. Remove it and send again.");
  }
}

function parseLinksParam(raw: unknown, allowNull: boolean): Array<{ label: string; url: string }> | undefined {
  if (raw === undefined || (allowNull && raw === null)) return undefined;
  if (!Array.isArray(raw)) refuse("invalid_params", "links must be a list");
  return raw.map(entry => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) refuse("invalid_params", "link must be an object");
    const rec = entry as Record<string, unknown>;
    const label = typeof rec["label"] === "string" ? rec["label"].trim() : "";
    const url = typeof rec["url"] === "string" ? rec["url"].trim() : "";
    if (!label || !url) refuse("invalid_params", "link requires label and url");
    return { label, url };
  });
}

function parseFieldsParam(raw: unknown, allowNull: boolean): Record<string, string | number | boolean | null> | undefined {
  if (raw === undefined || (allowNull && raw === null)) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    refuse("invalid_params", "fields must be an object");
  }
  const fields: Record<string, string | number | boolean | null> = {};
  for (const [fk, fv] of Object.entries(raw as Record<string, unknown>)) {
    if (fv !== null && typeof fv !== "string" && typeof fv !== "number" && typeof fv !== "boolean") {
      refuse("invalid_params", `field ${fk} must be a string, number, boolean, or null`);
    }
    fields[fk] = fv;
  }
  return fields;
}

function fieldSecretTexts(fields: Record<string, string | number | boolean | null> | undefined): string[] {
  if (fields === undefined) return [];
  const texts: string[] = [];
  for (const [fk, fv] of Object.entries(fields)) {
    texts.push(fk);
    if (typeof fv === "string") texts.push(fv);
  }
  return texts;
}

function optionalStringArray(raw: unknown, key: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) refuse("invalid_params", `${key} must be a list of strings`);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") refuse("invalid_params", `${key} must be a list of strings`);
    const trimmed = item.trim();
    if (trimmed !== "" && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function parseLabelsParam(raw: unknown, key: string): RoadmapLabel[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) refuse("invalid_params", `${key} must be a list of labels`);
  const out: RoadmapLabel[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const parsed = parseRoadmapLabel(entry);
      if (!parsed.ok) refuse("invalid_params", parsed.message);
      out.push(parsed.label);
    } else if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      const k = typeof rec["k"] === "string" ? rec["k"] : "";
      const v = typeof rec["v"] === "string" ? rec["v"] : "";
      const parsed = parseRoadmapLabel(k ? `${k}=${v}` : v);
      if (!parsed.ok) refuse("invalid_params", parsed.message);
      out.push(parsed.label);
    } else {
      refuse("invalid_params", `${key} entries must be strings or {k, v} objects`);
    }
  }
  return out;
}

function parseBoardFilterOptions(params: Record<string, unknown>): ReadRoadmapBoardOptions {
  const boardId = stringOf(params, "boardId", false)?.trim() || ROADMAP_GLOBAL_BOARD_ID;
  const repo = stringOf(params, "repo", false)?.trim() || null;
  const query = stringOf(params, "q", false)?.trim() || null;
  const includeArchived = params["includeArchived"] === true;

  const columns = optionalStringArray(params["columns"], "columns");
  let priorities: RoadmapPriority[] | undefined;
  if (params["priorities"] !== undefined && params["priorities"] !== null) {
    if (!Array.isArray(params["priorities"])) refuse("invalid_params", "priorities must be a list of integers 0..3");
    priorities = [];
    for (const raw of params["priorities"]) {
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 3) {
        refuse("invalid_params", "priorities must contain integers 0..3");
      }
      if (!priorities.includes(raw as RoadmapPriority)) priorities.push(raw as RoadmapPriority);
    }
  }

  const where = parseLabelsParam(params["where"] ?? params["labels"], "where");

  const provSet = new Set<string>(ROADMAP_PROVENANCE);
  const rawProv = optionalStringArray(params["provenance"], "provenance");
  const provenances = rawProv?.filter(v => provSet.has(v)) as RoadmapProvenance[] | undefined;

  const viaSet = new Set<string>(ROADMAP_CREATED_VIA);
  const rawVia = optionalStringArray(params["createdVia"], "createdVia");
  const createdVia = rawVia?.filter(v => viaSet.has(v)) as RoadmapCreatedVia[] | undefined;

  const schemas = optionalStringArray(params["schema"], "schema");
  const actor = stringOf(params, "actor", false)?.trim() || null;

  const blockedRaw = stringOf(params, "blocked", false)?.trim();
  const blocked = blockedRaw === "only" || blockedRaw === "unblocked" ? blockedRaw : undefined;
  const hasSubItems = params["hasSubItems"] === true ? true : undefined;

  const dueRaw = stringOf(params, "due", false)?.trim();
  const due = dueRaw === "overdue" || dueRaw === "week" || dueRaw === "has" || dueRaw === "none" ? dueRaw : undefined;

  const linksRaw = stringOf(params, "hasLinks", false)?.trim();
  const hasLinks = linksRaw === "any" || linksRaw === "needs-you" || linksRaw === "none" ? linksRaw : undefined;

  const groupByRaw = stringOf(params, "groupBy", false)?.trim();
  const groupBy = groupByRaw && (ROADMAP_GROUPING_VALUES as readonly string[]).includes(groupByRaw)
    ? (groupByRaw as RoadmapGrouping)
    : undefined;
  const groupLabelKey = stringOf(params, "groupLabelKey", false)?.trim() || undefined;

  const sortRaw = (stringOf(params, "sort", false) ?? stringOf(params, "ordering", false))?.trim();
  const ordering = sortRaw && (ROADMAP_ORDERING_VALUES as readonly string[]).includes(sortRaw)
    ? (sortRaw as RoadmapOrdering)
    : undefined;

  const orderCompletedByRecency = params["orderCompletedByRecency"] === true ? true : undefined;
  const showCompletedRaw = stringOf(params, "showCompleted", false)?.trim();
  const showCompleted = showCompletedRaw === "hide" || showCompletedRaw === "all" ? showCompletedRaw : undefined;
  const showSubItems = typeof params["showSubItems"] === "boolean" ? params["showSubItems"] : undefined;
  const showEmptyGroups = typeof params["showEmptyGroups"] === "boolean" ? params["showEmptyGroups"] : undefined;

  const perColRaw = params["perColumnLimit"];
  let perColumnLimit: number | undefined;
  if (perColRaw !== undefined && perColRaw !== null) {
    if (typeof perColRaw !== "number" || !Number.isInteger(perColRaw) || perColRaw < 1 || perColRaw > 50) {
      refuse("invalid_params", "perColumnLimit must be an integer from 1 to 50");
    }
    perColumnLimit = perColRaw;
  }

  return {
    boardId,
    repo,
    query,
    includeArchived,
    ...(columns && columns.length > 0 ? { columns } : {}),
    ...(priorities && priorities.length > 0 ? { priorities } : {}),
    ...(where && where.length > 0 ? { where } : {}),
    ...(provenances && provenances.length > 0 ? { provenances } : {}),
    ...(createdVia && createdVia.length > 0 ? { createdVia } : {}),
    ...(schemas && schemas.length > 0 ? { schemas } : {}),
    ...(actor !== null ? { actor } : {}),
    ...(blocked !== undefined ? { blocked } : {}),
    ...(hasSubItems !== undefined ? { hasSubItems } : {}),
    ...(due !== undefined ? { due } : {}),
    ...(hasLinks !== undefined ? { hasLinks } : {}),
    ...(groupBy !== undefined ? { groupBy } : {}),
    ...(groupLabelKey !== undefined ? { groupLabelKey } : {}),
    ...(ordering !== undefined ? { ordering } : {}),
    ...(orderCompletedByRecency !== undefined ? { orderCompletedByRecency } : {}),
    ...(showCompleted !== undefined ? { showCompleted } : {}),
    ...(showSubItems !== undefined ? { showSubItems } : {}),
    ...(showEmptyGroups !== undefined ? { showEmptyGroups } : {}),
    ...(perColumnLimit !== undefined ? { perColumnLimit } : {}),
  };
}

function mutatedPayload(result: Extract<RoadmapWriteResult, { ok: true }>): RoadmapMutatedRead {
  return checkEngineResponse("roadmapMutated", {
    version: result.version,
    ok: true,
    error: result.error,
    message: result.message,
    itemId: result.itemId,
    itemVersion: result.itemVersion,
    seq: result.seq,
    affected: result.affected,
    replayed: result.replayed,
  });
}

function refuseWriteResult(result: Extract<RoadmapWriteResult, { ok: false }>): never {
  if (result.error === "secret-detected") {
    refuse("secret_in_message", result.message);
  }
  const code = result.status === 404 ? "not_found" : result.status === 409 ? "stale_task" : result.status === 429 ? "rate_limited" : "refused";
  refuse(code, result.message);
}

const BOARD_KEYS = [
  "boardId", "repo", "q", "columns", "priorities", "where", "labels", "provenance", "createdVia",
  "actor", "schema", "blocked", "hasSubItems", "due", "hasLinks", "includeArchived",
  "groupBy", "groupLabelKey", "sort", "ordering", "orderCompletedByRecency",
  "showCompleted", "showSubItems", "showEmptyGroups", "perColumnLimit",
] as const;

export function createCompanionRoadmap(deps: CompanionRoadmapDeps): CompanionRoadmapHandlers {
  const { runtime } = deps;
  const store: Store = runtime.store;
  const nowMs = deps.nowMs ?? (() => runtime.clock().getTime());
  const gate = deviceActors(runtime, { sameWorkspace: true });
  const { admit, canSee } = gate;
  const asAccount = gate.as;
  const writeLimits = new ActLimits(ROADMAP_LIMITS);

  const take = (principal: PairedDevicePrincipal): void => {
    const taken = writeLimits.take(principal.deviceId, principal.accountName, nowMs());
    if (taken === "minute") refuse("rate_limited", "You're going quickly. Wait a moment, then try again.");
    if (taken === "hour") refuse("rate_limited", "You've done a lot this hour. Try again later, or use Toolroll on your Mac.");
  };

  let lastMutated: { boardId?: string; seq?: number | null } = {};
  const receipts = deviceReceipts(store, runtime.clock, admit, {
    conflict: "This was already sent with different details. Refresh the Roadmap and try again.",
    unknown: "An earlier try didn't finish cleanly. Refresh the Roadmap, then try again.",
    full: `This iPhone has reached the ${DURABLE_RECEIPTS_PER_DEVICE.toLocaleString("en-US")} saved-action limit. Remove it in Settings → Phone on your Mac and pair it again.`,
  }, () => deps.onMutated?.(lastMutated.boardId, lastMutated.seq));

  const approverOf = (principal: PairedDevicePrincipal): VerifiedApprover => gate.approver(principal, ROADMAP_NOT_APPROVER);
  const sameApprover = (principal: PairedDevicePrincipal, who: VerifiedApprover): void => {
    if (approverOf(principal).name !== who.name) refuse("standing_revoked", "This iPhone is no longer paired.");
  };

  function visibleReposOf(principal: PairedDevicePrincipal): { repos: string[] | null; includeUnscoped: boolean } {
    const account = store.accountOf(principal.accountName);
    if (account === null || account.revokedAt !== null) return { repos: [], includeUnscoped: false };
    const includeUnscoped = account.projects === null && asAccount(principal, () => runtime.visible(null));
    const admitted = asAccount(principal, () => runtime.admissionList());
    if (admitted === null) {
      if (account.projects === null) return { repos: null, includeUnscoped };
      return { repos: [...new Set(account.projects)].filter(repo => canSee(principal, repo)), includeUnscoped: false };
    }
    return { repos: [...new Set(admitted)].filter(repo => canSee(principal, repo)), includeUnscoped };
  }

  function viewerAccessOf(principal: PairedDevicePrincipal): RoadmapViewerAccess {
    const account = store.accountOf(principal.accountName);
    if (account === null || account.revokedAt !== null) refuse("standing_revoked", "This iPhone is no longer paired.");
    const { repos, includeUnscoped } = visibleReposOf(principal);
    const canEdit = account.role === "approver";
    return {
      person: principal.accountName,
      repos,
      includeUnscoped,
      canEdit,
      canPromote: canEdit && !store.isDemo(),
    };
  }

  function writerOf(principal: PairedDevicePrincipal, who: VerifiedApprover): { access: RoadmapViewerAccess; writeCtx: RoadmapWriteContext } {
    const { repos, includeUnscoped } = visibleReposOf(principal);
    const access: RoadmapViewerAccess = {
      person: who.name,
      repos,
      includeUnscoped,
      canEdit: true,
      canPromote: !store.isDemo(),
    };
    const writeCtx: RoadmapWriteContext = {
      actor: { person: who.name, agent: null },
      createdVia: "companion",
      provenance: "person",
      repos,
      includeUnscoped,
      role: "approver",
      now: runtime.clock(),
    };
    return { access, writeCtx };
  }

  const methods: Record<string, (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown> = {
    // ---- Gate 1 Reads (viewer + approver) ---------------------------------------------------------------------------

    "roadmap.board": (principal, params) => {
      onlyKeys(params, [...BOARD_KEYS]);
      admit(principal);
      const access = viewerAccessOf(principal);
      const opts = parseBoardFilterOptions(params);
      const board = readRoadmapBoard(store, access, runtime.clock(), opts);
      admit(principal);
      if (board === null) refuse("not_found", "Roadmap board not found.");
      return checkEngineResponse("roadmapBoard", board);
    },

    "roadmap.column": (principal, params) => {
      onlyKeys(params, [...BOARD_KEYS, "columnId", "groupKey", "cursor", "limit"]);
      const columnId = stringOf(params, "columnId", true)!.trim();
      const groupKey = stringOf(params, "groupKey", false)?.trim() || undefined;
      const cursor = stringOf(params, "cursor", false);
      let limit: number | undefined;
      if (params["limit"] !== undefined && params["limit"] !== null) {
        limit = idOf(params, "limit", "limit must be a positive integer");
        if (limit > 50) limit = 50;
      }
      admit(principal);
      const access = viewerAccessOf(principal);
      const opts = parseBoardFilterOptions(params);
      const page = readRoadmapColumnPage(store, access, runtime.clock(), {
        ...opts,
        columnId,
        ...(groupKey !== undefined ? { groupKey } : {}),
        ...(cursor !== null ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      admit(principal);
      if (page === null) refuse("not_found", "Roadmap column not found.");
      return checkEngineResponse("roadmapColumnPage", page);
    },

    "roadmap.item": (principal, params) => {
      onlyKeys(params, ["itemId"]);
      const itemId = stringOf(params, "itemId", true)!.trim();
      admit(principal);
      const access = viewerAccessOf(principal);
      const detail = readRoadmapItemDetail(store, access, runtime.clock(), itemId);
      admit(principal);
      if (detail === null) refuse("not_found", "No such roadmap item.");
      return checkEngineResponse("roadmapItemDetail", detail);
    },

    "roadmap.events": (principal, params) => {
      onlyKeys(params, ["boardId", "sinceSeq", "since", "columnId", "limit"]);
      const boardId = stringOf(params, "boardId", false)?.trim() || ROADMAP_GLOBAL_BOARD_ID;
      const columnId = stringOf(params, "columnId", false)?.trim() || null;
      let since = 0;
      const rawSince = params["sinceSeq"] ?? params["since"];
      if (rawSince !== undefined && rawSince !== null) {
        if (typeof rawSince !== "number" || !Number.isInteger(rawSince) || rawSince < 0) {
          refuse("invalid_params", "sinceSeq must be a non-negative integer");
        }
        since = rawSince;
      }
      const limit = params["limit"] === undefined || params["limit"] === null
        ? undefined
        : Math.min(idOf(params, "limit", "limit must be a positive integer"), 200);
      admit(principal);
      const access = viewerAccessOf(principal);
      const events = readRoadmapEvents(store, access, {
        boardId,
        since,
        ...(columnId !== null ? { columnId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      admit(principal);
      if (events === null) refuse("not_found", "Roadmap board not found.");
      return checkEngineResponse("roadmapEvents", events);
    },

    "roadmap.schema": (principal, params) => {
      onlyKeys(params, ["boardId"]);
      const boardId = stringOf(params, "boardId", false)?.trim() || ROADMAP_GLOBAL_BOARD_ID;
      admit(principal);
      const access = viewerAccessOf(principal);
      const schema = readRoadmapSchema(store, access, { boardId });
      admit(principal);
      if (schema === null) refuse("not_found", "Roadmap board not found.");
      return checkEngineResponse("roadmapSchema", schema);
    },

    "roadmap.views": (principal, params) => {
      onlyKeys(params, ["boardId"]);
      const boardId = stringOf(params, "boardId", false)?.trim() || ROADMAP_GLOBAL_BOARD_ID;
      admit(principal);
      const access = viewerAccessOf(principal);
      const views = readRoadmapViews(store, access, runtime.clock(), { boardId });
      admit(principal);
      if (views === null) refuse("not_found", "Roadmap board not found.");
      return checkEngineResponse("roadmapViews", views);
    },

    // ---- Approver Writes (idempotent, rate-limited) -----------------------------------------------------------------

    "roadmap.item.create": (principal, params) => {
      onlyKeys(params, [
        "boardId", "columnId", "parentItemId", "repo", "schemaId", "title", "body",
        "priority", "assignee", "dueAt", "labels", "links", "fields", "idempotencyKey",
      ]);
      const key = keyOf(params);
      const title = stringOf(params, "title", true)!.trim();
      const body = stringOf(params, "body", false) ?? "";
      const boardId = stringOf(params, "boardId", false)?.trim() || undefined;
      const columnId = stringOf(params, "columnId", false)?.trim() || undefined;
      const parentItemId = stringOf(params, "parentItemId", false)?.trim() || null;
      const repo = stringOf(params, "repo", false)?.trim() || null;
      const schemaId = stringOf(params, "schemaId", false)?.trim() || undefined;
      const assignee = stringOf(params, "assignee", false)?.trim() || null;
      const dueAt = stringOf(params, "dueAt", false)?.trim() || null;
      let priority: RoadmapPriority | undefined;
      if (params["priority"] !== undefined && params["priority"] !== null) {
        if (typeof params["priority"] !== "number" || !Number.isInteger(params["priority"]) || params["priority"] < 0 || params["priority"] > 3) {
          refuse("invalid_params", "priority must be an integer 0..3");
        }
        priority = params["priority"] as RoadmapPriority;
      }
      const labels = parseLabelsParam(params["labels"], "labels");
      const links = parseLinksParam(params["links"], true);
      const fields = parseFieldsParam(params["fields"], true);

      noSecrets(title, body, ...(links ?? []).flatMap(l => [l.label, l.url]), ...fieldSecretTexts(fields));
      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
      if (repo !== null && !canSee(principal, repo)) refuse("not_found", "No such project.");

      const hash = sha256(JSON.stringify({
        v: 1, method: "roadmap.item.create", boardId: boardId ?? null, columnId: columnId ?? null,
        parentItemId, repo, schemaId: schemaId ?? null, title, body, priority: priority ?? null,
        assignee, dueAt, labels: labels ?? null, links: links ?? null, fields: fields ?? null,
      }));
      const replay = receipts.replay(principal, key, "roadmap.item.create", hash);
      if (replay !== null) return replay;
      take(principal);

      return receipts.claim(principal, key, "roadmap.item.create", hash, () => {
        sameApprover(principal, who);
        if (repo !== null && !canSee(principal, repo)) refuse("not_found", "No such project.");
        const { writeCtx } = writerOf(principal, who);
        const created = createRoadmapItem(store, writeCtx, {
          title,
          body,
          ...(boardId !== undefined ? { boardId } : {}),
          ...(columnId !== undefined ? { columnId } : {}),
          ...(parentItemId !== null ? { parentItemId } : {}),
          ...(repo !== null ? { repo } : {}),
          ...(schemaId !== undefined ? { schemaId } : {}),
          ...(priority !== undefined ? { priority } : {}),
          ...(assignee !== null ? { assignee } : {}),
          ...(dueAt !== null ? { dueAt } : {}),
          ...(labels !== undefined ? { labels } : {}),
          ...(links !== undefined ? { links } : {}),
          ...(fields !== undefined ? { fields } : {}),
        });
        if (!created.ok) refuseWriteResult(created);
        lastMutated = { boardId: boardId ?? ROADMAP_GLOBAL_BOARD_ID, seq: created.seq };
        return mutatedPayload(created);
      });
    },

    "roadmap.item.update": (principal, params) => {
      onlyKeys(params, [
        "itemId", "version", "title", "body", "priority", "assignee", "dueAt",
        "repo", "columnId", "archived", "archiveReason", "links", "fields", "idempotencyKey",
      ]);
      const key = keyOf(params);
      const itemId = stringOf(params, "itemId", true)!.trim();
      const rawVersion = params["version"];
      const version = rawVersion === undefined || rawVersion === null ? undefined : idOf(params, "version", "version must be a positive integer");
      const title = params["title"] === undefined ? undefined : stringOf(params, "title", true)!.trim();
      const body = params["body"] === undefined ? undefined : stringOf(params, "body", false) ?? "";
      let priority: RoadmapPriority | undefined;
      if (params["priority"] !== undefined && params["priority"] !== null) {
        if (typeof params["priority"] !== "number" || !Number.isInteger(params["priority"]) || params["priority"] < 0 || params["priority"] > 3) {
          refuse("invalid_params", "priority must be an integer 0..3");
        }
        priority = params["priority"] as RoadmapPriority;
      }
      const assignee = params["assignee"] === undefined ? undefined : (params["assignee"] === null ? null : stringOf(params, "assignee", false)?.trim() || null);
      const dueAt = params["dueAt"] === undefined ? undefined : (params["dueAt"] === null ? null : stringOf(params, "dueAt", false)?.trim() || null);
      const repo = params["repo"] === undefined ? undefined : (params["repo"] === null ? null : stringOf(params, "repo", false)?.trim() || null);
      const columnId = params["columnId"] === undefined ? undefined : stringOf(params, "columnId", true)!.trim();
      const archived = typeof params["archived"] === "boolean" ? params["archived"] : undefined;
      const archiveReason = params["archiveReason"] === undefined ? undefined : (params["archiveReason"] === null ? null : stringOf(params, "archiveReason", false)?.trim() || null);
      const links = parseLinksParam(params["links"], false);
      const fields = parseFieldsParam(params["fields"], false);

      noSecrets(title, body, archiveReason, ...(links ?? []).flatMap(l => [l.label, l.url]), ...fieldSecretTexts(fields));
      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
      if (repo !== undefined && repo !== null && !canSee(principal, repo)) refuse("not_found", "No such project.");

      const hash = sha256(JSON.stringify({
        v: 1, method: "roadmap.item.update", itemId, version: version ?? null,
        title: title ?? null, body: body ?? null, priority: priority ?? null,
        assignee: assignee === undefined ? "__unset__" : assignee,
        dueAt: dueAt === undefined ? "__unset__" : dueAt,
        repo: repo === undefined ? "__unset__" : repo,
        columnId: columnId ?? null, archived: archived ?? null,
        archiveReason: archiveReason === undefined ? "__unset__" : archiveReason,
        links: links === undefined ? "__unset__" : links,
        fields: fields === undefined ? "__unset__" : fields,
      }));
      const replay = receipts.replay(principal, key, "roadmap.item.update", hash);
      if (replay !== null) return replay;
      take(principal);

      return receipts.claim(principal, key, "roadmap.item.update", hash, () => {
        sameApprover(principal, who);
        if (repo !== undefined && repo !== null && !canSee(principal, repo)) refuse("not_found", "No such project.");
        const { writeCtx } = writerOf(principal, who);
        const updated = updateRoadmapItem(store, writeCtx, itemId, {
          ...(version !== undefined ? { version } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(priority !== undefined ? { priority } : {}),
          ...(assignee !== undefined ? { assignee } : {}),
          ...(dueAt !== undefined ? { dueAt } : {}),
          ...(repo !== undefined ? { repo } : {}),
          ...(columnId !== undefined ? { columnId } : {}),
          ...(archived !== undefined ? { archived } : {}),
          ...(archiveReason !== undefined ? { archiveReason } : {}),
          ...(links !== undefined ? { links } : {}),
          ...(fields !== undefined ? { fields } : {}),
        });
        if (!updated.ok) refuseWriteResult(updated);
        lastMutated = { boardId: ROADMAP_GLOBAL_BOARD_ID, seq: updated.seq };
        return mutatedPayload(updated);
      });
    },

    "roadmap.move": (principal, params) => {
      onlyKeys(params, ["itemId", "columnId", "beforeItemId", "afterItemId", "version", "idempotencyKey"]);
      const key = keyOf(params);
      const itemId = stringOf(params, "itemId", true)!.trim();
      const columnId = stringOf(params, "columnId", true)!.trim();
      const beforeItemId = stringOf(params, "beforeItemId", false)?.trim() || null;
      const afterItemId = stringOf(params, "afterItemId", false)?.trim() || null;
      const rawVersion = params["version"];
      const version = rawVersion === undefined || rawVersion === null ? undefined : idOf(params, "version", "version must be a positive integer");

      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");

      const hash = sha256(JSON.stringify({
        v: 1, method: "roadmap.move", itemId, columnId, beforeItemId, afterItemId, version: version ?? null,
      }));
      const replay = receipts.replay(principal, key, "roadmap.move", hash);
      if (replay !== null) return replay;
      take(principal);

      return receipts.claim(principal, key, "roadmap.move", hash, () => {
        sameApprover(principal, who);
        const { writeCtx } = writerOf(principal, who);
        const moved = moveRoadmapItem(store, writeCtx, itemId, {
          columnId,
          ...(beforeItemId !== null ? { beforeItemId } : {}),
          ...(afterItemId !== null ? { afterItemId } : {}),
          ...(version !== undefined ? { version } : {}),
        });
        if (!moved.ok) refuseWriteResult(moved);
        lastMutated = { boardId: ROADMAP_GLOBAL_BOARD_ID, seq: moved.seq };
        return mutatedPayload(moved);
      });
    },

    "roadmap.archive": (principal, params) => {
      onlyKeys(params, ["itemId", "version", "fromSwipe", "reason", "idempotencyKey"]);
      const key = keyOf(params);
      const itemId = stringOf(params, "itemId", true)!.trim();
      const rawVersion = params["version"];
      const version = rawVersion === undefined || rawVersion === null ? undefined : idOf(params, "version", "version must be a positive integer");
      const fromSwipe = params["fromSwipe"] === true;
      const reason = stringOf(params, "reason", false)?.trim() || null;
      noSecrets(reason);

      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");

      const hash = sha256(JSON.stringify({
        v: 1, method: "roadmap.archive", itemId, version: version ?? null, fromSwipe, reason,
      }));
      const replay = receipts.replay(principal, key, "roadmap.archive", hash);
      if (replay !== null) return replay;
      take(principal);

      return receipts.claim(principal, key, "roadmap.archive", hash, () => {
        sameApprover(principal, who);
        const { writeCtx } = writerOf(principal, who);
        if (fromSwipe) {
          const idMatch = /^rm-([1-9][0-9]*)$/i.exec(itemId);
          const row = idMatch
            ? store.handle.prepare("SELECT schema_id, repo FROM roadmap_item WHERE id = ?").get(Number(idMatch[1])) as { schema_id?: string; repo?: string | null } | undefined
            : undefined;
          if (row?.schema_id === "security-finding@1" && repoVisibleTo({ repos: writeCtx.repos, includeUnscoped: writeCtx.includeUnscoped }, row.repo ?? null)) {
            refuse("security_finding", "Security findings can't be closed by swipe. Open the item to review it.");
          }
        }
        const updated = updateRoadmapItem(store, writeCtx, itemId, {
          archived: true,
          ...(reason !== null ? { archiveReason: reason } : {}),
          ...(version !== undefined ? { version } : {}),
        });
        if (!updated.ok) refuseWriteResult(updated);
        lastMutated = { boardId: ROADMAP_GLOBAL_BOARD_ID, seq: updated.seq };
        return mutatedPayload(updated);
      });
    },

    "roadmap.label": (principal, params) => {
      onlyKeys(params, ["itemId", "add", "remove", "idempotencyKey"]);
      const key = keyOf(params);
      const itemId = stringOf(params, "itemId", true)!.trim();
      const add = parseLabelsParam(params["add"], "add") ?? [];
      const remove = parseLabelsParam(params["remove"], "remove") ?? [];
      if (add.length === 0 && remove.length === 0) refuse("invalid_params", "add or remove labels required");

      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");

      const hash = sha256(JSON.stringify({ v: 1, method: "roadmap.label", itemId, add, remove }));
      const replay = receipts.replay(principal, key, "roadmap.label", hash);
      if (replay !== null) return replay;
      take(principal);

      return receipts.claim(principal, key, "roadmap.label", hash, () => {
        sameApprover(principal, who);
        const { writeCtx } = writerOf(principal, who);
        const res = mutateRoadmapLabels(store, writeCtx, itemId, { add, remove });
        if (!res.ok) refuseWriteResult(res);
        lastMutated = { boardId: ROADMAP_GLOBAL_BOARD_ID, seq: res.seq };
        return mutatedPayload(res);
      });
    },

    "roadmap.dep": (principal, params) => {
      onlyKeys(params, ["itemId", "targetItemId", "kind", "action", "op", "idempotencyKey"]);
      const key = keyOf(params);
      const itemId = stringOf(params, "itemId", true)!.trim();
      const targetItemId = stringOf(params, "targetItemId", true)!.trim();
      const kindRaw = stringOf(params, "kind", true)!.trim();
      if (kindRaw !== "blocks" && kindRaw !== "relates") refuse("invalid_params", "kind must be blocks or relates");
      const actionRaw = (stringOf(params, "action", false) ?? stringOf(params, "op", false) ?? "").trim();
      if (actionRaw !== "add" && actionRaw !== "remove") refuse("invalid_params", "action must be add or remove");

      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");

      const hash = sha256(JSON.stringify({ v: 1, method: "roadmap.dep", itemId, targetItemId, kind: kindRaw, action: actionRaw }));
      const replay = receipts.replay(principal, key, "roadmap.dep", hash);
      if (replay !== null) return replay;
      take(principal);

      return receipts.claim(principal, key, "roadmap.dep", hash, () => {
        sameApprover(principal, who);
        const { writeCtx } = writerOf(principal, who);
        const res = mutateRoadmapDep(store, writeCtx, itemId, { targetItemId, kind: kindRaw, action: actionRaw });
        if (!res.ok) refuseWriteResult(res);
        lastMutated = { boardId: ROADMAP_GLOBAL_BOARD_ID, seq: res.seq };
        return mutatedPayload(res);
      });
    },

    "roadmap.comment": (principal, params) => {
      onlyKeys(params, ["itemId", "body", "idempotencyKey"]);
      const key = keyOf(params);
      const itemId = stringOf(params, "itemId", true)!.trim();
      const body = stringOf(params, "body", true)!.trim();
      noSecrets(body);

      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");

      const hash = sha256(JSON.stringify({ v: 1, method: "roadmap.comment", itemId, body }));
      const replay = receipts.replay(principal, key, "roadmap.comment", hash);
      if (replay !== null) return replay;
      take(principal);

      return receipts.claim(principal, key, "roadmap.comment", hash, () => {
        sameApprover(principal, who);
        const { writeCtx } = writerOf(principal, who);
        const res = addRoadmapComment(store, writeCtx, itemId, { body });
        if (!res.ok) refuseWriteResult(res);
        lastMutated = { boardId: ROADMAP_GLOBAL_BOARD_ID, seq: res.seq };
        return mutatedPayload(res);
      });
    },

    "roadmap.promote.preview": (principal, params) => {
      onlyKeys(params, ["itemId", "repo"]);
      const itemId = stringOf(params, "itemId", true)!.trim();
      const repo = stringOf(params, "repo", false)?.trim() || null;

      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
      if (repo !== null && !canSee(principal, repo)) refuse("not_found", "No such project.");
      const { access } = writerOf(principal, who);
      const preview = previewRoadmapPromote(store, access, itemId, repo !== null ? { repo } : {});
      if (!preview.ok) {
        refuse(preview.status === 404 ? "not_found" : preview.status === 409 ? "stale_task" : "refused", preview.message);
      }
      return checkEngineResponse("roadmapPromotePreview", preview.preview);
    },

    "roadmap.promote": (principal, params) => {
      onlyKeys(params, [
        "itemId", "itemVersion", "proposalDigest", "repo", "title", "goal", "outOfScope", "touches",
        "acceptance", "planning", "deliverable", "checks", "allowAdditionalTask", "idempotencyKey",
      ]);
      const key = keyOf(params);
      const itemId = stringOf(params, "itemId", true)!.trim();
      const itemVersion = idOf(params, "itemVersion", "itemVersion must be a positive integer");
      const proposalDigest = stringOf(params, "proposalDigest", true)!.trim();
      const repo = stringOf(params, "repo", true)!.trim();
      const title = stringOf(params, "title", true)!.trim();
      const goal = stringOf(params, "goal", true)!.trim();
      const outOfScope = stringOf(params, "outOfScope", false)?.trim() || null;
      const touches = optionalStringArray(params["touches"], "touches");

      const rawAcceptance = params["acceptance"];
      if (!Array.isArray(rawAcceptance) || rawAcceptance.length === 0) refuse("invalid_params", "acceptance must be a non-empty list");
      const acceptance = rawAcceptance.map((entry, idx) => {
        if (entry === null || typeof entry !== "object") refuse("invalid_params", "acceptance item must be an object");
        const rec = entry as Record<string, unknown>;
        const id = typeof rec["id"] === "string" && rec["id"].trim() !== "" ? rec["id"].trim() : `c${idx + 1}`;
        const statement = typeof rec["statement"] === "string" && rec["statement"].trim() !== "" ? rec["statement"].trim() : refuse("invalid_params", "acceptance statement is required");
        const how = typeof rec["how"] === "string" && rec["how"].trim() !== "" ? rec["how"].trim() : null;
        const rawEv = rec["evidence"];
        const evidence: string[] = Array.isArray(rawEv)
          ? rawEv.filter((v): v is string => typeof v === "string" && v.trim() !== "")
          : typeof rawEv === "string" && rawEv.trim() !== ""
            ? [rawEv.trim()]
            : ["review"];
        return { id, statement, how, evidence: evidence.length > 0 ? evidence : ["review"] };
      });
      const rawPlanning = params["planning"];
      const planning: "auto" | "required" | "skip" = rawPlanning === "required" || rawPlanning === "skip" || rawPlanning === "auto" ? rawPlanning : "auto";
      const rawDeliverable = params["deliverable"];
      const deliverable: "branch" | "report" = rawDeliverable === "report" ? "report" : "branch";
      const rawChecks = params["checks"];
      const checks: "full" | "quick" | "off" | null = rawChecks === "full" || rawChecks === "quick" || rawChecks === "off" ? rawChecks : null;
      const allowAdditionalTask = params["allowAdditionalTask"] === true;

      noSecrets(title, goal, outOfScope, ...acceptance.map(a => a.statement));
      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
      if (!canSee(principal, repo)) refuse("not_found", "No such project.");

      const hash = sha256(JSON.stringify({
        v: 1, method: "roadmap.promote", itemId, itemVersion, proposalDigest, repo, title, goal,
        outOfScope, touches: touches ?? null, acceptance, planning, deliverable, checks, allowAdditionalTask,
      }));
      const replay = receipts.replay(principal, key, "roadmap.promote", hash);
      if (replay !== null) return replay;
      take(principal);

      return receipts.claim(principal, key, "roadmap.promote", hash, () => {
        sameApprover(principal, who);
        if (!canSee(principal, repo)) refuse("not_found", "No such project.");
        const { writeCtx } = writerOf(principal, who);
        const promoted = promoteRoadmapItem(store, writeCtx, itemId, {
          itemVersion,
          proposalDigest,
          repo,
          title,
          goal,
          ...(outOfScope !== null ? { outOfScope } : {}),
          ...(touches !== undefined ? { touches } : {}),
          acceptance,
          planning,
          deliverable,
          checks,
          allowAdditionalTask,
        });
        if (!promoted.ok) {
          refuse(promoted.status === 404 ? "not_found" : promoted.status === 409 ? "stale_task" : "refused", promoted.message);
        }
        lastMutated = { boardId: ROADMAP_GLOBAL_BOARD_ID, seq: null };
        const payload: RoadmapPromotedRead = {
          version: ENGINE_API_VERSION,
          ok: true,
          error: null,
          message: promoted.message,
          itemId: promoted.itemId,
          taskId: promoted.taskId,
          taskHref: promoted.taskHref,
          replayed: promoted.replayed,
        };
        return checkEngineResponse("roadmapPromoted", payload);
      });
    },
  };

  return {
    call: async (principal, method, params) => (methods[method] ?? (() => refuse("route_not_allowed", "Not allowed")))(principal, params),
  };
}
