/**
 * HTTP + Engine API handlers for Roadmap:
 *   GET    /roadmap                                    (web board / grouped list)
 *   GET    /roadmap/:id                                (web item detail page)
 *   GET    /engine/roadmap                             (board read)
 *   GET    /engine/roadmap/column/:id                  (column cursor pagination)
 *   GET    /engine/roadmap/items/:id                   (item detail read)
 *   GET    /engine/roadmap/events                      (ordered event log read)
 *   GET    /engine/roadmap/schema                      (board/columns/schemas/limits discovery)
 *   POST   /engine/roadmap/items                       (create item)
 *   PATCH  /engine/roadmap/items/:id                   (edit / archive / restore)
 *   POST   /engine/roadmap/items/:id/move              (move / reorder)
 *   POST   /engine/roadmap/items/:id/labels            (add / remove k=v labels)
 *   POST   /engine/roadmap/items/:id/deps              (add / remove dependencies)
 *   POST   /engine/roadmap/items/:id/comments          (add comment)
 *   POST   /engine/roadmap/items/:id/link              (link / unlink task)
 *   POST   /engine/roadmap/items/:id/promote-preview   (digest-bound task preview)
 *   POST   /engine/roadmap/items/:id/promote           (stale-safe Turn into task)
 *   POST   /engine/roadmap/items/bulk                  (transactional bulk mutation)
 *   PUT    /engine/roadmap/views                       (save personal/shared view)
 *   PATCH  /engine/roadmap/config                      (board/columns/WIP/inbox config)
 */
import { z } from "zod";
import {
  checkEngineResponse,
  ENGINE_API_VERSION,
  type EngineResponseName,
} from "../contracts/engine-api.js";
import {
  parseRoadmapLabel,
  roadmapBulkRequestSchema,
  roadmapCommentRequestSchema,
  roadmapConfigRequestSchema,
  roadmapCreateRequestSchema,
  roadmapDepsRequestSchema,
  roadmapFilterPreviewRequestSchema,
  roadmapImportRequestSchema,
  roadmapLabelsRequestSchema,
  roadmapLinkTaskRequestSchema,
  roadmapMoveRequestSchema,
  roadmapPromoteCommitRequestSchema,
  roadmapPromotePreviewRequestSchema,
  roadmapBatchRequestSchema,
  roadmapReorderProposalRequestSchema,
  roadmapSplitRequestSchema,
  roadmapUpdateRequestSchema,
  roadmapViewSaveRequestSchema,
  validateRoadmapText,
} from "../contracts/roadmap.js";
import { evaluateRoadmapBatchCard, evaluateRoadmapChangeCard } from "../decide-deck.js";
import { html } from "../html.js";
import type { LiveBus } from "../live-bus.js";
import { localActNow, type LocalOwnerAct } from "../local-owner.js";
import {
  addRoadmapComment,
  bulkUpdateRoadmapItems,
  createRoadmapItem,
  deleteRoadmapView,
  linkRoadmapTask,
  moveRoadmapItem,
  mutateRoadmapDep,
  mutateRoadmapLabels,
  previewRoadmapPromote,
  promoteRoadmapItem,
  saveRoadmapView,
  splitProjectBoard,
  transactRoadmap,
  updateRoadmapConfig,
  updateRoadmapItem,
  type RoadmapWriteContext,
  type RoadmapWriteResult,
} from "../roadmap.js";
import { previewRoadmapAiFilter } from "../roadmap-filter-ai.js";
import { applyRoadmapImport, previewRoadmapImport } from "../roadmap-import.js";
import {
  readRoadmapBoard,
  readRoadmapColumnPage,
  readRoadmapEvents,
  readRoadmapItemDetail,
  readRoadmapRankedQueue,
  readRoadmapSchema,
  readRoadmapViews,
  type ReadRoadmapBoardOptions,
  type RoadmapViewerAccess,
} from "../roadmap-reads.js";
import {
  parseRoadmapItemId,
  ROADMAP_CREATED_VIA,
  ROADMAP_GLOBAL_BOARD_ID,
  ROADMAP_GROUPING_VALUES,
  ROADMAP_ORDERING_VALUES,
  ROADMAP_PROVENANCE,
  ROADMAP_QUEUE_APPROVALS,
  ROADMAP_QUEUE_BUILD_STATES,
  ROADMAP_QUEUE_TIERS,
  type RoadmapCreatedVia,
  type RoadmapGrouping,
  type RoadmapLabel,
  type RoadmapMutatedRead,
  type RoadmapOrdering,
  type RoadmapPriority,
  type RoadmapPromotedRead,
  type RoadmapProvenance,
  type RoadmapQueueApproval,
  type RoadmapQueueBuildState,
  type RoadmapQueueTier,
  type RoadmapSplitBoardRead,
} from "../roadmap-types.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { jsonBodyOf, respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import type { ServerRuntime } from "./runtime.js";

const ENGINE_ITEM_PATH = /^\/engine\/roadmap\/items\/(rm-[1-9][0-9]{0,9})(?:\/|$)/;
const ENGINE_COLUMN_PATH = /^\/engine\/roadmap\/column\/([A-Za-z0-9_-]{1,64})$/;
const ENGINE_VIEW_PATH = /^\/engine\/roadmap\/views\/([A-Za-z0-9_-]{1,64})$/;
const PAGE_ITEM_PATH = /^\/roadmap\/(rm-[1-9][0-9]{0,9})$/;

export type RoadmapServerDeps = { bus: LiveBus };

