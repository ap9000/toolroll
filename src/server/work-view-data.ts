/**
 * Pure non-HTML Work/Tasks view data builder (`BrowserTasksView`) extracted from `src/server/render-pages.ts`.
 */
import type { BrowserLimits, BrowserTasksView } from "../browser-workspace.js";
import { browserWorkActionHref } from "../browser-workspace.js";
import { ASKS } from "../needs-you.js";
import { projectName } from "../project.js";
import type { TaskState } from "../store.js";
import { TASK_GROUP_LABEL, TASK_STATES, workRowChip } from "../task-projection.js";
import { archivedWords } from "../tidy.js";
import { movedToRoadmapLabel, movedToRoadmapWords } from "../move-to-roadmap.js";
import type { WorkIndexItem, WorkIndexPage, WorkOrder } from "../work-index.js";
import { WORK_VIEWS, type WorkView } from "../workspace-projection.js";
import { relativeAge } from "./chrome-helpers.js";
import { taskHref } from "./http.js";
import { tasksHref } from "./retired-routes.js";
import type { Chrome } from "./screen.js";

export type WorkBoard = {
  needs: WorkIndexPage;
  queued: WorkIndexPage;
  running: WorkIndexPage;
  finished: WorkIndexPage;
};

export function buildTasksView(
  chrome: Pick<Chrome, "projects" | "project" | "projectScoped" | "chat">,
  data: {
    view: WorkView;
    projectFilter?: string;
    work: WorkIndexPage;
    previous: boolean;
    multiProject: boolean;
    now: Date;
    limits?: BrowserLimits | null;
    state?: TaskState | null;
    canPutAway?: boolean;
    lens?: string | null;
    all?: boolean;
    board?: WorkBoard | null;
    /** What waits on a person, newest or oldest raised first: carried on every link so a page's cursor keeps its order. */
    order?: WorkOrder;
  },
): BrowserTasksView {
  const layout = data.board != null ? ("board" as const) : ("list" as const);
  const query = (
    over: { view?: WorkView; cursor?: string; state?: TaskState | null; layout?: "list" | "board"; project?: string | null | "all" } = {},
  ): string => {
    const project = over.project === undefined ? (data.projectFilter ?? (data.all === true ? "all" : null)) : over.project;
    const board = (over.layout ?? layout) === "board";
    const state = over.state === undefined ? data.state ?? null : over.state;
    return tasksHref({
      scope: project === "all" ? "all" : null,
      project: project === "all" ? null : project,
      view: board ? "board" : over.view ?? data.view,
      state: board ? null : state,
      cursor: over.cursor ?? null,
      order: data.order ?? null,
    });
  };
  const href = (view: WorkView, cursor?: string, state: TaskState | null = data.state ?? null): string =>
    query({ view, ...(cursor === undefined ? {} : { cursor }), state });
  const tidyAct = (row: WorkIndexItem): { action: string; label: "Archive" | "Restore" } | null =>
    data.canPutAway !== true
      ? null
      : row.archived !== undefined
        ? { action: `${taskHref(row.rootId)}/restore`, label: "Restore" }
        : row.liveRunId !== null || row.unfinishedRunId !== null || row.status.views.includes("running")
          ? null
          : { action: `${taskHref(row.rootId)}/archive`, label: "Archive" };
  const returnTo = href(data.view, undefined);
  const current = WORK_VIEWS.find(one => one.key === data.view)!;
  const filtered = (data.state ?? null) !== null;
  const projectOf = (row: WorkIndexItem): string | null =>
    data.multiProject || row.repo === null ? (row.repo === null ? "Unplaced" : projectName(row.repo)) : null;
  const tabs = WORK_VIEWS.filter(one => one.key !== "archived").map(one => ({
    key: one.key,
    label: one.label,
    href: href(one.key),
    count: data.work.totals[one.key],
    active: one.key === data.view,
  }));
  const known = chrome.projects ?? [];
  const lens = data.lens === undefined ? chrome.project : data.lens;
  const projects =
    known.length < 2
      ? null
      : [
          { key: "", label: "All", href: query({ project: "all" }), active: lens === null },
          ...known.map(one => ({ key: one.path, label: one.name, href: query({ project: one.path }), active: lens === one.path })),
        ];
  type TaskRow = BrowserTasksView["rows"][number];
  const rowOf = (row: WorkIndexItem & Pick<TaskRow, "diff" | "blocked"> & { progress?: string }): TaskRow => {
    const act = tidyAct(row);
    const tidy = act === null ? null : { action: act.action, label: act.label, returnTo };
    const chip = workRowChip(row);
    if (row.movedToRoadmap !== undefined) {
      const label = movedToRoadmapLabel(row.movedToRoadmap.itemId);
      return {
        id: row.rootId,
        title: row.title,
        href: taskHref(row.rootId),
        project: projectOf(row),
        age: relativeAge(row.movedToRoadmap.at, data.now),
        status: { label, tone: "muted" as const, token: "moved-to-roadmap" },
        chip: null,
        word: { word: label, tone: "" as const },
        ask: null,
        group: "rest" as const,
        rank: 4,
        action: null,
        detail: movedToRoadmapWords({ roadmapItemId: row.movedToRoadmap.itemId, by: row.movedToRoadmap.by, reason: row.movedToRoadmap.reason }),
        problem: null,
        notes: [],
        tidy: null,
        movedToRoadmap: { itemId: row.movedToRoadmap.itemId, by: row.movedToRoadmap.by, reason: row.movedToRoadmap.reason, at: row.movedToRoadmap.at },
      };
    }
    if (row.archived !== undefined) {
      return {
        id: row.rootId,
        title: row.title,
        href: taskHref(row.rootId),
        project: projectOf(row),
        age: relativeAge(row.archived.at, data.now),
        status: { label: "Archived", tone: "muted" as const, token: "archived" },
        chip: null,
        word: chip,
        ask: null,
        group: "rest" as const,
        rank: 4,
        action: null,
        detail: archivedWords(row.archived),
        problem: null,
        notes: [],
        tidy,
      };
    }
    const actionHref = browserWorkActionHref(row);
    const needsYouDetail =
      (row.status.views.includes("needs-you") || row.status.label === "Failed") &&
      !["write-scope", "approve-scope"].includes(row.primaryAction?.code ?? "") &&
      row.status.label !== "Ready" &&
      row.status.detail !== row.status.label &&
      row.status.detail !== row.familyProblem;
    return {
      id: row.rootId,
      title: row.title,
      href: taskHref(row.rootId),
      project: projectOf(row),
      age: relativeAge(row.listedAt, data.now),
      ...(row.fileOverlap ? { fileOverlap: row.fileOverlap } : {}),
      ...(row.diff ? { diff: row.diff } : {}),
      ...(row.blocked ? { blocked: true } : {}),
      status: { label: row.status.label, tone: row.status.tone, token: row.status.token },
      chip: row.chip,
      word: chip,
      ask: row.ask,
      group: row.ask ?? (row.status.rank === 1 ? "building" : "rest"),
      rank: row.status.rank,
      ...(row.check === undefined ? {} : { check: row.check }),
      action: actionHref === null || row.primaryAction === null || row.ask === null ? null : { label: row.primaryAction.label, href: actionHref },
      ...(row.review?.detail ? { reviewCheck: row.review.detail } : {}),
      detail: needsYouDetail ? row.status.detail : row.progress ?? (row.ask === null && row.status.detail !== row.status.label ? row.status.detail : null),
      problem: row.familyProblem,
      notes: (row.status.diagnostics ?? []).map(one => `${one.label} · ${one.detail}`),
      tidy,
      ...(data.canPutAway === true && row.liveRunId === null && row.unfinishedRunId === null && !row.status.views.includes("running") ? { movable: true } : {}),
    };
  };
  const rows = data.work.items.map(rowOf);
  const board =
    data.board == null
      ? null
      : (
          [
            ["needs", "Needs you", data.board.needs, "needs-you", "Nothing needs you."],
            ["queued", "Queued", data.board.queued, "queued", "Nothing queued."],
            ["running", "Running", data.board.running, "running", "Nothing running."],
            ["finished", "Finished", data.board.finished, "completed", "Nothing has finished yet."],
          ] as const
        ).map(([key, label, page, view, empty]) => ({
          key,
          label,
          count: page.totals[view],
          href: query({ view, layout: "list" }),
          empty,
          rows: page.items.map(rowOf),
        }));
  const putAwayLink = data.canPutAway === true && data.view !== "archived" ? { label: "Archive old tasks", href: "/tasks/archive" } : null;
  const toolLinks = [
    ["/?view=order", "Order the queue"],
    ["/flows", "Workflows"],
    ...(chrome.projectScoped ? [] : [["/", "Every project"]]),
    ["/ledger", "Audit log"],
  ];
  const newTaskHref = lens === null ? "/tasks/new" : `/tasks/new?project=${encodeURIComponent(lens)}`;
  const emptyNow =
    data.work.items.length > 0
      ? null
      : filtered && !data.previous
        ? { text: `No tasks are ${data.state} in this view.`, action: { label: "Show every state", href: href(data.view, undefined, null) } }
        : {
            text: data.previous ? "There are no more tasks on this page." : current.empty,
            action:
              data.view === "all" && !data.previous
                ? { label: chrome.chat === true ? "Start in chat" : "Add a task", href: chrome.chat === true ? "/chat" : newTaskHref }
                : data.view === "all"
                  ? null
                  : { label: "Show all tasks", href: href("all") },
          };
  return {
    kind: "tasks",
    layout,
    order: data.order ?? "newest",
    tabs,
    projects,
    layouts: { list: query({ layout: "list" }), board: query({ layout: "board", view: "all" }) },
    scope: lens === null ? "across all your projects" : `in ${known.find(one => one.path === lens)?.name ?? projectName(lens)}`,
    needsYou: data.work.totals["needs-you"],
    groups:
      data.view !== "all" && data.view !== "needs-you"
        ? null
        : ([...ASKS, ...(data.view === "all" ? (["building", "rest"] as const) : [])] as Array<typeof ASKS[number] | "building" | "rest">)
            .map(key => ({ key, label: TASK_GROUP_LABEL[key], count: data.work.groups[key] }))
            .filter(one => one.count > 0),
    rows,
    board,
    archived:
      data.view === "completed" || data.view === "archived"
        ? { label: "Archived", href: href("archived"), count: data.work.totals.archived, active: data.view === "archived" }
        : null,
    empty: emptyNow,
    pages: { first: data.previous ? href(data.view) : null, next: data.work.nextCursor === null ? null : href(data.view, data.work.nextCursor) },
    tools: toolLinks.map(([path, label]) => ({ label: label!, href: path! })),
    newTask: { label: "New task", href: newTaskHref },
    putAway: putAwayLink,
    ...(data.canPutAway === true && data.view !== "archived" ? { canMoveToRoadmap: true } : {}),
    limits: data.limits ?? null,
    states: [
      { label: "Any state", href: href(data.view, undefined, null), active: (data.state ?? null) === null },
      ...TASK_STATES.map(one => ({
        label: one.charAt(0).toUpperCase() + one.slice(1),
        href: href(data.view, undefined, one),
        active: data.state === one,
      })),
    ],
  };
}
