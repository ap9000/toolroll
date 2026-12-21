/**
 * Roadmap web views (`/roadmap` and `/roadmap/:id`) — Signal design, Linear UX & keyboard shortcuts.
 * Lazy-loaded in its own browser chunk ("roadmap"); drawers/popovers split into `roadmap-overlays.tsx`.
 * Uses only kit components from `../ui/kit/index.js` and safe AST Markdown rendering via `../ui/reply-blocks.js`
 * (zero `dangerouslySetInnerHTML`).
 */
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type { BoardScope } from "./index.js";
import type { BrowserRoadmapView } from "../../browser-workspace.js";
import { ROADMAP_KEY_EVENT, type RoadmapShortcutAction } from "../../keymap-global.js";
import {
  ROADMAP_CREATED_VIA,
  ROADMAP_DEFAULT_DISPLAY_OPTIONS,
  ROADMAP_DISPLAY_PROPERTIES,
  ROADMAP_GLOBAL_BOARD_ID,
  ROADMAP_GROUPING_VALUES,
  ROADMAP_ORDERING_VALUES,
  ROADMAP_PROVENANCE,
  type RoadmapBoardRead,
  type RoadmapCard,
  type RoadmapColumnPageRead,
  type RoadmapColumnRole,
  type RoadmapCreatedVia,
  type RoadmapDisplayOptions,
  type RoadmapDisplayProperty,
  type RoadmapFilterSpec,
  type RoadmapGrouping,
  type RoadmapItemDetailRead,
  type RoadmapMutatedRead,
  type RoadmapOrdering,
  type RoadmapPriority,
  type RoadmapProvenance,
  type RoadmapSavedViewRead,
  type RoadmapSavedViewSpec,
  type RoadmapSchemaDef,
  type RoadmapViewsRead,
} from "../../roadmap-types.js";
import { useLiveRoom } from "../live.js";
import { toast } from "../toast.js";
import {
  KButton,
  KChip,
  KCount,
  KDock,
  KEmpty,
  KInfoLine,
  KInput,
  KLinkButton,
  KNote,
  KNotice,
  KOverlay,
  KPageHeader,
  KRow,
  KSeg,
  KSelect,
  RowStatusGlyph,
  useKMenu,
} from "../ui/kit/index.js";
import type { RoadmapOverlayState, RoadmapQuickActionKind, RoadmapQuickActionTarget } from "./roadmap-overlays.js";
import { actorText, apiFetch, PRIORITY_LABELS, PriorityBars, shortDate } from "./roadmap-shared.js";
export { ensureRoadmapStyles as ensureStyles } from "./roadmap-shared.js";

const LazyRoadmapOverlays = lazy(() => import("./roadmap-overlays.js"));
const LazyItemDetailBody = lazy(() => import("./roadmap-detail.js").then(m => ({ default: m.ItemDetailBody })));

function normalizeDisplay(raw?: Partial<RoadmapDisplayOptions> | null): RoadmapDisplayOptions {
  const base = ROADMAP_DEFAULT_DISPLAY_OPTIONS;
  const props = Array.isArray(raw?.properties)
    ? raw.properties.filter((p): p is RoadmapDisplayProperty => (ROADMAP_DISPLAY_PROPERTIES as readonly string[]).includes(p))
    : [...base.properties];
  return {
    layout: raw?.layout === "list" ? "list" : "board",
    grouping: raw?.grouping ?? base.grouping,
    groupLabelKey: (raw?.groupLabelKey ?? base.groupLabelKey) || "area",
    subGrouping: raw?.subGrouping ?? base.subGrouping,
    ordering: raw?.ordering ?? base.ordering,
    orderCompletedByRecency: raw?.orderCompletedByRecency ?? base.orderCompletedByRecency,
    showCompleted: raw?.showCompleted === "hide" ? "hide" : "all",
    showSubItems: raw?.showSubItems ?? base.showSubItems,
    showEmptyGroups: raw?.showEmptyGroups ?? base.showEmptyGroups,
    properties: props,
  };
}

function normalizeFilter(raw?: RoadmapFilterSpec | null): RoadmapFilterSpec {
  const out: RoadmapFilterSpec = {};
  if (!raw || typeof raw !== "object") return out;
  const q = typeof raw.q === "string" ? raw.q.trim() : "";
  if (q) out.q = q;
  if (typeof raw.repo === "string" && raw.repo) out.repo = raw.repo;
  if (Array.isArray(raw.columns) && raw.columns.length > 0) out.columns = raw.columns.filter((c): c is string => typeof c === "string");
  if (Array.isArray(raw.priorities) && raw.priorities.length > 0) out.priorities = raw.priorities.filter((p): p is RoadmapPriority => typeof p === "number" && p >= 0 && p <= 3);
  if (Array.isArray(raw.labels) && raw.labels.length > 0) out.labels = raw.labels.filter((l): l is string => typeof l === "string");
  if (Array.isArray(raw.provenances) && raw.provenances.length > 0) out.provenances = raw.provenances.filter((p): p is RoadmapProvenance => typeof p === "string");
  const actor = typeof raw.actor === "string" ? raw.actor.trim() : "";
  if (actor) out.actor = actor;
  if (Array.isArray(raw.createdVia) && raw.createdVia.length > 0) out.createdVia = raw.createdVia.filter((v): v is RoadmapCreatedVia => typeof v === "string");
  if (Array.isArray(raw.schemas) && raw.schemas.length > 0) out.schemas = raw.schemas.filter((s): s is string => typeof s === "string");
  if (raw.blocked === "only" || raw.blocked === "unblocked") out.blocked = raw.blocked;
  if (raw.hasSubItems === true) out.hasSubItems = true;
  if (raw.due === "overdue" || raw.due === "week" || raw.due === "has" || raw.due === "none") out.due = raw.due;
  if (raw.hasLinks === "any" || raw.hasLinks === "needs-you" || raw.hasLinks === "none") out.hasLinks = raw.hasLinks;
  if (raw.includeArchived === true) out.includeArchived = true;
  return out;
}

function sameSpec(a: RoadmapSavedViewSpec, b: RoadmapSavedViewSpec): boolean {
  const na = { display: normalizeDisplay(a.display), filter: normalizeFilter(a.filter) };
  const nb = { display: normalizeDisplay(b.display), filter: normalizeFilter(b.filter) };
  return JSON.stringify(na) === JSON.stringify(nb);
}

function serverDisplayKey(d: RoadmapDisplayOptions): string {
  return JSON.stringify([
    d.grouping,
    d.grouping === "label" ? d.groupLabelKey : "",
    d.ordering,
    d.orderCompletedByRecency,
    d.showCompleted,
    d.showSubItems,
    d.showEmptyGroups,
  ]);
}

function buildQueryParams(
  boardId: string,
  display: RoadmapDisplayOptions,
  filter: RoadmapFilterSpec,
  activeViewId: string | null,
  forApi: boolean,
): URLSearchParams {
  const params = new URLSearchParams();
  if (forApi || boardId !== ROADMAP_GLOBAL_BOARD_ID) params.set("board", boardId);
  if (!forApi) {
    if (display.layout === "list") params.set("view", "list");
    if (activeViewId) params.set("viewId", activeViewId);
  }
  if (display.grouping !== "column") params.set("groupBy", display.grouping);
  if (display.grouping === "label" && display.groupLabelKey && display.groupLabelKey !== "area") {
    params.set("groupLabelKey", display.groupLabelKey);
  }
  if (display.ordering !== "manual") params.set("sort", display.ordering);
  if (display.orderCompletedByRecency) params.set("orderCompletedByRecency", "1");
  if (display.showCompleted === "hide") params.set("showCompleted", "hide");
  if (!display.showSubItems) params.set("showSubItems", "0");
  if (!display.showEmptyGroups) params.set("showEmptyGroups", "0");
  const f = normalizeFilter(filter);
  if (f.q) params.set("q", f.q);
  if (f.repo) params.set("project", f.repo);
  if (f.columns) params.set("column", f.columns.join(","));
  if (f.priorities) params.set("priority", f.priorities.join(","));
  if (f.labels) for (const l of f.labels) params.append("where", l);
  if (f.provenances) params.set("provenance", f.provenances.join(","));
  if (f.actor) params.set("actor", f.actor);
  if (f.createdVia) params.set("createdVia", f.createdVia.join(","));
  if (f.schemas) params.set("schema", f.schemas.join(","));
  if (f.blocked) params.set("blocked", f.blocked);
  if (f.hasSubItems) params.set("hasSubItems", "1");
  if (f.due) params.set("due", f.due);
  if (f.hasLinks) params.set("hasLinks", f.hasLinks);
  if (f.includeArchived) params.set("archived", "1");
  return params;
}