function parsePositiveInt(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function parseNonNegativeInt(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function parseBoolParam(raw: string | null): boolean {
  if (raw === null) return false;
  const lower = raw.trim().toLowerCase();
  return lower === "1" || lower === "true" || lower === "yes";
}

function parseWhereParams(params: URLSearchParams): RoadmapLabel[] {
  const out: RoadmapLabel[] = [];
  for (const raw of params.getAll("where")) {
    const parsed = parseRoadmapLabel(raw);
    if (parsed.ok) out.push(parsed.label);
  }
  return out;
}

function splitListParams(params: URLSearchParams, name: string): string[] {
  const out: string[] = [];
  for (const raw of params.getAll(name)) {
    for (const part of raw.split(",")) {
      const t = part.trim();
      if (t !== "" && !out.includes(t)) out.push(t);
    }
  }
  return out;
}

function parseTypedBoardFilterParams(params: URLSearchParams): Omit<ReadRoadmapBoardOptions, "boardId" | "columnId" | "repo" | "query" | "includeArchived" | "perColumnLimit" | "where"> {
  const columns = splitListParams(params, "column");
  const priorities: RoadmapPriority[] = [];
  for (const raw of splitListParams(params, "priority")) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n <= 3 && !priorities.includes(n as RoadmapPriority)) {
      priorities.push(n as RoadmapPriority);
    }
  }
  const provSet = new Set<string>(ROADMAP_PROVENANCE);
  const provenances = splitListParams(params, "provenance").filter(v => provSet.has(v)) as RoadmapProvenance[];
  const viaSet = new Set<string>(ROADMAP_CREATED_VIA);
  const createdVia = splitListParams(params, "createdVia").filter(v => viaSet.has(v)) as RoadmapCreatedVia[];
  const schemas = splitListParams(params, "schema");
  const actor = params.get("actor")?.trim() || null;
  const blockedRaw = params.get("blocked")?.trim();
  const blocked = blockedRaw === "only" || blockedRaw === "unblocked" ? blockedRaw : undefined;
  const hasSubItems = parseBoolParam(params.get("hasSubItems")) ? true : undefined;
  const dueRaw = params.get("due")?.trim();
  const due = dueRaw === "overdue" || dueRaw === "week" || dueRaw === "has" || dueRaw === "none" ? dueRaw : undefined;
  const linksRaw = params.get("hasLinks")?.trim();
  const hasLinks = linksRaw === "any" || linksRaw === "needs-you" || linksRaw === "none" ? linksRaw : undefined;
  const groupByRaw = params.get("groupBy")?.trim();
  const groupBy = groupByRaw && (ROADMAP_GROUPING_VALUES as readonly string[]).includes(groupByRaw)
    ? (groupByRaw as RoadmapGrouping)
    : undefined;
  const groupLabelKey = params.get("groupLabelKey")?.trim() || undefined;
  const sortRaw = params.get("sort")?.trim();
  const ordering = sortRaw && (ROADMAP_ORDERING_VALUES as readonly string[]).includes(sortRaw)
    ? (sortRaw as RoadmapOrdering)
    : undefined;
  const orderCompletedByRecency = parseBoolParam(params.get("orderCompletedByRecency")) ? true : undefined;
  const showCompletedRaw = params.get("showCompleted")?.trim();
  const showCompleted = showCompletedRaw === "hide" || showCompletedRaw === "all" ? showCompletedRaw : undefined;
  const showSubItemsRaw = params.get("showSubItems")?.trim().toLowerCase();
  const showSubItems = showSubItemsRaw === "0" || showSubItemsRaw === "false" ? false : undefined;
  const showEmptyGroupsRaw = params.get("showEmptyGroups")?.trim().toLowerCase();
  const showEmptyGroups = showEmptyGroupsRaw === "0" || showEmptyGroupsRaw === "false" ? false : undefined;
  return {
    ...(columns.length > 0 ? { columns } : {}),
    ...(priorities.length > 0 ? { priorities } : {}),
    ...(provenances.length > 0 ? { provenances } : {}),
    ...(actor !== null ? { actor } : {}),
    ...(createdVia.length > 0 ? { createdVia } : {}),
    ...(schemas.length > 0 ? { schemas } : {}),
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
  };
}

/** Drop `undefined` keys so Zod's optional fields satisfy `exactOptionalPropertyTypes`. */
function definedOnly<T extends Record<string, unknown>>(obj: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out as { [K in keyof T]: Exclude<T[K], undefined> };
}

function zodMessage(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return "Invalid request body.";
  const path = first.path.length > 0 ? `${first.path.join(".")}: ` : "";
  return `${path}${first.message}`;
}

