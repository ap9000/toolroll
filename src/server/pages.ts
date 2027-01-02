import { advancedShownNow } from "../advanced-view.js";
import { detailShown, type LedgerEntry } from "../action-ledger.js";
import { ACTIVITY_ACTORS, activityAge, activityLimit, activityMetrics, activityScope } from "../project-activity.js";
import { admitRemoteTerminalRequest, isRemoteTerminalRequest, sendTerminalConnectionRefusal } from "../terminal-connection.js";
import { remoteAllows } from "../operate-remote.js";
import { listOptions, type ListRead, type WorkResult } from "./work-read.js";
import { askInputs, workVisit } from "./work-visit.js";
import { projectOutcomes } from '../project-outcomes.js';
import { steerControlsFor } from "../steer-controls.js";
import { canReveal, cdCommandOf, localCheckoutOf } from "../checkout-proof.js";
import { readBoundedHttpBody } from "../broker-body.js";
import { connections } from "../computer-use/native.js";
import { validPeerRequest } from "../computer-use/transport.js";
import { viewCall } from "../computer-use/view.js";
import { instanceHttpAnswer } from "../console-instance.js";
import { commandsHandler } from "../commands/registry.js";
import { handlersOf } from './handler-registry.js';
import { requestContext } from "./request-context.js";
import { termsOf } from "../design/kit.js";
import type {
  BrowserCodeMapView,
  BrowserFlakyTestsView,
  BrowserLedgerView,
  BrowserProjectBrowseView,
  BrowserProjectDetailView,
  BrowserProjectGithubView,
  BrowserProjectPickView,
} from "../browser/views/extra-types.js";
/** pages handlers, moved without changing their route bodies. */
import { createHmac,randomBytes } from "node:crypto";
import { type ServerResponse } from "node:http";
import { homedir,hostname } from "node:os";
import { dirname,join,resolve } from "node:path";
import { folderFacts,listFolder,localOrigins } from "../folder-look.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { parseApiToken,tokenLive } from "../api-tokens.js";
import { classify } from "../board.js";
import { retainBrowserAssets, serveBrowserAsset, WORKSPACE_STYLE } from '../browser-shell.js';
import { liveQuickCommand, projectCheckLevel } from '../check-levels.js';
import { suggestQuickChecks } from "../quick-checks.js";
import { checkResponse,CONSOLE_FORMS,readForm } from "../contracts/console-api.js";
import { hasForbiddenControls } from "../decision.js";
import { exportDay,ledgerExportChunks } from "../evidence-pack.js";
import { run as execRun } from "../exec.js";
import { computeGaps } from "../gaps.js";
import { LEDGER_CSV_HEADER, ledgerCsvRows } from "../ledger-csv.js";
import { agentRowOf, agentsListOf, agentFactsFor, sealedDiffOf } from "../agents-board.js";
import { computersOf, phasesOf, systemOf } from "./agents-computers.js";
import { withSessionUsage } from "../session-usage.js";
import { agentsLiveOf } from "../agents-live.js";
import { leadFiledLinks } from "./agents-live-filed.js";
import type { BrowserAgentDetail, BrowserAgentsView, BrowserBlockedProject, BrowserCheckingProject, BrowserHomeRow, BrowserProjectCloneReview, BrowserProjectRow, BrowserProjectsView } from "../browser-workspace.js";
import { getDeferredProjectBlock, isDeferredRetryPending, listDeferredProjectBlocks, requestDeferredProjectRetry } from "../deferred-project-access.js";
import { prometheusMetrics } from "../metrics.js";
import { readMonitoring } from "../monitoring-settings.js";
import { targetOf } from "../monitoring.js";
import { lstatSync } from "node:fs";
import { personalGithubOwner, createPrivateGithubRepo, cloneGithubRepo, isLargeRepo, listGithubRepos, parseGithubRepo, previewGithubRepo, type ListOutcome } from "../onboard.js";
import { admitProject,proveProjectRoot,releaseProject } from "../project-admission.js";
import { typedPasswordNow } from "../scope.js";
import {
authorizedProject,
expandHomePath,
isGitRepo,
comparisonPaths,
comparisonsOf,
folderRefusal,
type FolderComparisons,
type FolderIdentity,
type FolderSeen,
projectName
} from "../project.js";
import { publishingOf } from '../pull-request-flow.js';
import { register as registerRunner } from "../runner.js";
import { healthWords } from "../server-telemetry.js";
import type { EdgeContext,HandlerContext } from './handler-context.js';
import { serveInstallAsset } from "./pages-assets.js";
import { healthz } from "./remote-hooks.js";
import { slowRequestLines, SLOW_REQUEST_MS } from "../latency-timeline.js";
import type { ServerRuntime } from './runtime.js';
import { leadsStillAdmitted, leadTilesFor } from './agents-live-lead.js';
import { approvalFactsNow, settingsRows, viewScreen, workToolRows } from "./screen.js";
import { relativeAge as relativeAgeOf } from "./chrome-helpers.js";
import { refuse } from "./refuse.js";
import { answersInPlace,redirect,refusedInPlace,respond,safeReturn,SAFETY,taskHref } from "./http.js";
import { taskLinkOf } from "../task-link.js";
import { assignmentOf } from "../assignment.js";
import { assignmentTaskStatusOf } from "../assignment-presentation.js";
import { retiredRedirect } from "./retired-routes.js";
import { RUNNER_REGISTER } from "./settings-computers.js";
import { areaRows, areaView, codeMapStatus, fileView, openMap, searchMap, type MapStatus } from "../code-map-read.js";
import { requestRefresh } from "../code-map-store.js";
import { codeMapReport, reportRows } from "../code-map-report.js";
import type { CodeMap, MapWarning } from "../code-map-shape.js";
import { githubRepoOf } from "../pull-request-flow.js";
import { FLAKY_WINDOW_DAYS, fixTaskOf, flakyList, flakyShow, type FlakyList, type FlakyObservation, type FlakyRow } from "../flaky.js";
import { flakyCoverageWords, flakyStatusWords } from "../flaky-cli.js";
import { configBase, NAMES } from "../names.js";
import { capsViewData, shortPathOf, projectHref, unknownProject, peekWords, type AddLocalFacts, type ProblemAt, type ProjectPageTask } from "../settings-data.js";
import { githubIdentityOf, type OnboardCardState, type ProjectPeek } from "../task-projection.js";
import { type ProjectOutcomes } from "../project-outcomes.js";
import { CHECK_LEVEL_WORDS } from "../check-levels.js";
import { oneTimeTokenScreen, settingsViewScreen } from "./one-time-secret.js";
import { type Who } from "./session.js";
import { rereadBrowser } from "./live.js";
import { recentAlerts, resolveAlert } from "../alert-place.js";
import { dismissHarnessProblem } from "../harness-problems.js";
import { movedToRoadmapLabel } from "../move-to-roadmap.js";
import { workIndexPage } from "../work-index.js";
import { checkEngineResponse, ENGINE_API_VERSION, type WorkRows } from "../contracts/engine-api.js";
import { conditionalReads } from "./conditional-read.js";
import { readRunLive } from "./engine-api.js";
import { searchDirectChats } from "../direct-chat-search.js";
import { FOUND_PLACES_MAX,FOUND_REPOS_MAX,foundReposCache } from "./found-repos.js";
/** The common places in the home folder the picker offers as shortcuts (and GET /engine/projects looks in). */
const PICKER_PLACES = ["Developer", "Documents", "code", "Projects"] as const;
/** What Work borrows from the tasks handlers (tasks.ts): the queue's order page. */
export type WorkListDeps = { showOrder: (ctx: HandlerContext) => Promise<void>;
  /** Direct Chat search on "/search" (direct-chat-search.ts): the Direct Chat handlers' own admission for this request
   * (server/direct-chat.ts searchScope), or null when Direct Chat would refuse it. Absent: no Direct Chat results. */
  directChatSearchScope?: (ctx: HandlerContext) => { owner: string; reachable: (repo: string) => boolean } | null };