function parseFilterFromParams(params: URLSearchParams): {
  filter: RoadmapFilterSpec;
  displayPatch: Partial<RoadmapDisplayOptions>;
  viewId: string | null;
  hasExtra: boolean;
} {
  const split = (k: string) => params.getAll(k).flatMap(v => v.split(",")).map(s => s.trim()).filter(Boolean);
  const f: RoadmapFilterSpec = {};
  const q = params.get("q")?.trim();
  if (q) f.q = q;
  const repo = params.get("project")?.trim();
  if (repo) f.repo = repo;
  const cols = split("column");
  if (cols.length > 0) f.columns = cols;
  const prios = split("priority").map(Number).filter((n): n is RoadmapPriority => Number.isInteger(n) && n >= 0 && n <= 3);
  if (prios.length > 0) f.priorities = prios;
  const where = params.getAll("where").map(s => s.trim()).filter(Boolean);
  if (where.length > 0) f.labels = where;
  const provs = split("provenance").filter((v): v is RoadmapProvenance => (ROADMAP_PROVENANCE as readonly string[]).includes(v));
  if (provs.length > 0) f.provenances = provs;
  const actor = params.get("actor")?.trim();
  if (actor) f.actor = actor;
  const vias = split("createdVia").filter((v): v is RoadmapCreatedVia => (ROADMAP_CREATED_VIA as readonly string[]).includes(v));
  if (vias.length > 0) f.createdVia = vias;
  const schemas = split("schema");
  if (schemas.length > 0) f.schemas = schemas;
  const blocked = params.get("blocked");
  if (blocked === "only" || blocked === "unblocked") f.blocked = blocked;
  if (params.get("hasSubItems") === "1" || params.get("hasSubItems") === "true") f.hasSubItems = true;
  const due = params.get("due");
  if (due === "overdue" || due === "week" || due === "has" || due === "none") f.due = due;
  const links = params.get("hasLinks");
  if (links === "any" || links === "needs-you" || links === "none") f.hasLinks = links;
  if (params.get("archived") === "1" || params.get("archived") === "true") f.includeArchived = true;

  const displayPatch: Partial<RoadmapDisplayOptions> = {};
  const groupBy = params.get("groupBy")?.trim();
  if (groupBy && (ROADMAP_GROUPING_VALUES as readonly string[]).includes(groupBy)) displayPatch.grouping = groupBy as RoadmapGrouping;
  const groupLabelKey = params.get("groupLabelKey")?.trim();
  if (groupLabelKey) displayPatch.groupLabelKey = groupLabelKey;
  const sort = params.get("sort")?.trim();
  if (sort && (ROADMAP_ORDERING_VALUES as readonly string[]).includes(sort)) displayPatch.ordering = sort as RoadmapOrdering;
  if (params.get("orderCompletedByRecency") === "1" || params.get("orderCompletedByRecency") === "true") {
    displayPatch.orderCompletedByRecency = true;
  }
  if (params.get("showCompleted") === "hide") displayPatch.showCompleted = "hide";
  if (params.get("showSubItems") === "0" || params.get("showSubItems") === "false") displayPatch.showSubItems = false;
  if (params.get("showEmptyGroups") === "0" || params.get("showEmptyGroups") === "false") displayPatch.showEmptyGroups = false;

  const hasExtra = Boolean(
    cols.length || prios.length || where.length || provs.length || actor || vias.length || schemas.length ||
    blocked || f.hasSubItems || due || links || Object.keys(displayPatch).length > 0,
  );
  return { filter: f, displayPatch, viewId: params.get("viewId")?.trim() || null, hasExtra };
}

type DisplayGroup = {
  id: string;
  name: string;
  role?: RoadmapColumnRole;
  wipLimit?: number | null;
  totalCount: number;
  shownCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  isColumn: boolean;
  items: RoadmapCard[];
};

function groupsFromBoard(
  board: RoadmapBoardRead,
  display: RoadmapDisplayOptions,
  hiddenCols: readonly string[],
): DisplayGroup[] {
  if (board.groups !== undefined) {
    return board.groups
      .filter(g => display.showEmptyGroups || g.totalCount > 0 || g.items.length > 0)
      .map(g => ({
        id: g.id,
        name: g.name,
        ...(g.role !== null ? { role: g.role } : {}),
        wipLimit: g.wipLimit,
        totalCount: g.totalCount,
        shownCount: g.shownCount,
        hasMore: g.hasMore,
        nextCursor: g.nextCursor,
        isColumn: g.isColumn,
        items: g.items,
      }));
  }
  const out: DisplayGroup[] = [];
  for (const col of board.columns) {
    if (display.subGrouping === "none" && hiddenCols.includes(col.id)) continue;
    if (display.showCompleted === "hide" && col.role === "done") continue;
    if (!display.showEmptyGroups && col.totalCount === 0 && col.items.length === 0) continue;
    out.push({
      id: col.id,
      name: col.name,
      role: col.role,
      wipLimit: col.wipLimit,
      totalCount: col.totalCount,
      shownCount: col.shownCount,
      hasMore: col.hasMore,
      nextCursor: col.nextCursor,
      isColumn: true,
      items: col.items,
    });
  }
  return out;
}

function projectSwimlaneGroups(baseGroups: readonly DisplayGroup[], laneCardIds: ReadonlySet<string>, showEmptyGroups: boolean): DisplayGroup[] {
  const out: DisplayGroup[] = [];
  for (const g of baseGroups) {
    const items = g.items.filter(c => laneCardIds.has(c.id));
    if (!showEmptyGroups && items.length === 0) continue;
    out.push({
      ...g,
      totalCount: items.length,
      shownCount: items.length,
      hasMore: false,
      nextCursor: null,
      items,
    });
  }
  return out;
}

function buildSwimlanes(
  board: RoadmapBoardRead,
  cards: RoadmapCard[],
  subGrouping: RoadmapDisplayOptions["subGrouping"],
): { id: string; name: string; items: RoadmapCard[] }[] {
  if (subGrouping === "none") return [{ id: "__all__", name: "", items: cards }];
  const lanes = new Map<string, { name: string; items: RoadmapCard[] }>();
  if (subGrouping === "column") {
    for (const c of board.columns) lanes.set(c.id, { name: c.name, items: [] });
    for (const item of cards) lanes.get(item.columnId)?.items.push(item);
  } else if (subGrouping === "priority") {
    for (const p of [3, 2, 1, 0] as const) lanes.set(String(p), { name: `Priority: ${PRIORITY_LABELS[p]}`, items: [] });
    for (const item of cards) lanes.get(String(item.priority))!.items.push(item);
  } else if (subGrouping === "project") {
    for (const p of board.projects) lanes.set(p.path, { name: p.name, items: [] });
    lanes.set("__none__", { name: "No project", items: [] });
    for (const item of cards) {
      const k = item.repo ?? "__none__";
      if (!lanes.has(k)) lanes.set(k, { name: item.projectName ?? k, items: [] });
      lanes.get(k)!.items.push(item);
    }
  } else {
    for (const item of cards) {
      const who = actorText(item.actor);
      if (!lanes.has(who)) lanes.set(who, { name: who, items: [] });
      lanes.get(who)!.items.push(item);
    }
  }
  return [...lanes.entries()].filter(([, l]) => l.items.length > 0).map(([id, l]) => ({ id, name: l.name, items: l.items }));
}

/** Give focus back to the item link even when the keyboard shortcut opened it. */
function triggerForItem(id: string): HTMLElement | null {
  return document.querySelector(`[data-roadmap-card="${CSS.escape(id)}"] .rm-card-link, [data-roadmap-row="${CSS.escape(id)}"] .k-row-t`);
}

// ---- Main Board / Grouped List View (`/roadmap`) --------------------------------------------------------------------