export function createRoadmapHandlers(runtime: ServerRuntime, deps: RoadmapServerDeps) {
  const { store } = runtime;

  const checked = (ctx: HandlerContext, status: number, name: EngineResponseName, value: unknown): void => {
    respond(ctx.response, status, "application/json", JSON.stringify(checkEngineResponse(name, value)));
  };

  const mutatedError = (ctx: HandlerContext, status: number, error: string, message: string): void => {
    const payload: RoadmapMutatedRead = {
      version: ENGINE_API_VERSION,
      ok: false,
      error,
      message,
      itemId: null,
      itemVersion: null,
      seq: null,
      affected: 0,
      replayed: false,
    };
    checked(ctx, status, "roadmapMutated", payload);
  };

  const promotedError = (ctx: HandlerContext, status: number, itemId: string, error: string, message: string): void => {
    const payload: RoadmapPromotedRead = {
      version: ENGINE_API_VERSION,
      ok: false,
      error,
      message,
      itemId,
      taskId: null,
      taskHref: null,
      replayed: false,
    };
    checked(ctx, status, "roadmapPromoted", payload);
  };

  const publish = (boardId: string, seq?: number | null): void => {
    deps.bus.publish({ revision: `roadmap:${boardId}:${seq ?? Date.now()}` });
  };

  function resolveViewer(ctx: HandlerContext): { ok: true; access: RoadmapViewerAccess } | { ok: false; status: number; error: string; message: string } {
    const { who } = ctx;
    if (who.via === "cookie") {
      const current = rereadBrowser(runtime, ctx.request, who);
      if (current === null) {
        return { ok: false, status: 403, error: "session", message: "Your sign-in changed. Sign in again." };
      }
      const restricted = runtime.restricted();
      const repos = runtime.admissionList();
      const canEdit = current.role === "approver";
      return {
        ok: true,
        access: {
          person: current.name,
          repos,
          includeUnscoped: !restricted,
          canEdit,
          canPromote: canEdit && !store.isDemo(),
        },
      };
    }

    const account = store.accountOf(who.name);
    const expectedRole = who.principal?.scope === "read" ? "viewer" : account?.role;
    if (account === null || account.revokedAt !== null || account.generation !== who.generation || expectedRole !== who.role) {
      return { ok: false, status: 403, error: "session", message: "Your access changed. Sign in again." };
    }
    const restricted = runtime.restricted();
    const repos = runtime.admissionList();
    const tokenReadOnly = who.principal?.scope === "read";
    const canEdit = account.role === "approver" && !tokenReadOnly;
    return {
      ok: true,
      access: {
        person: who.name,
        repos,
        includeUnscoped: !restricted,
        canEdit,
        canPromote: canEdit && !store.isDemo(),
      },
    };
  }

  function resolveWriter(
    ctx: HandlerContext,
    act: LocalOwnerAct,
  ): { ok: true; writeCtx: RoadmapWriteContext; access: RoadmapViewerAccess } | { ok: false; status: number; error: string; message: string } {
    const viewer = resolveViewer(ctx);
    if (!viewer.ok) return viewer;
    if (!viewer.access.canEdit) {
      return { ok: false, status: 403, error: "viewer-read-only", message: "Only an approver can change Roadmap items." };
    }
    if (ctx.who.via === "cookie" && ctx.who.authority === "local-owner") {
      if (localActNow(store, act) === null) {
        return { ok: false, status: 403, error: "local-owner", message: "Local session no longer stands for this action." };
      }
    }
    const createdVia = ctx.who.via === "cookie" ? "console" : "cli";
    const writeCtx: RoadmapWriteContext = {
      actor: { person: viewer.access.person, agent: null },
      createdVia,
      provenance: ctx.who.via === "cookie" ? "person" : "agent",
      repos: viewer.access.repos,
      includeUnscoped: viewer.access.includeUnscoped,
      role: "approver",
      now: ctx.now,
    };
    return { ok: true, writeCtx, access: viewer.access };
  }

  function parseJson<T extends z.ZodType>(
    ctx: HandlerContext,
    schema: T,
  ): { ok: true; data: z.infer<T> } | { ok: false; status: number; error: string; message: string } {
    const raw = jsonBodyOf(ctx.posted);
    if (raw === null) return { ok: false, status: 415, error: "json-required", message: "Send an application/json request body." };
    if (!raw.ok) return { ok: false, status: 400, error: "bad-json", message: "Request body must be a JSON object." };
    const parsed = schema.safeParse(raw.data);
    if (!parsed.success) return { ok: false, status: 400, error: "invalid-request", message: zodMessage(parsed.error) };
    return { ok: true, data: parsed.data };
  }

  function sendMutation(ctx: HandlerContext, result: RoadmapWriteResult, boardIdForBus = ROADMAP_GLOBAL_BOARD_ID): void {
    if (!result.ok) {
      mutatedError(ctx, result.status, result.error, result.message);
      return;
    }
    publish(boardIdForBus, result.seq);
    const payload: RoadmapMutatedRead = {
      version: result.version,
      ok: true,
      error: result.error,
      message: result.message,
      itemId: result.itemId,
      itemVersion: result.itemVersion,
      seq: result.seq,
      affected: result.affected,
      replayed: result.replayed,
    };
    checked(ctx, result.status, "roadmapMutated", payload);
  }

  // ---- Pages (SSR + workspace JSON) ---------------------------------------------------------------------------------

  async function roadmapPage(ctx: HandlerContext): Promise<void> {
    const viewer = resolveViewer(ctx);
    if (!viewer.ok) {
      runtime.sendScreen(ctx.response, viewer.status, {
        title: "Roadmap",
        body: html``,
        chrome: runtime.chromeFor(null, "roadmap"),
        workspace: { view: { kind: "refusal", message: viewer.message, backHref: "/", act: null, notFound: null } },
      });
      return;
    }
    const boardId = ctx.url.searchParams.get("board")?.trim() || ROADMAP_GLOBAL_BOARD_ID;
    const layout = ctx.url.searchParams.get("view") === "list" ? "list" : "board";
    const repo = ctx.url.searchParams.get("project")?.trim() || ctx.url.searchParams.get("repo")?.trim() || null;
    const q = ctx.url.searchParams.get("q")?.trim() || null;
    const archived = parseBoolParam(ctx.url.searchParams.get("archived"));
    const where = parseWhereParams(ctx.url.searchParams);
    const typedFilters = parseTypedBoardFilterParams(ctx.url.searchParams);
    const board = readRoadmapBoard(store, viewer.access, ctx.now, {
      boardId,
      repo,
      query: q,
      includeArchived: archived,
      ...(where.length > 0 ? { where } : {}),
      ...typedFilters,
    });
    if (board === null) {
      runtime.sendScreen(ctx.response, 404, {
        title: "Roadmap not found",
        body: html``,
        chrome: runtime.chromeFor(null, "roadmap"),
        workspace: { view: { kind: "not-found", path: ctx.url.pathname, title: "Roadmap board not found", text: "That board does not exist or is outside your project access." } },
      });
      return;
    }
    const itemParam = ctx.url.searchParams.get("item")?.trim() || null;
    const selectedItem = itemParam !== null && parseRoadmapItemId(itemParam) !== null
      ? readRoadmapItemDetail(store, viewer.access, ctx.now, itemParam)
      : null;
    const openProject = ctx.who.via === "cookie" ? ctx.who.session.project : null;
    const room = board.board.id === ROADMAP_GLOBAL_BOARD_ID ? "roadmap" : `roadmap:${board.board.id}`;
    runtime.sendScreen(ctx.response, 200, {
      title: "Roadmap",
      body: html``,
      chrome: runtime.chromeFor(repo ?? openProject, "roadmap"),
      workspace: {
        view: {
          kind: "roadmap",
          layout,
          board,
          selectedItem,
          room,
          viewer: viewer.access.person,
          query: { q: q ?? "", repo, archived },
        },
      },
    });
  }

  async function roadmapItemPage(ctx: HandlerContext): Promise<void> {
    const viewer = resolveViewer(ctx);
    const openProject = ctx.who.via === "cookie" ? ctx.who.session.project : null;
    if (!viewer.ok) {
      runtime.sendScreen(ctx.response, viewer.status, {
        title: "Roadmap",
        body: html``,
        chrome: runtime.chromeFor(openProject, "roadmap"),
        workspace: { view: { kind: "refusal", message: viewer.message, backHref: "/roadmap", act: null, notFound: null } },
      });
      return;
    }
    const itemId = PAGE_ITEM_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const detail = readRoadmapItemDetail(store, viewer.access, ctx.now, itemId);
    if (detail === null) {
      runtime.sendScreen(ctx.response, 404, {
        title: "Roadmap item not found",
        body: html``,
        chrome: runtime.chromeFor(openProject, "roadmap"),
        workspace: {
          view: {
            kind: "not-found",
            path: ctx.url.pathname,
            title: "Roadmap item not found",
            text: "That roadmap item does not exist or is outside your project access.",
          },
        },
      });
      return;
    }
    const room = detail.item.boardId === ROADMAP_GLOBAL_BOARD_ID ? "roadmap" : `roadmap:${detail.item.boardId}`;
    runtime.sendScreen(ctx.response, 200, {
      title: `${detail.item.id} · ${detail.item.title}`,
      body: html``,
      chrome: runtime.chromeFor(detail.item.repo ?? openProject, "roadmap"),
      workspace: {
        view: {
          kind: "roadmap-item",
          detail,
          room,
          viewer: viewer.access.person,
        },
      },
    });
  }

  // ---- Engine API reads (strictly read-only) ------------------------------------------------------------------------

  async function boardRead(ctx: HandlerContext): Promise<void> {
    const viewer = resolveViewer(ctx);
    if (!viewer.ok) return checked(ctx, viewer.status, "refusal", { error: viewer.error });
    const boardId = ctx.url.searchParams.get("board")?.trim() || ROADMAP_GLOBAL_BOARD_ID;
    const repo = ctx.url.searchParams.get("project")?.trim() || ctx.url.searchParams.get("repo")?.trim() || null;
    const query = ctx.url.searchParams.get("q")?.trim() || null;
    const includeArchived = parseBoolParam(ctx.url.searchParams.get("archived"));
    const perColumnLimit = parsePositiveInt(ctx.url.searchParams.get("limit"));
    const where = parseWhereParams(ctx.url.searchParams);
    const typedFilters = parseTypedBoardFilterParams(ctx.url.searchParams);
    const board = readRoadmapBoard(store, viewer.access, ctx.now, {
      boardId,
      repo,
      query,
      includeArchived,
      ...(perColumnLimit !== undefined ? { perColumnLimit } : {}),
      ...(where.length > 0 ? { where } : {}),
      ...typedFilters,
    });
    if (board === null) return checked(ctx, 404, "refusal", { error: "unknown-board" });
    checked(ctx, 200, "roadmapBoard", board);
  }

  async function columnRead(ctx: HandlerContext): Promise<void> {
    const viewer = resolveViewer(ctx);
    if (!viewer.ok) return checked(ctx, viewer.status, "refusal", { error: viewer.error });
    const columnId = ENGINE_COLUMN_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const boardId = ctx.url.searchParams.get("board")?.trim() || ROADMAP_GLOBAL_BOARD_ID;
    const groupKey = ctx.url.searchParams.get("groupKey")?.trim() || null;
    const cursor = ctx.url.searchParams.get("cursor")?.trim() || null;
    const limit = parsePositiveInt(ctx.url.searchParams.get("limit"));
    const repo = ctx.url.searchParams.get("project")?.trim() || ctx.url.searchParams.get("repo")?.trim() || null;
    const query = ctx.url.searchParams.get("q")?.trim() || null;
    const includeArchived = parseBoolParam(ctx.url.searchParams.get("archived"));
    const where = parseWhereParams(ctx.url.searchParams);
    const typedFilters = parseTypedBoardFilterParams(ctx.url.searchParams);
    const page = readRoadmapColumnPage(store, viewer.access, ctx.now, {
      boardId,
      columnId,
      ...(groupKey !== null ? { groupKey } : {}),
      cursor,
      ...(limit !== undefined ? { limit } : {}),
      repo,
      query,
      includeArchived,
      ...(where.length > 0 ? { where } : {}),
      ...typedFilters,
    });
    if (page === null) return checked(ctx, 404, "refusal", { error: "unknown-column" });
    checked(ctx, 200, "roadmapColumnPage", page);
  }

  async function itemRead(ctx: HandlerContext): Promise<void> {
    const viewer = resolveViewer(ctx);
    if (!viewer.ok) return checked(ctx, viewer.status, "refusal", { error: viewer.error });
    const itemId = ENGINE_ITEM_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const detail = readRoadmapItemDetail(store, viewer.access, ctx.now, itemId);
    if (detail === null) return checked(ctx, 404, "refusal", { error: "not-found" });
    checked(ctx, 200, "roadmapItemDetail", detail);
  }

  async function eventsRead(ctx: HandlerContext): Promise<void> {
    const viewer = resolveViewer(ctx);
    if (!viewer.ok) return checked(ctx, viewer.status, "refusal", { error: viewer.error });
    const boardId = ctx.url.searchParams.get("board")?.trim() || ROADMAP_GLOBAL_BOARD_ID;
    const since = parseNonNegativeInt(ctx.url.searchParams.get("since"));
    const limit = parsePositiveInt(ctx.url.searchParams.get("limit"));
    const columnId = ctx.url.searchParams.get("column")?.trim() || null;
    const where = parseWhereParams(ctx.url.searchParams);
    const events = readRoadmapEvents(store, viewer.access, {
      boardId,
      ...(since !== undefined ? { since } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(columnId !== null ? { columnId } : {}),
      ...(where.length > 0 ? { where } : {}),
    });
    checked(ctx, 200, "roadmapEvents", events);
  }

  async function schemaRead(ctx: HandlerContext): Promise<void> {
    const viewer = resolveViewer(ctx);
    if (!viewer.ok) return checked(ctx, viewer.status, "refusal", { error: viewer.error });
    const boardId = ctx.url.searchParams.get("board")?.trim() || ROADMAP_GLOBAL_BOARD_ID;
    const schema = readRoadmapSchema(store, viewer.access, { boardId });
    if (schema === null) return checked(ctx, 404, "refusal", { error: "unknown-board" });
    checked(ctx, 200, "roadmapSchema", schema);
  }

  async function viewsListRead(ctx: HandlerContext): Promise<void> {
    const viewer = resolveViewer(ctx);
    if (!viewer.ok) return checked(ctx, viewer.status, "refusal", { error: viewer.error });
    const boardId = ctx.url.searchParams.get("board")?.trim() || ROADMAP_GLOBAL_BOARD_ID;
    const views = readRoadmapViews(store, viewer.access, ctx.now, { boardId });
    if (views === null) return checked(ctx, 404, "refusal", { error: "unknown-board" });
    checked(ctx, 200, "roadmapViews", views);
  }

  async function filterPreviewRead(ctx: HandlerContext): Promise<void> {
    const viewer = resolveViewer(ctx);
    if (!viewer.ok) return checked(ctx, viewer.status, "refusal", { error: viewer.error });
    const parsed = parseJson(ctx, roadmapFilterPreviewRequestSchema);
    if (!parsed.ok) return checked(ctx, parsed.status, "refusal", { error: parsed.error });
    const preview = previewRoadmapAiFilter(store, viewer.access, ctx.now, definedOnly(parsed.data));
    if (preview === null) return checked(ctx, 404, "refusal", { error: "unknown-board" });
    checked(ctx, 200, "roadmapFilterPreview", preview);
  }

  // ---- Engine API mutations -----------------------------------------------------------------------------------------

  async function createItem(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const parsed = parseJson(ctx, roadmapCreateRequestSchema);
    if (!parsed.ok) return mutatedError(ctx, parsed.status, parsed.error, parsed.message);
    const result = createRoadmapItem(store, writer.writeCtx, definedOnly(parsed.data));
    sendMutation(ctx, result, parsed.data.boardId ?? ROADMAP_GLOBAL_BOARD_ID);
  }

  async function updateItem(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const parsed = parseJson(ctx, roadmapUpdateRequestSchema);
    if (!parsed.ok) return mutatedError(ctx, parsed.status, parsed.error, parsed.message);
    const itemId = ENGINE_ITEM_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const result = updateRoadmapItem(store, writer.writeCtx, itemId, definedOnly(parsed.data));
    sendMutation(ctx, result);
  }

  async function moveItem(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const parsed = parseJson(ctx, roadmapMoveRequestSchema);
    if (!parsed.ok) return mutatedError(ctx, parsed.status, parsed.error, parsed.message);
    const itemId = ENGINE_ITEM_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const result = moveRoadmapItem(store, writer.writeCtx, itemId, definedOnly(parsed.data));
    sendMutation(ctx, result);
  }

  async function labelsItem(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const parsed = parseJson(ctx, roadmapLabelsRequestSchema);
    if (!parsed.ok) return mutatedError(ctx, parsed.status, parsed.error, parsed.message);
    const itemId = ENGINE_ITEM_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const result = mutateRoadmapLabels(store, writer.writeCtx, itemId, definedOnly(parsed.data));
    sendMutation(ctx, result);
  }

  async function depsItem(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const parsed = parseJson(ctx, roadmapDepsRequestSchema);
    if (!parsed.ok) return mutatedError(ctx, parsed.status, parsed.error, parsed.message);
    const itemId = ENGINE_ITEM_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const result = mutateRoadmapDep(store, writer.writeCtx, itemId, definedOnly(parsed.data));
    sendMutation(ctx, result);
  }

  async function commentsItem(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const parsed = parseJson(ctx, roadmapCommentRequestSchema);
    if (!parsed.ok) return mutatedError(ctx, parsed.status, parsed.error, parsed.message);
    const itemId = ENGINE_ITEM_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const result = addRoadmapComment(store, writer.writeCtx, itemId, definedOnly(parsed.data));
    sendMutation(ctx, result);
  }

  async function linkItem(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const parsed = parseJson(ctx, roadmapLinkTaskRequestSchema);
    if (!parsed.ok) return mutatedError(ctx, parsed.status, parsed.error, parsed.message);
    if (
      parsed.data.unlink !== undefined &&
      ((parsed.data.unlink && parsed.data.action !== "unlink") || (!parsed.data.unlink && parsed.data.action !== "link"))
    ) {
      return mutatedError(ctx, 400, "invalid-request", "Conflicting action and unlink flags.");
    }
    const itemId = ENGINE_ITEM_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const result = linkRoadmapTask(store, writer.writeCtx, itemId, {
      action: parsed.data.action,
      taskId: parsed.data.taskId,
      ...(parsed.data.relation !== undefined ? { relation: parsed.data.relation } : {}),
    });
    sendMutation(ctx, result);
  }

  async function bulkItems(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const parsed = parseJson(ctx, roadmapBulkRequestSchema);
    if (!parsed.ok) return mutatedError(ctx, parsed.status, parsed.error, parsed.message);
    const result = bulkUpdateRoadmapItems(store, writer.writeCtx, definedOnly(parsed.data));
    sendMutation(ctx, result);
  }

  async function promotePreview(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "read");
    if (!writer.ok) return checked(ctx, writer.status, "refusal", { error: writer.error });
    if (store.isDemo()) return checked(ctx, 403, "refusal", { error: "demo-mode" });
    const parsed = parseJson(ctx, roadmapPromotePreviewRequestSchema);
    if (!parsed.ok) return checked(ctx, parsed.status, "refusal", { error: parsed.error });
    const itemId = ENGINE_ITEM_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const cleanAcc = parsed.data.acceptance?.map(a => ({ id: a.id, statement: a.statement, how: a.how ?? null, evidence: a.evidence }));
    const result = previewRoadmapPromote(store, writer.access, itemId, definedOnly({ ...parsed.data, acceptance: cleanAcc }));
    if (!result.ok) return checked(ctx, result.status, "refusal", { error: result.error });
    checked(ctx, 200, "roadmapPromotePreview", result.preview);
  }

  async function promoteItem(ctx: HandlerContext): Promise<void> {
    const itemId = ENGINE_ITEM_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const writer = resolveWriter(ctx, "file-task");
    if (!writer.ok) return promotedError(ctx, writer.status, itemId, writer.error, writer.message);
    if (store.isDemo()) return promotedError(ctx, 403, itemId, "demo-mode", "Turning Roadmap items into tasks is unavailable in demo mode.");
    const parsed = parseJson(ctx, roadmapPromoteCommitRequestSchema);
    if (!parsed.ok) return promotedError(ctx, parsed.status, itemId, parsed.error, parsed.message);
    const cleanAcc = parsed.data.acceptance.map(a => ({ id: a.id, statement: a.statement, how: a.how ?? null, evidence: a.evidence }));
    const result = promoteRoadmapItem(store, writer.writeCtx, itemId, definedOnly({ ...parsed.data, acceptance: cleanAcc }));
    if (!result.ok) {
      promotedError(ctx, result.status, itemId, result.error, result.message);
      return;
    }
    publish(ROADMAP_GLOBAL_BOARD_ID);
    const { ok: _ok, status, ...wire } = result;
    checked(ctx, status, "roadmapPromoted", { ...wire, ok: true } satisfies RoadmapPromotedRead);
  }

  async function saveView(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const parsed = parseJson(ctx, roadmapViewSaveRequestSchema);
    if (!parsed.ok) return mutatedError(ctx, parsed.status, parsed.error, parsed.message);
    const result = saveRoadmapView(store, writer.writeCtx, definedOnly(parsed.data));
    sendMutation(ctx, result, parsed.data.boardId ?? ROADMAP_GLOBAL_BOARD_ID);
  }

  async function removeView(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const viewId = ENGINE_VIEW_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    const result = deleteRoadmapView(store, writer.writeCtx, viewId);
    sendMutation(ctx, result);
  }

  async function importMarkdown(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return checked(ctx, writer.status, "refusal", { error: writer.error });
    const parsed = parseJson(ctx, roadmapImportRequestSchema);
    if (!parsed.ok) return checked(ctx, parsed.status, "refusal", { error: parsed.error });
    const { apply, ...rest } = parsed.data;
    const cleanInput = definedOnly(rest);
    if (apply === true) {
      const applied = applyRoadmapImport(store, writer.writeCtx, cleanInput);
      if (!applied.ok) return checked(ctx, applied.status, "refusal", { error: applied.error });
      publish(applied.preview.boardId);
      checked(ctx, 201, "roadmapImport", applied.preview);
      return;
    }
    const preview = previewRoadmapImport(store, writer.access, cleanInput);
    if (!preview.ok) return checked(ctx, preview.status, "refusal", { error: preview.error });
    checked(ctx, 200, "roadmapImport", preview.preview);
  }

  async function splitBoard(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) {
      const payload: RoadmapSplitBoardRead = {
        version: ENGINE_API_VERSION, ok: false, error: writer.error, message: writer.message,
        boardId: null, repo: null, name: null, movedItems: 0, alreadyExisted: false,
      };
      return checked(ctx, writer.status, "roadmapSplit", payload);
    }
    const parsed = parseJson(ctx, roadmapSplitRequestSchema);
    if (!parsed.ok) {
      const payload: RoadmapSplitBoardRead = {
        version: ENGINE_API_VERSION, ok: false, error: parsed.error, message: parsed.message,
        boardId: null, repo: null, name: null, movedItems: 0, alreadyExisted: false,
      };
      return checked(ctx, parsed.status, "roadmapSplit", payload);
    }
    const result = splitProjectBoard(store, writer.writeCtx, definedOnly(parsed.data));
    if (!result.ok) {
      const payload: RoadmapSplitBoardRead = {
        version: ENGINE_API_VERSION, ok: false, error: result.error, message: result.message,
        boardId: null, repo: null, name: null, movedItems: 0, alreadyExisted: false,
      };
      return checked(ctx, result.status, "roadmapSplit", payload);
    }
    publish(ROADMAP_GLOBAL_BOARD_ID);
    if (result.boardId) publish(result.boardId);
    const { status, ...wire } = result;
    checked(ctx, status, "roadmapSplit", wire);
  }

  async function rankedRead(ctx: HandlerContext): Promise<void> {
    const viewer = resolveViewer(ctx);
    if (!viewer.ok) return checked(ctx, viewer.status, "refusal", { error: viewer.error });
    const boardId = ctx.url.searchParams.get("board")?.trim() || ROADMAP_GLOBAL_BOARD_ID;
    const columnId = ctx.url.searchParams.get("column")?.trim() || null;
    const includeDone = parseBoolParam(ctx.url.searchParams.get("includeDone"));
    const repo = ctx.url.searchParams.get("repo")?.trim() || null;
    const query = ctx.url.searchParams.get("q")?.trim() || null;
    const limit = parsePositiveInt(ctx.url.searchParams.get("limit"));
    const rawTier = ctx.url.searchParams.get("tier")?.trim() || null;
    const rawApproval = ctx.url.searchParams.get("approval")?.trim() || null;
    const rawBuildState = ctx.url.searchParams.get("buildState")?.trim() || null;
    const tier = rawTier && (ROADMAP_QUEUE_TIERS as readonly string[]).includes(rawTier) ? (rawTier as RoadmapQueueTier) : null;
    const approval = rawApproval && (ROADMAP_QUEUE_APPROVALS as readonly string[]).includes(rawApproval) ? (rawApproval as RoadmapQueueApproval) : null;
    const buildState = rawBuildState && (ROADMAP_QUEUE_BUILD_STATES as readonly string[]).includes(rawBuildState) ? (rawBuildState as RoadmapQueueBuildState) : null;
    const ranked = readRoadmapRankedQueue(store, viewer.access, ctx.now, {
      boardId,
      columnId,
      includeDone,
      repo,
      query,
      tier,
      approval,
      buildState,
      ...(limit !== undefined ? { limit } : {}),
    });
    if (ranked === null) return checked(ctx, 404, "refusal", { error: "unknown-board" });
    checked(ctx, 200, "roadmapRanked", ranked);
  }

  async function proposeReorder(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return checked(ctx, writer.status, "refusal", { error: writer.error });
    const parsed = parseJson(ctx, roadmapReorderProposalRequestSchema);
    if (!parsed.ok) return checked(ctx, parsed.status, "refusal", { error: parsed.error });
    const rationaleProblem = validateRoadmapText("Rationale", parsed.data.rationale, { maxChars: 500, multiline: false });
    if (rationaleProblem !== null) return checked(ctx, 422, "refusal", { error: "invalid-rationale" });

    const detail = readRoadmapItemDetail(store, writer.access, ctx.now, parsed.data.itemId);
    if (detail === null) return checked(ctx, 404, "refusal", { error: "not-found" });
    if (detail.item.version !== parsed.data.version) return checked(ctx, 409, "refusal", { error: "stale-version" });

    const rankedBefore = readRoadmapRankedQueue(store, writer.access, ctx.now, { boardId: detail.item.boardId, includeDone: true });
    const currentEntry = rankedBefore?.items.find(i => i.id === detail.item.id) ?? null;
    const beforeRank = currentEntry?.rank ?? null;
    const targetColumnId = parsed.data.toColumnId ?? detail.item.columnId;
    const targetPosition = parsed.data.position ?? detail.item.position;
    const beforeTier = detail.item.queue?.tier ?? null;
    const afterTier = parsed.data.tier ?? beforeTier;
    const beforeApproval = detail.item.queue?.approval ?? null;
    const afterApproval = parsed.data.approval ?? beforeApproval;

    let applied = false;
    let finalVersion = detail.item.version;
    let afterRank = beforeRank;

    if (parsed.data.apply === true) {
      if (parsed.data.toColumnId !== undefined || parsed.data.position !== undefined) {
        const moved = moveRoadmapItem(store, writer.writeCtx, detail.item.id, {
          version: finalVersion,
          columnId: targetColumnId,
          ...(parsed.data.position !== undefined ? { position: parsed.data.position } : {}),
        });
        if (!moved.ok) return checked(ctx, moved.status, "refusal", { error: moved.error });
        finalVersion = moved.itemVersion ?? finalVersion + 1;
      }
      if ((parsed.data.tier !== undefined || parsed.data.approval !== undefined) && detail.item.schemaId === "roadmap@1") {
        const nextFields = {
          ...detail.item.fields,
          ...(parsed.data.tier !== undefined ? { tier: parsed.data.tier } : {}),
          ...(parsed.data.approval !== undefined ? { approval: parsed.data.approval } : {}),
        };
        const updated = updateRoadmapItem(store, writer.writeCtx, detail.item.id, {
          version: finalVersion,
          fields: nextFields,
        });
        if (!updated.ok) return checked(ctx, updated.status, "refusal", { error: updated.error });
        finalVersion = updated.itemVersion ?? finalVersion + 1;
      }
      addRoadmapComment(store, writer.writeCtx, detail.item.id, {
        body: `Queue change applied (${writer.writeCtx.actor.person}): ${parsed.data.rationale}`,
      });
      applied = true;
      publish(detail.item.boardId);
      const rankedAfter = readRoadmapRankedQueue(store, writer.access, ctx.now, { boardId: detail.item.boardId, includeDone: true });
      afterRank = rankedAfter?.items.find(i => i.id === detail.item.id)?.rank ?? beforeRank;
    } else if (rankedBefore !== null && parsed.data.position !== undefined) {
      const sameCol = rankedBefore.items.filter(i => i.columnId === targetColumnId && i.id !== detail.item.id);
      const insertIdx = sameCol.filter(i => i.position <= targetPosition).length;
      const colStartIdx = rankedBefore.items.findIndex(i => i.columnId === targetColumnId);
      afterRank = (colStartIdx >= 0 ? colStartIdx : 0) + insertIdx + 1;
    }

    const diff = {
      itemId: detail.item.id,
      title: detail.item.title,
      before: { rank: beforeRank, columnId: detail.item.columnId, position: detail.item.position, tier: beforeTier, approval: beforeApproval },
      after: { rank: afterRank, columnId: targetColumnId, position: targetPosition, tier: afterTier, approval: afterApproval },
    };
    const card = evaluateRoadmapChangeCard({
      itemId: detail.item.id,
      boardId: detail.item.boardId,
      version: finalVersion,
      title: detail.item.title,
      actor: writer.writeCtx.actor.agent ?? writer.writeCtx.actor.person,
      rationale: parsed.data.rationale,
      before: { rank: beforeRank, columnId: detail.item.columnId, tier: beforeTier, approval: beforeApproval },
      after: { rank: afterRank, columnId: targetColumnId, tier: afterTier, approval: afterApproval },
      canAct: writer.access.canEdit,
      repo: detail.item.repo,
      project: detail.item.projectName,
      at: ctx.now.toISOString(),
    });
    checked(ctx, 200, "roadmapReorderProposal", {
      version: ENGINE_API_VERSION,
      ok: true,
      applied,
      itemId: detail.item.id,
      itemVersion: finalVersion,
      diff,
      rationale: parsed.data.rationale,
      card,
    });
  }

  async function startBatch(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return checked(ctx, writer.status, "refusal", { error: writer.error });
    const parsed = parseJson(ctx, roadmapBatchRequestSchema);
    if (!parsed.ok) return checked(ctx, parsed.status, "refusal", { error: parsed.error });
    const rationaleProblem = validateRoadmapText("Rationale", parsed.data.rationale, { maxChars: 500, multiline: false });
    if (rationaleProblem !== null) return checked(ctx, 422, "refusal", { error: "invalid-rationale" });

    const boardId = parsed.data.boardId ?? ROADMAP_GLOBAL_BOARD_ID;
    const ranked = readRoadmapRankedQueue(store, writer.access, ctx.now, { boardId, includeDone: true });
    if (ranked === null) return checked(ctx, 404, "refusal", { error: "unknown-board" });

    const byId = new Map(ranked.items.map(i => [i.id, i]));
    const uniqueIds = [...new Set(parsed.data.itemIds)];
    const selected: (typeof ranked.items)[number][] = [];
    for (const id of uniqueIds) {
      const item = byId.get(id);
      if (!item) return checked(ctx, 404, "refusal", { error: "not-found" });
      selected.push(item);
    }
    const unapprovedIds = selected.filter(i => i.queue?.approval !== "approved").map(i => i.id);
    const releaseBranch = parsed.data.releaseBranch?.trim() || null;

    let applied = false;
    if (parsed.data.apply === true) {
      if (unapprovedIds.length > 0) return checked(ctx, 409, "refusal", { error: "unapproved-items" });
      // One transaction for the whole batch: a failure on any item rolls back every earlier item's
      // build_state and comment, so a refused batch never leaves half-started items behind.
      // Only SQLite reads and writes run inside it; publish() waits until after the commit.
      const outcome = transactRoadmap(store, () => {
        for (const item of selected) {
          const detail = readRoadmapItemDetail(store, writer.access, ctx.now, item.id);
          if (detail === null) continue;
          if (detail.item.schemaId === "roadmap@1") {
            const updated = updateRoadmapItem(store, writer.writeCtx, item.id, {
              version: detail.item.version,
              fields: { ...detail.item.fields, build_state: "in_progress" },
            });
            if (!updated.ok) return updated;
          }
          const commented = addRoadmapComment(store, writer.writeCtx, item.id, {
            body: `Batch started${releaseBranch ? ` on ${releaseBranch}` : ""} (${writer.writeCtx.actor.person}): ${parsed.data.rationale}`,
          });
          if (!commented.ok) return commented;
        }
        return { ok: true as const };
      });
      if (!outcome.ok) return checked(ctx, outcome.status, "refusal", { error: outcome.error });
      applied = true;
      publish(boardId);
    }

    const card = evaluateRoadmapBatchCard({
      boardId,
      items: selected.map(i => ({
        id: i.id,
        rank: i.rank,
        title: i.title,
        tier: i.queue?.tier ?? null,
        approval: i.queue?.approval ?? null,
      })),
      releaseBranch,
      actor: writer.writeCtx.actor.agent ?? writer.writeCtx.actor.person,
      rationale: parsed.data.rationale,
      canAct: writer.access.canEdit,
      at: ctx.now.toISOString(),
    });
    checked(ctx, 200, "roadmapBatch", {
      version: ENGINE_API_VERSION,
      ok: true,
      applied,
      boardId,
      releaseBranch,
      itemIds: uniqueIds,
      unapprovedIds,
      rationale: parsed.data.rationale,
      card,
    });
  }

  async function updateConfig(ctx: HandlerContext): Promise<void> {
    const writer = resolveWriter(ctx, "roadmap-manage");
    if (!writer.ok) return mutatedError(ctx, writer.status, writer.error, writer.message);
    const parsed = parseJson(ctx, roadmapConfigRequestSchema);
    if (!parsed.ok) return mutatedError(ctx, parsed.status, parsed.error, parsed.message);
    const cleanCols = parsed.data.columns?.map(c => definedOnly(c));
    const cleanSchemas = parsed.data.schemas?.map(s => ({
      id: s.id,
      title: s.title,
      fields: s.fields.map(f => definedOnly(f)),
    }));
    const result = updateRoadmapConfig(store, writer.writeCtx, definedOnly({
      ...parsed.data,
      columns: cleanCols,
      schemas: cleanSchemas,
    }));
    sendMutation(ctx, result, parsed.data.boardId ?? ROADMAP_GLOBAL_BOARD_ID);
  }

  return {
    registrations: handlersOf("tasks", {
      "roadmap.page": roadmapPage,
      "roadmap.item": roadmapItemPage,
      "engine.roadmap.board": boardRead,
      "engine.roadmap.ranked": rankedRead,
      "engine.roadmap.propose-reorder": proposeReorder,
      "engine.roadmap.batch": startBatch,
      "engine.roadmap.column": columnRead,
      "engine.roadmap.item": itemRead,
      "engine.roadmap.events": eventsRead,
      "engine.roadmap.schema": schemaRead,
      "engine.roadmap.views-list": viewsListRead,
      "engine.roadmap.filter-preview": filterPreviewRead,
      "engine.roadmap.import": importMarkdown,
      "engine.roadmap.split": splitBoard,
      "engine.roadmap.create": createItem,
      "engine.roadmap.update": updateItem,
      "engine.roadmap.move": moveItem,
      "engine.roadmap.labels": labelsItem,
      "engine.roadmap.deps": depsItem,
      "engine.roadmap.comments": commentsItem,
      "engine.roadmap.link": linkItem,
      "engine.roadmap.bulk": bulkItems,
      "engine.roadmap.promote-preview": promotePreview,
      "engine.roadmap.promote": promoteItem,
      "engine.roadmap.views": saveView,
      "engine.roadmap.views-delete": removeView,
      "engine.roadmap.config": updateConfig,
    }),
  };
}
