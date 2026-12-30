/** The inputs admitted for one Work visit. No requests, credentials, session objects or nonce issuers in a job. */
import type { BrowserQueueOrderView } from "../browser/views/extra-types.js";
import type { RunActivity } from "../activity-line.js";
import { browserCrewFromIndex, browserCrewOf, type BrowserWorkView } from "../browser-workspace.js";
import { buildDecideDeck, deckPage, planCardDetails, type BuildDecideDeckInput } from "../decide-deck.js";
import { diagnoseTaskDispatch, builderReadyFor, firstRunBuilderRepo } from "../dispatch.js";
import { forDisplay } from "../evidence.js";
import { forYouDelta, forYouView } from "../for-you.js";
import { terminalDiffView } from "../result-evidence-readers.js";
import { agentsForRows, waitingForTasks } from "../engine-reads.js";
import { withBuilderStep, type FirstRunStep } from "../first-run.js";
import { landedRowsOf } from "../landed-rows.js";
import { milestonesOf, parseExecutionPlanDocument } from "../plan.js";
import { projectName } from "../project.js";
import { limitsView, spendLineOf } from "../settings-data.js";
import { subagentNames } from "../spend.js";
import type { Store, TaskState } from "../store.js";
import { runActivityOf } from "../task-activity.js";
import { consentDoorOf, TASK_STATES } from "../task-projection.js";
import { readyMerges, unreadMerges } from "../ready-merges.js";
import { seenTasks, unreadNeeds } from "../thread-alerts.js";
import { openedWorkNeeds, groupedCounts, workCountsByProject, workForYou, workIndexPage, workOrderOf, type WorkIndexPage } from "../work-index.js";
import { limitWorkReuse, pageKey, providePages, readerOf, WORK_READ_REUSE_MS } from "../work-reads.js";
import { buildProgressOf, parseWorkView, type WorkView } from "../workspace-projection.js";
import { workNeeds } from "./home.js";
import { flowAsks, harnessProblemAsks, NO_HOME_ASKS, releaseAsks, setupAsks, type HomeAsks } from "./home-asks.js";
import type { ServerRuntime } from "./runtime.js";
import { workRowReads } from "./task-views.js";
import { buildTasksView } from "./work-view-data.js";

type Access = ReturnType<ServerRuntime["workAccess"]>;
export type AskInputs = {
  name: string; managed: string[]; flows: string[]; steps: FirstRunStep[] | null;
  blocked: HomeAsks["projects"]; phone: boolean;
};
type Common = {
  access: Access; project: string | null; evidenceRoot: string; asks: AskInputs | null;
};
export type ListRead = Common & {
  kind: "list"; options: NonNullable<ReturnType<typeof listOptions>>;
  role: "approver" | "viewer"; approver: boolean; swipe: boolean; welcome: boolean;
  projects: { path: string; name: string }[]; projectScoped: boolean; chat: boolean;
  crew: string[] | null; rows: boolean; account?: string; operator: boolean; localOwner: boolean; showLimits: boolean;
};
type Preview = ReturnType<NonNullable<BuildDecideDeckInput["planAuthPreview"]>>;
type DeckRead = Common & Pick<BuildDecideDeckInput, "viewer" | "surface" | "projects" | "cursor" | "order" | "withEvidence"> & {
  kind: "deck"; previews?: Map<string, Preview>;
};
type OrderRead = Common & Pick<ListRead, "projects" | "crew"> & { kind: "order"; revision: number; fragment: boolean };
export type WorkRead = ListRead | DeckRead | OrderRead;

/** Normalize the public shortcuts once, after the route and project have been admitted. */
export function listOptions(url: URL, cookie: string | undefined) {
  const query = url.searchParams, view = query.get("view"), state = query.get("state") as TaskState | null;
  if (state !== null && !TASK_STATES.includes(state)) return null;
  return {
    view: parseWorkView(view === "deck" ? "needs-you" : view === "done" ? "completed" : view),
    order: workOrderOf(url, cookie), cursor: query.get("cursor"), state,
    board: view === "board" || query.get("layout") === "board", deck: view === "deck",
    all: query.get("scope") === "all" || query.get("all") === "1", projectFilter: query.has("project"),
  };
}

/** The asks that are not tasks (held releases, workflow decisions, blocked projects, harness problems, setup). The
 * console badge counts the same ones (serve.ts askCount), so the badge, the Needs you filter and the deck agree. */