export function createPagesHandlers(runtime: ServerRuntime, work: WorkListDeps) {
  const conditional = conditionalReads(runtime);
  const { identities, clock, lastChecks, store, visible, consoleProjects, deferredProjectVisible, blockedProjectVisible, restricted, ceiling, options, projectFamilyPeek, sendScreen, chromeFor, unscopedMode, admissionList, taskRepoOf, runVisible, evidenceRoot, workAccess, identify, liveCeiling, sessions, deletedRepos, authenticateApprover, authenticateCredential, consumeApprovalNonce, projectOf, lookupSession, firstRunStepsNow, outsideAdmissions } = runtime;

  // The filesystem browser (operator request): pick a project folder by
  // looking, not typing. CONFINED to exactly what opening allows —
  // explicit --repo mode has an enumerable list and gets no browser at
  // all; --project-root mode browses its roots; unscoped mode (trust-
  // everything, named as such) browses from the home directory.
  // Directory NAMES only, never file contents; symlinks are resolved
  // and re-checked so a link cannot walk out of the fence.
  async function projectsBrowse(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    if (who.via !== "cookie") return refuse(response, who, 403, "browsing feeds a browser session's act");
    const browseRoots =
      ceiling.roots.length > 0 ? [...ceiling.roots] : unscopedMode ? [identities.hot(homedir())] : [];
    if (browseRoots.length === 0) {
      return refuse(response, who, 404, "this server was configured with an explicit repo list — the openable projects are all on the projects page", "/projects");
    }
    const asked = url.searchParams.get("at") ?? browseRoots[0] as string;
    const within = (path: string) => browseRoots.some(root => path === root || path.startsWith(`${root}/`));
    // Spelled outside every root: refused before anything is read. Inside, the look resolves links and checks again.
    if (!within(resolve(asked))) {
      return refuse(response, who, 403, "that path is outside what this server may browse", "/projects/browse");
    }
    // Read off the console's thread (folder-look.ts): a folder that doesn't answer never freezes the console.
    const looked = await listFolder(asked, browseRoots, { ...(options.folderLook === undefined ? {} : { runner: options.folderLook }), ...(options.folderLookMs === undefined ? {} : { deadlineMs: options.folderLookMs }) });
    if (!looked.ok) {
      return looked.why === "no-answer"
        ? refuse(response, who, 503, "This folder didn't answer. It may be on a drive that's disconnected, or waiting on macOS. Try again in a moment.", "/projects")
        : refuse(response, who, 404, "that directory cannot be read", "/projects/browse");
    }
    const canonical = looked.value.at;
    if (canonical === null || !within(canonical)) {
      return refuse(response, who, 403, "that path is outside what this server may browse", "/projects/browse");
    }
    // The look kept only folders inside a root; checked here again, as before.
    const entries = looked.value.entries
      .filter(one => within(one.path))
      .sort((a, b) => Number(b.git) - Number(a.git) || a.name.localeCompare(b.name))
      .slice(0, 200);
    const root = browseRoots.find(one => canonical === one || canonical.startsWith(`${one}/`)) as string;
    const parent = canonical === root ? null : canonical.slice(0, canonical.lastIndexOf("/")) || root;
    const registered = new Set(store.listProjects().filter(one => visible(one.path)).map(one => one.path));
    return sendScreen(response, 200, viewScreen("Choose a folder", projectBrowseViewData({ at: canonical, root, roots: browseRoots, parent, entries, registered }), { chrome: chromeFor(who.session.project, "projects") }));
  }

  // The signed-in gh account's repositories, OFFERED instead of typed
  // (operator request): read-only listing through the same hardened gh
  // runner onboarding uses, every identity re-parsed strictly, and each
  // row carries exactly ONE honest action — open (already a project
  // here), add (a clone under a root this server may serve, never yet
  // opened), or the EXISTING preview-and-password clone ceremony.
  // Approver only: a viewer has no business enumerating private
  // repository names.
  async function projectsGithub(ctx: HandlerContext): Promise<void> {
    const { who, response } = ctx;
    if (store.isDemo()) return refuse(response, who, 403, "the sandbox never talks to GitHub");
    // The last listing (docs/plans/get-side-effects.md): List repositories posts; opening the page asks GitHub nothing.
    const listed = lastChecks.known<Awaited<ReturnType<typeof listGithubRepos>>>("github-repos")?.value ?? null;
    // What this machine already has, matched by the clone's own recorded
    // origin — registered projects first, then the immediate children of
    // the configured roots. Identities are compared case-insensitively
    // (GitHub's rule); the FIRST match wins.
    const localByIdentity = new Map<string, string>();
    const registered = new Set<string>();
    for (const project of store.listProjects()) if (visible(project.path)) registered.add(project.path);
    // Roots are walked ONLY when there are listed repos to match against
    // (finding 1), at most 400 folders a root. Every read runs off the
    // console's thread (folder-look.ts): a folder that doesn't answer
    // leaves its copies unmatched and the page says so.
    const roots = listed !== null && listed.ok && listed.repos.length > 0 ? [...ceiling.roots] : [];
    let localUnanswered = false;
    if (registered.size > 0 || roots.length > 0) {
      const looked = await localOrigins([...registered], roots, { ...(options.folderLook === undefined ? {} : { runner: options.folderLook }), ...(options.folderLookMs === undefined ? {} : { deadlineMs: options.folderLookMs }) });
      if (looked.ok) {
        const children = looked.value.found.filter(one => roots.some(root => one.path.startsWith(`${root}/`)));
        for (const one of [...looked.value.registered.filter(row => registered.has(row.path)), ...children]) {
          const identity = githubIdentityOf(one.url ?? "");
          if (identity !== null && !localByIdentity.has(identity.toLowerCase())) localByIdentity.set(identity.toLowerCase(), one.path);
        }
      } else {
        localUnanswered = looked.why === "no-answer";
      }
    }
    return sendScreen(response, 200, viewScreen("Add from GitHub", projectGithubViewData({
      listed,
      local: localByIdentity,
      registered,
      cloneReady: ceiling.roots.length > 0,
      openProject: who.via === "cookie" ? who.session.project ?? null : null,
      localUnanswered,
      now: clock(),
    }), { chrome: chromeFor(who.via === "cookie" ? who.session.project : null, "projects") }));
  }

  // List repositories / Refresh list: ask the GitHub CLI signed in on this machine, then show the page.
  async function projectsGithubList(ctx: HandlerContext): Promise<void> {
    const { who, response } = ctx;
    if (store.isDemo()) return refuse(response, who, 403, "the sandbox never talks to GitHub");
    await lastChecks.run("github-repos", () => (options.ghList ?? listGithubRepos)());
    return redirect(response, "/projects/github");
  }
  async function projectsIndex(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    return void projectsScreen(response, who, url.searchParams.get("said"), 200, safeReturn(url.searchParams.get("return")), "said");
  }

  // Work (the one-workspace plan S2a): the Tasks list and what needs this person on one screen, for every account that may
  // read tasks, through Work's own collection admission (a project-limited account and a token read their own projects'
  // rows; there is no redirect, so /tasks → / never loops). The selected task (`?task=`) is never read here: the page
  // reads it through the task's own page, whose resource admission decides. A first run with nothing filed yet, and
  // no chat step waiting for an answer, keeps its checklist in the chat; the queue's order view is its own page.
  async function homeRedirect(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    if (url.searchParams.has("alert")) {
      const alert = who.via === "cookie" ? resolveAlert(runtime, who.name, url.searchParams.get("alert")) : null;
      if (alert?.target.place === "project" && alert.project && await authorizedProject(liveCeiling(), alert.project)) {
        const saved = store.handle.prepare("SELECT name FROM project WHERE path = ?").get(alert.project);
        const name = saved ? String(saved["name"]) : consoleProjects().includes(alert.project) ? projectName(alert.project) : null;
        if (name && ![".", "..", "pick", "github", "browse"].includes(name)) return redirect(response, projectHref(name, alert.project, true));
      }
      return redirect(response, alert?.href ?? "/");
    }
    if (url.searchParams.get("view") === "order") return work.showOrder(ctx);
    // Only Work itself: an address that names a view, a project or a task is that list, even before the first task.
    await visitList(ctx, built => {
      const stepWaits = built.view.needs.some(group => group.rows.some(row => row.id.startsWith("turbo:")));
      if (who.via === "cookie" && url.search === "" && built.view.setup !== null && !stepWaits && !store.hasAnyWork()) return redirect(response, "/chat");
      const chrome = chromeFor(ctx.project, "work", undefined, ctx.project === null && !unscopedMode ? "all" : undefined);
      sendScreen(response, 200, viewScreen("Work", built.view, { chrome, ...(url.searchParams.get("confirm") === "plan" ? { sensitive: true } : {}) }));
    });
  }

  // Search (UI revamp wave B): the ⌘K menu's "See all results". The places come from the page; the tasks here are the
  // most recent ones in view (live and archived), matched on their title and id. Reads only.
  async function searchPage(ctx: HandlerContext): Promise<void> {
    const { url, response, now } = ctx;
    const q = (url.searchParams.get("q") ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 200);
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const access = workAccess();
    const live = workIndexPage(store, now, access, { view: "all", limit: 100, root: evidenceRoot });
    const archived = workIndexPage(store, now, access, { view: "archived", limit: 40, root: evidenceRoot });
    const movedRows = words.length === 0 ? [] : (store.handle.prepare(`
      SELECT r.external_id AS task_id, t.title, r.repo, a.roadmap_item_id, a.at
      FROM task_archive a
      JOIN task_ref r ON r.id = a.task_ref AND r.backend = 'built-in'
      JOIN task t ON t.id = r.external_id
      WHERE a.roadmap_item_id IS NOT NULL AND r.revision_of IS NULL
      ORDER BY a.at DESC
      LIMIT 40
    `).all() as { task_id: string; title: string; repo: string | null; roadmap_item_id: number; at: string }[])
      .filter(one => (one.repo === null ? access.principal === "operator" && access.includeUnplaced === true : access.repos === null || access.repos.includes(one.repo)));
    const multi = new Set([...live.items.map(one => one.repo ?? ""), ...movedRows.map(one => one.repo ?? "")]).size > 1;
    const tasks = words.length === 0 ? [] : [
      ...[...live.items, ...archived.items]
        .filter(one => words.every(word => `${one.title} ${one.rootId}`.toLowerCase().includes(word)))
        .map(one => {
          const waits = one.status.views.includes("needs-you");
          const tone = one.archived !== undefined ? "" as const : waits ? "needs" as const
            : ({ attention: "needs", ready: "needs", live: "live", done: "done", problem: "failed", muted: "", neutral: "" } as const)[one.status.tone];
          return { id: one.rootId, title: one.title, href: taskHref(one.rootId), project: multi || one.repo === null ? (one.repo === null ? "Unplaced" : projectName(one.repo)) : null,
            age: relativeAgeOf(one.archived?.at ?? one.updatedAt, now), chip: { word: one.archived !== undefined ? "Archived" : waits ? "Needs you" : one.status.label, tone }, archived: one.archived !== undefined };
        }),
      ...movedRows
        .filter(one => words.every(word => `${one.title} ${one.task_id} rm-${one.roadmap_item_id}`.toLowerCase().includes(word)))
        .map(one => ({
          id: one.task_id,
          title: one.title,
          href: taskHref(one.task_id),
          project: multi || one.repo === null ? (one.repo === null ? "Unplaced" : projectName(one.repo)) : null,
          age: relativeAgeOf(one.at, now),
          chip: { word: movedToRoadmapLabel(`rm-${one.roadmap_item_id}`), tone: "" as const },
          archived: false,
        })),
    ].slice(0, 60);
    // Direct Chat turns and titles, only for a request Direct Chat itself would admit, and only that owner's chats.
    const scope = words.length === 0 ? null : work.directChatSearchScope?.(ctx) ?? null;
    const directChats = scope === null ? [] : searchDirectChats(store, { owner: scope.owner, words, reachable: scope.reachable })
      .map(hit => ({ threadId: hit.threadId, title: hit.title, snippet: hit.snippet, matched: hit.matched, href: hit.href, project: projectName(hit.repo) }));
    const view = { kind: "search" as const, q, tasks, truncated: live.nextCursor !== null || archived.nextCursor !== null, ...(directChats.length > 0 ? { directChats } : {}) };
    return sendScreen(response, 200, viewScreen("Search", view, { chrome: chromeFor(null, "none") }));
  }

  // The board's old name; bookmarks keep working. A GET-only alias, so a
  // plain 302 — never the shared 303 helper, which belongs to POST landings.
  async function morningAlias(ctx: HandlerContext): Promise<void> {
    const { response } = ctx;
    response.writeHead(302, { ...SAFETY, Location: "/" });
    response.end();
    return;
  }


  async function ledgerPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now } = ctx;
    let admitted = admissionList();
    let projects = admitted ?? consoleProjects();
    const chosen = url.searchParams.get("project") ?? "";
    if (chosen !== "" && !projects.includes(chosen)) return refuse(response, who, 403, "That project is outside your access.", "/ledger");
    const before = url.searchParams.get("before");
    if (before !== null && (!/^[1-9][0-9]{0,14}$/.test(before) || !Number.isSafeInteger(Number(before)))) return refuse(response, who, 400, "Invalid ledger cursor.", "/ledger");
    if (url.searchParams.get("format") !== "csv" && runtime.workReader && ctx.proveWork) {
      const walk = store.prepareLedgerChain(runtime.workReader);
      if (walk) {
        // A busy or failed reader proves nothing either way: the page then checks the chain itself, below.
        await walk.catch(() => {});
        if (!ctx.proveWork()) return;
        admitted = admissionList();
        projects = admitted ?? consoleProjects();
        if (chosen !== "" && !projects.includes(chosen)) return refuse(response, who, 403, "That project is outside your access.", "/ledger");
      }
    }
    // Events that belong to no project (sign-ins, accounts, installation policy) are an instance operator's to read.
    const query = { repos: chosen === "" ? admitted : [chosen], instance: chosen === "" && store.isInstanceOperator(who.name),
      actor: (url.searchParams.get("actor") ?? "").slice(0, 200), outcome: (url.searchParams.get("outcome") ?? "").slice(0, 100),
      source: url.searchParams.get("source") ?? "", taskId: (url.searchParams.get("task") ?? "").slice(0, 200) };
    if (url.searchParams.get("format") === "csv") {
      const generation = store.accountOf(who.name)?.generation;
      // Descending immutable IDs pin the export at its first read; later
      // arrivals cannot duplicate or extend it. Yield between bounded pages
      // and honor backpressure/disconnects, so exports cannot fill memory.
      const first = store.actionLedger({ ...query, limit: 100 });
      async function* chunks() {
        yield LEDGER_CSV_HEADER;
        let page = first;
        while (page.length > 0) {
          const current = store.accountOf(who.name);
          if (current === null || current.revokedAt !== null || current.generation !== generation ||
              page.some(row => !visible(row.repo))) throw new Error("Ledger access changed during export");
          yield ledgerCsvRows(page);
          const cursor = page.at(-1)!.id;
          await yieldEventLoop();
          const next = store.actionLedger({ ...query, before: cursor, limit: 100 });
          // Pages only ever move to older entries; one that doesn't is the end.
          page = next.length > 0 && next[0]!.id < cursor ? next : [];
        }
      }
      response.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="toolroll-actions.csv"', "cache-control": "no-store", "x-content-type-options": "nosniff" });
      try { await pipeline(Readable.from(chunks()), response); }
      catch { response.destroy(); }
      return;
    }
    // v103: the chain is sealed and checked before it's shown; an operator sees the checkpoint to copy off the machine.
    const report = store.ledgerChain();
    const operator = who.via === "cookie" && store.isInstanceOperator(who.name);
    const latest = store.ledgerCheckpoints(1)[0] ?? null;
    const chainView = { ok: report.ok, entries: report.entries, through: report.through, head: report.head, unsealed: report.unsealed, problem: report.problem, checkedAt: report.checkedAt,
      latest: operator && latest !== null ? latest : null, csrf: operator ? who.session.csrf : null, today: now.toISOString().slice(0, 10) };
    const rows = store.actionLedger({ ...query, ...(before === null ? {} : { before: Number(before) }), limit: 51 });
    if (url.searchParams.get("format") === "json") return respond(response, 200, "application/json; charset=utf-8", JSON.stringify(checkResponse("ledgerPage", { chain: { ok: report.ok, entries: report.entries, through: report.through, head: report.head, problem: report.problem }, entries: rows.slice(0, 50), nextBefore: rows.length > 50 ? rows[49]!.id : null })));
    return sendScreen(response, 200, viewScreen("Audit log", ledgerViewData(rows, projects, url.searchParams, chainView), { chrome: chromeFor(chosen === "" ? null : chosen, "ledger", undefined, chosen === "" ? "all" : "project") }));
  }

  // The activity summary lives on Home now (UI revamp wave B); the old address keeps answering, as a GET alias.
  async function activityPage(ctx: HandlerContext): Promise<void> {
    const { response } = ctx;
    response.writeHead(302, { ...SAFETY, Location: "/" });
    response.end();
    return;
  }

  // A GET-only alias, a plain 302 (like morningAlias): an old address lands on the part of Agents that took it over.
  const aliasTo = (location: string) => async (ctx: HandlerContext): Promise<void> => {
    ctx.response.writeHead(302, { ...SAFETY, Location: location });
    ctx.response.end();
  };
  // System became part of Agents (UI revamp wave B): the model per phase and the computers that build.
  const systemScreen = aliasTo("/agents#models");
  // Terminals live on their own page (/term, its own bundle); the Agents area's address for them leads there.
  const agentsTerminals = aliasTo("/term");

  // Peek became the Agents board: one place to check on every running agent (agents-board.ts).
  async function peekPage(ctx: HandlerContext): Promise<void> {
    return redirect(ctx.response, "/agents");
  }

  /** What the board says after a Reply or a steer, in fixed words (never text from the address). */
  const AGENT_SAID: Record<string, { tone: "info" | "error"; text: string }> = {
    replied: { tone: "info", text: "Reply sent. The agent reads it at its next check." },
    steered: { tone: "info", text: "Note saved. The agent can read it when it next checks for notes." },
    "steer-ended": { tone: "error", text: "That attempt ended before your note, so nothing was sent. Your note is kept below." },
    "steered-next": { tone: "info", text: "Note saved for the task’s next attempt." },
    "steer-next-finished": { tone: "error", text: "This task is finished, so there's no next attempt to send it to. Your note is kept below." },
    "steer-invalid": { tone: "error", text: "That note will not store. Your note is still in the box." },
    "steer-stale": { tone: "error", text: "That form was already used. Your note is still in the box — send it again." },
    "reply-closed": { tone: "error", text: "That question was already answered." },
    "reply-stale": { tone: "error", text: "This attempt ended before your reply, so nothing was sent." },
    "reply-invalid": { tone: "error", text: "Write a reply of up to 1,500 characters." },
    "steer-no-notes": { tone: "error", text: "This agent takes no notes right now, so nothing was sent. Stop it to change its course." },
    stopping: { tone: "info", text: "Stopping. The work so far is kept." },
    pausing: { tone: "info", text: "Pausing. It stops at the end of its current step." },
    "pausing-with-note": { tone: "info", text: "Pausing. Your note goes to it as soon as it stops." },
    "pause-note-stale": { tone: "error", text: "That form was already used, so your note was not sent. It is still in the box — send it again." },
    resuming: { tone: "info", text: "Resuming. It carries on where it stopped." },
    revealed: { tone: "info", text: "Shown in Finder." },
    "reveal-refused": { tone: "error", text: "That checkout couldn't be shown: it isn't this attempt's running checkout on this computer any more." },
    "reveal-mac-only": { tone: "error", text: "Show in Finder works on a Mac. Copy the command instead." },
    "reveal-failed": { tone: "error", text: "Finder didn't show it. The path is above; copy the command instead." },
  };

  /**
   * The opened agent's head (docs/plans/one-page-task-and-agent.md): its task's status in the task page's own words and
   * that status's one action as a link to the task page tab holding its form, and where this run opens there — a
   * result (the shared predicate: a finished builder or scout run) on the Result tab at this run, a plan on the Plan
   * tab, anything else on its record.
   */
  function agentTaskHeadOf(taskId: string, runId: number, live: boolean, access: ReturnType<typeof workAccess>, now: Date): Pick<BrowserAgentDetail, "task" | "open"> {
    const family = store.taskFamilyOf(taskId, access.repos, access.includeUnplaced);
    const root = family?.root.id ?? taskId;
    const versionOf = (id: string): string => family !== null && id !== family.current.id ? `version=${encodeURIComponent(id)}&` : "";
    const run = store.getRun(runId);
    const open = live || run === null ? null
      : run.finishedAt !== null && (run.role === "builder" || run.role === "scout") ? { label: run.role === "scout" ? "Report" : "Result", href: taskLinkOf({ task: root, revision: family !== null && taskId !== family.current.id ? taskId : null, run: runId }) }
      : run.role === "planner" ? { label: "Plan", href: `${taskHref(root)}?${versionOf(taskId)}tab=plan` }
      : { label: "Record", href: `/r/${runId}?record=1` };
    let task: BrowserAgentDetail["task"] = null;
    try {
      const assignment = family === null ? null : assignmentOf(store, family.current.id, now, access, evidenceRoot);
      if (assignment !== null) {
        const words = assignmentTaskStatusOf(assignment);
        const wants = words.primaryAction?.href ?? "";
        // A result to review is on the Result tab; everything else the task page heads with (the approval, a retry…).
        const href = /^\/review\?result=|[?&]result=|^\/t\/[^?#]+\?(?:[^#]*&)?tab=result\b/.test(wants) ? taskLinkOf({ task: root, result: true }) : taskHref(root);
        task = { headline: words.headline, sentence: words.sentence, tone: words.tone, action: { label: words.primaryAction?.label ?? "Open task", href } };
      }
    } catch { task = null; }
    return { task, open };
  }

  /** After a retire: fixed words naming a computer the store knows as retired (never text from the address). */
  function retiredSaid(name: string | null): NonNullable<BrowserAgentsView["computerSaid"]> | null {
    if (name === null) return null;
    const known = store.listRunners().find(one => one.name === name && one.retiredAt !== null);
    return known === undefined ? null : { tone: "info", text: `${known.name} is retired. It takes no more work; tasks reserved for it wait until you move them.` };
  }

  // The Agents board (one place to check on running agents): rows by state, and the opened agent's live view.
  async function agentsPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const now = clock();
    const access = workAccess();
    const asked = url.searchParams.get("run");
    // The Live grid only watches (docs/plans/agents-view.md §3): it branches off before an opened agent is built, so
    // viewing it never marks a run seen, takes a watch or offers a composer — a reload of ?view=live&run=… included.
    const watching = url.searchParams.get("view") === "live";
    // Live is a browser session's only, like its reads (no token sees the grid).
    if (watching && who.via !== "cookie") return respond(response, 403, "text/plain; charset=utf-8", "The Live view is for a signed-in browser.");
    let selected: BrowserAgentDetail | null = null;
    if (!watching && asked !== null && /^[1-9][0-9]{0,9}$/.test(asked)) {
      const run = store.getRun(Number(asked));
      const facts = run === null || !runVisible(run) ? null : agentFactsFor(store, run.id, access, who.name);
      if (facts !== null) {
        // Opening a finished agent is viewing it: the shell says so with a keyed POST /agents/seen (easy-start N1: a page
        // load never writes), which leaves this person's unread Done.
        const live = facts.outcome === null;
        const composer = live ? steerControlsFor(store, facts.taskId, facts.runId, now, who.role === "approver") : null;
        const sealed = live ? null : sealedDiffOf(store, evidenceRoot, facts.runId);
        // A reply's own word first; otherwise the note that the agent asked past the questions cap.
        const said = AGENT_SAID[url.searchParams.get("said") ?? ""] ?? (facts.questionNote === null ? null : { tone: "info" as const, text: facts.questionNote });
        selected = {
          ...agentRowOf(store, facts, now, evidenceRoot), live,
          question: live && facts.question !== null ? { ...facts.question, action: `${taskHref(facts.taskId)}/reply` } : null,
          // The conversation's window: its notes answer anywhere; its transcript only from the machine that runs it (the window says so).
          transcript: `/r/${facts.runId}?fragment=transcript&shape=records`,
          // The live look at its checkout needs this machine's runner — the one running it — and pool, as the run page's does.
          peek: live && options.localRunner !== undefined && run!.runner === options.localRunner && options.poolRoot !== undefined ? `/r/${facts.runId}?fragment=peek` : null,
          files: (sealed?.files ?? []).slice(0, 30).map(one => ({ path: one.path, added: one.additions, removed: one.deletions })),
          filesMore: Math.max(0, (sealed?.fileCount ?? 0) - 30),
          // A note goes only to an attempt that reads notes (steer-controls.ts); the composer says what it takes.
          steer: composer?.steer ?? null,
          controls: composer?.controls ?? null,
          checkout: (() => {
            if (!live || who.role !== "approver" || store.isDemo()) return null;
            const proof = localCheckoutOf(store, facts.runId, { runner: options.localRunner, poolRoot: options.poolRoot }, now);
            // Show in Finder only where it can work (a Mac); elsewhere the path and the command stand alone.
            return proof.ok ? { path: proof.path, cd: cdCommandOf(proof.path), reveal: canReveal(options.revealPath !== undefined) ? `/r/${facts.runId}/reveal` : null } : null;
          })(),
          canAct: who.role === "approver" && !store.isDemo(),
          taskHref: taskHref(facts.taskId),
          // The run's own address: a finished result opens on its result page, anything else on its record.
          resultHref: live ? null : `/r/${facts.runId}`,
          ...agentTaskHeadOf(facts.taskId, facts.runId, live, access, now),
          room: `agent:${facts.runId}`, said,
        };
      }
    }
    // The Live grid is drawn in the browser from its own read-only reads (agents-live-view.tsx): no board facts here.
    if (watching) {
      const view: BrowserAgentsView = { kind: "agents", groups: [], selected: null, lanes: null, empty: null, live: true };
      return sendScreen(response, 200, viewScreen("Agents", view, { chrome: chromeFor(project, "runs") }));
    }
    const groups = agentsListOf(store, now, access, who.name, evidenceRoot);
    // The installation's parts (what /fleet and /system showed) are for a person with access to all of it, as those
    // pages were; a project-limited person sees their own agents only.
    const installation = !restricted();
    const windowAsked = url.searchParams.get("window");
    const view: BrowserAgentsView = { kind: "agents", groups, selected, lanes: null,
      empty: groups.length === 0 ? "No agents in the last day. They show here the moment one starts." : null,
      window: windowAsked === "30m" || windowAsked === "2h" ? windowAsked : "24h",
      ...(selected !== null || !installation ? {} : {
        computers: computersOf(store, now, visible, who.via === "cookie" && who.role === "approver" && !store.isDemo()),
        phases: phasesOf(store, project),
        system: systemOf(store, project, one => project === null || one.repo === project || identities.hot(one.repo) === identities.hot(project), visible),
        computerSaid: retiredSaid(url.searchParams.get("retired")),
      }),
      terminals: who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.isInstanceOperator(who.name) };
    // The list reads itself while something builds, as /system did (forms being edited are kept); an opened agent
    // follows its own room instead.
    const refreshSeconds = selected !== null ? undefined : store.liveClaims(null, now).length > 0 ? 10 : installation ? 60 : undefined;
    return sendScreen(response, 200, viewScreen("Agents", view, { chrome: chromeFor(project, "runs"), ...(refreshSeconds === undefined ? {} : { refreshSeconds }) }));
  }

  // Fleet became the computers on Agents (UI revamp wave B), and those are Settings → Computers now (settings plan F2):
  // register, retire, reserved work and notes are there.
  const fleetPage = aliasTo("/settings/computers?section=builders");

  async function ledgerExport(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response, now } = ctx;
    const from = exportDay(url.searchParams.get("from")), last = exportDay(url.searchParams.get("to"));
    if (from === null || last === null) return refuse(response, who, 400, "Choose a start and end day.", "/ledger");
    const to = new Date(Date.parse(last) + 86_400_000).toISOString();
    if (to <= from || Date.parse(to) - Date.parse(from) > 366 * 86_400_000) return refuse(response, who, 400, "Choose a range of a year or less, ending on or after its start.", "/ledger");
    const access = workAccess();
    store.recordAction({ at: now.toISOString(), actor: who.name, repo: null, taskId: null, runId: null, action: "ledger exported", outcome: "exported", source: "access",
      detail: `${from.slice(0, 10)} to ${last.slice(0, 10)}` });
    // A piece at a time (a page of entries, or one pack), yielding between them, and stopping if the reader's access
    // changes: their account, and the session or API token they came with (read without writing anything).
    const generation = store.accountOf(who.name)?.generation;
    const tokenId = who.via === "bearer" && who.token !== undefined ? parseApiToken(/^Bearer (so_\S+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "")?.id ?? null : null;
    const stillLive = () => {
      const current = store.accountOf(who.name);
      if (current === null || current.revokedAt !== null || current.generation !== generation) return false;
      if (who.via === "cookie") return identify(request, false)?.name === who.name;
      if (tokenId === null) return true;
      const token = store.apiTokenSecret(tokenId)?.row;
      return token !== undefined && tokenLive(token, Date.now());
    };
    // The whole walk it starts from is shared by exports in the same minute; a reader who stops reading for a minute is let go.
    const pieces = ledgerExportChunks(store, { from, to }, { repos: access.repos, instance: store.isInstanceOperator(who.name) }, access, who.name, now, evidenceRoot);
    async function* chunks() {
      for (const piece of pieces) {
        if (!stillLive()) throw new Error("Ledger access changed during export");
        yield piece;
        await yieldEventLoop();
      }
    }
    response.setTimeout(60_000, () => response.destroy());
    response.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="toolroll-audit-${from.slice(0, 10)}-to-${last.slice(0, 10)}.json"`,
      "cache-control": "no-store", "x-content-type-options": "nosniff" });
    try { await pipeline(Readable.from(chunks()), response); }
    catch { response.destroy(); }
    return;
  }

  async function menuPage(ctx: HandlerContext): Promise<void> {
    const { response, project } = ctx;
    const chrome = chromeFor(project, "menu");
    const adv = advancedShownNow();
    return sendScreen(response, 200, viewScreen("Workspace tools", {
      kind: "menu",
      sections: [
        { label: "Work tools", rows: workToolRows(chrome.projectScoped, chrome.chat, chrome.code, adv).map(r => ({ label: r.label, href: r.href, hint: r.hint })) },
        { label: "Settings", rows: settingsRows(chrome.projectScoped, chrome.settings, adv).map(r => ({ label: r.label, href: r.href, hint: r.hint })) },
      ],
    }, { chrome }));
  }

  async function capsScreen(ctx: HandlerContext): Promise<void> {
    const { response, now, project } = ctx;
    const data = project === null
      ? capsViewData(null, [], "")
      : capsViewData(store.listCapabilities(project), computeGaps(store, project, now), project, now);
    return sendScreen(
      response,
      200,
      settingsViewScreen("requirements", { kind: "caps", data }, { chrome: chromeFor(project, "caps") }),
    );
  }

  async function health(ctx: HandlerContext): Promise<void> {
    const { request, response } = ctx;
    const health = store.telemetry.snapshot();
    // Beside /healthz, for an instance operator: where the slowest recent console answers spent their time (route ids
    // and milestones only).
    const slow = slowRequestLines(store);
    return request.headers.accept?.includes('application/json')
      ? respond(response, 200, 'application/json; charset=utf-8', JSON.stringify({ ...health, slowRequests: slow }))
      : respond(response, 200, 'text/plain; charset=utf-8', `${healthWords(health)}\n${slow.length === 0 ? "" : `\nSlow console requests (over ${SLOW_REQUEST_MS} ms), newest first:\n${slow.join("\n")}\n`}`);
  }

  // v104: Prometheus metrics, for an instance operator (a scraper sends one's API token).
  async function metrics(ctx: HandlerContext): Promise<void> {
    const { response, now } = ctx;
    response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    const set = options.configDir === undefined ? null : readMonitoring(options.configDir);
    const destinations = new Map<string, string>([
      ...(set?.webhook ? [["webhook", targetOf(set.webhook.url)] as [string, string]] : []),
      ...(set?.folder ? [["folder", targetOf(set.folder.path)] as [string, string]] : []),
      ...(set?.traces ? [["traces", targetOf(set.traces.endpoint)] as [string, string]] : []),
    ]);
    return void response.end(prometheusMetrics(store, now, admissionList(), destinations));
  }

  async function ledgerCheckpoint(ctx: HandlerContext): Promise<void> {
    const { who, response, now } = ctx;
    const made = store.ledgerCheckpoint(who.name, now);
    if (made !== null && "problem" in made) return refuse(response, who, 409, `No checkpoint was made: the chain doesn't verify (${made.problem}).`, "/ledger");
    return redirect(response, made === null ? "/ledger" : `/ledger?checkpoint=${made.through}`);
  }

  async function projectsSelect(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectsSelect);
    // Session-only project switching (E2): reads the registry, writes
    // ONLY session.project — the durable upsert lives in /projects/open,
    // which stays an approver's act. This is the one project verb a
    // viewer may use.
    if (who.via !== "cookie") {
      return refuse(response, who, 403, "selecting a project is a browser session's act");
    }
    const askedPath = (body.get("path") ?? "").trim();
    // Resolved off the console's thread (project-identity.ts): a folder that doesn't answer is said, never waited on.
    const decidedOn = identities.generation();
    const picked = askedPath === "" ? null : await identities.resolveNow(askedPath);
    if (picked === "no-answer") return refuse(response, who, 503, "That project's folder didn't answer. It may be on a drive that's disconnected, or waiting on macOS. Try again in a moment.");
    const canonicalPick = picked;
    if ((askedPath !== "" && canonicalPick === null) || (canonicalPick !== null && (!visible(canonicalPick) || !(await authorizedProject(liveCeiling(), canonicalPick))))) {
      return refuse(response, who, 403, "that project is outside this console's reach");
    }
    // An identity that changed during the awaits above undoes what they proved.
    if (identities.generation() !== decidedOn) return refuse(response, who, 409, "a project folder changed while this was being checked — try again");
    who.session.project = canonicalPick;
    who.session.projectRevision += 1;
    sessions.persist(who.session);
    return redirect(response, safeReturn(body.get("return")));
  }

  async function projectsRemove(ctx: HandlerContext): Promise<void> {
    const { who, response, posted, now } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectsRemove);
    // The reversible remove: off every list and the builder; tasks, results and settings stay. Deleting is
    // Settings → Project → Delete project. The same admission code as `repos remove` (project-admission.ts).
    const repo = body.get("repo") ?? "";
    if (!consoleProjects().includes(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    const released = await releaseProject(store, {
      registryFile: options.registryPath ?? null,
      path: repo,
      actor: { label: who.name, origin: "console" },
      now,
      exactPath: true,
      stillAllowed: candidate => candidate === repo && consoleProjects().includes(candidate),
    });
    if (!released.ok) {
      if (released.reason === "moved") return refuse(response, who, 409, released.message, "/settings/project");
      return redirect(response, `/settings/project?repo=${encodeURIComponent(repo)}&problem=${encodeURIComponent(`${projectName(repo)} wasn't removed: ${released.message}`)}`);
    }
    deletedRepos.add(repo);
    if (who.via === "cookie" && who.session.project === repo) { who.session.project = null; who.session.projectRevision += 1; sessions.persist(who.session); }
    return redirect(response, `/settings/project?said=${encodeURIComponent(`Removed ${projectName(repo)}. Its tasks and results stay saved.`)}`);
  }

  async function projectsRetryAccess(ctx: HandlerContext): Promise<void> {
    const { who, response, posted, now } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectsRetryAccess);
    const repo = (body.get("repo") ?? "").trim();
    const action = body.get("action") ?? "retry";
    if (repo !== "" && !blockedProjectVisible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/projects");
    const block = repo === "" ? null : getDeferredProjectBlock(store, repo);
    if (block === null) return refuse(response, who, 404, "That project is not waiting on folder access.", "/projects");
    if (block.path !== repo || !blockedProjectVisible(block.path)) return refuse(response, who, 403, "That project is outside your access.", "/projects");
    if (action === "remove") {
      const released = await releaseProject(store, {
        registryFile: options.registryPath ?? null,
        path: block.path,
        actor: { label: who.name, origin: "console" },
        now,
        exactPath: true,
        blockedRecord: { path: block.path, blockedAt: block.blockedAt },
        stillAllowed: candidate => candidate === block.path && blockedProjectVisible(candidate),
      });
      if (!released.ok) {
        if (released.reason === "moved") return refuse(response, who, 409, released.message, "/projects");
        return redirect(response, `/projects?problem=${encodeURIComponent(`${projectName(block.path)} wasn't removed: ${released.message}`)}`);
      }
      deletedRepos.add(block.path);
      if (who.via === "cookie" && who.session.project === block.path) { who.session.project = null; who.session.projectRevision += 1; sessions.persist(who.session); }
      return redirect(response, `/projects?said=${encodeURIComponent(`Removed ${projectName(block.path)}.`)}`);
    }
    if (!requestDeferredProjectRetry(store, block.path, now)) return refuse(response, who, 404, "That project is not waiting on folder access.", "/projects");
    return redirect(response, `/projects?said=${encodeURIComponent(`Checking ${projectName(block.path)} again now.`)}`);
  }

  async function harnessProblemDismiss(ctx: HandlerContext): Promise<void> {
    const { request, response, who, url, posted, now } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.harnessProblemDismiss);
    const back = safeReturn(body.get("return") ?? undefined) ?? "/";
    if (who.via !== "cookie") {
      return refuse(response, who, 403, "Dismissing a harness problem requires a signed-in session.", back);
    }
    const idMatch = /^\/harness-problems\/([1-9][0-9]*)\/dismiss$/.exec(url.pathname);
    const id = idMatch === null ? 0 : Number(idMatch[1]);
    const account = store.accountOf(who.name);
    const result = dismissHarnessProblem(store, {
      id,
      actor: who.name,
      approver: who.role === "approver",
      canAccessProject: repo => store.accountCanAccess(who.name, repo) && visible(repo),
      allowUnscoped: !restricted() && account?.projects === null,
      now,
    });
    if (!result.ok) {
      if (answersInPlace(request)) {
        return respond(response, result.status, "application/json", JSON.stringify({ outcome: "refused", words: result.message }));
      }
      return refuse(response, who, result.status, result.message, back);
    }
    if (answersInPlace(request)) {
      return respond(response, 200, "application/json", JSON.stringify({ outcome: "done", words: "Dismissed." }));
    }
    return redirect(response, back);
  }

  // Read only after admission, outside its transaction. Opening a known project can
  // refresh the choices in Settings, but never interrupts the project switcher.
  async function offerQuickCheck(ctx: HandlerContext, project: { repo: string; added: boolean }, back: string): Promise<boolean> {
    const { repo, added } = project;
    if (ctx.who.role !== "approver" || store.isDemo() || liveQuickCommand(store, repo)) return false;
    const key = `quick-checks:${repo}`;
    if (!added && !lastChecks.due(key, 60_000, clock().getTime())) return false;
    const choices = await lastChecks.run(key, () => suggestQuickChecks(repo));
    if (!added || !choices.length || !visible(repo) || liveQuickCommand(store, repo)) return false;
    if (answersInPlace(ctx.request)) {
      // The Mac's existing add notice. A person reviews and approves in the same browser form.
      const commands = choices.map(one => one.best ? one.command + " (best)" : one.command).join(", ");
      const words = `Project added. Suggested quick checks include ${commands}. Review them in the browser under Projects → Setup → Checks.`;
      respond(ctx.response, 200, "application/json", JSON.stringify({ outcome: "done", words }));
    } else {
      redirect(ctx.response, `/settings/checks?${new URLSearchParams({ repo, setup: back })}`);
    }
    return true;
  }

  async function projectsOpen(ctx: HandlerContext): Promise<void> {
    const { who, response, posted, now } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectsOpen);
    // Sessions only: a bearer caller names its project per request and has
    // no session to mutate — refusing here keeps that boundary legible.
    if (who.via !== "cookie") {
      return refuse(response, who, 403, "opening a project is a browser session's act");
    }
    const pathTyped = (body.get("path") ?? "").trim();
    // The exact-path form says its refusals in its own section (with what was typed); a row's Open says them on top.
    const at: ProblemAt = body.get("via") === "path" ? "path" : "open";
    const back = safeReturn(body.get("return"));
    // A terminal client's add (the Mac app) hears a refusal's own words in place (http.ts refusedInPlace): shape only.
    const say = (words: string, status: number) => { if (!refusedInPlace(response, status, words)) void projectsScreen(response, who, words, status, back, at, at === "path" ? pathTyped : ""); };
    // `~` is the home folder of the user this server runs as (never another user's).
    const asked = pathTyped.length === 0 ? "" : expandHomePath(pathTyped, homedir());
    if (asked === null) return say("only ~ for your own home folder works here, like ~/code/your-repo", 400);
    const decidedOn = identities.generation();
    const resolved = asked === "" ? null : await identities.resolveNow(asked);
    if (resolved === "no-answer") {
      return say("that folder didn't answer — it may be on a drive that's disconnected, or waiting on macOS; try again in a moment", 503);
    }
    const canonical = resolved;
    if (canonical === null) {
      return say(asked === "" ? "enter the path of a git repository" : `${shortPathOf(resolve(asked))} isn't a folder on this computer`, 400);
    }
    // Authorization is the ceiling, then the path must actually be a git
    // repository — validation with direct argv and a bound, never a shell.
    // Both checks apply even to configured repos: naming a directory in
    // config authorizes it; only being a repository makes it openable.
    let target = canonical;
    let outside = false;
    if (!(await authorizedProject(liveCeiling(), canonical))) {
      // Outside every projects folder: the browser twin of `toolroll repos add <path>`. It widens what agents may work
      // in, so it takes an approver signed in with a password who types it now (never a session, a remembered password
      // or a re-check), and a folder that passes the same checks the projects folder does.
      const roots = ceiling.roots;
      const outsideWords = roots.length === 0 ? "that folder isn't inside a projects folder" : `that folder isn't inside ${roots.map(shortPathOf).join(" or ")}`;
      if (at !== "path" || who.role !== "approver" || who.authority !== "full" || store.isDemo() || restricted()) {
        return say(`${outsideWords}, and only an approver signed in with a password can add one from elsewhere`, 403);
      }
      const password = body.get("password") ?? "";
      const root = await proveProjectRoot(canonical, undefined, identities.resolveNow);
      if (!root.ok) return say(root.reason === "not-git" ? "that path is not a git repository" : root.message, 400);
      // What the checkout really is, read by the bounded look (never on this thread): judged on identity, not spelling.
      const refused = await additionRefusal(root.repo);
      if (refused !== null) return say(refused.words, refused.status);
      // No password yet: the repository, proved and checked, on its own page with the password field. The projects page
      // never carries one (it would stop opening in place). Nothing is added by this answer.
      if (password === "") {
        const chrome = chromeFor(who.session.project, "projects");
        return void sendScreen(response, 200, viewScreen("Add a project from outside your projects folder", {
          kind: "project-outside-add",
          name: projectName(root.repo),
          path: root.repo,
          shortPath: shortPathOf(root.repo),
        }, { chrome, sensitive: true }));
      }
      if (!typedPasswordNow(authenticateCredential(who, password))) return say("that password didn't match", 403);
      target = root.repo;
      outside = true;
    } else {
      if (!(await isGitRepo(canonical))) return say("that path is not a git repository", 400);
      // A repository new to this console, found inside a projects folder, passes the same folder rules as any other (a
      // hidden one, Toolroll's own checkouts…). One already added or configured opens as before.
      const known = liveCeiling().repos.includes(canonical) || store.listProjects().some(one => one.path === canonical);
      if (!known) {
        const root = await proveProjectRoot(canonical, undefined, identities.resolveNow);
        if (!root.ok) return say(root.reason === "not-git" ? "that path is not a git repository" : root.message, 400);
        const refused = await additionRefusal(root.repo, true);
        if (refused !== null) return say(refused.words, refused.status);
      }
    }
    // An account limited to listed projects never widens its own list.
    if (!outside && !visible(canonical)) {
      return say("That project is outside your access.", 403);
    }
    // An identity that changed during the awaits above undoes what they proved.
    if (identities.generation() !== decidedOn) return say("a project folder changed while this was being checked — try again", 409);
    // Opening an allowed repository admits it the same way `repos add` does
    // (project-admission.ts). A co-located `up` notices the durable list and
    // connects its builder; there is no separate restart or binding step.
    // The admission asks again, inside its registry lock and its transaction, about the repo it proves: for a repository
    // from outside, that it is this very one and this person still stands as an approver with full access.
    const stillAllowed = (repo: string): boolean => identities.generation() === decidedOn && (outside
      ? repo === target && store.accountOf(who.name)?.revokedAt === null && store.accountOf(who.name)?.role === "approver" && store.accountOf(who.name)?.generation === who.session.generation && store.accountCanAccess(who.name, repo)
      : visible(repo));
    const admitted = await admitProject(store, { registryFile: options.registryPath ?? null, path: target, actor: { label: who.name, origin: "console" }, now, stillAllowed, resolveFolder: identities.resolveNow });
    if (!admitted.ok) {
      return say(admitted.reason === "not-git" ? "that path is not a git repository" : `that project is valid, but it could not be added — ${admitted.message}`, admitted.reason === "moved" ? 409 : 400);
    }
    // And once more before the session follows it.
    if (!stillAllowed(admitted.repo)) return say("a project folder changed while this was being checked — try again", 409);
    if (outside) {
      // Served at once (the builder connects it from the saved list too), and the ledger says it came from outside.
      outsideAdmissions.admit(admitted.repo);
      try {
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: admitted.repo, taskId: null, runId: null, action: PROJECT_ADDED_OUTSIDE, outcome: "added", source: "access", detail: "outside the projects folder, with a password typed now" });
      } catch { /* the registry and the project row hold the admission */ }
    }
    deletedRepos.delete(admitted.repo);
    who.session.project = admitted.repo;
    who.session.projectRevision++;
    sessions.persist(who.session);
    // The switcher (board pass) opens a project from any screen and
    // returns there — a same-site path only, never an off-site road.
    if (await offerQuickCheck(ctx, admitted, back)) return;
    return redirect(response, back);
  }

  // Runner lifecycle, brought in from the terminal behind the same
  // password step-up the console uses for every other credential-grade
  // act. Register mints a token that is shown ONCE and stored only as a
  // hash — the page that shows it renders no self-refreshing script, so
  // the token is never re-rendered.
  async function fleetRegister(ctx: HandlerContext): Promise<void> {
    const { who, request, response, posted, now } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.runnerRegister);
    if (who.via !== "cookie") return refuse(response, who, 403, "runner registration is a browser surface");
    // The demo's sandbox registers no computer: refused before its form token or any proof is looked at.
    if (store.isDemo()) return refuse(response, who, 403, "The demo doesn't register computers.", "/settings/computers");
    const name = (body.get("name") ?? "").trim();
    const capacityField = (body.get("capacity") ?? "1").trim() || "1";
    // Settings plan v2 §2.6: a refusal goes back to the register document with its safe drafts (the name and how many
    // at a time, never the password), and nothing is registered.
    const again = (problem: string, field?: "name" | "capacity"): void => {
      const query = new URLSearchParams({ problem });
      if (name !== "" && name.length <= 60 && !/[\r\n\t]/.test(name) && !hasForbiddenControls(name)) query.set("name", name);
      if (/^[0-9]{1,2}$/.test(capacityField)) query.set("capacity", capacityField);
      if (field !== undefined) query.set("field", field);
      return redirect(response, `/settings/change/register-computer?${query}`);
    };
    // One register form, one post: its nonce (bound to this person) is spent before anything else is checked, so a
    // replayed or doubled post registers nothing; the document mints a fresh one.
    if (!consumeApprovalNonce(body.get("nonce") ?? "", who.name, RUNNER_REGISTER, "")) return again("That form was already used or has expired. Nothing was registered; check the details and register again.");
    const token = body.get("token") ?? "";
    // A worker credential is minted here: a credential act, a password typed now even with Passwordless on.
    if (!authenticateCredential(who, token).ok) return again("Registering a computer takes your password, typed now. Nothing was registered.");
    if (name === "" || name.length > 60 || /[\r\n\t]/.test(name) || hasForbiddenControls(name)) return again("A computer's name is one short line, no control characters.", "name");
    const capacity = Number(capacityField);
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64) return again("Tasks at a time is a whole number from 1 to 64.", "capacity");
    const { token: minted } = registerRunner(store, { name, host: hostname(), capacity, now });
    // A one-time secret on screen: no script of any kind rides along.
    const home = "/settings/computers?section=builders";
    const tokenScreen = oneTimeTokenScreen({
      chrome: chromeFor(projectOf(who, request) ?? null, "fleet"),
      group: "computers",
      title: `${name} is registered`,
      lead: `Takes up to ${capacity} ${capacity === 1 ? "task" : "tasks"} at a time`,
      sectionId: "runner-token",
      sectionTitle: "Its token, shown once",
      token: minted,
      tokenAttr: "data-runner-token",
      note: "Only a hash is kept, so copy it now. Keep it beside the computer, in a file only you can read (0600) or a secrets manager. If it's lost, register the name again; its old claims are taken back.",
      backHref: home,
      backLabel: "Back to Computers",
    });
    return sendScreen(response, 200, tokenScreen);
  }

  async function fleetRetire(ctx: HandlerContext): Promise<void> {
    const { who, response, posted, now } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.runnerRetire);
    if (who.via !== "cookie") return refuse(response, who, 403, "runner retirement is a browser surface");
    // The demo's sandbox retires no computer: refused before any proof is looked at.
    if (store.isDemo()) return refuse(response, who, 403, "The demo doesn't retire computers.", "/settings/computers");
    const name = (body.get("name") ?? "").trim();
    // A refusal goes back to the retire document for the same computer, with nothing changed.
    const again = (problem: string): void => {
      const query = new URLSearchParams();
      if (name !== "" && name.length <= 60 && !hasForbiddenControls(name)) query.set("computer", name);
      query.set("problem", problem);
      return redirect(response, `/settings/change/retire-computer?${query}`);
    };
    const token = body.get("token") ?? "";
    if (!authenticateApprover(who, token).ok) return again("Retiring a computer takes your password. Nothing changed.");
    const retired = store.retireRunner(name, now);
    if (!retired) return again("There's no computer by that name to retire. Nothing changed.");
    return redirect(response, `/settings/computers?section=builders&said=${encodeURIComponent(`${name} is retired. It takes no more work.`)}`);
  }

  async function onboardPreview(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.onboard);
    // Repo onboarding (findings 1-39): bearer and demo refuse BEFORE any
    // gh call; the console flow exists only on root-configured serves.
    if (who.via !== "cookie") return refuse(response, who, 403, "adding repositories is a browser session's act");
    if (store.isDemo()) return refuse(response, who, 403, "the sandbox never clones");
    if (process.platform === "win32") return refuse(response, who, 403, "adding from GitHub is not supported on Windows yet");
    if (ceiling.roots.length === 0) return projectsScreen(response, who, "cloning from GitHub needs a projects folder to clone into, and this Toolroll has none", 400, "/", "link");
    const creating = body.get("create-private") === "1";
    if (creating && (!store.isInstanceOperator(who.name) || who.role !== "approver")) return refuse(response, who, 403, "Only an operator can create a repository.");
    const connection = new AbortController();
    response.once("close", () => connection.abort());
    if (response.destroyed) connection.abort();
    const input = (body.get("repo") ?? "").trim();
    const shorthand = creating && !input.includes("/");
    const shape = parseGithubRepo(shorthand ? "user/" + input : input);
    if (!shape.ok) return projectsScreen(response, who, shape.problem, 400, "/", "link");
    const account = creating ? await personalGithubOwner(connection.signal) : null;
    if (creating && !account) return projectsScreen(response, who, "Check your GitHub sign-in and try again.", 400, "/", "link");
    if (shorthand && account) shape.owner = account.login;
    // Roots by INDEX (finding 13) — a posted path is never accepted.
    const rootIndex = Number(body.get("root") ?? "0");
    const rootRaw = Number.isInteger(rootIndex) ? ceiling.roots[rootIndex] : undefined;
    if (rootRaw === undefined) return projectsScreen(response, who, "pick one of the configured roots", 400, "/", "link");
    const root = await identities.resolveNow(rootRaw);
    if (root === null || root === "no-answer") return projectsScreen(response, who, "that projects root does not resolve right now", 400, "/", "link");
    if (creating && /\.git$/i.test(shape.name)) return projectsScreen(response, who, "Give the new repository a name without .git.", 400, "/", "link");
    if (creating) {
      try {
        if (lstatSync(join(root, shape.name), { throwIfNoEntry: false })) return projectsScreen(response, who, "That folder already exists. Choose a different name or folder.", 409, "/", "link");
      } catch { return projectsScreen(response, who, "Check access to the project folder.", 400, "/", "link"); }
    }
    const createOwnerId = account?.id;
    if (account && account.login !== shape.owner) return projectsScreen(response, who, "Use your signed-in GitHub username or enter just the repository name.", 400, "/", "link");
    const previewed = createOwnerId ? { ok: true as const, preview: {
      nameWithOwner: shape.owner + "/" + shape.name, visibility: "private", diskUsageKib: 0, description: "",
    } } : await (options.ghPreview ?? previewGithubRepo)(shape.owner, shape.name);
    if (!previewed.ok) return projectsScreen(response, who, previewed.message, 400, "/", "link");
    const reparsed = parseGithubRepo(previewed.preview.nameWithOwner);
    if (!reparsed.ok) return projectsScreen(response, who, "GitHub named a repository shape this console refuses", 400, "/", "link");
    // The hook boundary is NORMALIZED like the real preview would be
    // (verification finding 2): a size that is not a nonnegative finite
    // number is unknown, and unknown is LARGE.
    const diskUsageKib =
      typeof previewed.preview.diskUsageKib === "number" && Number.isFinite(previewed.preview.diskUsageKib) && previewed.preview.diskUsageKib >= 0
        ? previewed.preview.diskUsageKib
        : null;
    const target = join(root, reparsed.name);
    if (dirname(target) !== root) return projectsScreen(response, who, "the target escaped its root — refused", 400, "/", "link");
    // The session-held record (finding 14): swept at mint, capped 3.
    const session = who.session;
    session.onboard ??= new Map();
    const cutoff = clock().getTime() - 10 * 60_000;
    for (const [key, record] of session.onboard) if (record.mintedAt < cutoff) session.onboard.delete(key);
    if (session.onboard.size >= 3) return projectsScreen(response, who, "three previews are already waiting — confirm or let one expire", 400, "/", "link");
    const nonce = randomBytes(16).toString("hex");
    session.onboard.set(nonce, {
      ...(createOwnerId ? { createOwnerId } : {}),
      nameWithOwner: previewed.preview.nameWithOwner,
      rootIndex,
      target,
      diskUsageKib,
      large: isLargeRepo({ ...previewed.preview, diskUsageKib }),
      mintedAt: clock().getTime(),
    });
    if (createOwnerId && ctx.url.searchParams.get("format") === "json") {
      return respond(response, 200, "application/json", JSON.stringify({
        nonce, nameWithOwner: previewed.preview.nameWithOwner, target, passwordRequired: who.authority === "full",
      }));
    }
    return projectsScreen(response, who, null, 200, "/", "link");
  }

  async function onboardConfirm(ctx: HandlerContext): Promise<void> {
    const { who, request, response, posted, now } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.onboard);
    // Repo onboarding (findings 1-39): bearer and demo refuse BEFORE any
    // gh call; the console flow exists only on root-configured serves.
    if (who.via !== "cookie") return refuse(response, who, 403, "adding repositories is a browser session's act");
    if (store.isDemo()) return refuse(response, who, 403, "the sandbox never clones");
    if (process.platform === "win32") return refuse(response, who, 403, "adding from GitHub is not supported on Windows yet");
    if (ceiling.roots.length === 0) return projectsScreen(response, who, "cloning from GitHub needs a projects folder to clone into, and this Toolroll has none", 400, "/", "clone");

    // CONFIRM: password, then session liveness AGAIN via lookupSession
    // (finding 22/33) — the record is consumed from the RETURNED live
    // session, synchronously, before the first await. A full session types
    // its password (or Passwordless stands in); a laptop's local owner has
    // none: inside this row's add-project admission the prover's local-owner
    // branch proves it (scope.ts proveAccountNow), whatever the field holds.
    const password = body.get("token") ?? "";
    if (!authenticateApprover(who, password).ok) {
      return projectsScreen(response, who, "cloning takes your password, typed again", 403, "/", "clone");
    }
    const cookieId = /(?:^|;\s*)standing-orders_session=([0-9a-f]{64})/.exec(request.headers.cookie ?? "")?.[1];
    const live = cookieId === undefined ? null : lookupSession(cookieId, false);
    if (cookieId === undefined || live === null) return refuse(response, who, 403, "this session ended while the form was open — sign in again");
    const nonce = body.get("nonce") ?? "";
    const record = live.onboard?.get(nonce);
    if (record === undefined || record.mintedAt < clock().getTime() - 10 * 60_000) {
      live.onboard?.delete(nonce);
      return projectsScreen(response, who, "that preview expired or was already used — preview again", 400, "/", "clone");
    }
    live.onboard?.delete(nonce); // consumed BEFORE the first await
    // Identities as this confirmation found them: the admission below re-checks against them (project-identity.ts).
    const decidedOn = identities.generation();
    if (record.large && body.get("big-ok") !== "1") {
      return projectsScreen(response, who, "that repository is large (or its size is unknown) — tick the box to clone it anyway", 400, "/", "clone");
    }
    const rootRaw = ceiling.roots[record.rootIndex];
    if (rootRaw === undefined) return projectsScreen(response, who, "the configured roots changed — preview again", 400, "/", "clone");
    const root = await identities.resolveNow(rootRaw);
    if (root === null || root === "no-answer") return projectsScreen(response, who, "that projects root does not resolve right now", 400, "/", "clone");
    if (dirname(record.target) !== root) return projectsScreen(response, who, "the configured roots changed — preview again", 400, "/", "clone");

    const connection = new AbortController();
    response.once("close", () => connection.abort());
    if (response.destroyed) connection.abort();
    const created = record.createOwnerId ? "Created " + record.nameWithOwner + " on GitHub. " : "";
    if (record.createOwnerId) {
      if (body.get("create-private") !== "1") return refuse(response, who, 403, "Review repository creation again.");
      const approved = () => !connection.signal.aborted && lookupSession(cookieId, false) === live && store.isInstanceOperator(who.name) &&
        store.accountOf(who.name)?.generation === live.generation && live.role === "approver" &&
        identities.generation() === decidedOn && clock().getTime() - record.mintedAt < 10 * 60_000;
      const recordCreation = (outcome: string) => store.recordAction({
        at: clock().toISOString(), actor: who.name, repo: null, taskId: null, runId: null,
        action: "create private GitHub repository", outcome, source: "access", detail: record.nameWithOwner,
      });
      const result = await createPrivateGithubRepo(record.nameWithOwner, record.createOwnerId, () => {
        try {
          if (!approved() || lstatSync(record.target, { throwIfNoEntry: false })) return false;
          recordCreation("requested");
          return true;
        } catch { return false; }
      }, connection.signal);
      if (result !== "refused") recordCreation(result);
      if (result === "refused") return projectsScreen(response, who, "Check the account and destination folder, then review again. Nothing was created.", 409, "/", "link");
      if (result !== "created" || !approved()) return projectsScreen(response, who, "Check GitHub for " + record.nameWithOwner + ". If it exists, choose it from the repository list to connect it.", 409, "/", "remote");
    }
    const cloned = await (options.ghClone ?? cloneGithubRepo)(record.nameWithOwner, root, async (cwd: string) => {
      const answer = await execRun("git", ["rev-parse", "--show-toplevel"], { cwd, timeoutMs: 15_000 });
      return { code: answer.code, stdout: answer.stdout };
    }, connection.signal);
    if (!cloned.ok) return projectsScreen(response, who, record.createOwnerId ? "Created " + record.nameWithOwner + " on GitHub. Choose it from existing repositories to reconnect. " + cloned.message : cloned.message, 400, "/", record.createOwnerId ? "remote" : "clone");
    // The clone answer is BOUND to the record's exact target (verification
    // finding 2): whatever produced it — the real primitive or a test
    // hook — an answer naming any other path never enrolls or opens.
    if (cloned.target !== record.target) {
      return projectsScreen(response, who, created + "the clone answered with a different path than the preview promised — refused; nothing was enrolled", 400, "/", "clone");
    }
    // authorizedProject AFTER the repository exists (finding 20).
    const clonedAt = await identities.resolveNow(cloned.target);
    const admitted = typeof clonedAt === "string" && clonedAt !== "no-answer" && (await authorizedProject(liveCeiling(), clonedAt)) ? clonedAt : null;
    if (admitted === null) {
      return projectsScreen(response, who, created + `the clone landed at ${cloned.target} but did not prove under the ceiling — it was left in place; enroll it by hand`, 400, "/", "clone");
    }
    const stillAllowed = (repo: string): boolean => !connection.signal.aborted && identities.generation() === decidedOn && visible(repo);
    const joined = await admitProject(store, { registryFile: options.registryPath ?? null, path: admitted, actor: { label: who.name, origin: "console" }, now, stillAllowed, resolveFolder: identities.resolveNow });
    if (!joined.ok) {
      return projectsScreen(response, who, created + `${cloned.target} is cloned but not added — ${joined.message}`, joined.reason === "moved" ? 409 : 400, "/", "clone");
    }
    if (!stillAllowed(joined.repo)) return projectsScreen(response, who, created + `${cloned.target} is cloned but wasn't opened — a project folder changed while it was being checked; try again`, 409, "/", "clone");
    deletedRepos.delete(admitted);
    who.session.project = admitted;
    who.session.projectRevision += 1;
    sessions.persist(who.session);
    if (record.createOwnerId && ctx.url.searchParams.get("format") === "json") {
      return respond(response, 200, "application/json", JSON.stringify({ added: admitted }));
    }
    if (await offerQuickCheck(ctx, joined, "/projects")) return;
    return projectsScreen(
      response,
      who,
      options.upConsole === true
        ? `${projectName(admitted)} is ready — the builder is connecting automatically`
        : `${admitted} is ready and open`,
      200,
      "/",
      "said",
    );
  }


  /**
   * The opener: every project inside the ceiling, most recently opened
   * first, plus repos the queue has seen — shown only when the ceiling
   * admits them — and an open-by-path field validated server-side. A
   * registry row never confers access; this page only offers what the
   * server was configured to allow.
   */
  /** The projects this person may open: the registered ones they can see, most recently opened first, then the
   * configured ones the queue has seen. A registry row never confers access. */
  function visibleProjects(): { recent: { path: string; name: string; lastOpenedAt: string }[]; candidates: string[] } {
    const recent = store.listProjects().filter(one => visible(one.path));
    const recentPaths = new Set(recent.map(one => one.path));
    const candidates = new Set<string>();
    for (const path of consoleProjects()) {
      const canonical = identities.hot(path);
      if (!recentPaths.has(canonical) && visible(canonical)) candidates.add(canonical);
    }
    return { recent, candidates: [...candidates] };
  }
  /** A cheap peek per project: one small set of COUNTs, scoped to the exact repo. */
  function peekOf(path: string, now: Date): ProjectPeek | null {
    try {
      return projectFamilyPeek(path, now);
    } catch {
      return null;
    }
  }

  async function projectsScreen(
    response: ServerResponse,
    who: Who,
    problem: string | null,
    status: number,
    returnTo = "/",
    problemAt: ProblemAt = null,
    typed = "",
  ): Promise<void> {
    if (status >= 400 && problem && response.req?.url?.startsWith("/projects/onboard-") &&
        new URL(response.req.url, "http://localhost").searchParams.get("format") === "json") {
      return respond(response, status, "application/json", JSON.stringify({ message: problem }));
    }
    const now = clock();
    const { recent, candidates } = visibleProjects();
    const open = who.via === "cookie" ? who.session.project : null;
    // Onboarding availability (findings 2/28/32/39): a cookie session on a
    // root-configured, non-demo, POSIX serve gets the live card; everybody
    // else gets the card DISABLED with the reason in words.
    const onboardState =
      restricted() || who.via !== "cookie"
        ? { enabled: false as const, why: "An instance operator adds projects." }
        : store.isDemo()
          ? { enabled: false as const, why: "the sandbox never clones — this is demo data" }
          : process.platform === "win32"
            ? { enabled: false as const, why: "adding from GitHub is not supported on Windows yet" }
            : ceiling.roots.length === 0
              ? {
                  enabled: false as const,
                  why: "Cloning from GitHub needs a projects folder to clone into, and this Toolroll has none.",
                }
              : { enabled: true as const, roots: ceiling.roots, localOwner: who.authority !== "full", record: [...(who.session.onboard?.entries() ?? [])][0] ?? null };
    const peeks: Record<string, ProjectPeek | null> = {};
    for (const one of recent) peeks[one.path] = peekOf(one.path, now);
    for (const path of candidates) peeks[path] = peekOf(path, now);
    const localFacts = {
      // The picker and adding from outside the projects folder: an approver's, from a browser (the second also
      // needs a full session and a password typed now; the handler proves it).
      pick: who.via === "cookie" && who.role === "approver" && !restricted(),
      outside: who.via === "cookie" && who.role === "approver" && who.authority === "full" && !store.isDemo() && !restricted() && !unscopedMode,
      pathValue: typed,
    };
    const blocked: BrowserBlockedProject[] = who.via === "cookie" && who.role === "approver" && !restricted()
      ? listDeferredProjectBlocks(store).filter(one => blockedProjectVisible(one.path)).map(one => ({
          path: one.path,
          name: projectName(one.path),
          shortPath: shortPathOf(one.path),
          message: one.message,
          checking: isDeferredRetryPending(one),
          canAct: who.authority === "full" && store.isInstanceOperator(who.name),
        }))
      : [];
    const blockedPaths = new Set(blocked.map(one => one.path));
    const admittedPaths = new Set([...recent.map(one => one.path), ...candidates]);
    const unavailablePaths = new Set(options.unavailableDeferredRepos?.() ?? []);
    const checking: BrowserCheckingProject[] = !restricted()
      ? (options.deferredRepos?.() ?? [])
          .filter(path => !blockedPaths.has(path) && !admittedPaths.has(path) && deferredProjectVisible(path))
          .map(path => ({
            path,
            name: projectName(path),
            shortPath: shortPathOf(path),
            ...(unavailablePaths.has(path) ? { unavailable: true } : {}),
          }))
      : [];
    const { view, title, sensitive } = projectsViewData({
      recent, candidates, open, problem, problemAt, onboard: onboardState, canCreate: who.role === "approver" && store.isInstanceOperator(who.name), peeks, returnTo,
      browsable: !restricted() && (ceiling.roots.length > 0 || unscopedMode),
      local: localFacts,
      blocked,
      checking,
    });
    return sendScreen(response, status, viewScreen(title, view, { chrome: chromeFor(open, "projects"), ...(sensitive ? { sensitive: true } : {}) }));
  }

  /** One project's reading page (/projects/<name>). A GET only reads (docs/plans/get-side-effects.md): it never
   * switches the session's project; its Open project button posts to /projects/select, which proves it again. The
   * name is found among the projects this person may open (projectsSelect's rule: visible here and inside the
   * ceiling); a name it can't see answers exactly like one that doesn't exist. */
  async function projectFound(ctx: HandlerContext, page: string): Promise<{ name: string; path: string; openedAt: string | null; ambiguous: boolean } | null> {
    const { url, who, response } = ctx;
    let name = "";
    const tail = page === "" ? "" : `/${page}`;
    try { name = decodeURIComponent(url.pathname.slice("/projects/".length, url.pathname.length - tail.length)); } catch { name = ""; }
    const { recent, candidates } = visibleProjects();
    const known = [...recent.map(one => ({ path: one.path, name: one.name, openedAt: one.lastOpenedAt as string | null })), ...candidates.map(path => ({ path, name: projectName(path), openedAt: null as string | null }))];
    const named = known.filter(one => one.name === name);
    const askedPath = url.searchParams.get("path");
    const found = askedPath !== null ? named.find(one => one.path === askedPath) ?? null : named.length === 1 ? named[0]! : null;
    const open = who.via === "cookie" ? who.session.project : null;
    if (found === null || !(await authorizedProject(liveCeiling(), found.path))) {
      const words = unknownProject(name === "" ? "by that name" : name);
      await sendScreen(response, 404, viewScreen("Not found", { kind: "not-found", path: url.pathname, title: words.title, ...(words.text === undefined ? {} : { text: words.text }) }, { chrome: chromeFor(open, "projects") }));
      return null;
    }
    return { ...found, ambiguous: named.length > 1 };
  }
  /** A project's flaky tests list and one row's history. Reads only; found exactly as the project's page is. */
  async function projectFlakyHandler(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now } = ctx;
    const found = await projectFound(ctx, "flaky");
    if (found === null) return;
    const open = who.via === "cookie" ? who.session.project : null;
    const chrome = chromeFor(open, "projects");
    const back = projectHref(found.name, found.path, found.ambiguous);
    const selfHref = projectHref(found.name, found.path, found.ambiguous, "flaky");
    const key = url.searchParams.get("row");
    if (key !== null) {
      const shown = flakyShow(store, found.path, key, now);
      if (shown === null) {
        return sendScreen(response, 404, viewScreen("Not found", { kind: "not-found", path: url.pathname, title: "Nothing is recorded for that test in this project." }, { chrome }));
      }
      return sendScreen(response, 200, viewScreen(shown.row.name, flakyRowViewData({ name: found.name, repo: found.path, back: selfHref, row: shown.row, history: shown.history, now }), { chrome }));
    }
    const days = Number(url.searchParams.get("days") ?? FLAKY_WINDOW_DAYS);
    return sendScreen(response, 200, viewScreen("Flaky tests", flakyListViewData({ name: found.name, repo: found.path, back, selfHref, list: flakyList(store, found.path, now, days), now }), { chrome }));
  }
  async function projectPageHandler(ctx: HandlerContext): Promise<void> {
    const { who, response, now } = ctx;
    const found = await projectFound(ctx, "");
    if (found === null) return;
    const open = who.via === "cookie" ? who.session.project : null;
    const path = found.path;
    // The tasks that wait on this person or run, from the board's own classification, scoped to this one project.
    const snapshot = store.boardScoped(path, now, 200, null);
    const cards = snapshot.tasks
      .filter(facts => facts.repo === path)
      .map(facts => classify(facts.blockerRepo !== null && !visible(facts.blockerRepo) ? { ...facts, blockerState: null } : facts, now))
      .filter(card => card.lane === "attention" || card.lane === "building");
    const tasks: ProjectPageTask[] = cards.slice(0, 5).map(card => ({ href: card.href, title: card.title, reason: card.reason, needs: card.lane === "attention", since: card.stalledSince }));
    const cookie = who.via === "cookie";
    let activity: { report: ProjectOutcomes | null } | null = null;
    if (store.accountCanAccess(who.name, path)) {
      try { activity = { report: projectOutcomes(store, path, now, { principal: 'operator', repos: [path] }) }; }
      catch { activity = { report: null }; }
    }
    return sendScreen(response, 200, viewScreen(found.name, projectDetailViewData({
      name: found.name, path, selfHref: projectHref(found.name, path, found.ambiguous), open: open === path, openedAt: found.openedAt,
      peek: peekOf(path, now), tasks, moreTasks: Math.max(0, cards.length - tasks.length),
      checks: cookie ? { href: `/settings/checks?repo=${encodeURIComponent(path)}`, level: CHECK_LEVEL_WORDS[projectCheckLevel(store, path).level] } : null,
      pullRequests: cookie ? { href: `/settings/pull-requests?repo=${encodeURIComponent(path)}`, on: publishingOf(store, path).on } : null,
      knowledgeHref: `/settings/knowledge?repo=${encodeURIComponent(path)}`,
      flakyHref: projectHref(found.name, path, found.ambiguous, "flaky"),
      settingsHref: restricted() ? null : `/settings/project?repo=${encodeURIComponent(path)}`,
      activity, now,
    }), { chrome: chromeFor(open, "projects") }));
  }
  /** The named project's code map address, for this account; null when it isn't one they can see. */
  async function mapProject(ctx: HandlerContext, suffix: string): Promise<{ name: string; path: string; base: string; selfHref: string } | null> {
    let name = "";
    try { name = decodeURIComponent(ctx.url.pathname.slice("/projects/".length, -suffix.length)); } catch { return null; }
    const { recent, candidates } = visibleProjects();
    const named = [...recent.map(one => ({ path: one.path, name: one.name })), ...candidates.map(path => ({ path, name: projectName(path) }))].filter(one => one.name === name);
    const asked = ctx.url.searchParams.get("path") ?? ctx.posted.get("repo");
    const found = asked !== null ? named.find(one => one.path === asked) ?? null : named.length === 1 ? named[0]! : null;
    if (found === null || !(await authorizedProject(liveCeiling(), found.path))) return null;
    return { name: found.name, path: found.path, base: `/projects/${encodeURIComponent(found.name)}/map`, selfHref: projectHref(found.name, found.path, named.length > 1) };
  }
  async function codeMapHandler(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now } = ctx;
    const open = who.via === "cookie" ? who.session.project : null;
    const found = await mapProject(ctx, "/map");
    if (found === null) {
      const words = unknownProject("by that name");
      return sendScreen(response, 404, viewScreen("Not found", { kind: "not-found", path: url.pathname, title: words.title, ...(words.text === undefined ? {} : { text: words.text }) }, { chrome: chromeFor(open, "projects") }));
    }
    const asked = url.searchParams.get("v");
    const pinned = asked !== null && /^[1-9][0-9]{0,14}$/.test(asked) ? Number(asked) : undefined;
    const status = codeMapStatus(store, found.path, iso => new Date(iso).toISOString().slice(11, 16));
    const opened = status.state === "off" || status.state === "not-available" ? null : openMap(store, found.path, pinned);
    const held = opened !== null && opened.ok ? opened : null;
    const repoed = opened !== null && !opened.ok && pinned !== undefined ? openMap(store, found.path) : null;
    const map = held ?? (repoed !== null && repoed.ok ? repoed : null);
    const canRefresh = who.via === "cookie" && who.authority !== "local-owner" && store.accountOf(who.name)?.role === "approver" && store.accountCanAccess(who.name, found.path);
    return sendScreen(response, 200, viewScreen("Code map", codeMapViewData({
      name: found.name, repo: found.path, base: found.base, selfHref: found.selfHref, status, map: map?.map ?? null, versionId: map?.version.id ?? null, remoteUrl: store.projectRemote(found.path),
      q: url.searchParams.get("q"), area: url.searchParams.get("area"), file: url.searchParams.get("file"), canRefresh, now, report: codeMapReport(store, found.path, now),
      said: url.searchParams.get("said"), problem: repoed !== null ? "The map changed. Showing the current one." : url.searchParams.get("problem"),
    }), { chrome: chromeFor(open, "projects") }));
  }
  async function codeMapRefreshHandler(ctx: HandlerContext): Promise<void> {
    const { response, who, now } = ctx;
    const found = await mapProject(ctx, "/map/refresh");
    if (found === null || !store.accountCanAccess(who.name, found.path)) return refuse(response, who, 403, "That project is outside your access.", "/projects");
    const said = requestRefresh(store, found.path, who.name, now);
    return redirect(response, `${found.base}?said=${encodeURIComponent(said === "queued" ? "Queued. Main is checked on the next pass." : "Already queued.")}`);
  }
  async function instanceEdge(ctx: EdgeContext): Promise<void> {
    const { request, response, url } = ctx;
    const secret = options.instanceSecret?.() ?? null;
    if (secret === null) return respond(response, 404, "application/json; charset=utf-8", JSON.stringify({ error: "not-up" }));
    // Bound to what THIS console saw as the receiving end of this very connection — never the Host header.
    const answer = instanceHttpAnswer(secret, url.searchParams.getAll("c").length === 1 ? url.searchParams.get("c") : null, { address: request.socket.localAddress, port: request.socket.localPort });
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Length", Buffer.byteLength(answer.body));
    return respond(response, answer.status, "application/json; charset=utf-8", answer.body);
  }

  async function healthzEdge(ctx: EdgeContext): Promise<void> {
    const { response, method } = ctx;
    return healthz(store, response, method === 'HEAD', options.draining?.() === true);
  }

  // Earlier builds' bundles, kept beside the database for tabs opened before an upgrade (browser-shell.ts).
  const retainedAssets = options.browserAssetCache === undefined ? null : retainBrowserAssets(options.browserAssetCache);
  async function browserAsset(ctx: EdgeContext): Promise<void> {
    const { request, response, url } = ctx;
    serveBrowserAsset(request, response, url.pathname, retainedAssets);
  }

  async function workspaceStyle(ctx: EdgeContext): Promise<void> {
    const { request, response, url } = ctx;
    // Only the current build's hash is served; any other hash is no asset.
    if (url.pathname === WORKSPACE_STYLE.path) return WORKSPACE_STYLE.serve(request, response);
    return respond(response, 404, 'text/plain; charset=utf-8', 'No such address.');
  }

  async function installAsset(ctx: EdgeContext): Promise<void> {
    const { response, url } = ctx;
    serveInstallAsset(response, url.pathname, respond);
  }

  async function desktopHealth(ctx: EdgeContext): Promise<void> {
    const { response, url } = ctx;
    const identity = options.desktopIdentity;
    if (identity === undefined) return respond(response, 404, 'text/plain; charset=utf-8', 'No such address.');
    const challenge = url.searchParams.get("challenge") ?? "";
    if (!/^[a-f0-9]{64}$/.test(challenge) || !/^[a-f0-9]{64}$/.test(identity)) return respond(response, 400, "application/json", JSON.stringify({ error: "invalid challenge" }));
    response.setHeader("cache-control", "no-store");
    return respond(response, 200, "application/json", JSON.stringify({ proof: createHmac("sha256", Buffer.from(identity, "hex")).update(challenge).digest("hex") }));
  }

  // The Live grid (docs/plans/agents-view.md §3), kept after every other handler.
  /** The Live grid's tiles (JSON, read-only): every role's running agents and those that just ended, that this viewer
   * may see — the console's ceiling and the account's own access, proved per run, on every request (browser sessions or
   * admitted `terminal-remote` bearer tokens). */
  async function agentsLive(ctx: HandlerContext): Promise<void> {
    const { who, request, response } = ctx;
    response.setHeader("cache-control", "no-store");
    const readTiles = async (canSee: (run: { taskRef: number }) => boolean) => {
      const tiles = agentsLiveOf(store, clock(), { account: who.name, canSee, localRunner: options.localRunner, evidenceRoot: runtime.evidenceRoot });
      return ctx.url.searchParams.get("usage") === "1" ? withSessionUsage(store, tiles) : tiles;
    };
    const remote = who.via === "bearer" && who.principal !== undefined && isRemoteTerminalRequest(request);
    if (who.via !== "cookie" && !remote) return respond(response, 403, "application/json", JSON.stringify({ error: "session" }));
    if (remote && who.via === "bearer" && who.principal !== undefined) {
      const before = admitRemoteTerminalRequest(request, store, who.principal, clock);
      if (!before.ok) return sendTerminalConnectionRefusal(request, response, before.status, before.error);
      const principal = who.principal;
      const canSee = (run: { taskRef: number }) => { const repo = taskRepoOf(run.taskRef); return repo !== null && visible(repo) && remoteAllows(store, principal, repo); };
      const tiles = await readTiles(canSee);
      const after = admitRemoteTerminalRequest(request, store, principal, clock);
      if (!after.ok) return sendTerminalConnectionRefusal(request, response, after.status, after.error);
      const shown = tiles.filter(tile => { const run = store.getRun(tile.runId); return run !== null && canSee(run); });
      const account = store.accountOf(who.name);
      const filed = account?.role === "approver" ? leadFiledLinks(store, who.name, shown.map(tile => tile.runId)) : new Map();
      return respond(response, 200, "application/json", JSON.stringify({ tiles: shown.map(tile => ({ ...tile, filedBy: filed.get(tile.runId) ?? null })), leads: [] }));
    }
    const browser = who as typeof who & { via: "cookie" };
    const canSee = (run: { taskRef: number }) => { const repo = taskRepoOf(run.taskRef); return repo !== null && visible(repo) && store.accountCanAccess(who.name, repo); };
    const tiles = await readTiles(canSee);
    // The viewer's own lead turns, admitted as their chat is, from the session as it is saved now.
    const current = rereadBrowser(runtime, request, browser);
    const leads = current === null ? [] : leadTilesFor(runtime, current);
    // Re-proved right before delivery: the session still held, each tile's run still in view from its current row, and
    // each lead turn still admitted, from the session as it is saved now.
    const again = current === null ? null : rereadBrowser(runtime, request, browser);
    if (again === null) return respond(response, 401, "application/json", JSON.stringify({ error: "session" }));
    const shown = tiles.filter(tile => { const run = store.getRun(tile.runId); return run !== null && canSee(run); });
    // Work the viewer's own lead filed nests under it (docs/plans/lead-dispatched-tiles.md): proved from the store now,
    // for the tiles already shown, and only ever for their owner.
    const filed = again.role === "approver" ? leadFiledLinks(store, again.name, shown.map(tile => tile.runId)) : new Map();
    return respond(response, 200, "application/json", JSON.stringify({ tiles: shown.map(tile => ({ ...tile, filedBy: filed.get(tile.runId) ?? null })), leads: leadsStillAdmitted(runtime, again, leads) }));
  }

  /** This console's key for the Live grid's read cursors: random, in memory only (never where a build can reach), so a
   * restart makes old cursors start over visibly. A cursor is state, never permission. */
  const liveCursorKey = randomBytes(32);

  /** One window of a run's live output for the Live grid (JSON, read-only): its own records or its subagents'. Access
   * is proved before the read (ceiling, account, this computer's run) and again after it, before a byte is sent. */
  async function agentsLiveRead(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    response.setHeader("cache-control", "no-store");
    // A browser session only (the route says so too): live output is never a token's to read.
    if (who.via !== "cookie") return respond(response, 403, "application/json", JSON.stringify({ error: "session" }));
    const runId = Number(url.pathname.slice("/agents/live/".length));
    const file = url.searchParams.get("file");
    const cursor = url.searchParams.get("cursor");
    if ((file !== "main" && file !== "sub") || [...url.searchParams.keys()].some(key => key !== "file" && key !== "cursor")) {
      return respond(response, 400, "application/json", JSON.stringify({ error: "request" }));
    }
    // The same admission and read as the engine API's LiveSession (engine-api.ts readRunLive): proved before the read
    // and again after it; another computer's run is "off".
    const read = readRunLive(runtime, ctx.request, who, runId, file, cursor, liveCursorKey);
    if (!read.ok) return respond(response, 404, "application/json", JSON.stringify({ error: "run" }));
    if (read.window === null) return respond(response, 200, "application/json", JSON.stringify({ error: "off" }));
    const window = read.window;
    return respond(response, 200, "application/json", JSON.stringify(window.ok ? window : { error: window.reason }));
  }

  const registrations = handlersOf("pages", {
    "projects.browse": projectsBrowse,
    "projects.github": projectsGithub,
    "projects.github-list": projectsGithubList,
    "projects.page": projectsIndex,
    "projects.project": projectPageHandler,
    "projects.map": codeMapHandler,
    "projects.map-refresh": codeMapRefreshHandler,
    "projects.flaky": projectFlakyHandler,
    "home": homeRedirect,
    "engine.commands": commandsHandler(runtime),
    "search": searchPage,
    "morning": morningAlias,
    "workbench": async ctx => retiredRedirect("workbench", ctx.url, ctx.response),
    "ledger": ledgerPage,
    "activity": activityPage,
    "system": systemScreen,
    "start-builder": async ctx => retiredRedirect("start-builder", ctx.url, ctx.response),
    "peek": peekPage,
    "agents": agentsPage,
    "agents.live": agentsLive,
    "agents.live.read": agentsLiveRead,
    "work.rows": workRows,
    "agents.terminals": agentsTerminals,
    "fleet": fleetPage,
    "ledger.export": ledgerExport,
    "menu": menuPage,
    "caps": capsScreen,
    "health": health,
    "metrics": metrics,
    "ledger.checkpoint": ledgerCheckpoint,
    "projects.select": projectsSelect,
    "projects.remove": projectsRemove,
    "projects.retry-access": projectsRetryAccess,
    "harness-problems.dismiss": harnessProblemDismiss,
    "projects.open": projectsOpen,
    "fleet.register": fleetRegister,
    "fleet.retire": fleetRetire,
    "projects.onboard-preview": onboardPreview,
    "projects.onboard-confirm": onboardConfirm,
    "projects.pick": projectsPick,
    "engine.projects": engineProjects,
  }, {
    "edge.healthz": healthzEdge,
    "edge.computer-use": async (ctx: EdgeContext) => {
      const { request, response } = ctx;
      const secret = options.instanceSecret?.();
      const local = request.socket.remoteAddress === "127.0.0.1" && request.socket.localAddress === "127.0.0.1";
      const raw = local && secret ? await readBoundedHttpBody(request, 4096) : null;
      if (!raw || !secret || secret !== options.instanceSecret?.()) return respond(response, 403, "application/json", "{}");
      let input;
      try { input = JSON.parse(raw); } catch { return respond(response, 400, "application/json", "{}"); }
      const auth = request.headers.authorization;
      const connection = connections.get(store);
      const result = validPeerRequest(secret, input?.nonce, auth)
        ? { status: 200, body: (connection?.app && connection.current()) ?? null }
        : await viewCall(store, auth, secret, input);
      response.setHeader("Cache-Control", "no-store");
      respond(response, result.status, "application/json; charset=utf-8", JSON.stringify(result.body));
    },
    "edge.instance": instanceEdge,
    "edge.browser-asset": browserAsset,
    "edge.workspace-style": workspaceStyle,
    "edge.install-asset": installAsset,
    "edge.desktop-health": desktopHealth,
  });
  // ---- Adding a repository: the picker and the checks every addition passes ---------------------------------------
  // A repository added through the exact path or the picker is judged by the same folder rules wherever it is (hidden
  // folders, Toolroll's own settings and checkouts, ~/Library, the system's folders), on identity, read off the console's
  // thread under the look's deadline. One outside every projects folder also takes a password typed now (projectsOpen).

  /** The folders Toolroll keeps its own settings and records in, as configured (the bounded look resolves them): a
   * projects folder or an added repository never holds one or sits inside one. */
  function toolrollStateFolders(home: string): string[] {
    const base = configBase(process.env, home);
    return [...new Set([
      options.configDir, options.registryPath === undefined ? undefined : dirname(options.registryPath), evidenceRoot, options.poolRoot, options.toolHome,
      ...NAMES.map(name => join(base, name)), ...NAMES.map(name => join(home, `.${name}`)),
    ].filter((one): one is string => typeof one === "string" && one !== "").map(one => resolve(one)))];
  }
  /** The console's bounded look options (folder-look.ts): off its thread, under the deadline. */
  const lookOptions = () => ({ home: homedir(), ...(options.folderLook === undefined ? {} : { runner: options.folderLook }), ...(options.folderLookMs === undefined ? {} : { deadlineMs: options.folderLookMs }) });
  /** A folder a widening choice names, and everything it is judged against, in one bounded look: never on this thread,
   * so a disconnected drive (a pool or evidence folder elsewhere included) answers "didn't answer" instead of freezing. */
  async function widenFacts(path: string): Promise<{ ok: true; target: FolderSeen; home: FolderIdentity; facts: FolderComparisons; protectedReal: string[] } | { ok: false; words: string }> {
    const home = homedir();
    const protect = toolrollStateFolders(home);
    const looked = await folderFacts(path, comparisonPaths(home, protect), lookOptions());
    if (!looked.ok) return { ok: false, words: looked.why === "no-answer" ? "That folder didn't answer. It may be on a drive that's disconnected, or waiting on macOS. Try again in a moment." : "That folder couldn't be read." };
    const facts = comparisonsOf(looked.value.compare, protect.length);
    if (facts.home.kind !== "found") return { ok: false, words: "Your home folder couldn't be read. Try again in a moment." };
    // Toolroll's folders as the picker leaves them out: there (its real path) or not yet (its path); unreadable fails.
    const protectedReal: string[] = [];
    for (const one of facts.protectedDirs) {
      if (one.kind === "unreadable") return { ok: false, words: "One of Toolroll's own folders couldn't be read, so nothing here can be checked. Try again in a moment." };
      protectedReal.push(one.kind === "found" ? one.real : one.path);
    }
    return { ok: true, target: looked.value.target, home: facts.home, facts, protectedReal };
  }
  /** Why a repository can't be added here, or null: the folder rules on its identity, its owner, and that it is saved as
   * the disk spells it. Every addition passes it: from outside a projects folder, and a new one found inside one. */
  async function additionRefusal(repo: string, insideRoot = false): Promise<{ words: string; status: number } | null> {
    const seen = await widenFacts(repo);
    if (!seen.ok) return { words: seen.words, status: 503 };
    if (seen.target.kind !== "found" || !seen.target.dir) return { words: "that path is not a git repository", status: 400 };
    // Inside a projects folder the operator configured, where that folder lives was their choice (a drive, /srv…): the
    // system-folder rule is theirs; every other rule (hidden, Toolroll's own, home, ~/Library) still applies.
    const refusal = folderRefusal("repo", seen.target, insideRoot ? { ...seen.facts, tops: [], trees: [] } : seen.facts);
    if (refusal !== null) return { words: refusal, status: 400 };
    if (process.getuid !== undefined && seen.target.uid !== process.getuid()) return { words: `${shortPathOf(repo)} must be a repository you own`, status: 403 };
    if (seen.target.real !== repo) return { words: `use the folder's own name: ${shortPathOf(seen.target.real)}`, status: 400 };
    return null;
  }
  /** Where the picker looks and what it keeps there (the picker, and GET /engine/projects' found repositories): the home
   * folder and any projects folder that lives elsewhere, never wider. Browsing through a folder that holds Toolroll's
   * state is fine (choosing it is refused); entering that state is not, nor entering a hidden folder (any name below its
   * root starting with "."), however the address spells it. */
  function pickerReach(home: string, protectedDirs: readonly string[]): { roots: string[]; kept: (path: string) => boolean } {
    const inside = (one: string, root: string): boolean => one === root || one.startsWith(`${root}/`);
    const roots = [home, ...ceiling.roots.filter(root => !inside(root, home) && !inside(home, root))];
    const hiddenBelow = (path: string): boolean => { const root = roots.find(one => inside(path, one)); return root !== undefined && path.slice(root.length).split("/").some(name => name.startsWith(".")); };
    return { roots, kept: path => roots.some(root => inside(path, root)) && !protectedDirs.some(dir => inside(path, dir)) && !hiddenBelow(path) };
  }
  /** The picker's look (folder-look.ts, the browse page's own reads and limits: directory names only, off the console's
   * thread under a deadline, links resolved and kept inside a root, no other drive, no ~/Library, no hidden folders or
   * node_modules), over the home folder and any projects folder that lives elsewhere, never wider. Toolroll's own
   * settings and records folders are left out. */
  async function pickerScreen(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const chrome = chromeFor(who.via === "cookie" ? who.session.project : null, "projects");
    const inside = (one: string, root: string): boolean => one === root || one.startsWith(`${root}/`);
    const base = { problem: url.searchParams.get("problem"), said: url.searchParams.get("said") };
    const seenHome = await widenFacts(homedir());
    if (!seenHome.ok) {
      return sendScreen(response, 200, viewScreen("Choose a repository", {
        kind: "project-pick",
        at: null,
        entries: [],
        shortcuts: [],
        chosen: null,
        lookProblem: seenHome.words,
        problem: base.problem === null ? null : pageSentence(base.problem),
        said: base.said === null ? null : pageSentence(base.said),
      }, { chrome }));
    }
    const home = seenHome.home.real;
    const { roots, kept } = pickerReach(home, seenHome.protectedReal);
    const hrefOf = (path: string): string => `/projects/pick?at=${encodeURIComponent(path)}`;
    const fallback = ceiling.roots[0] ?? home;
    const expanded = expandHomePath((url.searchParams.get("at") ?? "").trim(), home);
    const spelled = expanded === null || !expanded.startsWith("/") ? fallback : resolve(expanded);
    const start = roots.some(root => inside(spelled, root)) ? spelled : fallback;
    const listOptions = { ...lookOptions(), home, native: true };
    const looked = await listFolder(start, roots, listOptions);
    const at = looked.ok ? looked.value.at : null;
    if (!looked.ok || at === null || !kept(at)) {
      const lookProblem = looked.ok ? "This folder couldn't be read." : looked.why === "no-answer" ? "This folder didn't answer. It may be on a drive that's disconnected, or waiting on macOS. Try again in a moment." : "This folder couldn't be read.";
      return sendScreen(response, 200, viewScreen("Choose a repository", {
        kind: "project-pick",
        at: null,
        entries: [],
        shortcuts: [{ label: "Home folder", href: hrefOf(home) }],
        chosen: null,
        lookProblem,
        problem: base.problem === null ? null : pageSentence(base.problem),
        said: base.said === null ? null : pageSentence(base.said),
      }, { chrome }));
    }
    const registered = new Set(store.listProjects().filter(one => visible(one.path)).map(one => one.path));
    const entries = looked.value.entries.filter(one => kept(one.path))
      .sort((a, b) => Number(b.git) - Number(a.git) || a.name.localeCompare(b.name)).slice(0, 200)
      .map(one => ({ name: one.name, git: one.git, registered: registered.has(one.path), href: hrefOf(one.path) }));
    const root = roots.filter(one => inside(at, one)).sort((a, b) => b.length - a.length)[0] ?? home;
    const parts = at === root ? [] : at.slice(root.length + 1).split("/");
    const crumbs = [{ label: root === home ? "~" : shortPathOf(root), href: at === root ? null : hrefOf(root) },
      ...parts.map((part, index) => ({ label: part, href: index === parts.length - 1 ? null : hrefOf(`${root}/${parts.slice(0, index + 1).join("/")}`) }))];
    const up = at === root ? null : hrefOf(at.slice(0, at.lastIndexOf("/")) || root);
    // Shortcuts: the common places in the home folder that exist, and the projects folders.
    const homeLook = at === home ? looked : await listFolder(home, roots, listOptions);
    const homeNames = new Set(homeLook.ok ? homeLook.value.entries.map(one => one.name) : []);
    const shortcuts = [
      ...(at === home ? [] : [{ label: "Home folder", href: hrefOf(home) }]),
      ...PICKER_PLACES.filter(name => homeNames.has(name) && `${home}/${name}` !== at).map(name => ({ label: `~/${name}`, href: hrefOf(`${home}/${name}`) })),
      ...ceiling.roots.filter(one => one !== at && !PICKER_PLACES.some(name => one === `${home}/${name}`)).map(one => ({ label: shortPathOf(one), href: hrefOf(one) })),
    ];
    let chosen: BrowserProjectPickView["chosen"] = null;
    if (at !== home) {
      // A repository here (proved, not taken from the address): what adding it takes, or why it can't be added. Every
      // repository is judged by the same folder rules (hidden, Toolroll's own, system), inside a projects folder too.
      const proved = await proveProjectRoot(at, undefined, identities.resolveNow);
      if (proved.ok && proved.repo === at) {
        const name = projectName(at);
        const inCeiling = await authorizedProject(liveCeiling(), at);
        const refused = registered.has(at) && inCeiling ? null : await additionRefusal(at, inCeiling);
        const refusal = refused === null ? null : pageSentence(refused.words);
        const may = who.via === "cookie" && who.role === "approver" && who.authority === "full" && !store.isDemo() && !restricted();
        const state: NonNullable<BrowserProjectPickView["chosen"]>["state"] = registered.has(at) && inCeiling ? "open" : inCeiling ? "inside" : may ? "outside" : "blocked";
        chosen = { name, path: at, shortPath: shortPathOf(at), state, refusal };
      }
    }
    return sendScreen(response, 200, viewScreen("Choose a repository", {
      kind: "project-pick",
      at: { shown: shortPathOf(at), crumbs, upHref: up },
      entries,
      shortcuts,
      chosen,
      lookProblem: null,
      problem: base.problem === null ? null : pageSentence(base.problem),
      said: base.said === null ? null : pageSentence(base.said),
    }, { chrome, ...(chosen?.state === "outside" && chosen.refusal === null ? { sensitive: true } : {}) }));
  }

  /** GET /projects/pick: the picker, choosing a repository to add (an approver's read). */
  async function projectsPick(ctx: HandlerContext): Promise<void> {
    if (ctx.who.via !== "cookie") return refuse(ctx.response, ctx.who, 403, "Choosing a repository is a browser session's act.", "/projects");
    return pickerScreen(ctx);
  }

  /** Git repositories the picker would show that a project could be added from without a password: one level down in
   * each of the picker's places (the home folder, its common folders, the projects folders) that lies inside a projects
   * folder (anywhere, with none configured), read by the picker's own look and kept by its own rules. Shared by every
   * caller for FOUND_REPOS_TTL_MS (found-repos.ts); not yet filtered for projects that already exist. A folder that
   * didn't answer leaves its repositories out, and the next read looks again. */
  const foundLooks = foundReposCache(clock);
  async function foundRepos(): Promise<readonly string[]> {
    const seenHome = await widenFacts(homedir());
    if (!seenHome.ok) return [];
    const home = seenHome.home.real;
    const { roots, kept } = pickerReach(home, seenHome.protectedReal);
    const inside = (one: string, root: string): boolean => one === root || one.startsWith(`${root}/`);
    const addable = (path: string): boolean => unscopedMode || ceiling.roots.some(root => inside(path, root));
    const places = [...new Set([home, ...PICKER_PLACES.map(name => `${home}/${name}`), ...ceiling.roots])].filter(addable).slice(0, FOUND_PLACES_MAX);
    return foundLooks(JSON.stringify([roots, places, seenHome.protectedReal]), async () => {
      const looks = await Promise.all(places.map(place => listFolder(place, roots, { ...lookOptions(), home, native: true })));
      const repos = looks.flatMap(looked => !looked.ok || looked.value.at === null || !kept(looked.value.at) ? []
        : looked.value.entries.filter(one => one.git && kept(one.path) && addable(one.path)).map(one => one.path));
      return { repos: [...new Set(repos)], complete: looks.every(looked => looked.ok || looked.why !== "no-answer") };
    });
  }
  /** GET /engine/projects (the Mac app's project list): the projects this person can see, as the Projects page lists them
   * (visibleProjects: the added ones they can see, most recently opened first, then the rest of the projects they may
   * pick, consoleProjects), named as it names them, and, for a caller the picker admits (an approver
   * signed in through a browser or this computer's session, not limited to listed projects), the repositories they could
   * add (foundRepos), at most FOUND_REPOS_MAX by name. Adding one is POST /projects/open, which proves it all again. */
  async function engineProjects(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    if ([...url.searchParams.keys()].length > 0) return respond(response, 400, "application/json", JSON.stringify(checkEngineResponse("refusal", { error: "request" })));
    response.setHeader("cache-control", "no-store");
    const { recent, candidates } = visibleProjects();
    const projects = [...recent.map(one => ({ name: one.name, path: one.path })), ...candidates.map(path => ({ name: projectName(path), path }))];
    const canAdd = who.via === "cookie" && who.role === "approver" && !restricted();
    // Not offered again: a project this person sees, one anyone added, and one the console was started with.
    const existing = new Set([...projects.map(one => one.path), ...store.listProjects().map(one => one.path), ...consoleProjects(), ...liveCeiling().repos]);
    const found = !canAdd ? [] : (await foundRepos()).filter(path => !existing.has(path))
      .map(path => ({ name: projectName(path), path })).sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)).slice(0, FOUND_REPOS_MAX);
    return respond(response, 200, "application/json", JSON.stringify(checkEngineResponse("projects", { version: ENGINE_API_VERSION, canAdd, projects, found })));
  }

  type WorkList = Extract<WorkResult, { kind: "list" }>;

  /** One admission and view builder for the document, workspace, engine rows and paired phone. */
  async function visitList<T>(ctx: HandlerContext, deliver: (list: WorkList, snapshot?: object) => T): Promise<T | null> {
    const { project, who } = ctx;
    const options = listOptions(ctx.url, ctx.request.headers.cookie);
    if (!options) { refuse(ctx.response, who, 400, "no such state", "/"); return null; }
    const rows = ctx.route.id === "work.rows";
    const browser = who.via === "cookie", approver = browser && who.role === "approver";
    const make = (now: Date): ListRead => {
      const managed = runtime.managedRepos(), projectScoped = restricted();
      const operator = browser && store.isInstanceOperator(who.name);
      const asks = options.state !== null || options.cursor !== null ? null
        : ctx.companionAsks ?? (approver ? askInputs(runtime, who.name, project, now) : null);
      return {
        kind: "list", options, access: workAccess(), evidenceRoot, project, projects: runtime.sidebarProjects(),
        role: who.role, approver, projectScoped, chat: !projectScoped && !unscopedMode && (managed.length > 0 || (operator && !store.listProjects().length)),
        rows, ...(rows ? { account: who.name } : {}), operator, localOwner: browser && who.authority === "local-owner", showLimits: !rows && operator && advancedShownNow(),
        crew: browser && !rows ? managed : null, swipe: requestContext.getStore()?.swipeDecide === true,
        welcome: !rows && (asks ? asks.steps : firstRunStepsNow(now, runtime.workReader !== null)) !== null, asks,
      };
    };
    return workVisit(runtime, ctx, make, (result, snapshot) => {
      if (result.kind !== "list") throw Error("Missing Work list");
      return deliver(result, snapshot);
    });
  }

  async function workRows(ctx: HandlerContext): Promise<void> {
    const { who, url, request, response } = ctx;
    if (url.searchParams.has("alert")) {
      const found = resolveAlert(runtime, who.name, url.searchParams.get("alert"));
      return respond(response, 200, "application/json", JSON.stringify(found ? { ...found.target, project: found.project } : {}));
    }
    await visitList(ctx, (built, snapshot) => {
      // Alerts are read outside the list snapshot, so always project them before comparing.
      const read = conditional(ctx, null, request.headers["x-toolroll-alerts"] === "1" ? undefined : snapshot);
      if (read.hit()) return;
      const rows = workRowsBodyOf(built, request.headers["x-toolroll-agents"] === "1");
      if (request.headers["x-toolroll-alerts"] === "1") rows.alerts = recentAlerts(runtime, who.name, ctx.now);
      read.reply(rows);
    });
  }

  function readWorkRows(ctx: HandlerContext, threadRuns?: Map<string, number>): Promise<WorkRows | null> {
    return visitList(ctx, built => {
      const rows = workRowsBodyOf(built, true);
      for (const item of built.rows?.metadata ?? []) {
        if (item.threadRun != null) threadRuns?.set(item.rootId, item.threadRun);
      }
      return rows;
    });
  }

  /** `named`: with each row's and group's agent, for a client that draws its logo (a phone always, others by asking). */
  function workRowsBodyOf(built: WorkList, named: boolean): WorkRows {
    const { view } = built, list = view.list;
    if (!built.rows) throw Error("Missing Work rows");
    const { waiting, landed, spend, limits, agents, metadata } = built.rows;
    const agent = (id: string) => { const provider = agents.get(id); return !named || provider === undefined ? {} : { provider }; };
    const needOf = (row: BrowserHomeRow) => ({ id: row.id, title: row.title, href: row.href, project: row.project, age: row.age, ...(row.at === undefined ? {} : { at: row.at }), state: row.state, ask: row.ask,
      ...(row.group === undefined ? {} : { group: row.group }), reason: row.reason, line: row.line, action: row.action, question: row.question,
      ...(row.agentQuote == null ? {} : { agentQuote: row.agentQuote }) });
    const rawById = new Map(metadata.map(one => [one.rootId, one]));
    const body: WorkRows = {
      version: ENGINE_API_VERSION, project: view.project, projectName: view.projectName, needsCount: view.needsCount, ...(built.rows.alertBadge === undefined ? {} : { alertBadge: built.rows.alertBadge }), ...(built.rows.readyMerges > 0 ? { readyMerges: built.rows.readyMerges } : {}), ...(view.forYou === undefined ? {} : { forYou: { ...view.forYou, groups: view.forYou.groups.map(group => ({ ...agent(group.id), ...group })) } }), groups: list.groups,
      rows: list.rows.map(row => {
        const raw = rawById.get(row.id);
        const seen = raw?.seen;
        return { ...(seen === undefined ? {} : { seen }), ...agent(row.id), id: row.id, title: row.title, href: row.href, project: row.project, age: row.age, status: row.status,
          // For a manual check the engine reports Ready with the exact requirement in detail.
          word: raw?.manual && row.chip !== null ? { word: row.chip, tone: "ask" } : row.word, ask: row.ask,
          ...(row.fileOverlap ? { fileOverlap: row.fileOverlap } : {}),
          chip: row.chip, group: row.group, rank: row.rank, ...(row.check === undefined ? {} : { check: row.check }),
          ...(landed.has(row.id) ? { landed: landed.get(row.id)! } : {}), detail: row.detail, problem: row.problem, need: row.need === undefined ? null : needOf(row.need),
          waiting: waiting.get(row.id) ?? null, ...(row.waitsFor === undefined ? {} : { waitsFor: row.waitsFor }),
          ...(raw?.archived === undefined ? {} : { archived: { by: raw.archived.by, byKind: raw.archived.byKind, reason: raw.archived.reason, at: raw.archived.at } }),
          ...(raw?.movedToRoadmap === undefined ? {} : { movedToRoadmap: { itemId: raw.movedToRoadmap.itemId, by: raw.movedToRoadmap.by, reason: raw.movedToRoadmap.reason, at: raw.movedToRoadmap.at } }) };
      }),
      needs: view.needs.map(group => ({ key: group.key, label: group.label, count: group.count, rows: group.rows.map(needOf) })),
      next: list.pages.next, room: "workspace", spend, limits,
    };
    return checkEngineResponse("workRows", body);
  }

  return { registrations, projectsScreen, readWorkRows };
}