export function RoadmapView({ view, csrf, onBoard }: { view: BrowserRoadmapView; csrf: string; onBoard?: ((scope: BoardScope | null) => void) | undefined }) {
  const [board, setBoard] = useState<RoadmapBoardRead>(view.board);
  const [display, setDisplay] = useState<RoadmapDisplayOptions>(() => normalizeDisplay({ layout: view.layout }));
  const [filter, setFilter] = useState<RoadmapFilterSpec>(() => normalizeFilter({
    ...(view.query.q ? { q: view.query.q } : {}),
    ...(view.query.repo ? { repo: view.query.repo } : {}),
    ...(view.query.archived ? { includeArchived: true } : {}),
  }));
  const project = filter.repo ?? board.board.repo;
  useLayoutEffect(() => {
    if (!onBoard || (board.board.name === view.board.board.name && project === (view.query.repo ?? view.board.board.repo))) return;
    onBoard({ name: board.board.name, project });
    return () => onBoard(null);
  }, [view, onBoard, board.board.name, project]);
  const [queryDraft, setQueryDraft] = useState(view.query.q);
  const [viewsMeta, setViewsMeta] = useState<RoadmapViewsRead | null>(null);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [savingView, setSavingView] = useState(false);

  const [phoneGroupId, setPhoneGroupId] = useState<string>(view.board.columns[0]?.id ?? "inbox");
  const [hiddenCols, setHiddenCols] = useState<string[]>([]);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [peekCard, setPeekCard] = useState<RoadmapCard | null>(null);

  const [dragItem, setDragItem] = useState<{ id: string; fromColumnId: string; fromPosition: number; version: number } | null>(null);
  const [dropColId, setDropColId] = useState<string | null>(null);
  const [undoMove, setUndoMove] = useState<{ itemId: string; toName: string; fromColumnId: string; fromPosition: number } | null>(null);

  const [overlay, setOverlay] = useState<RoadmapOverlayState | null>(null);
  const [sheetDetail, setSheetDetail] = useState<RoadmapItemDetailRead | null>(view.selectedItem);
  const [sheetTrigger, setSheetTrigger] = useState<HTMLElement | null>(null);
  const [showProps, setShowProps] = useState(true);
  const [focusCommentSignal, setFocusCommentSignal] = useState(0);
  const [editSignal, setEditSignal] = useState(0);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [loadingCol, setLoadingCol] = useState<string | null>(null);

  const searchRef = useRef<HTMLInputElement>(null);
  const boardReqRef = useRef(0);
  const detailReqRef = useRef(0);
  const viewsReqRef = useRef(0);
  const filterHistoryRef = useRef<RoadmapFilterSpec[]>([]);
  const focusedIdRef = useRef<string | null>(focusedId);
  focusedIdRef.current = focusedId;
  const openMenu = useKMenu();

  useEffect(() => {
    setBoard(view.board);
    setDisplay(prev => ({ ...prev, layout: view.layout }));
    const nextF = normalizeFilter({
      ...(view.query.q ? { q: view.query.q } : {}),
      ...(view.query.repo ? { repo: view.query.repo } : {}),
      ...(view.query.archived ? { includeArchived: true } : {}),
    });
    setFilter(nextF);
    setQueryDraft(view.query.q);
    if (view.selectedItem) setSheetDetail(view.selectedItem);
  }, [view]);

  const syncUrl = useCallback((
    boardId: string,
    nextDisplay: RoadmapDisplayOptions,
    nextFilter: RoadmapFilterSpec,
    nextViewId: string | null,
  ) => {
    if (typeof window === "undefined") return;
    const qs = buildQueryParams(boardId, nextDisplay, nextFilter, nextViewId, false).toString();
    window.history.replaceState(window.history.state, "", `/roadmap${qs ? `?${qs}` : ""}`);
  }, []);

  const reloadBoard = useCallback(async (
    nextFilter?: RoadmapFilterSpec,
    nextBoardId?: string,
    nextDisplay?: RoadmapDisplayOptions,
  ) => {
    const seq = ++boardReqRef.current;
    const f = nextFilter ?? filter;
    const bid = nextBoardId ?? board.board.id;
    const d = nextDisplay ?? display;
    const params = buildQueryParams(bid, d, f, null, true);
    const res = await apiFetch<RoadmapBoardRead>("GET", `/engine/roadmap?${params.toString()}`, csrf);
    if (seq !== boardReqRef.current) return;
    if (res.ok && res.data && res.data.board) {
      setBoard(res.data);
      setBannerError(null);
      return true;
    }
    setBannerError(res.error || "Could not load the board.");
    return false;
  }, [board.board.id, csrf, display, filter]);

  const loadViewsMeta = useCallback(async (boardId: string, selectViewId?: string | null) => {
    const seq = ++viewsReqRef.current;
    const res = await apiFetch<RoadmapViewsRead>("GET", `/engine/roadmap/views?board=${encodeURIComponent(boardId)}`, csrf);
    if (seq !== viewsReqRef.current || !res.ok || !res.data || res.data.version !== 1) return null;
    setViewsMeta(res.data);
    if (selectViewId) {
      const target = res.data.views.find(v => v.id === selectViewId);
      if (target) setActiveViewId(target.id);
    }
    return res.data;
  }, [csrf]);

  // Hydrate URL params (`?new=1`, `?viewId=...`, typed filters & server grouping/sort) and load views/schemas/boards lazily after mount
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("new") === "1" && board.canEdit) {
      setOverlay({ kind: "create", columnId: board.columns[0]?.id ?? "inbox", trigger: null });
      params.delete("new");
      const next = params.toString();
      window.history.replaceState(window.history.state, "", `/roadmap${next ? `?${next}` : ""}`);
    }
    const parsed = parseFilterFromParams(params);
    const hydratedDisplay = Object.keys(parsed.displayPatch).length > 0
      ? normalizeDisplay({ ...display, ...parsed.displayPatch })
      : null;
    if (parsed.hasExtra) {
      setFilter(parsed.filter);
      setQueryDraft(parsed.filter.q ?? "");
      if (hydratedDisplay) setDisplay(hydratedDisplay);
      void reloadBoard(parsed.filter, board.board.id, hydratedDisplay ?? display);
    }
    let cancelled = false;
    void loadViewsMeta(board.board.id).then(meta => {
      if (cancelled || !meta) return;
      if (parsed.viewId) {
        const hit = meta.views.find(v => v.id === parsed.viewId);
        if (hit) {
          const nd = normalizeDisplay(hit.spec.display);
          const nf = normalizeFilter(hit.spec.filter);
          setActiveViewId(hit.id);
          setDisplay(nd);
          setFilter(nf);
          setQueryDraft(nf.q ?? "");
          void reloadBoard(nf, board.board.id, nd);
          return;
        }
      }
      if (meta.defaultDisplay && !params.has("view") && !hydratedDisplay) {
        const nd = normalizeDisplay(meta.defaultDisplay);
        setDisplay(nd);
        if (serverDisplayKey(nd) !== serverDisplayKey(display)) {
          void reloadBoard(parsed.hasExtra ? parsed.filter : filter, board.board.id, nd);
        }
      }
    });
    return () => { cancelled = true; };
    // Run once for the active board identity
  }, [board.board.id]);

  const applyDisplay = useCallback((next: RoadmapDisplayOptions) => {
    const clean = normalizeDisplay(next);
    const needsServerReload = serverDisplayKey(clean) !== serverDisplayKey(display);
    setDisplay(clean);
    syncUrl(board.board.id, clean, filter, activeViewId);
    if (needsServerReload) {
      void reloadBoard(filter, board.board.id, clean);
    }
  }, [activeViewId, board.board.id, display, filter, reloadBoard, syncUrl]);

  const applyFilter = useCallback((next: RoadmapFilterSpec, opts?: { recordHistory?: boolean }) => {
    const clean = normalizeFilter(next);
    const prevJson = JSON.stringify(filter);
    const nextJson = JSON.stringify(clean);
    if (opts?.recordHistory !== false && prevJson !== nextJson) {
      if (Object.keys(clean).length === 0) {
        filterHistoryRef.current = [];
      } else {
        filterHistoryRef.current = [...filterHistoryRef.current.slice(-19), filter];
      }
    }
    setFilter(clean);
    setQueryDraft(clean.q ?? "");
    syncUrl(board.board.id, display, clean, activeViewId);
    void reloadBoard(clean, board.board.id, display);
  }, [activeViewId, board.board.id, display, filter, reloadBoard, syncUrl]);

  const selectSavedView = useCallback((saved: RoadmapSavedViewRead | null) => {
    filterHistoryRef.current = [];
    if (!saved) {
      const nextD = normalizeDisplay(viewsMeta?.defaultDisplay ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS);
      setActiveViewId(null);
      setDisplay(nextD);
      setFilter({});
      setQueryDraft("");
      syncUrl(board.board.id, nextD, {}, null);
      void reloadBoard({}, board.board.id, nextD);
      return;
    }
    const nextD = normalizeDisplay(saved.spec.display);
    const nextF = normalizeFilter(saved.spec.filter);
    setActiveViewId(saved.id);
    setDisplay(nextD);
    setFilter(nextF);
    setQueryDraft(nextF.q ?? "");
    syncUrl(board.board.id, nextD, nextF, saved.id);
    void reloadBoard(nextF, board.board.id, nextD);
  }, [board.board.id, reloadBoard, syncUrl, viewsMeta?.defaultDisplay]);

  const switchBoard = useCallback(async (nextBoardId: string) => {
    filterHistoryRef.current = [];
    setActiveViewId(null);
    setHiddenCols([]);
    setSelectedIds([]);
    const nextF: RoadmapFilterSpec = {};
    setFilter(nextF);
    setQueryDraft("");
    syncUrl(nextBoardId, display, nextF, null);
    await reloadBoard(nextF, nextBoardId, display);
    await loadViewsMeta(nextBoardId);
  }, [display, loadViewsMeta, reloadBoard, syncUrl]);

  const openDetail = useCallback(async (itemId: string, trigger = triggerForItem(itemId)) => {
    const seq = ++detailReqRef.current;
    setSheetTrigger(trigger);
    setPeekCard(null);
    const res = await apiFetch<RoadmapItemDetailRead>("GET", `/engine/roadmap/items/${encodeURIComponent(itemId)}`, csrf);
    if (seq !== detailReqRef.current) return;
    if (res.ok && res.data) {
      setSheetDetail(res.data);
      setBannerError(null);
    } else {
      setBannerError(res.error || "Could not open item.");
    }
  }, [csrf]);

  const refreshDetail = useCallback(async () => {
    if (!sheetDetail) return;
    const seq = ++detailReqRef.current;
    const res = await apiFetch<RoadmapItemDetailRead>("GET", `/engine/roadmap/items/${encodeURIComponent(sheetDetail.item.id)}`, csrf);
    if (seq === detailReqRef.current && res.ok && res.data) setSheetDetail(res.data);
    await reloadBoard();
  }, [sheetDetail, csrf, reloadBoard]);

  // Live updates via SSE `room=roadmap[:<boardId>]`
  const liveRoom = board.board.id === ROADMAP_GLOBAL_BOARD_ID ? "roadmap" : `roadmap:${board.board.id}`;
  useLiveRoom(liveRoom, event => {
    if (event === "change" || event === "reload") {
      void reloadBoard();
      if (sheetDetail) void openDetail(sheetDetail.item.id, sheetTrigger);
    }
  });

  const colRoleMap = useMemo(() => new Map<string, RoadmapColumnRole>(board.columns.map(c => [c.id, c.role])), [board.columns]);
  const colNameMap = useMemo(() => new Map<string, string>(board.columns.map(c => [c.id, c.name])), [board.columns]);
  const projNameMap = useMemo(() => new Map<string, string>(board.projects.map(p => [p.path, p.name])), [board.projects]);
  const schemas: readonly RoadmapSchemaDef[] = viewsMeta?.schemas ?? [{ id: "item@1", title: "Item", fields: [] }];
  const activeView = useMemo(() => viewsMeta?.views.find(v => v.id === activeViewId) ?? null, [viewsMeta, activeViewId]);
  const isViewDirty = activeView !== null && !sameSpec({ display, filter }, activeView.spec);
  const canSaveActiveView = activeView !== null && (!activeView.shared || board.canEdit);

  const topGroups = useMemo(
    () => groupsFromBoard(board, display, hiddenCols),
    [board, display, hiddenCols],
  );
  const visibleCards = useMemo(() => topGroups.flatMap(g => g.items), [topGroups]);
  const swimlanes = useMemo(
    () => buildSwimlanes(board, visibleCards, display.subGrouping),
    [board, visibleCards, display.subGrouping],
  );
  const hiddenColumnList = useMemo(
    () => display.grouping === "column" && display.subGrouping === "none"
      ? board.columns.filter(c => hiddenCols.includes(c.id))
      : [],
    [board.columns, display.grouping, display.subGrouping, hiddenCols],
  );
  const flatItems = visibleCards;

  const activePhoneGroupId = topGroups.some(g => g.id === phoneGroupId) ? phoneGroupId : (topGroups[0]?.id ?? "");
  const hasProp = (prop: RoadmapDisplayProperty) => display.properties.includes(prop);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  }, []);

  const moveItemTo = useCallback(async (
    item: Pick<RoadmapCard, "id" | "columnId" | "position" | "version">,
    toColumnId: string,
    opts?: { position?: number; recordUndo?: boolean },
  ) => {
    const targetCol = board.columns.find(c => c.id === toColumnId);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}/move`,
      csrf,
      {
        columnId: toColumnId,
        ...(opts?.position !== undefined ? { position: opts.position } : {}),
        version: item.version,
      },
    );
    if (!res.ok || !res.data?.ok) {
      setBannerError(res.error || "Could not move item.");
      return;
    }
    if (opts?.recordUndo !== false && targetCol && item.columnId !== toColumnId) {
      setUndoMove({ itemId: item.id, toName: targetCol.name, fromColumnId: item.columnId, fromPosition: item.position });
    }
    await reloadBoard();
    if (sheetDetail?.item.id === item.id) await refreshDetail();
  }, [board.columns, csrf, refreshDetail, reloadBoard, sheetDetail]);

  const performUndoMove = async () => {
    if (!undoMove) return;
    const u = undoMove;
    setUndoMove(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(u.itemId)}/move`,
      csrf,
      { columnId: u.fromColumnId, position: u.fromPosition },
    );
    if (!res.ok || !res.data?.ok) {
      setBannerError(res.error || "Could not undo move.");
      return;
    }
    await reloadBoard();
  };

  const runBulk = async (payload: Record<string, unknown>, doneLabel: string) => {
    if (selectedIds.length === 0) return;
    const res = await apiFetch<RoadmapMutatedRead>("POST", "/engine/roadmap/items/bulk", csrf, {
      itemIds: selectedIds,
      ...payload,
    });
    if (!res.ok || !res.data?.ok) {
      setBannerError(res.error || "Bulk update failed.");
      return;
    }
    setSelectedIds([]);
    toast.success(doneLabel);
    await reloadBoard();
  };

  const saveActiveViewInPlace = async () => {
    if (!activeView || !canSaveActiveView) return;
    setSavingView(true);
    const res = await apiFetch<RoadmapMutatedRead>("PUT", "/engine/roadmap/views", csrf, {
      id: activeView.id,
      boardId: board.board.id,
      name: activeView.name,
      shared: activeView.shared,
      spec: { display, filter },
    });
    setSavingView(false);
    if (!res.ok || !res.data?.ok) {
      setBannerError(res.error || "Could not update saved view.");
      return;
    }
    toast.success(`Saved view ${activeView.name}`);
    await loadViewsMeta(board.board.id, activeView.id);
  };

  const deleteActiveView = async () => {
    if (!activeView || !canSaveActiveView) return;
    const res = await apiFetch<RoadmapMutatedRead>("DELETE", `/engine/roadmap/views/${encodeURIComponent(activeView.id)}`, csrf);
    if (!res.ok || !res.data?.ok) {
      setBannerError(res.error || "Could not delete view.");
      return;
    }
    toast.success(`Deleted view ${activeView.name}`);
    setActiveViewId(null);
    syncUrl(board.board.id, display, filter, null);
    await loadViewsMeta(board.board.id);
  };

  const loadMoreGroup = async (group: DisplayGroup) => {
    const seq = boardReqRef.current;
    const bid = board.board.id;
    setLoadingCol(group.id);
    const params = buildQueryParams(bid, display, filter, null, true);
    if (group.nextCursor) params.set("cursor", group.nextCursor);
    if (!group.isColumn) params.set("groupKey", group.id);
    const pathSegment = group.isColumn ? encodeURIComponent(group.id) : "_group";
    const res = await apiFetch<RoadmapColumnPageRead>(
      "GET",
      `/engine/roadmap/column/${pathSegment}?${params.toString()}`,
      csrf,
    );
    setLoadingCol(null);
    if (seq !== boardReqRef.current) return;
    if (!res.ok || !res.data) {
      setBannerError(res.error || "Could not load more items.");
      return;
    }
    const page = res.data;
    setBoard(prev => {
      if (prev.board.id !== bid) return prev;
      if (!group.isColumn && prev.groups !== undefined) {
        const nextGroups = prev.groups.map(g => g.id !== group.id ? g : (() => {
          const merged = page.reset === true
            ? [...page.items]
            : [...g.items, ...page.items.filter(n => !g.items.some(e => e.id === n.id))];
          return {
            ...g,
            items: merged,
            shownCount: merged.length,
            totalCount: page.totalCount,
            hasMore: page.hasMore,
            nextCursor: page.nextCursor,
          };
        })());
        return {
          ...prev,
          groups: nextGroups,
          shownCount: nextGroups.reduce((sum, g) => sum + g.shownCount, 0),
        };
      }
      const nextCols = prev.columns.map(col => col.id !== group.id ? col : (() => {
        const merged = page.reset === true
          ? [...page.items]
          : [...col.items, ...page.items.filter(n => !col.items.some(e => e.id === n.id))];
        return {
          ...col,
          items: merged,
          shownCount: merged.length,
          totalCount: page.totalCount,
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
        };
      })());
      return {
        ...prev,
        columns: nextCols,
        shownCount: nextCols.reduce((sum, col) => sum + col.shownCount, 0),
      };
    });
  };

  const openCardActionsMenu = (trigger: HTMLElement, item: RoadmapCard) => {
    const items: Array<{ label: string; current?: boolean; act: () => void }> = [];
    for (const col of board.columns) {
      items.push({
        label: `Move to ${col.name}`,
        current: col.id === item.columnId,
        act: () => { if (col.id !== item.columnId) void moveItemTo(item, col.id); },
      });
    }
    if (board.canEdit) {
      items.push({ label: "Turn into task", act: () => setOverlay({ kind: "promote", itemId: item.id, trigger }) });
      items.push({
        label: "Archive",
        act: () => {
          void apiFetch<RoadmapMutatedRead>("PATCH", `/engine/roadmap/items/${encodeURIComponent(item.id)}`, csrf, { version: item.version, archived: true })
            .then(r => { if (!r.ok) setBannerError(r.error); else void reloadBoard(); });
        },
      });
    }
    openMenu(trigger, `${item.id} actions`, items);
  };

  // Active filter chips for clear visibility & one-click removal
  const filterChips = useMemo(() => {
    const chips: { key: string; label: string; remove: () => void }[] = [];
    const omit = (k: keyof RoadmapFilterSpec) => {
      const next = { ...filter };
      delete next[k];
      applyFilter(next, { recordHistory: false });
    };
    if (filter.q) chips.push({ key: "q", label: `Search: ${filter.q}`, remove: () => omit("q") });
    if (filter.repo) chips.push({ key: "repo", label: `Project: ${projNameMap.get(filter.repo) ?? filter.repo}`, remove: () => omit("repo") });
    if (filter.columns?.length) chips.push({ key: "col", label: `Column: ${filter.columns.map(c => colNameMap.get(c) ?? c).join(", ")}`, remove: () => omit("columns") });
    if (filter.priorities?.length) chips.push({ key: "prio", label: `Priority: ${filter.priorities.map(p => PRIORITY_LABELS[p]).join(", ")}`, remove: () => omit("priorities") });
    if (filter.schemas?.length) chips.push({ key: "schema", label: `Type: ${filter.schemas.join(", ")}`, remove: () => omit("schemas") });
    if (filter.provenances?.length) chips.push({ key: "prov", label: `Origin: ${filter.provenances.join(", ")}`, remove: () => omit("provenances") });
    if (filter.createdVia?.length) chips.push({ key: "via", label: `Via: ${filter.createdVia.join(", ")}`, remove: () => omit("createdVia") });
    if (filter.actor) chips.push({ key: "actor", label: `Actor: ${filter.actor}`, remove: () => omit("actor") });
    if (filter.labels?.length) {
      for (const lbl of filter.labels) {
        chips.push({
          key: `lbl:${lbl}`,
          label: lbl,
          remove: () => applyFilter({ ...filter, labels: (filter.labels ?? []).filter(x => x !== lbl) }, { recordHistory: false }),
        });
      }
    }
    if (filter.blocked) chips.push({ key: "blocked", label: filter.blocked === "only" ? "Blocked only" : "Not blocked", remove: () => omit("blocked") });
    if (filter.hasSubItems) chips.push({ key: "subs", label: "Has sub-items", remove: () => omit("hasSubItems") });
    if (filter.due) chips.push({ key: "due", label: `Due: ${filter.due}`, remove: () => omit("due") });
    if (filter.hasLinks) chips.push({ key: "links", label: `Links: ${filter.hasLinks}`, remove: () => omit("hasLinks") });
    if (filter.includeArchived) chips.push({ key: "archived", label: "Includes archived", remove: () => omit("includeArchived") });
    return chips;
  }, [applyFilter, colNameMap, filter, projNameMap]);

  // Wire Linear keyboard shortcuts dispatched by `src/browser/shortcuts.ts`
  useEffect(() => {
    const focusItem = (id: string | null) => {
      focusedIdRef.current = id;
      setFocusedId(id);
    };

    const focusColumnByRole = (role: RoadmapColumnRole) => {
      const col = board.columns.find(c => c.role === role) ?? board.columns[0];
      if (!col) return;
      setPhoneGroupId(col.id);
      const firstInCol = flatItems.find(i => i.columnId === col.id);
      if (firstInCol) focusItem(firstInCol.id);
      const colEl = document.querySelector(`[data-column-id="${col.id}"], [data-group-id="${col.id}"]`);
      if (colEl instanceof HTMLElement && typeof colEl.scrollIntoView === "function") {
        colEl.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    };

    const quickTargetOf = (): RoadmapQuickActionTarget | null => {
      if (sheetDetail) {
        const it = sheetDetail.item;
        return {
          id: it.id,
          version: it.version,
          title: it.title,
          columnId: it.columnId,
          priority: it.priority,
          assignee: it.assignee,
          dueAt: it.dueAt,
          repo: it.repo,
          labels: it.allLabels,
        };
      }
      const focused = flatItems.find(i => i.id === focusedIdRef.current) ?? null;
      if (!focused) return null;
      return {
        id: focused.id,
        version: focused.version,
        title: focused.title,
        columnId: focused.columnId,
        priority: focused.priority,
        assignee: focused.assignee,
        dueAt: focused.dueAt,
        repo: focused.repo,
        labels: focused.labels,
      };
    };

    const onRoadmapKey = (ev: Event) => {
      const action = (ev as CustomEvent<{ action: RoadmapShortcutAction }>).detail?.action;
      if (!action) return;
      const focused = flatItems.find(i => i.id === focusedIdRef.current) ?? null;

      switch (action) {
        case "move-down": {
          if (flatItems.length === 0) return;
          const idx = focused ? flatItems.findIndex(i => i.id === focused.id) : -1;
          const next = flatItems[Math.min(flatItems.length - 1, idx + 1)]!;
          focusItem(next.id);
          if (peekCard) setPeekCard(next);
          return;
        }
        case "move-up": {
          if (flatItems.length === 0) return;
          const idx = focused ? flatItems.findIndex(i => i.id === focused.id) : flatItems.length;
          const prev = flatItems[Math.max(0, idx - 1)]!;
          focusItem(prev.id);
          if (peekCard) setPeekCard(prev);
          return;
        }
        case "open":
          if (focused) void openDetail(focused.id);
          return;
        case "peek":
          if (peekCard) setPeekCard(null);
          else if (focused) setPeekCard(focused);
          return;
        case "escape":
          if (peekCard) { setPeekCard(null); return; }
          if (selectedIds.length > 0) { setSelectedIds([]); return; }
          if (focusedIdRef.current) focusItem(null);
          return;
        case "toggle-layout": {
          applyDisplay({ ...display, layout: display.layout === "board" ? "list" : "board" });
          return;
        }
        case "toggle-inspector":
          setShowProps(v => !v);
          return;
        case "search":
          searchRef.current?.focus();
          return;
        case "filter":
          setOverlay({ kind: "filter", trigger: null });
          return;
        case "filter-clear-last": {
          const prev = filterHistoryRef.current.pop();
          if (prev !== undefined) {
            applyFilter(prev, { recordHistory: false });
          } else if (filterChips.length > 0) {
            filterChips[filterChips.length - 1]!.remove();
          }
          return;
        }
        case "filter-clear-all":
          filterHistoryRef.current = [];
          applyFilter({}, { recordHistory: false });
          return;
        case "select":
          if (focused) toggleSelect(focused.id);
          return;
        case "create":
          if (board.canEdit) setOverlay({ kind: "create", columnId: activePhoneGroupId || board.columns[0]?.id || "inbox", trigger: null });
          return;
        case "promote": {
          const targetId = sheetDetail?.item.id ?? focused?.id;
          if (targetId && board.canEdit) setOverlay({ kind: "promote", itemId: targetId, trigger: triggerForItem(targetId) });
          return;
        }
        case "edit":
          if (sheetDetail) setEditSignal(n => n + 1);
          else if (focused) { void openDetail(focused.id).then(() => setEditSignal(n => n + 1)); }
          return;
        case "comment":
          if (sheetDetail) setFocusCommentSignal(n => n + 1);
          else if (focused) { void openDetail(focused.id).then(() => setFocusCommentSignal(n => n + 1)); }
          return;
        case "copy-id": {
          const targetId = sheetDetail?.item.id ?? focused?.id;
          if (targetId && navigator.clipboard) {
            void navigator.clipboard.writeText(targetId).then(() => toast.success(`Copied ${targetId}`), () => {});
          }
          return;
        }
        case "copy-url": {
          const targetId = sheetDetail?.item.id ?? focused?.id;
          if (targetId && navigator.clipboard) {
            const href = `${window.location.origin}/roadmap/${targetId}`;
            void navigator.clipboard.writeText(href).then(() => toast.success(`Copied link to ${targetId}`), () => {});
          }
          return;
        }
        case "go-inbox":
          focusColumnByRole("inbox");
          return;
        case "go-next":
          focusColumnByRole("next_up");
          return;
        case "go-done":
          focusColumnByRole("done");
          return;
        case "go-mine": {
          const me = view.viewer?.trim();
          if (me) {
            const next = { ...filter };
            if (next.actor === me) delete next.actor;
            else next.actor = me;
            applyFilter(next);
          } else {
            setOverlay({ kind: "filter", trigger: null });
          }
          return;
        }
        case "go-project":
          setOverlay({ kind: "quick-action", action: "go-project", item: null, trigger: null });
          return;
        case "go-views":
          setOverlay({ kind: "quick-action", action: "go-views", item: null, trigger: null });
          return;
        case "assign-me": {
          if (!board.canEdit) return;
          const target = quickTargetOf();
          if (!target) return;
          const me = view.viewer?.trim();
          if (!me) {
            setOverlay({ kind: "quick-action", action: "assign", item: target, trigger: null });
            return;
          }
          void apiFetch<RoadmapMutatedRead>(
            "PATCH",
            `/engine/roadmap/items/${encodeURIComponent(target.id)}`,
            csrf,
            { version: target.version, assignee: me },
          ).then(res => {
            if (!res.ok || !res.data?.ok) {
              setBannerError(res.error || "Could not assign item.");
              return;
            }
            toast.success(`Assigned ${target.id} to ${me}`);
            void reloadBoard();
            if (sheetDetail?.item.id === target.id) void refreshDetail();
          });
          return;
        }
        case "status":
        case "priority":
        case "label-add":
        case "label-remove":
        case "assign":
        case "rename":
        case "due":
        case "project":
        case "dep-relates":
        case "dep-blocks":
        case "dep-blocked-by": {
          if (!board.canEdit) return;
          const target = quickTargetOf();
          if (!target) return;
          setOverlay({ kind: "quick-action", action: action as RoadmapQuickActionKind, item: target, trigger: triggerForItem(target.id) });
          break;
        }
        case "submit":
          break;
      }
    };
    window.addEventListener(ROADMAP_KEY_EVENT, onRoadmapKey);
    return () => window.removeEventListener(ROADMAP_KEY_EVENT, onRoadmapKey);
  }, [
    flatItems, focusedId, peekCard, selectedIds, display, board, activePhoneGroupId,
    sheetDetail, openDetail, applyDisplay, applyFilter, toggleSelect, filter, filterChips,
    view.viewer, csrf, reloadBoard, refreshDetail,
  ]);

  const sheetIndex = sheetDetail ? flatItems.findIndex(i => i.id === sheetDetail.item.id) : -1;
  const isFiltered = filterChips.length > 0;
  const baseline = normalizeDisplay(viewsMeta?.defaultDisplay ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS);
  const offerSave = !activeView && (isFiltered || JSON.stringify({ ...display, layout: baseline.layout }) !== JSON.stringify(baseline));
  const modalPrimaryActive = overlay !== null || sheetDetail !== null;
  const ingestNotice = viewsMeta?.ingestNotice;

  // Count all matches, including unloaded pages and columns hidden on this device.
  const empty = board.totalCount === 0;
  const restricted = isFiltered || display.showCompleted === "hide" || !display.showSubItems;
  const newItem = board.canEdit && <KButton
    variant={modalPrimaryActive ? "tinted" : "primary"}
    lead="plus" label="New item"
    onClick={e => setOverlay({ kind: "create", columnId: board.columns[0]?.id ?? "inbox", trigger: e.currentTarget })}
  />;

  // Keep the current filters and retry action until the unfiltered read succeeds.
  const clearEmpty = async () => {
    const next = { ...display, showCompleted: "all", showSubItems: true } as const;
    if (!await reloadBoard({}, board.board.id, next)) return;
    filterHistoryRef.current = [];
    setActiveViewId(null);
    setDisplay(next);
    setFilter({});
    setQueryDraft("");
    syncUrl(board.board.id, next, {}, null);
  };

  const glyph = (card: RoadmapCard) => {
    const tone = hasProp("linked_task") && card.linkedTasks[0]?.statusTone;
    return <RowStatusGlyph tone={tone === "failed" ? tone : card.needsYou ? "needs" : tone ||
      (colRoleMap.get(card.columnId) === "in_progress" ? "live" : "")} />;
  };

  const renderCard = (card: RoadmapCard) => {
    const isSelected = selectedIds.includes(card.id);
    const isFocused = focusedId === card.id;
    const isDragging = dragItem?.id === card.id;
    const cls = [
      "rm-card",
      card.needsYou ? "rm-needs" : "",
      isSelected ? "rm-selected" : "",
      isFocused ? "rm-focused" : "",
      isDragging ? "rm-dragging" : "",
    ].filter(Boolean).join(" ");
    return (
      <article
        key={card.id}
        className={cls}
        data-roadmap-card={card.id}
        draggable={board.canEdit && display.grouping === "column"}
        onDragStart={() => setDragItem({ id: card.id, fromColumnId: card.columnId, fromPosition: card.position, version: card.version })}
        onDragEnd={() => { setDragItem(null); setDropColId(null); }}
        onClick={e => {
          setFocusedId(card.id);
          if (e.metaKey || e.ctrlKey) { toggleSelect(card.id); return; }
          void openDetail(card.id);
        }}
      >
        {(hasProp("id") || hasProp("actor")) && (
          <div className="rm-card-top">
            {hasProp("id") && <span className="rm-id">{card.id}</span>}
            {hasProp("actor") && <span className="rm-actor" title={actorText(card.actor)}>{actorText(card.actor)}</span>}
            <span className="rm-card-menu" onClick={e => e.stopPropagation()}>
              <KButton variant="ghost" sm iconOnly="more" label={`${card.id} menu`} onClick={e => openCardActionsMenu(e.currentTarget, card)} />
            </span>
          </div>
        )}
        <div className="rm-card-title-row">
          {hasProp("status") && glyph(card)}
          <a
            className="rm-card-link"
            href={`/roadmap/${card.id}`}
            onClick={e => {
              if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                setFocusedId(card.id);
                void openDetail(card.id, e.currentTarget);
              }
            }}
          >
            {card.title}
          </a>
        </div>
        <div className="rm-chips">
          {hasProp("priority") && <PriorityBars priority={card.priority} />}
          {card.projectName && <span className="rm-pill">{card.projectName}</span>}
          {hasProp("due") && card.dueAt && <span className="rm-pill">{shortDate(card.dueAt)}</span>}
          {hasProp("labels") && card.labels.map(l => (
            <span key={`${l.k}=${l.v}`} className="rm-pill">
              <span>{l.k}={l.v}</span>
            </span>
          ))}
          {hasProp("labels") && card.extraLabelsCount > 0 && <span className="rm-pill">+{card.extraLabelsCount}</span>}
          {hasProp("links") && card.subItemsTotal > 0 && <span className="rm-pill">{card.subItemsDone}/{card.subItemsTotal}</span>}
          {hasProp("links") && card.blockedByCount > 0 && <span className="rm-pill rm-pill-strong">Blocked ({card.blockedByCount})</span>}
          {hasProp("source") && card.contentProvenance !== "person" && <span className="rm-pill">{card.contentProvenance}</span>}
          {hasProp("linked_task") && card.linkedTasks.map(t => (
            <KChip key={t.taskId} word={t.statusWord} tone={t.needsYou ? "needs" : t.statusTone} />
          ))}
          {hasProp("linked_task") && card.extraTasksCount > 0 && <span className="rm-pill">+{card.extraTasksCount}</span>}
        </div>
        {(hasProp("created") || hasProp("updated")) && (
          <div className="rm-card-foot">
            {hasProp("created") ? `Created ${shortDate(card.createdAt)}` : `Updated ${shortDate(card.updatedAt)}`}
          </div>
        )}
      </article>
    );
  };

  const addToColumn = (col: DisplayGroup) => col.isColumn && board.canEdit && (
    <KButton variant="ghost" sm iconOnly="plus" label={`Add to ${col.name}`}
      onClick={e => setOverlay({ kind: "create", columnId: col.id, trigger: e.currentTarget })} />
  );

  const moreInGroup = (col: DisplayGroup) => col.hasMore && (
    <KButton key={col.id} sm label={display.subGrouping === "none" ? "Load more" : `Load more in ${col.name}`} busy={loadingCol === col.id ? "Loading…" : false}
      disabled={loadingCol === col.id} onClick={() => { void loadMoreGroup(col); }} />
  );

  const renderBoardGroups = (groups: DisplayGroup[]) => (
    <div className="rm-board-wrap">
      <div className="rm-board">
        {groups.map(col => {
          const overWip = col.wipLimit !== null && col.wipLimit !== undefined && col.totalCount > col.wipLimit;
          const countLabel = col.wipLimit !== null && col.wipLimit !== undefined
            ? `${col.totalCount} / ${col.wipLimit}`
            : col.shownCount < col.totalCount
              ? `${col.shownCount} / ${col.totalCount}`
              : `${col.totalCount}`;
          return (
            <section
              key={col.id}
              className={col.isColumn && dropColId === col.id ? "rm-col rm-col-drop" : "rm-col"}
              data-column-id={col.id}
              data-phone-inactive={display.subGrouping === "none" && col.id !== activePhoneGroupId ? "true" : undefined}
              aria-label={col.name}
              onDragOver={(e: DragEvent) => {
                if (!col.isColumn || !dragItem || !board.canEdit) return;
                e.preventDefault();
                if (dropColId !== col.id) setDropColId(col.id);
              }}
              onDragLeave={() => { if (dropColId === col.id) setDropColId(null); }}
              onDrop={(e: DragEvent) => {
                e.preventDefault();
                setDropColId(null);
                if (!col.isColumn || !dragItem || !board.canEdit) return;
                const dropped = dragItem;
                setDragItem(null);
                if (dropped.fromColumnId !== col.id) {
                  void moveItemTo(
                    { id: dropped.id, columnId: dropped.fromColumnId, position: dropped.fromPosition, version: dropped.version },
                    col.id,
                  );
                }
              }}
            >
              <header className="rm-col-h">
                <span className="rm-col-name">{col.name}</span>
                <span className={overWip ? "rm-col-count rm-wip-over" : "rm-col-count"}>{countLabel}</span>
                <div className="rm-col-actions">
                  {col.isColumn && display.subGrouping === "none" && (
                    <KButton
                      variant="ghost"
                      sm
                      iconOnly="more"
                      label={`${col.name} options`}
                      onClick={e => {
                        openMenu(e.currentTarget, col.name, [
                          { label: "Hide column", act: () => setHiddenCols(prev => [...prev, col.id]) },
                        ]);
                      }}
                    />
                  )}
                  {addToColumn(col)}
                </div>
              </header>

              <div className="rm-col-body">
                {col.items.map(renderCard)}
                {moreInGroup(col)}
              </div>
            </section>
          );
        })}
      </div>
      {hiddenColumnList.length > 0 && (
        <aside className="rm-hidden-rail" aria-label="Hidden columns">
          <p className="rm-hidden-title">Hidden columns</p>
          {hiddenColumnList.map(col => (
            <KButton
              key={col.id}
              variant="ghost"
              sm
              label={`${col.name} (${col.totalCount})`}
              onClick={() => setHiddenCols(prev => prev.filter(id => id !== col.id))}
            />
          ))}
        </aside>
      )}
    </div>
  );

  const renderListRow = (card: RoadmapCard, idx: number, siblings: readonly RoadmapCard[]) => {
    const selected = selectedIds.includes(card.id);
    const task = hasProp("linked_task") ? card.linkedTasks[0] : undefined;
    const pr = task?.pr;
    const q = card.queue;
    const canDrag = board.canEdit && display.grouping === "column";
    const details = [
      hasProp("status") && display.grouping !== "column" && colNameMap.get(card.columnId),
      hasProp("id") && card.id,
      q?.tier && q.tier.toUpperCase(),
      q?.approval,
      q?.buildState && q.buildState.replace("_", " "),
      q?.soWhat,
      hasProp("due") && card.dueAt && `Due ${shortDate(card.dueAt)}`,
      hasProp("links") && card.blockedByCount > 0 && `Blocked (${card.blockedByCount})`,
      hasProp("links") && card.subItemsTotal > 0 && `${card.subItemsDone}/${card.subItemsTotal}`,
      card.parentTitle && `in ${card.parentTitle}`,
      hasProp("labels") && card.labels.map(l => `${l.k}=${l.v}`).join(", "),
      hasProp("labels") && card.extraLabelsCount > 0 && `+${card.extraLabelsCount}`,
      hasProp("source") && card.contentProvenance !== "person" && card.contentProvenance,
      hasProp("actor") && actorText(card.actor),
      hasProp("created") && `Created ${shortDate(card.createdAt)}`,
    ].filter(Boolean).join(" · ");
    return (
      <div key={card.id} className="so-work-row" data-roadmap-row={card.id} data-rank={idx + 1}
        data-selected={selected || undefined} data-focused={focusedId === card.id || undefined}
        draggable={canDrag}
        onDragStart={() => setDragItem({ id: card.id, fromColumnId: card.columnId, fromPosition: card.position, version: card.version })}
        onDragEnd={() => { setDragItem(null); setDropColId(null); }}
        onDragOver={e => { if (canDrag && dragItem && dragItem.id !== card.id) e.preventDefault(); }}
        onDrop={e => {
          if (!canDrag || !dragItem || dragItem.id === card.id) return;
          e.preventDefault();
          const prev = siblings[idx - 1];
          const pos = prev && prev.id !== dragItem.id ? (prev.position + card.position) / 2 : card.position - 500;
          void moveItemTo({ id: dragItem.id, columnId: dragItem.fromColumnId, position: dragItem.fromPosition, version: dragItem.version }, card.columnId, { position: pos });
          setDragItem(null);
        }}
        onClick={e => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.target as Element).closest("label, button")) return;
          e.preventDefault();
          setFocusedId(card.id);
          void openDetail(card.id);
        }}>
        <KRow href={`/roadmap/${card.id}`} title={`#${idx + 1} ${card.title}`} chip={hasProp("status") && glyph(card)}
          desc={<>
            {card.needsYou && task?.statusWord !== "Needs you" && <KChip tone="needs" word="Needs you" />}
            {pr ? <span title={pr.failedNames.length > 0 ? `Failed: ${pr.failedNames.join(", ")}` : `${pr.passedCount} passed · ${pr.failedCount} failed · ${pr.pendingCount} running`}><KChip word={pr.label} tone={pr.tone} /></span> : task && <KChip word={task.statusWord} tone={task.statusTone} />}
            {hasProp("priority") && <PriorityBars priority={card.priority} />}
            {details}
          </>}
          action={<>
            {board.canEdit && <label>
              <input type="checkbox" className="rm-check" aria-label={`Select ${card.id}`} checked={selected} onChange={() => toggleSelect(card.id)} />
            </label>}
            <KButton variant="ghost" sm iconOnly="more" label={`${card.id} menu`} onClick={e => openCardActionsMenu(e.currentTarget, card)} />
          </>}
        />
      </div>
    );
  };

  const renderListGroups = (groups: DisplayGroup[]) => (
    <div className="rm-list so-work-list so-inset" data-roadmap-list="">
      {groups.map(col => {
        const collapsed = collapsedGroups[col.id] === true;
        return (
          <section key={col.id} className="rm-group" data-group-id={col.id} aria-label={col.name}>
            <header className="rm-group-h">
              <KButton variant="ghost" sm iconOnly="chevron" aria-expanded={!collapsed}
                label={collapsed ? `Expand ${col.name}` : `Collapse ${col.name}`}
                onClick={() => setCollapsedGroups(prev => ({ ...prev, [col.id]: !collapsed }))} />
              <span className="rm-col-name">{col.name}</span>
              <KCount n={col.totalCount} />
              <span className="rm-toolbar-spacer" />
              {addToColumn(col)}
            </header>
            {!collapsed && col.items.map((item, idx) => renderListRow(item, idx, col.items))}
            {!collapsed && moreInGroup(col)}
          </section>
        );
      })}
    </div>
  );

  const renderGroups = display.layout === "list" ? renderListGroups : renderBoardGroups;

  return (
    <div className="rm-page" data-roadmap-board={board.board.id} data-roadmap-layout={display.layout}>
      <KPageHeader title={board.board.name} ctx={!empty && <KCount n={board.totalCount} />} right={!empty && newItem} />

      {((viewsMeta && viewsMeta.views.length > 0) || offerSave) && (
        <nav className="rm-views-bar" aria-label="Saved views" data-roadmap-views-bar="">
          <KButton
            sm
            variant={activeViewId === null ? "tinted" : "ghost"}
            label="All items"
            onClick={() => selectSavedView(null)}
          />
          {viewsMeta?.views.map(v => (
            <KButton
              key={v.id}
              sm
              variant={activeViewId === v.id ? "tinted" : "ghost"}
              label={v.name}
              onClick={() => selectSavedView(v)}
            />
          ))}
          {activeView && canSaveActiveView && (
            <KButton
              variant="ghost"
              sm
              iconOnly="more"
              label={`${activeView.name} view options`}
              onClick={e => {
                openMenu(e.currentTarget, activeView.name, [
                  {
                    label: "Rename view…",
                    act: () => setOverlay({
                      kind: "save-view",
                      trigger: e.currentTarget,
                      initialName: activeView.name,
                      initialShared: activeView.shared,
                      editingViewId: activeView.id,
                    }),
                  },
                  { label: "Delete view", act: () => { void deleteActiveView(); } },
                ]);
              }}
            />
          )}
          {offerSave && <KButton sm variant="ghost" label="Save view…" onClick={e => setOverlay({ kind: "save-view", trigger: e.currentTarget })} />}
        </nav>
      )}

      {isViewDirty && activeView && (
        <div className="rm-dirty-bar" role="status" data-roadmap-view-dirty="">
          <span className="rm-dirty-text">Unsaved changes to {activeView.name}</span>
          <div className="rm-dirty-actions">
            <KButton variant="ghost" sm label="Revert" onClick={() => selectSavedView(activeView)} />
            <KButton
              variant="tinted"
              sm
              label="Save as"
              onClick={e => setOverlay({
                kind: "save-view",
                trigger: e.currentTarget,
                initialName: `${activeView.name} copy`,
                initialShared: false,
                editingViewId: null,
              })}
            />
            {canSaveActiveView && (
              <KButton
                variant="tinted"
                sm
                label="Save"
                busy={savingView ? "Saving…" : false}
                disabled={savingView}
                onClick={() => { void saveActiveViewInPlace(); }}
              />
            )}
          </div>
        </div>
      )}

      <div className="rm-toolbar">
        {viewsMeta && viewsMeta.boards.length > 1 && (
          <KSelect
            sm
            aria-label="Switch board"
            value={board.board.id}
            onChange={e => { void switchBoard(e.target.value); }}
            items={viewsMeta.boards.map(b => [b.id, b.name] as const)}
          />
        )}
        {(!empty || restricted) && <>
          <form
            className="rm-search-wrap"
            onSubmit={e => {
              e.preventDefault();
              const q = queryDraft.trim();
              const next = { ...filter };
              if (q) next.q = q;
              else delete next.q;
              applyFilter(next);
            }}
          >
            <KInput
              ref={searchRef}
              type="search"
              aria-label="Filter roadmap items"
              placeholder="Search items"
              value={queryDraft}
              onChange={e => setQueryDraft(e.target.value)}
            />
          </form>
          <KButton
            variant={isFiltered ? "tinted" : "ghost"}
            sm
            lead="plus"
            label={isFiltered ? `Filter (${filterChips.length})` : "Filter"}
            onClick={e => setOverlay({ kind: "filter", trigger: e.currentTarget })}
          />
          <span className="rm-toolbar-spacer" />
          <KButton
            variant="tinted"
            sm
            label="Display"
            onClick={e => setOverlay({ kind: "display", trigger: e.currentTarget })}
          />
          <KSeg
            label="Layout"
            current={display.layout}
            items={[
              { key: "board", label: "Board" },
              { key: "list", label: "List" },
            ]}
            onChange={key => applyDisplay({ ...display, layout: key === "list" ? "list" : "board" })}
          />
        </>}
        <KButton
          variant="ghost"
          sm
          iconOnly="more"
          label="Board actions"
          onClick={e => {
            const items: Array<{ label: string; act: () => void }> = [
              { label: "Save view…", act: () => setOverlay({ kind: "save-view", trigger: e.currentTarget }) },
            ];
            if (board.canEdit) {
              items.push({ label: "Import Markdown…", act: () => setOverlay({ kind: "import", trigger: e.currentTarget }) });
              items.push({ label: "Board settings…", act: () => setOverlay({ kind: "board-settings", trigger: e.currentTarget }) });
            }
            openMenu(e.currentTarget, "Board actions", items);
          }}
        />
      </div>

      {isFiltered && (
        <div className="rm-filter-bar" aria-label="Active filters" data-roadmap-active-filters="">
          {filterChips.map(chip => (
            <span key={chip.key} className="rm-pill">
              <span>{chip.label}</span>
              <KButton variant="ghost" sm iconOnly="x" label={`Remove ${chip.label}`} onClick={chip.remove} />
            </span>
          ))}
          {!empty && <KButton variant="ghost" sm label="Clear all" onClick={() => applyFilter({})} />}
        </div>
      )}

      {ingestNotice && (ingestNotice.cappedCount > 0 || ingestNotice.failedCount > 0) && (
        <div data-roadmap-ingest-notice="">
          <KInfoLine>
            {ingestNotice.latestNote || `${ingestNotice.cappedCount + ingestNotice.failedCount} automatic roadmap items were skipped.`}
          </KInfoLine>
        </div>
      )}

      {bannerError && <KNotice>{bannerError}</KNotice>}

      {empty && (restricted
        ? <KEmpty title="No matching items" action={<KButton label="Clear filters" onClick={() => { void clearEmpty(); }} />} />
        : <KEmpty title="No roadmap items" action={newItem || <KLinkButton href="/" label="Open Work" />} />
      )}

      {!empty && display.layout === "board" && display.subGrouping === "none" && topGroups.length > 0 && (
        <div className="rm-phone-pager">
          <KSeg label="Groups" current={activePhoneGroupId}
            items={topGroups.map(c => ({
              key: c.id, label: c.name,
              count: c.id === activePhoneGroupId ? undefined : <KCount n={c.totalCount} />,
            }))}
            onChange={setPhoneGroupId} />
        </div>
      )}

      {!empty && (display.subGrouping === "none" ? renderGroups(topGroups) : (
        <div className="rm-swimlanes" data-roadmap-swimlanes={display.subGrouping}>
          {swimlanes.map(lane => (
            <section key={lane.id} className="rm-swimlane" data-swimlane={lane.id} aria-label={lane.name}>
              <header className="rm-swimlane-h">
                <span className="rm-col-name">{lane.name}</span>
                <KCount n={lane.items.length} />
              </header>
              {renderGroups(projectSwimlaneGroups(topGroups, new Set(lane.items.map(i => i.id)), display.showEmptyGroups))}
            </section>
          ))}
          {topGroups.map(moreInGroup)}
        </div>
      ))}

      {selectedIds.length > 0 && board.canEdit && (
        <div className="rm-float-bar" role="region" aria-label="Bulk actions" data-roadmap-bulk-bar="">
          <span className="rm-float-label">{selectedIds.length} selected</span>
          <KButton variant="ghost" sm iconOnly="x" label="Clear selection" onClick={() => setSelectedIds([])} />
          <KButton
            variant="tinted"
            sm
            label="Move"
            onClick={e => {
              openMenu(
                e.currentTarget,
                "Move selected items",
                board.columns.map(c => ({
                  label: c.name,
                  act: () => { void runBulk({ columnId: c.id }, `Moved ${selectedIds.length} items to ${c.name}`); },
                })),
              );
            }}
          />
          <KButton
            variant="tinted"
            sm
            label="Priority"
            onClick={e => {
              openMenu(e.currentTarget, "Set priority", ([0, 1, 2, 3] as const).map(p => ({
                label: PRIORITY_LABELS[p],
                act: () => { void runBulk({ priority: p }, `Updated priority for ${selectedIds.length} items`); },
              })));
            }}
          />
          <KButton
            variant="tinted"
            sm
            label="Archive"
            onClick={() => { void runBulk({ archive: true }, `Archived ${selectedIds.length} items`); }}
          />
        </div>
      )}

      {undoMove && selectedIds.length === 0 && (
        <div className="rm-float-bar" role="status" data-roadmap-undo-bar="">
          <span className="rm-float-label">Moved {undoMove.itemId} to {undoMove.toName}</span>
          <KButton sm label="Undo" onClick={() => { void performUndoMove(); }} />
          <KButton variant="ghost" sm iconOnly="x" label="Dismiss" onClick={() => setUndoMove(null)} />
        </div>
      )}

      {peekCard && !sheetDetail && (
        <aside className="rm-peek-card" aria-label={`Peek ${peekCard.id}`} data-roadmap-peek="">
          <div className="rm-card-top">
            <span className="rm-id">{peekCard.id}</span>
            {glyph(peekCard)}
            <span className="rm-actor">{actorText(peekCard.actor)}</span>
            <KButton variant="ghost" sm iconOnly="x" label="Close peek" onClick={() => setPeekCard(null)} />
          </div>
          <p className="rm-detail-title">{peekCard.title}</p>
          <div className="rm-chips">
            <PriorityBars priority={peekCard.priority} />
            {peekCard.projectName && <span className="rm-pill">{peekCard.projectName}</span>}
            {peekCard.labels.map(l => (
              <span key={`${l.k}=${l.v}`} className="rm-pill">{l.k}={l.v}</span>
            ))}
          </div>
          <div className="rm-form-actions">
            <KButton sm label="Open (Enter)" onClick={() => { void openDetail(peekCard.id); }} />
          </div>
        </aside>
      )}

      {sheetDetail && (
        <KOverlay
          kind="drawer"
          title={sheetDetail.item.id}
          trigger={sheetTrigger}
          onClose={() => setSheetDetail(null)}
        >
          <Suspense fallback={<KNote>Loading item…</KNote>}>
            <LazyItemDetailBody
              key={sheetDetail.item.id}
              detail={sheetDetail}
              csrf={csrf}
              inSheet
              {...(sheetIndex >= 0 ? {
                stepInfo: {
                  index: sheetIndex,
                  total: flatItems.length,
                  onPrev: () => {
                    const prev = flatItems[Math.max(0, sheetIndex - 1)];
                    if (prev) void openDetail(prev.id, sheetTrigger);
                  },
                  onNext: () => {
                    const next = flatItems[Math.min(flatItems.length - 1, sheetIndex + 1)];
                    if (next) void openDetail(next.id, sheetTrigger);
                  },
                },
              } : {})}
              showProps={showProps}
              onToggleProps={() => setShowProps(v => !v)}
              onRefresh={refreshDetail}
              onOpenItem={id => { void openDetail(id, sheetTrigger); }}
              onPromote={trigger => setOverlay({ kind: "promote", itemId: sheetDetail.item.id, trigger })}
              focusCommentSignal={focusCommentSignal}
              editSignal={editSignal}
            />
          </Suspense>
        </KOverlay>
      )}

      {overlay && (
        <Suspense fallback={null}>
          <LazyRoadmapOverlays
            overlay={overlay}
            board={board}
            schemas={schemas}
            {...(viewsMeta ? { views: viewsMeta.views } : {})}
            activeViewId={activeViewId}
            display={display}
            defaultDisplay={viewsMeta?.defaultDisplay ?? null}
            filter={filter}
            defaultRepo={filter.repo ?? null}
            csrf={csrf}
            onClose={() => setOverlay(null)}
            onDisplayChange={applyDisplay}
            onFilterChange={applyFilter}
            onSelectView={selectSavedView}
            onRequestSaveView={() => setOverlay({ kind: "save-view", trigger: null })}
            onMoved={(item, toColumnId) => { void moveItemTo(item, toColumnId); }}
            onCreated={() => {
              setOverlay(null);
              void reloadBoard();
              void loadViewsMeta(board.board.id);
            }}
            onViewsChanged={selectId => {
              void loadViewsMeta(board.board.id, selectId);
            }}
            onBoardChanged={nextBoardId => {
              if (nextBoardId && nextBoardId !== board.board.id) {
                void switchBoard(nextBoardId);
              } else {
                void reloadBoard();
                if (sheetDetail) void refreshDetail();
              }
            }}
          />
        </Suspense>
      )}

      {!empty && board.canEdit && !modalPrimaryActive && (
        <KDock>
          <KButton
            variant="primary"
            lead="plus"
            label="New item"
            onClick={e => setOverlay({ kind: "create", columnId: activePhoneGroupId || board.columns[0]?.id || "inbox", trigger: e.currentTarget })}
          />
        </KDock>
      )}
    </div>
  );
}