export function otherAsks(store: Store, now: Date, job: Pick<Common, "access" | "project" | "asks">): HomeAsks {
  const { access, project, asks } = job;
  if (asks === null) return NO_HOME_ASKS;
  const { name, managed, steps, blocked } = asks;
  const visible = (repo: string | null) => repo === null ? access.includeUnplaced : access.repos === null || access.repos.includes(repo);
  return {
    ...releaseAsks(store, now, access, project, true),
    // A paired iPhone decides flow cards too (companion/flow-acts.ts); its `flows` are the projects its access shows.
    flows: flowAsks(store, asks.flows, { name, approver: true }, project),
    setup: steps === null ? [] : setupAsks(withBuilderStep(steps, builderReadyFor(store, firstRunBuilderRepo(store, project, visible, managed), now)), true),
    projects: blocked ?? [],
    // A chat takes one answer at a time. A phone shows and counts its first waiting step.
    turbo: store.handle.prepare(`SELECT s.id,s.repo,s.thread_id,s.created_at FROM turbo_step s
      JOIN direct_chat_thread t ON t.id=s.thread_id AND t.repo=s.repo AND t.archived_at IS NULL
      WHERE s.state='pending' AND t.owner=? AND (? IS NULL OR s.repo=?) AND s.repo IN (SELECT value FROM json_each(?))
        AND (?=0 OR s.id=(SELECT MIN(id) FROM turbo_step WHERE thread_id=s.thread_id AND state='pending'))
      ORDER BY s.id LIMIT 50`).all(name,project,project,JSON.stringify(asks.flows),Number(asks.phone)).flatMap(r => {
      const repo = String(r["repo"]), href = "/direct-chats/" + String(r["thread_id"]);
      if (!visible(repo) || !store.accountCanAccess(name,repo)) return [];
      return [{ id:"turbo:" + String(r["id"]),repo,title:"Allow this step?",line:"Claude Direct Chat",href,at:String(r["created_at"]),action:{ label:"Open chat",href } }];
    }),
    harnessProblems: harnessProblemAsks(store, project, true, repo => store.accountCanAccess(name, repo), store.accountOf(name)?.projects === null, now, name),
  };
}

/** Work reads already batch the page's result runs and artifact rows. Verify just the small
 * stat, never the patch. Missing or stale evidence cannot supply numbers for this result. */
function resultDiff(store: Store, root: string, runId: number) {
  const file = store.artifactsFor(runId).find(one => one.kind === "diff-stat");
  if (!file || file.truncated || file.captureStatus === "failed") return;
  limitWorkReuse(); // A changed evidence file has no database revision.
  const stat = forDisplay(() => terminalDiffView([file], root)?.stat);
  if (!stat || "problem" in stat || !stat.head || stat.head !== store.getRun(runId)?.headRevision) return;
  const { additions, deletions } = stat;
  if ([additions, deletions].every(n => Number.isSafeInteger(n) && n >= 0) && (additions || deletions)) return { additions, deletions };
}

function enrich(store: Store, page: WorkIndexPage, job: ListRead, details: ReturnType<typeof workRowReads>): WorkIndexPage {
  const { access } = job;
  return { ...page, items: page.items.map(item => {
    if (item.liveRunId !== null) {
      const ref = store.lookupRef(item.activeTaskId);
      const recorded = ref === null ? null : store.latestCheckpointForRun(item.liveRunId);
      if (ref === null || recorded === null || recorded.taskRef !== ref.id) return item;
      const plan = store.currentPlanRevision(ref.id);
      if (plan !== null) limitWorkReuse(); // The checkpoint's plan document lives on disk.
      const doc = plan === null ? null : details.revisionDocOf(plan);
      const parsed = doc === null ? null : parseExecutionPlanDocument(doc.document);
      const words = new Map(parsed?.ok === true ? milestonesOf(parsed.document).map(one => [one.id, one.description] as const) : []);
      const steps = buildProgressOf(recorded.snapshot.milestones.map(one => ({ description: words.get(one.id) ?? null, state: one.state, note: one.note ?? null })));
      return steps === null ? item : { ...item, progress: steps.line, blocked: steps.stuck !== null };
    }
    if (!job.options.board && !job.options.deck && item.state === "done" && item.familyProblem === null && item.resultRunId !== null) {
      const diff = resultDiff(readerOf(store), job.evidenceRoot, item.resultRunId);
      return diff ? { ...item, diff } : item;
    }
    if (item.state !== "failed") return item;
    const family = store.taskFamilyOf(item.activeTaskId, access.repos, access.includeUnplaced);
    if (family === null || family.problem !== null) return item;
    const failure = details.failureOf(family.versions.flatMap(version => store.runsFor(version.refId)), null, false);
    return failure.kind === "reason" ? item : { ...item, status: { ...item.status, detail: failure.line } };
  }) };
}