/** The ledger's action for a repository added from outside every projects folder (a password typed now). */
export const PROJECT_ADDED_OUTSIDE = "project added from outside the projects folder";

const pageSentence = (text: string): string => text === "" ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
const pageRefused = (text: string): string => /nothing (changed|was)/i.test(text) ? pageSentence(text) : `${pageSentence(text).replace(/[.\s]+$/, "")}. Nothing changed.`;

function projectBrowseViewData(data: {
  at: string;
  root: string;
  roots: readonly string[];
  parent: string | null;
  entries: readonly { name: string; path: string; git: boolean }[];
  registered: ReadonlySet<string>;
}): BrowserProjectBrowseView {
  const browseHref = (p: string): string => `/projects/browse?at=${encodeURIComponent(p)}`;
  const here = data.at === data.root ? shortPathOf(data.root) : `${shortPathOf(data.root)}${data.at.slice(data.root.length)}`;
  return {
    kind: "project-browse",
    here,
    root: data.root,
    rootShort: shortPathOf(data.root),
    parentHref: data.parent === null ? null : browseHref(data.parent),
    roots: data.roots.map(one => ({ path: one, name: projectName(one), href: browseHref(one) })),
    entries: data.entries.map(one => ({
      name: one.name,
      path: one.path,
      git: one.git,
      registered: data.registered.has(one.path),
      href: browseHref(one.path),
    })),
  };
}

function projectGithubViewData(data: {
  listed: ListOutcome | null;
  local: ReadonlyMap<string, string>;
  registered: ReadonlySet<string>;
  cloneReady: boolean;
  openProject: string | null;
  localUnanswered: boolean;
  now: Date;
}): BrowserProjectGithubView {
  const listed = data.listed;
  if (listed === null) {
    return { kind: "project-github", state: "unlisted", localUnanswered: data.localUnanswered, cloneReady: data.cloneReady, repos: [] };
  }
  if (!listed.ok) {
    const state = listed.reason === "gh-missing" ? "gh-missing" : listed.reason === "gh-auth" ? "gh-auth" : "error";
    return {
      kind: "project-github",
      state,
      ...(state === "error" ? { errorMessage: `${pageSentence(listed.message)}.` } : {}),
      localUnanswered: data.localUnanswered,
      cloneReady: data.cloneReady,
      repos: [],
    };
  }
  return {
    kind: "project-github",
    state: "list",
    localUnanswered: data.localUnanswered,
    cloneReady: data.cloneReady,
    repos: listed.repos.map(repo => {
      const localPath = data.local.get(repo.nameWithOwner.toLowerCase()) ?? null;
      const localName = localPath === null ? null : projectName(localPath);
      const isOpen = localPath !== null && data.openProject === localPath;
      const isRegistered = localPath !== null && data.registered.has(localPath);
      return {
        nameWithOwner: repo.nameWithOwner,
        description: repo.description,
        isPrivate: repo.isPrivate,
        updatedAge: /^\d{4}-\d{2}-\d{2}T/.test(repo.updatedAt) ? relativeAgeOf(repo.updatedAt, data.now) : null,
        localPath,
        localShort: localPath === null ? null : shortPathOf(localPath),
        localName,
        isOpen,
        isRegistered,
        selfHref: localPath !== null && localName !== null ? projectHref(localName, localPath, false) : null,
      };
    }),
  };
}