function crewFor(store: Store, now: Date, job: ListRead | OrderRead, page?: WorkIndexPage) {
  const { project, access, crew: repos, evidenceRoot } = job;
  if (repos === null) return null;
  const lens = { ...access, repos, includeUnplaced: false };
  // A project narrows the SQL to that repo. For a roll-up, compare the whole lens, including unplaced work.
  const same = project === null ? pageKey(access, {}) === pageKey(lens, {})
    : repos.includes(project) && (access.repos === null || access.repos.includes(project));
  const options = job.kind === "list" ? job.options : null;
  const result = page && same && options?.view === "all" && options.order === "newest" && options.state === null && options.cursor === null
    ? browserCrewFromIndex(page) : browserCrewOf(store, now, lens, { project, evidenceRoot });
  const live = new Map<string, RunActivity>();
  if (result.crew.length > 0) for (const run of store.liveRuns(now)) {
    const allowed = run.repo === null ? access.includeUnplaced : (access.repos === null || access.repos.includes(run.repo));
    if (!allowed) continue;
    const family = store.taskFamilyOf(run.taskId, access.repos, access.includeUnplaced);
    if (family === null || !family.versions.some(v => v.refId === run.taskRef)) continue;
    const id = family.root.id;
    if (!live.has(id)) live.set(id, runActivityOf(store, run, now));
  }
  return { ...result, crew: result.crew.map(item => {
    const activity = live.get(item.id);
    return activity === undefined ? item : { ...item, activity };
  }) };
}

function rowFacts(store: Store, now: Date, job: ListRead, work: WorkIndexPage, seen: Set<string>, groups: readonly string[]) {
  const providerRows = job.operator || job.localOwner ? store.providerLimits() : null;
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  // spendLineOf filters at now. A clock-skewed record just ahead of it must also end reuse.
  const items = job.operator ? store.spendBetween(dayStart, new Date(now.getTime() + WORK_READ_REUSE_MS).toISOString()) : [];
  const at = now.toISOString();
  for (const item of items) if (item.at > at) limitWorkReuse(Date.parse(item.at));
  const spend = job.operator && providerRows !== null ? spendLineOf(items, providerRows, now) : null;
  const limits = providerRows === null ? null : providerRows.map(one => ({ provider: one.provider, plan: one.plan, window: one.window,
    usedPercent: one.usedPercent, reached: one.reached, resetsAt: one.resetsAt, observedAt: one.observedAt }));
  const listed = new Set(work.items.map(one => one.rootId));
  const agents = agentsForRows(store, [...work.items.map(one => ({ id: one.rootId, task: one.activeTaskId, run: one.liveRunId ?? one.unfinishedRunId ?? one.resultRunId })),
    ...groups.filter(id => !listed.has(id)).map(id => ({ id, task: id, run: null }))]);
  return { spend, limits, agents, waiting: waitingForTasks(store, work.items.map(one => one.rootId), now), landed: landedRowsOf(store, work.items),
    metadata: work.items.map(({ rootId, activeTaskId, listedAt, status, archived, movedToRoadmap, review, liveRunId, unfinishedRunId, resultRunId }) =>
      ({ rootId, activeTaskId, listedAt, archived, movedToRoadmap,
        seen: status.views.includes("needs-you") ? seen.has(activeTaskId)
          : status.views.includes("completed") && !seen.has(activeTaskId) ? false : undefined,
        threadRun: liveRunId ?? unfinishedRunId ?? resultRunId, manual: review && "manual" in review && review.manual })) };
}