function ledgerViewData(
  rows: LedgerEntry[],
  projects: readonly string[],
  params: URLSearchParams,
  chain: {
    ok: boolean;
    entries: number;
    through: number | null;
    head: string;
    unsealed: number;
    problem: { id: number | null; what: string } | null;
    checkedAt: string | null;
    latest: { through: number; hash: string; at: string } | null;
    csrf: string | null;
    today: string;
  },
): BrowserLedgerView {
  const more = rows.length > 50;
  const shown = rows.slice(0, 50);
  const kept = new URLSearchParams();
  for (const key of ["project", "actor", "source", "outcome", "task"]) {
    const value = params.get(key);
    if (value) kept.set(key, value);
  }
  const next = new URLSearchParams(kept);
  if (shown.length > 0) next.set("before", String(shown.at(-1)!.id));
  const csv = new URLSearchParams(kept);
  csv.set("format", "csv");
  const exportStart = new Date(Date.parse(`${chain.today}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
  return {
    kind: "ledger",
    projects: projects.map(path => ({ path, name: projectName(path) })),
    filters: {
      project: params.get("project") ?? "",
      actor: params.get("actor") ?? "",
      source: params.get("source") ?? "",
      outcome: params.get("outcome") ?? "",
      task: params.get("task") ?? "",
      before: params.get("before"),
    },
    csvHref: `/ledger?${csv.toString()}`,
    newestHref: params.has("before") ? `/ledger?${kept.toString()}` : null,
    nextHref: more ? `/ledger?${next.toString()}` : null,
    chain: {
      ok: chain.ok,
      entries: chain.entries,
      through: chain.through,
      head: chain.head,
      problemWhat: chain.problem?.what ?? null,
      checkedAt: chain.checkedAt,
      latest: chain.latest,
      canCheckpoint: chain.csrf !== null,
      exportStart,
      exportEnd: chain.today,
    },
    rows: shown.map(row => {
      const byActor = new URLSearchParams(kept);
      byActor.set("actor", row.actor);
      return {
        id: row.id,
        at: row.at,
        actor: row.actor,
        actorHref: `/ledger?${byActor.toString()}`,
        action: row.action,
        detail: row.detail === null ? null : detailShown(row.detail),
        place: row.repo === null ? "Instance" : projectName(row.repo),
        subject: row.runId !== null
          ? { label: `Run #${row.runId}`, href: `/r/${row.runId}`, mono: false }
          : row.taskId !== null
            ? { label: row.taskId, href: `/t/${encodeURIComponent(row.taskId)}`, mono: true }
            : null,
        outcome: row.outcome,
        source: row.source,
      };
    }),
  };
}

function projectsViewData(data: {
  recent: readonly { path: string; name: string; lastOpenedAt: string }[];
  candidates: readonly string[];
  open: string | null;
  problem: string | null;
  problemAt: ProblemAt;
  browsable: boolean;
  canCreate: boolean;
  onboard: OnboardCardState | null;
  peeks: Readonly<Record<string, ProjectPeek | null>>;
  returnTo: string;
  local: Omit<AddLocalFacts, "pathProblem">;
  blocked?: BrowserBlockedProject[];
  checking?: BrowserCheckingProject[];
}): { title: string; sensitive: boolean; view: BrowserProjectsView } {
  const choosing = data.returnTo.startsWith("/tasks/new");
  const names = new Map<string, number>();
  for (const name of [...data.recent.map(one => one.name), ...data.candidates.map(projectName)]) names.set(name, (names.get(name) ?? 0) + 1);
  const rowOf = (path: string, name: string, openedAt: string | null): BrowserProjectRow => {
    const peek = data.peeks[path] ?? null;
    return {
      name, path, shortPath: shortPathOf(path), href: projectHref(name, path, (names.get(name) ?? 0) > 1),
      open: data.open !== null && data.open === path, openedAt,
      status: peek === null ? null : peek.waiting > 0 ? "needs" : peek.running > 0 ? "running" : null,
      waiting: peek?.waiting ?? 0,
      summary: peekWords(peek),
    };
  };
  const recent = data.recent.map(one => rowOf(one.path, one.name, one.lastOpenedAt));
  const available = data.candidates.map(path => rowOf(path, projectName(path), null));
  const linkProblem = data.problemAt === "link" ? data.problem : null;
  const hasReview = data.onboard !== null && data.onboard.enabled && data.onboard.record !== null;
  const reviewHasProblem = hasReview && data.problemAt === "clone";
  const said = data.problemAt === "said" && data.problem !== null ? pageSentence(data.problem) : null;
  const pathProblem = data.problemAt === "path" ? data.problem : null;
  const topProblem = data.problem === null || said !== null || linkProblem !== null || pathProblem !== null || reviewHasProblem
    ? null
    : data.problemAt === "clone" || data.problemAt === "remote" ? pageSentence(data.problem) : pageRefused(data.problem);

  let review: BrowserProjectCloneReview | null = null;
  if (data.onboard !== null && data.onboard.enabled && data.onboard.record !== null) {
    const [nonce, record] = data.onboard.record;
    const localOwner = data.onboard.localOwner === true;
    const factsNow = localOwner ? { ...approvalFactsNow(), passwordless: true } : approvalFactsNow();
    const sizeLabel = record.diskUsageKib === null ? "Unknown" : `${Math.max(1, Math.round(record.diskUsageKib / 1024))} MiB`;
    const reviewProblem = data.problemAt === "clone" ? data.problem : null;
    review = {
      nonce,
      nameWithOwner: record.nameWithOwner,
      createPrivate: !!record.createOwnerId,
      shortTarget: record.createOwnerId ? record.target : shortPathOf(record.target),
      diskUsageKib: record.diskUsageKib,
      sizeLabel,
      large: record.large,
      localOwner,
      terms: `${localOwner ? "No password needed on this computer." : termsOf("step-up", factsNow)} The review expires in 10 minutes.`,
      problem: reviewProblem === null ? null : pageRefused(reviewProblem),
    };
  }

  return {
    title: choosing ? "New task" : "Projects",
    sensitive: review !== null && !review.localOwner,
    view: {
      kind: "projects",
      choosing,
      problem: topProblem,
      said,
      returnTo: data.returnTo,
      recent,
      available,
      ...(data.blocked !== undefined && data.blocked.length > 0 ? { blocked: data.blocked } : {}),
      ...(data.checking !== undefined && data.checking.length > 0 ? { checking: data.checking } : {}),
      add: {
        github: data.onboard === null ? null : !data.onboard.enabled
          ? { enabled: false, why: pageSentence(data.onboard.why) }
          : {
              enabled: true,
              canCreate: data.canCreate,
              roots: data.onboard.roots.map((one, index) => ({ value: String(index), label: shortPathOf(one) })),
              linkProblem: linkProblem === null ? null : pageRefused(linkProblem),
            },
        local: {
          outside: data.local.outside,
          pick: data.local.pick,
          browsable: data.browsable,
          pathProblem: pathProblem === null ? null : pageRefused(pathProblem),
          pathValue: data.local.pathValue,
        },
        review,
        openOnLoad: linkProblem !== null || pathProblem !== null,
      },
    },
  };
}