export function readWork(store: Store, now: Date, job: WorkRead) {
  const { access, project, evidenceRoot } = job;
  if (job.kind === "order") {
    const { revision } = job;
    const tasks = store.queueScoped(project, now).map(one => ({ ...one, dispatch: diagnoseTaskDispatch(store, one.id, now) }));
    const owned = new Set(tasks.map(one => one.assignedRunner).filter((one): one is string => one !== null));
    const building = new Map<string, number>();
    for (const claim of store.liveClaims(project, now)) building.set(claim.runner, (building.get(claim.runner) ?? 0) + 1);
    const workers = store.listRunners().filter(one => one.retiredAt === null || owned.has(one.name)).map(one => ({
      name: one.name,
      retired: one.retiredAt !== null,
      note: one.queueNote ?? null,
      capacity: one.capacity,
      building: building.get(one.name) ?? 0,
    }));
    const view: BrowserQueueOrderView = {
      kind: "queue-order",
      projectRevision: revision,
      queueRevision: store.queueRevision(),
      workers,
      tasks: tasks.map(t => ({
        id: t.id,
        title: t.title,
        repo: t.repo,
        assignedRunner: t.assignedRunner,
        taken: t.taken,
        dispatch: t.dispatch === null ? null : { code: t.dispatch.code, headline: t.dispatch.summary, summary: t.dispatch.detail },
      })),
      allWorkersBusy: workers.every(w => w.retired || w.building >= w.capacity),
    };
    return { kind: "order" as const, view, crew: crewFor(store, now, job), fragment: job.fragment };
  }
  const details = workRowReads({ store: readerOf(store), evidenceRoot });
  const plansByTask = new Map<string, ReturnType<typeof planCardDetails>>();
  const closedDoor = (taskId: string) => {
    limitWorkReuse(); // Live approval readiness belongs to this visit.
    const scope = store.getScope(taskId);
    const door = consentDoorOf(scope, details.routeViewOf(taskId, store.lookupRef(taskId), scope, now, job.kind === "deck" ? job.viewer : job));
    if (door.open && scope && job.kind === "list" && !job.options.board && !job.options.deck) plansByTask.set(taskId, planCardDetails(scope));
    return door.open ? null : door;
  };
  if (job.kind === "deck") {
    const { viewer, surface, projects, cursor, order, previews } = job;
    const input = { store, now, evidenceRoot, project, projects, viewer, surface, ...(cursor ? { cursor } : {}), ...(order ? { order } : {}) };
    // Only the console can supply a browser's approval preview. Ask for those exact tasks, then build against
    // the same revision and clock. The phone has no browser preview or web consent door.
    if (viewer.via === "cookie") {
      const page = deckPage(input);
      const plans = page.needsPage.items.filter(item => item.primaryAction?.code === "approve-scope" || item.askGroup === "approve")
        .map(item => item.activeTaskId);
      if (plans.some(id => !previews?.has(id))) return { kind: "previews" as const, plans };
      providePages(store, new Map([[pageKey(page.access, page.options), page.needsPage]]));
    }
    // The chat tray also rebuilds this deck inside its draft write. Keep evidence reads on the standalone deck only.
    const deck = buildDecideDeck({ ...input, withEvidence: job.withEvidence === true, asks: otherAsks(store, now, job),
      ...(surface === "companion" ? {} : { closedDoor }),
      ...(previews === undefined ? {} : { planAuthPreview: (id: string) => previews.get(id) ?? null }) });
    return { kind: "deck" as const, deck };
  }
  const { options, approver, projects } = job;
  const { view, order, cursor, state } = options;
  const base = { limit: 40, project, root: evidenceRoot, order, ...(state === null ? {} : { state }) };
  const read = (view: WorkView, cursor: string | null) => enrich(store, workIndexPage(store, now, access, { ...base, view, cursor }), job, details);
  const work = read(view, cursor);
  const column = (key: WorkView) => key === view && cursor === null ? work : read(key, null);
  const board = !options.board ? null : { needs: column("needs-you"), queued: column("queued"), running: column("running"), finished: column("completed") };
  const list = buildTasksView({ projects, project, projectScoped: job.projectScoped, chat: job.chat }, {
    view, order, lens: project, all: options.all, board, work, previous: cursor !== null, state, canPutAway: approver,
    ...(options.projectFilter && project !== null ? { projectFilter: project } : {}),
    multiProject: (!board && !options.deck) || new Set(work.items.map(task => task.repo ?? "")).size > 1, now,
    limits: job.showLimits ? limitsView(store.providerLimits(), store.budgets().length === 0 ? [] : store.monthSpendCached(now).budgets,
      { project: projectName, subagent: id => subagentNames(store.handle).get(id) ?? `Subagent ${id}` }, now) : null,
  });
  const asks = otherAsks(store, now, job);
  const needs = workNeeds({ store, now, access, evidenceRoot, project, projects, chat: false, canAnswer: approver, approver,
    asksAdmitted: job.asks !== null, closedDoor, asks }, work, state !== null || cursor !== null);
  if (list.limits) limitWorkReuse(); // Live usage tiles also have their own countdowns.
  // relativeAge rounds to the nearest minute before formatting. Include board columns and non-task asks.
  const age = (iso: string) => {
    const at = Date.parse(iso);
    const minutes = Math.max(0, Math.round((now.getTime() - at) / 60_000));
    limitWorkReuse(at + minutes * 60_000 + 30_000);
  };
  for (const page of [work, ...Object.values(board ?? {})])
    for (const item of page.items) age(item.movedToRoadmap?.at ?? item.archived?.at ?? item.listedAt);
  for (const group of needs.groups) for (const row of group.rows) if (row.at != null) age(row.at);
  const asked = new Map(needs.groups.flatMap(group => group.rows).map(row => [row.id, row] as const));
  // A revision keeps the family id on the card. Its preview belongs to the active task alone.
  for (const item of work.items) {
    const need = asked.get(item.rootId);
    const plan = plansByTask.get(item.activeTaskId);
    if (need?.ask === "approve" && plan) need.plan = plan;
  }
  // Linked tasks as one item (for-you.ts). The rows stay as they were: a client that draws the groups leaves theirs out.
  // The app's poll of one project shows only its own; the page also counts every project (below).
  const linked = workForYou(store, now, access, { project: job.rows ? project : null }), grouping = (view === "all" || view === "needs-you") && !options.board && !options.deck;
  const forYou = state !== null ? null : forYouView(linked, { project, rows: needs.total, first: grouping && cursor === null,
    name: repo => !job.rows && (project !== null || access.repos?.length === 1) ? null : repo === null ? "Unplaced" : projectName(repo) });
  for (const group of forYou?.groups ?? []) {
    // The row's own act where it says more: a release's sheet, or a plan that can't take a yes yet.
    const act = asked.get(group.id)?.action;
    if (act && (group.kind === "approve" || group.kind === "other")) group.action = act;
  }
  const moved = state === null ? forYouDelta(linked, project) : 0;
  const seenHeads = new Set<string>();
  const account = job.rows ? job.account : undefined;
  const badge = account && grouping && cursor === null && state === null;
  const seen = new Set<string>();
  const tasks = account ? work.items.filter(item => item.status.views.includes("completed")
    || (!badge && item.status.views.includes("needs-you"))).map(item => ({ taskId: item.activeTaskId, at: item.listedAt })) : [];
  if (account && !badge) seenTasks(store, account, tasks, seen);
  // A ready merge is a card on the phone, so it is in the phone's figures alone.
  const merges = account && job.asks?.phone && state === null ? readyMerges(store, now, access, account, project) : [];
  const alertBadge = account && badge
    ? unreadMerges(store, account, merges) + unreadNeeds(store, account, needs.total + moved, linked, project, () => {
        const visible = work.items.filter(item => item.status.views.includes("needs-you"));
        if (visible.length !== needs.tasks || linked.groups.some(group => !visible.some(item => item.rootId === group.id)))
          return openedWorkNeeds(store, now, access, project, account, linked.groups.map(group => group.id));
        return visible.map(item => ({ taskId: item.activeTaskId, rootId: item.rootId, repo: item.repo, needs: true, at: item.listedAt }));
      }, asks.turbo, { completed: tasks, heads: seenHeads, seen })
    : undefined;
  if (alertBadge !== undefined) for (const group of forYou?.groups ?? []) group.seen = seenHeads.has(group.id);
  if (moved !== 0) {
    list.needsYou += moved;
    list.tabs = list.tabs.map(tab => tab.key === "needs-you" ? { ...tab, count: tab.count + moved } : tab);
  }
  const rows = list.rows.map(row => {
    const need = asked.get(row.id), waitsFor = linked.waits.get(row.id);
    return { ...row, ...(waitsFor === undefined ? {} : { detail: waitsFor.map(one => one.text).join(""), waitsFor }), ...(need === undefined ? {} : { need }) };
  });
  const onRows = new Set(rows.flatMap(row => row.need === undefined ? [] : [row.id]));
  const model: BrowserWorkView = {
    kind: "work", list: { ...list, rows }, needs: needs.groups.map(group => ({ ...group, rows: group.rows.filter(row => !onRows.has(row.id)) })), needsCount: needs.total, ...(forYou === null ? {} : { forYou }), project,
    projectName: project === null ? "All projects" : projects.find(one => one.path === project)?.name ?? projectName(project),
    setup: job.welcome ? "/welcome" : null,
    empty: needs.any || needs.total > 0 ? null : { title: "No tasks yet", text: "Describe a change in a sentence; an agent writes a plan for you to approve." },
    ...(job.swipe ? { swipeDecide: true as const } : {}), ...(options.deck ? { deck: true as const } : {}),
  };
  return { kind: "list" as const, view: model, crew: crewFor(store, now, job, work),
    rows: job.rows ? { ...rowFacts(store, now, job, work, seen, forYou?.groups.map(group => group.id) ?? []), alertBadge, readyMerges: merges.length } : null,
    counts: job.rows ? null : project === null && state === null ? groupedCounts(work.projects, linked) : workCountsByProject(store, now, access) };
}

export type WorkResult = ReturnType<typeof readWork>;