const FLAKY_KIND_WORDS: Readonly<Record<FlakyObservation["kind"], string>> = {
  regate: "Checks run again on the same commit",
  "same-tree": "Two checks of the same code",
  "in-check-retry": "Passed on a retry inside one check",
  github: "GitHub re-run",
};

function flakyListViewData(data: { name: string; repo: string; back: string; selfHref: string; list: FlakyList; now: Date }): BrowserFlakyTestsView {
  const { list } = data;
  const rowHref = (key: string): string => `${data.selfHref}${data.selfHref.includes("?") ? "&" : "?"}row=${encodeURIComponent(key)}`;
  return {
    kind: "flaky-tests",
    name: data.name,
    repo: data.repo,
    backHref: data.back,
    selfHref: data.selfHref,
    mode: {
      kind: "list",
      days: list.days,
      complete: list.complete,
      coverageWords: flakyCoverageWords(list),
      notPaired: list.notPaired,
      rows: list.rows.map(one => {
        const task = fixTaskOf(one);
        return {
          key: one.key,
          name: one.name,
          href: rowHref(one.key),
          status: flakyStatusWords(one),
          desc: `${one.observations} in ${list.days} days · ${one.conditions.join(", ") || "conditions not recorded"} · ${one.hardFailures} hard failure${one.hardFailures === 1 ? "" : "s"} · ${one.sources.join(", ") || "no source recorded"}`,
          age: relativeAgeOf(one.lastSeen, data.now),
          fixTitle: task.title,
          fixGoal: task.goal,
        };
      }),
    },
  };
}

function flakyRowViewData(data: { name: string; repo: string; back: string; row: FlakyRow; history: readonly FlakyObservation[]; now: Date }): BrowserFlakyTestsView {
  const one = data.row;
  const task = fixTaskOf(one);
  return {
    kind: "flaky-tests",
    name: data.name,
    repo: data.repo,
    backHref: data.back,
    selfHref: data.back,
    mode: {
      kind: "row",
      name: one.name,
      status: flakyStatusWords(one),
      fixTitle: task.title,
      fixGoal: task.goal,
      facts: [
        ["Seen", `${one.observations} time${one.observations === 1 ? "" : "s"}, last ${relativeAgeOf(one.lastSeen, data.now)}`],
        ["Hard failures", String(one.hardFailures)],
        ["Conditions", one.conditions.join(", ") || "not recorded"],
        ["Recorded by", one.sources.join(", ") || "not recorded"],
        ["Test file last changed", one.fileChanged === null ? "not recorded" : relativeAgeOf(one.fileChanged, data.now)],
      ],
      history: data.history.map(entry => ({
        kindWords: FLAKY_KIND_WORDS[entry.kind],
        desc: `${entry.failed} failed · ${entry.passed} passed · ${entry.commit ?? "commit not recorded"} · ${entry.conditions}`,
        age: relativeAgeOf(entry.at, data.now),
      })),
    },
  };
}

function projectDetailViewData(data: {
  name: string;
  path: string;
  selfHref: string;
  open: boolean;
  openedAt: string | null;
  peek: ProjectPeek | null;
  tasks: readonly ProjectPageTask[];
  moreTasks: number;
  checks: { href: string; level: string } | null;
  pullRequests: { href: string; on: boolean } | null;
  knowledgeHref: string;
  flakyHref: string;
  settingsHref: string | null;
  activity: { report: ProjectOutcomes | null } | null;
  now: Date;
}): BrowserProjectDetailView {
  const adv = advancedShownNow();
  const suffix = data.selfHref.includes("?") ? data.selfHref.slice(data.selfHref.indexOf("?")) : "";
  return {
    kind: "project-detail",
    name: data.name,
    path: data.path,
    shortPath: shortPathOf(data.path),
    selfHref: data.selfHref,
    open: data.open,
    openedWords: data.open ? "Open now" : data.openedAt === null ? "Not opened here yet" : `Opened ${relativeAgeOf(data.openedAt, data.now)}`,
    peek: data.peek,
    tasks: data.tasks.map(t => ({
      href: t.href,
      title: t.title,
      reason: t.reason,
      needs: t.needs,
      age: t.since === null ? null : relativeAgeOf(t.since, data.now),
    })),
    moreTasks: data.moreTasks,
    setup: {
      checks: data.checks,
      pullRequests: data.pullRequests,
      knowledgeHref: data.knowledgeHref,
      codeMapHref: adv ? `/projects/${encodeURIComponent(data.name)}/map${suffix}` : null,
      flakyHref: adv ? data.flakyHref : null,
      settingsHref: data.settingsHref,
    },
    activity: data.activity === null ? null : data.activity.report === null ? { unavailable: true } : (() => {
      const report = data.activity.report;
      return {
        unavailable: false,
        scope: activityScope(report),
        limitNote: report.truncated ? activityLimit(report) : null,
        metrics: activityMetrics(report).map(m => ({
          label: m.label,
          value: m.value,
          detail: m.detail,
          rows: m.rows.map(one => ({
            href: one.href,
            title: one.title,
            desc: `${one.actor === null ? one.state === "ready" ? "Ready" : "History unavailable" : ACTIVITY_ACTORS[one.actor]} · ${one.kind} · Recorded checks: ${one.checks}`,
            elapsed: one.state === "completed" ? activityAge(one.elapsedMs) : null,
          })),
        })),
      };
    })(),
  };
}

const CODE_MAP_WARNING_WORDS: Readonly<Record<MapWarning, string>> = {
  "symbols-truncated": "Some files have more exported names than the map keeps.",
  "edges-truncated": "This repository has more imports than the map keeps.",
  "read-limit": "Past the read limit, the remaining code files are listed by path only.",
  "areas-folded": "The smallest areas are folded into “other areas”.",
  "tsconfig-extends": "Settings inherited through tsconfig “extends” aren't read, so some imports aren't connected.",
  "tsconfig-unreadable": "tsconfig.json couldn't be read; relative imports still work.",
};
const CODE_MAP_LIMITS_WORDS = { system: "Limits enforced by the system.", checked: "Limits checked by Toolroll every 250 ms." } as const;

function codeMapViewData(data: {
  name: string;
  repo: string;
  base: string;
  selfHref: string;
  status: MapStatus;
  map: CodeMap | null;
  versionId: number | null;
  remoteUrl: string | null;
  q: string | null;
  area: string | null;
  file: string | null;
  canRefresh: boolean;
  said: string | null;
  problem: string | null;
  now: Date;
  report: ReturnType<typeof codeMapReport>;
}): BrowserCodeMapView {
  const { status, map } = data;
  const age = status.version === null ? "" : ` · ${relativeAgeOf(status.version.builtAt, data.now)}`;
  const meta = map === null ? status.words : `main at ${map.commit.slice(0, 7)}${age}`;
  const statusWarn: BrowserCodeMapView["statusWarn"] =
    status.state === "couldnt-check" || status.state === "too-large" || status.state === "remote-changed"
      ? { tone: "notice", text: status.words }
      : status.state === "stale" ? { tone: "info", text: status.words } : null;

  let emptyState: BrowserCodeMapView["emptyState"] = null;
  let provenance: BrowserCodeMapView["provenance"] = null;
  let subview: BrowserCodeMapView["subview"] = null;

  if (map === null) {
    emptyState = status.state === "making" ? { title: "Making the first map.", text: "It appears here when it's ready." }
      : status.state === "off" ? { title: "The code map is off.", text: "Turn it on in this project's settings." }
      : status.state === "not-available" ? { title: "No code map.", text: status.words }
      : status.state === "no-main" ? { title: "No main yet.", text: status.words }
      : { title: "No code map.", text: status.words };
  } else {
    const parsedReport = (() => {
      try { return JSON.parse(status.version?.report ?? "{}") as { enforced?: "system" | "checked"; proxy?: string | null }; }
      catch { return {}; }
    })();
    const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
    const c = map.counts;
    provenance = {
      label: map.label,
      remote: data.remoteUrl ?? "None",
      filesSummary: `${c.files} (${c.read} read, ${c.pathOnly} by path only, ${c.tooLarge} too large to read)`,
      unreadable: c.parseErrors > 0 ? plural(c.parseErrors, "file") : null,
      withheld: c.withheld > 0 ? `${plural(c.withheld, "name")} Toolroll won't show` : null,
      notFollowed: c.links + c.submodules > 0 ? `${plural(c.links, "link")}, ${plural(c.submodules, "submodule")}` : null,
      leftOut: map.vendored.length === 0 ? null : map.vendored.map(one => `${one.path} (${plural(one.files, "file")})`).join(", "),
      warnings: map.warnings.map(code => CODE_MAP_WARNING_WORDS[code]),
      proxy: parsedReport.proxy ? `Read through your proxy at ${parsedReport.proxy}.` : null,
      enforced: parsedReport.enforced ? CODE_MAP_LIMITS_WORDS[parsedReport.enforced] : null,
    };

    if (data.q !== null && data.q.trim() !== "") {
      subview = { kind: "search", query: data.q, hits: searchMap(map, data.q, 200) };
    } else if (data.file !== null) {
      const fv = fileView(map, data.file);
      if (fv === null) subview = { kind: "file-missing" };
      else {
        const github = data.remoteUrl === null ? null : githubRepoOf(data.remoteUrl);
        subview = {
          kind: "file",
          path: fv.file.path,
          area: fv.file.area,
          lang: fv.file.lang,
          test: fv.file.test,
          githubUrl: github === null ? null : `https://github.com/${github}/blob/${map.commit}/${fv.file.path.split("/").map(encodeURIComponent).join("/")}`,
          commitShort: map.commit.slice(0, 7),
          state: fv.file.state,
          symbols: fv.file.symbols.map(one => ({ name: one.name, kind: one.kind, line: one.line })),
          imports: fv.imports.slice(0, 200).map(one => ({ path: one.path, line: one.line })),
          importedBy: fv.importedBy.slice(0, 200).map(one => ({ path: one.path, line: one.line })),
        };
      }
    } else if (data.area !== null) {
      const av = areaView(map, data.area);
      if (av === null) subview = { kind: "area-missing" };
      else {
        subview = {
          kind: "area",
          id: av.area.id,
          name: av.area.name,
          filesCount: av.area.files,
          testsCount: av.area.tests,
          entryPoints: [...av.entryPoints],
          external: [...av.external],
          uses: av.area.uses.map(u => ({ id: u.id, count: u.count })),
          usedBy: av.area.usedBy.map(u => ({ id: u.id, count: u.count })),
          files: av.files.slice(0, 500).map(f => ({
            path: f.path,
            lang: f.lang,
            bytes: f.bytes,
            test: f.test,
            symbolsCount: f.symbols.length,
            symbolsSample: f.symbols.slice(0, 12).map(s => s.name),
          })),
          moreFiles: Math.max(0, av.files.length - 500),
        };
      }
    } else {
      const named = (id: string) => map.areas.find(a => a.id === id)?.name ?? id;
      const r = data.report;
      subview = {
        kind: "overview",
        areas: areaRows(map).map(a => ({
          id: a.id,
          name: a.name,
          files: a.files,
          languages: [...a.languages],
          tests: a.tests,
          uses: a.uses.slice(0, 6).map(u => ({ id: u.id, name: named(u.id) })),
          usedBy: a.usedBy.slice(0, 6).map(u => ({ id: u.id, name: named(u.id) })),
        })),
        report: r.arms.map.families + r.arms.holdout.families === 0 ? null : {
          enough: r.enough,
          rows: reportRows(r).map(row => ({ label: row.label, map: row.map, holdout: row.holdout })),
        },
      };
    }
  }

  return {
    kind: "code-map",
    name: data.name,
    repo: data.repo,
    base: data.base,
    backHref: data.base.replace(/\/map$/, ""),
    selfHref: data.selfHref,
    versionId: data.versionId,
    remoteUrl: data.remoteUrl,
    meta,
    canRefresh: data.canRefresh && status.state !== "not-available" && status.state !== "off",
    said: data.said,
    problem: data.problem,
    statusWarn,
    emptyState,
    provenance,
    subview,
  };
}
