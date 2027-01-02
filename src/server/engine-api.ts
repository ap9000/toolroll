import { detachedWork } from "../remote-run.js";
import { phoneFinishOf } from "../companion/finish.js";
import { recentGitReads } from "../task-base.js";
import { placementOffer } from "../native-recovery.js";
import { phoneHold, taskQuestion } from "../companion/task-question.js";
import { planReadingFor } from "../plan-reading.js";
import { PLAN_UNAVAILABLE } from "../plan-approval.js";
import { reviewerOffline } from "../runner.js";
import { leadOpening, openingFor } from "../thread-opening.js";
import { sessionYesPossible } from "./send-back-build.js";
/**
 * The engine API's handlers (solo-workbench plan v2, A0; contracts/engine-api.ts): the reads a terminal client and the
 * web share, and the one-time link redemption that gives a terminal client the local owner's session.
 *
 * Every read is a route row of its own (route-table.ts), admitted exactly as the page it mirrors before its handler
 * runs: a LiveSession window as the Live grid's own reads (/agents/live/<run>, the same code below), step cards and a
 * result's diff as the task page. A handler re-proves only what can change after admission (the task still in view,
 * the run still this person's to see), and reads nothing for a caller it refuses.
 *
 * A LiveSession is a run or a Flexible thread: the same window and cursor. While interactive agent threads are off
 * (flexible-available.ts, read at each request) the roads that start or answer refuse (not available) before anything is
 * looked up; a person's reads of their own past threads still answer (the list says threads are off). This console
 * opens no thread host for an install that never made a thread. With them on: a thread is its owner's only (the session re-read, the thread's creator, its project still
 * theirs, before the read and again after it), and an answer goes only through F2d's decide and send with the person's
 * own session (flexible-session.ts answerFlexibleRequest), naming the card digest they were shown. A new thread is a
 * person's yes to its terms card (flexible-start.ts), named by the card's key and proved as an approval's yes is; its
 * agent's network and storage come from this console's launcher (flexible-launcher.ts).
 */
import { ACP_AGENTS, ACP_PROVIDER_IDS, isAcpProvider } from "../acp-agents.js";
import { defaultChainFor, fastOwnerMay } from "../owner-mode.js";
import { agentRefusal } from "../policy.js";
import { validModelId } from "../provider.js";
import { readPiConfiguredModels } from "../agent-thread/providers.js";
import { geminiChatAllowed } from "../agent-thread/gemini-chat.js";
import { projectName } from "../project.js";
import { openRouterChatModels } from "../agent-thread/openrouter-chat.js";
import { inRehearsal } from "../rehearsal.js";
import { homedir } from "node:os";
import type { IncomingMessage } from "node:http";
import { randomBytes } from "node:crypto";
import { boardRunOf } from "../agent-board.js";
import { checkUpdateResponse, updateRequestSchema, type UpdateActed, type UpdateStatusRead } from "../contracts/engine-api.js";
import { cancelUpdate, checkForUpdate, requestUpdate, rollbackUpdate, type UpdateActDeps, type UpdateActResult } from "../update-actions.js";
import { updateChangeKey, updateStatus } from "../update-status.js";
import { currentRuntime, launchRuntimeUpdate } from "../toolroll-update.js";
import { installMethod } from "../install-method.js";
import { PACKAGE_VERSION } from "../version.js";
import { readWhatsNew } from "./whats-new.js";
import { checkEngineResponse, DIFF_CONTEXT_MAX, ENGINE_API_VERSION, ENGINE_RESPONSES, engineContractDigest, linkRedemptionRequestSchema, type EngineResponseName, type LinkRedemption, type LiveSessionWindow, type LiveThreads } from "../contracts/engine-api.js";
import { CONSOLE_FORMS, readForm } from "../contracts/console-api.js";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { FLEXIBLE_UNAVAILABLE, flexibleAvailable, laptopShipProblem } from "../agent-thread/guards.js";
import { threadsStatusNote, tidyFlexibleSignIns } from "../agent-thread/sign-in.js";
import { flexibleSavedWords, flexibleUncommittedFiles, saveFlexibleBranch } from "../agent-thread/ship.js";
import { FLEXIBLE_NEXT_WORDS, FLEXIBLE_WAIT_MS, admitFlexibleThreadOwner, answerFlexibleRequest, cancelFlexibleThreadShip, closeFlexibleSessions, closeFlexibleThread, continueFlexibleThread, flexibleReadiness, flexibleShipNeedsFor, flexibleStartCard, flexibleThreadChangeOf, flexibleThreadChanges, flexibleThreadEdited, flexibleThreadLiveOf, flexibleThreadShipTerms, flexibleThreadTipOf, flexibleThreadsExist, flexibleThreadsOf, flexibleWorkOpen, latestFlexibleShip, openFlexibleSessions, recoverFlexibleHolders, sendBackFlexibleThread, settleFlexibleStops, shipFlexibleThread, startFlexibleThread, tickFlexibleSessions, tidyEndedFlexibleThreads, waitFlexibleThreadChange, type FlexibleChoice, type FlexibleSessions } from "../agent-thread/session.js";
import { createFlexibleLauncher, type FlexibleLauncher } from "../agent-thread/fence.js";
import { summaryLines, type ApprovalSummary } from "../approval-summary.js";
import { termsOfLines } from "../fast-terms.js";
import { localActNow, type LocalOwnerAct } from "../local-owner.js";
import { authenticateApprover, type AuthMethod } from "../scope.js";
import { installModeNow } from "../install-mode.js";
import { packageVersion } from "../monitoring.js";
import { readChildWindow, type ChildWindow } from "../live-children-read.js";
import { readMainWindow, type MainWindow } from "../live-main-read.js";
import { conversationReader, taskConversationOf } from "../task-conversation.js";
import { runLiveCommands, typedNotesFor, type Run } from "../store.js";
import { agentsReadOf, resultDiffContextOf, resultDiffFileOf, resultDiffOf, runDiffContextOf, runDiffFileOf, runDiffOf, stepCardsOf, taskResultOf, threadDiffFileOf, threadDiffOf, type ThreadChanges } from "../engine-reads.js";
import { runSessionInfo } from "./session-info.js";
import { liveWindowOf, resultRunOf } from "../engine-service.js";
import { conversation, queryPage } from "../crew/conversation.js";
import { leadChatOf } from "../engine-chat.js";
import { remoteAllows } from "../operate-remote.js";
import { admitRemoteTerminalRequest, isRemoteTerminalRequest, sendTerminalConnectionRefusal } from "../terminal-connection.js";
import { leadNameOf } from "../lead-identity.js";
import { chatRecovery, NOT_STARTED_SESSION } from "./chat-projection.js";
import type { EdgeContext, HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import type { PlanContractView, RevisionView } from "../task-projection.js";
import { matchTaskPath, respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import { admitLink, saveLinkSession, spendLink } from "./link-redemption.js";
import { agentDiagnosticsSchema } from "../contracts/engine-api.js";
import { toolDiagnostics } from "../harness-problems.js";
import { agentInventoryOf } from "./welcome.js";
import { acpModelsHere } from "../welcome-facts.js";
import { acpChatModels } from "../agent-thread/acp-chat.js";
import { conditionalReads } from "./conditional-read.js";
import type { ServerRuntime } from "./runtime.js";
import { pastConversation, pastConversations, pastIdOf } from "./past-conversations.js";
import { SESSION_COOKIE, sessionWithinLifetime, type Who } from "./session.js";

type JsonResponse = Parameters<typeof respond>[0];
const json = (response: JsonResponse, status: number, value: unknown): void => respond(response, status, "application/json", JSON.stringify(value));
/** Sent checked against its contract (reported, never refused). */
const sendChecked = (response: JsonResponse, status: number, name: EngineResponseName, value: unknown): void => json(response, status, checkEngineResponse(name, value));
const refusal = (response: JsonResponse, status: number, error: string): void => sendChecked(response, status, "refusal", { error });

/** What one live read of a run comes to: refused (not found, the same answer for unseen and gone), off this computer,
 * or the window read. */
export type RunLiveRead = { ok: false } | { ok: true; run: Run; window: MainWindow | ChildWindow | null };

/**
 * One window of a run's live output, admitted as the Live grid's reads are (pages.ts agentsLiveRead calls this too): the
 * saved browser session still held (not just the cookie) and the run in view from its current row, before the read and
 * again after it, before a byte is sent; only this computer's runs have a file to read.
 */
export function readRunLive(runtime: Pick<ServerRuntime, "identify" | "sessions" | "store" | "taskRepoOf" | "runVisible" | "options" | "evidenceRoot" | "clock">,
  request: IncomingMessage, who: Who, runId: number, file: "main" | "sub", cursor: string | null, key: Buffer): RunLiveRead {
  const { store, options } = runtime;
  const { clock } = runtime;
  const allowed = (): boolean => {
    if (who.via === "cookie") {
      if (rereadBrowser(runtime, request, who) === null) return false;
      const run = store.getRun(runId);
      const repo = run === null ? null : runtime.taskRepoOf(run.taskRef);
      return run !== null && repo !== null && runtime.runVisible(run) && store.accountCanAccess(who.name, repo);
    }
    if (who.via === "bearer" && who.principal !== undefined && isRemoteTerminalRequest(request)) {
      if (!admitRemoteTerminalRequest(request, store, who.principal, clock).ok) return false;
      const run = store.getRun(runId);
      const repo = run === null ? null : runtime.taskRepoOf(run.taskRef);
      return run !== null && repo !== null && runtime.runVisible(run) && remoteAllows(store, who.principal, repo);
    }
    return false;
  };
  if (!allowed()) return { ok: false };
  const local = () => options.localRunner !== undefined && store.getRun(runId)?.runner === options.localRunner;
  if (!local()) return allowed() ? { ok: true, run: store.getRun(runId)!, window: null } : { ok: false };
  const commands = () => runLiveCommands(store, runId, clock(), who.via === "cookie");
  const read = { key, commands: commands() };
  const window = file === "sub" ? readChildWindow(runtime.evidenceRoot, runId, cursor, read) : readMainWindow(runtime.evidenceRoot, runId, cursor, read);
  // Re-proved after the read: a narrowed account, revoked token, or a run gone from view gets nothing it read.
  if (!allowed() || !local() || (read.commands && !commands())) return { ok: false };
  return { ok: true, run: store.getRun(runId)!, window };
}

/** A live read's query: `file` (main or sub) and an optional `cursor`, nothing else; null when it asks for more. */
function liveQueryOf(url: URL): { file: "main" | "sub"; cursor: string | null } | null {
  const file = url.searchParams.get("file") ?? "main";
  if ((file !== "main" && file !== "sub") || [...url.searchParams.keys()].some(key => key !== "file" && key !== "cursor")
    || url.searchParams.getAll("file").length > 1 || url.searchParams.getAll("cursor").length > 1) return null;
  return { file, cursor: url.searchParams.get("cursor") };
}

export function createEngineHandlers(runtime: ServerRuntime) {
  const conditional = conditionalReads(runtime);
  const { store, clock, evidenceRoot } = runtime;
  const finishGit = recentGitReads();
  /** This console's key for LiveSession cursors: random, in memory only (a restart makes old cursors start over). */
  const cursorKey = randomBytes(32);

  /** The contract's digest, computed once per start (it changes only with the code). */
  let contract: string | null = null;
  /** The project a client's new tasks start in (the console's current one for this person), for its default chain: a
   * planner chosen for that project makes it Plan first. */
  const helloProject = (ctx: HandlerContext): string | null => ctx.project ?? ctx.chosenProject ?? null;
  /** GET /engine/hello: the handshake a client makes first: this build, the API version and the contract's digest. */
  async function hello(ctx: HandlerContext): Promise<void> {
    const { url, response } = ctx;
    if ([...url.searchParams.keys()].length > 0) return refusal(response, 400, "request");
    contract ??= engineContractDigest();
    const mode = installModeNow(store).mode;
    return sendChecked(response, 200, "hello", { version: ENGINE_API_VERSION, toolroll: packageVersion(), contract, responses: Object.keys(ENGINE_RESPONSES), mode, defaultChain: defaultChainFor(store, helloProject(ctx), clock()) });
  }

  async function whatsNew({ url, response, now }: HandlerContext): Promise<void> {
    const query = url.searchParams;
    if (query.size > 1 || (query.size && !query.has("before"))) return refusal(response, 400, "request");
    const page = readWhatsNew(query.get("before"), now);
    if (!page) return refusal(response, 400, "request");
    return sendChecked(response, 200, "whatsNew", page);
  }

  /** GET /engine/agents: the coding agents on this computer, as the console's last detection saw them (its background
   * checks look; this read never starts a process), and who the first task goes to. Browser sessions only, like Live. */
  async function agents(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    if (who.via !== "cookie") return refusal(response, 403, "session");
    if ([...url.searchParams.keys()].some(key => key !== "project")) return refusal(response, 400, "request");
    return agentsAnswer(response, who, url.searchParams.get("project"), ctx.request.headers["x-toolroll-diagnostics"] === "1");
  }

  /** POST /engine/agents/check (the Agents screen's Check again): this computer's agent CLIs asked again through the same
   * bounded, non-spending status checks as Settings → Lead's Check now (at most every few seconds, waited for at most
   * 8 s), then the same answer as GET /engine/agents. A form post with the session's form token, so no link or prefetch
   * sets it off; a browser or terminal session only. */
  async function agentsCheck(ctx: HandlerContext): Promise<void> {
    const { who, response } = ctx;
    if (who.via !== "cookie") return refusal(response, 403, "session");
    await checkAgents();
    return agentsAnswer(response, who, ctx.url.searchParams.get("project"), ctx.request.headers["x-toolroll-diagnostics"] === "1");
  }

  async function checkAgents(): Promise<void> {
    if (Date.now() - runtime.leadRecheckedAt > 4_000) {
      runtime.leadRecheckedAt = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([runtime.checkLocalAgents(true), new Promise<void>(done => { timer = setTimeout(done, 8_000); timer.unref?.(); })]).finally(() => clearTimeout(timer));
    }
  }

  function visibleRun({ who, request }: HandlerContext, runId: number): { run: Run; repo: string } | null {
    if (who.via === "cookie") {
      if (rereadBrowser(runtime, request, who) === null) return null;
      const run = store.getRun(runId);
      const repo = run === null ? null : runtime.taskRepoOf(run.taskRef);
      return run !== null && repo !== null && runtime.runVisible(run) && store.accountCanAccess(who.name, repo) ? { run, repo } : null;
    }
    if (who.via === "bearer" && who.principal !== undefined && isRemoteTerminalRequest(request)) {
      if (!admitRemoteTerminalRequest(request, store, who.principal, clock).ok) return null;
      const run = store.getRun(runId);
      const repo = run === null ? null : runtime.taskRepoOf(run.taskRef);
      return run !== null && repo !== null && runtime.runVisible(run) && remoteAllows(store, who.principal, repo) ? { run, repo } : null;
    }
    return null;
  }

  /** GET /agents/live/run/<id>: a run's LiveSession window (browser sessions or admitted terminal-remote API tokens). */
  async function liveRun(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response } = ctx;
    const remote = who.via === "bearer" && who.principal !== undefined && isRemoteTerminalRequest(request);
    if (who.via !== "cookie" && !remote) return refusal(response, 403, "session");
    const runId = Number(url.pathname.slice("/agents/live/run/".length));
    if (url.searchParams.has("session")) {
      if (url.searchParams.size !== 1 || url.searchParams.get("session") !== "1") return refusal(response, 400, "request");
      const admitted = visibleRun(ctx, runId);
      if (!admitted) return remoteStands(ctx) ? refusal(response, 404, "run") : undefined;
      const canSeeHost = (run: Run) => who.via === "cookie" && runtime.options.localRunner !== undefined
        && run.runner === runtime.options.localRunner && !store.isDemo() && store.isInstanceOperator(who.name) && runtime.fromThisComputer(request);
      const showHost = canSeeHost(admitted.run);
      const info = runSessionInfo(store, admitted.run, admitted.repo, clock(), showHost);
      const current = visibleRun(ctx, runId);
      if (current?.repo !== admitted.repo || (showHost && !canSeeHost(current.run))) return remoteStands(ctx) ? refusal(response, 404, "run") : undefined;
      return sendChecked(response, 200, "sessionInfo", info);
    }
    const query = liveQueryOf(url);
    if (query === null) return refusal(response, 400, "request");
    const read = readRunLive(runtime, request, who, runId, query.file, query.cursor, cursorKey);
    if (!read.ok) return remoteStands(ctx) ? refusal(response, 404, "run") : undefined;
    const ref = store.refForId(read.run.taskRef);
    const body: LiveSessionWindow = {
      version: ENGINE_API_VERSION,
      session: { kind: "run", id: read.run.id, task: ref !== null && ref.backend === "built-in" ? ref.externalId : null },
      // A repair is its build's own activity: its room is the build's (live.ts agent rooms).
      room: `agent:${boardRunOf(store, read.run.id)}`,
      live: read.run.finishedAt === null && !reviewerOffline(store, read.run, runtime.clock()),
      file: query.file,
      window: liveWindowOf(read.window),
    };
    return sendChecked(response, 200, "liveSessionWindow", body);
  }

  /** GET /agents/live/run/<id>/diff[?file=<n>[&from=<line>&count=<n>]]: a run's live worktree diff while active, or its
   * sealed post-run diff once finished (cookie sessions or admitted terminal-remote bearer tokens; re-proved before and after). */
  async function liveRunDiff(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response } = ctx;
    const isRemote = who.via === "bearer" && who.principal !== undefined && isRemoteTerminalRequest(request);
    if (who.via !== "cookie" && !isRemote) return refusal(response, 403, "session");
    const params = url.searchParams, fileParam = params.get("file"), fromParam = params.get("from"), countParam = params.get("count");
    if ([...params.keys()].some(key => key !== "file" && key !== "from" && key !== "count")
      || ["file", "from", "count"].some(key => params.getAll(key).length > 1)
      || (fileParam !== null && !/^(0|[1-9][0-9]{0,5})$/.test(fileParam))
      || (fromParam === null) !== (countParam === null) || (fromParam !== null && fileParam === null)
      || (fromParam !== null && !/^[1-9][0-9]{0,6}$/.test(fromParam))
      || (countParam !== null && (!/^[1-9][0-9]{0,2}$/.test(countParam) || Number(countParam) > DIFF_CONTEXT_MAX))) {
      return refusal(response, 400, "request");
    }
    const runId = Number(url.pathname.slice("/agents/live/run/".length, -"/diff".length));
    const allowed = () => visibleRun(ctx, runId);
    const admitted = allowed();
    if (admitted === null) return remoteStands(ctx) ? refusal(response, 404, "run") : undefined;
    const local = runtime.options.localRunner !== undefined && admitted.run.runner === runtime.options.localRunner;
    const opts = { local, repo: admitted.repo, nowMs: clock().getTime() };
    if (fileParam === null) {
      const payload = runDiffOf(store, evidenceRoot, admitted.run, opts);
      if (allowed() === null) return remoteStands(ctx) ? refusal(response, 404, "run") : undefined;
      return sendChecked(response, 200, "resultDiff", payload);
    }
    if (fromParam !== null && countParam !== null) {
      const context = runDiffContextOf(store, evidenceRoot, admitted.run, Number(fileParam), Number(fromParam), Number(countParam), opts);
      if (allowed() === null) return remoteStands(ctx) ? refusal(response, 404, "run") : undefined;
      return context === null ? refusal(response, 404, "file") : sendChecked(response, 200, "resultDiffContext", context);
    }
    const one = runDiffFileOf(store, evidenceRoot, admitted.run, Number(fileParam), opts);
    if (allowed() === null) return remoteStands(ctx) ? refusal(response, 404, "run") : undefined;
    return one === null ? refusal(response, 404, "file") : sendChecked(response, 200, "resultDiffFile", one);
  }

  /** This console's Flexible threads (flexible-session.ts): opened the first time interactive agent threads are on, or
   * at start when something of a thread may still run (so it can be stopped), and never while neither holds. Opened, the
   * holders a crashed console left behind are recovered once (launches, then answers), and the console's upkeep tick
   * expires answers past their deadlines and, with threads turned off, stops every thread this host holds (`upkeep`). */
  let flexible: FlexibleSessions | null = null;
  /** This console's launcher for a thread's network and storage (flexible-launcher.ts), made with the host. Its proxies
   * close with their launches, and all of them when the console stops (`close`, below). */
  let launcher: FlexibleLauncher | null = null;
  const openHost = (): FlexibleSessions | null => detachedWork(() => {
    // A rehearsal never opens the copy's threads: opening recovers their holders and stops their launches.
    if (inRehearsal()) return null;
    if (flexible !== null) return flexible;
    const opened = openFlexibleSessions(store);
    if (!opened.ok) return null;
    flexible = opened.sessions;
    void recoverFlexibleHolders(store, opened.sessions).catch(() => { /* the next start tries again */ });
    const made = createFlexibleLauncher(store);
    launcher = "prepare" in made ? made : null;
    return flexible;
  });
  if (flexibleAvailable(store) || flexibleWorkOpen(store)) openHost();
  /** The host for a road that starts or answers: null (the road refuses, before anything is looked up) while interactive
   * agent threads are off, read now. */
  const threadsOn = (): FlexibleSessions | null => flexibleAvailable(store) ? openHost() : null;
  /** The host for a person's read of their own threads, whatever the switch says: null only while no thread was ever
   * made here (nothing to read, and no host opened for it). */
  const threadsRead = (): FlexibleSessions | null => flexible ?? (flexibleAvailable(store) || flexibleThreadsExist(store) ? openHost() : null);
  /** Threads turned off are being stopped (one pass at a time). */
  let stopping = false;
  /** People's retired sign-ins are being tidied (one pass at a time). */
  let tidying = false;
  /** Ended threads' copies are being tidied (one pass at a time). */
  let tidyingEnded = false;
  /** A thread `who` owns, ready, in a project still theirs, read again from their saved session: its project, or null. */
  const ownedThread = (request: IncomingMessage, who: Who & { via: "cookie" }, thread: string): string | null => {
    if (rereadBrowser(runtime, request, who) === null) return null;
    const admitted = admitFlexibleThreadOwner(store, { thread, viewer: { name: who.name }, canAccess: repo => store.accountCanAccess(who.name, repo) });
    return admitted.ok ? admitted.repo : null;
  };
  /** An act's answer as data (`{ outcome, words }`): a thread's acts are a terminal's or an API client's, never a page's. */
  /** `command`: the exact command its words name, which a terminal shows whole on its own line to copy (everyday-9 C2):
   * only commands Toolroll wrote itself, from its own records; none when none could be written. */
  const acted = (response: JsonResponse, status: number, outcome: "done" | "refused", words: string, next?: string, command: string | null = null): void =>
    json(response, status, { outcome, words, ...(next === undefined ? {} : { next }), ...(command === null ? {} : { command }) });

  /** GET /agents/live/thread/<id>[?file=&cursor=&known=]: a Flexible thread's LiveSession window and its facts, its
   * owner's only; `known` (the facts' version the client holds) leaves unchanged facts out. A read: answered while
   * interactive agent threads are off too (flexible-available.ts), under the same owner checks. */
  async function liveThread(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response } = ctx;
    if (who.via !== "cookie") return refusal(response, 403, "session");
    const flexible = threadsRead();
    if (flexible === null) return refusal(response, 404, "thread");
    const known = url.searchParams.get("known"), wait = url.searchParams.get("wait");
    const plain = new URL(url.href);
    plain.searchParams.delete("known");
    plain.searchParams.delete("wait");
    const query = url.searchParams.getAll("known").length > 1 || (known !== null && !/^[0-9a-f]{16}$/.test(known))
      || url.searchParams.getAll("wait").length > 1 || (wait !== null && (wait !== "1" || known === null || !url.searchParams.has("cursor"))) ? null : liveQueryOf(plain);
    if (query === null) return refusal(response, 400, "request");
    const id = url.pathname.slice("/agents/live/thread/".length);
    // Admitted before the read and again after it: someone else's thread, or one gone from view, gets nothing read.
    if (ownedThread(request, who, id) === null) return refusal(response, 404, "thread");
    // `wait=1` (a client holding the facts' version and a cursor): when nothing it shows moved, the read waits for the
    // thread's next change on this host (or FLEXIBLE_WAIT_MS, or the client going away), then reads again under the same
    // checks. The change count is taken before the first read, so a change in between wakes it at once.
    const since = flexibleThreadChangeOf(flexible, { thread: id });
    let read = flexibleThreadLiveOf(store, flexible, { thread: id, viewer: { name: who.name }, file: query.file, cursor: query.cursor });
    if (!read.ok || ownedThread(request, who, id) === null) return refusal(response, 404, "thread");
    if (wait === "1" && since.ok && read.facts.version === known && read.window.ok && read.window.records.length === 0 && !read.window.restarted && !read.window.more) {
      const waited = waitFlexibleThreadChange(flexible, { thread: id, since: since.change, ms: FLEXIBLE_WAIT_MS, abandoned: stop => { response.once("close", stop); } });
      if ("then" in waited) await waited;
      if (response.destroyed || response.writableEnded) return;
      if (ownedThread(request, who, id) === null) return refusal(response, 404, "thread");
      read = flexibleThreadLiveOf(store, flexible, { thread: id, viewer: { name: who.name }, file: query.file, cursor: query.cursor });
      if (!read.ok || ownedThread(request, who, id) === null) return refusal(response, 404, "thread");
    }
    const body: LiveSessionWindow = { version: ENGINE_API_VERSION, session: { kind: "thread", id, task: null }, room: `thread:${id}`, live: read.live, file: query.file, window: read.window,
      ...(known === read.facts.version ? {} : { thread: read.facts }) };
    return sendChecked(response, 200, "liveSessionWindow", body);
  }

  /** The last read of each thread's changes, by the commit it read: a file read of the same commit reuses it. */
  const changesRead = new Map<string, { tip: string | null; changes: ThreadChanges }>();
  async function threadChanges(id: string): Promise<ThreadChanges> {
    const tip = flexibleThreadTipOf(store, id);
    const held = changesRead.get(id);
    if (held !== undefined && tip !== null && held.tip === tip) return held.changes;
    const read = await flexibleThreadChanges(store, { thread: id });
    if (changesRead.size >= 32) changesRead.delete(changesRead.keys().next().value!);
    // Only a read that names the commit it read is kept for the next file read of that same commit.
    if (read.tip !== null && read.tip === tip) changesRead.set(id, { tip: read.tip, changes: read.changes });
    return read.changes;
  }

  /** GET /agents/live/thread/<id>/diff[?file=<n>]: what a thread changed since it started (its committed work against the
   * commit it started from, read in a quarantine: flexible-import.ts readFlexibleChanges), as a result's changes are
   * shown: its files, or one file's hunks. Cleaned, key-shaped lines hidden. Its owner's only, admitted before and after
   * the read; a read, answered while interactive agent threads are off too. */
  async function liveThreadDiff(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response } = ctx;
    if (who.via !== "cookie") return refusal(response, 403, "session");
    const params = url.searchParams, fileParam = params.get("file");
    if ([...params.keys()].some(key => key !== "file") || params.getAll("file").length > 1 || (fileParam !== null && !/^(0|[1-9][0-9]{0,5})$/.test(fileParam))) return refusal(response, 400, "request");
    const flexible = threadsRead();
    if (flexible === null) return refusal(response, 404, "thread");
    const id = url.pathname.slice("/agents/live/thread/".length, -"/diff".length);
    if (ownedThread(request, who, id) === null) return refusal(response, 404, "thread");
    const changes = await threadChanges(id);
    const turn = Number(store.handle.prepare("SELECT max(seq) AS seq FROM thread_turn WHERE thread = ? AND status <> 'withdrawn'").get(id)?.["seq"] ?? 0);
    if (ownedThread(request, who, id) === null) return refusal(response, 404, "thread");
    if (fileParam === null) return sendChecked(response, 200, "resultDiff", threadDiffOf(id, turn, changes, { edited: flexibleThreadEdited(flexible, { thread: id }) }));
    const one = threadDiffFileOf(id, turn, changes, Number(fileParam));
    return one === null ? refusal(response, 404, "file") : sendChecked(response, 200, "resultDiffFile", one);
  }

  /** GET /agents/live/threads: the person's own Flexible threads, as the work list shows them, and whether interactive
   * agent threads are on (`on`): a read, answered while they are off too (with the threads already made). */
  async function liveThreads(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response } = ctx;
    if (who.via !== "cookie") return refusal(response, 403, "session");
    if ([...url.searchParams.keys()].length > 0) return refusal(response, 400, "request");
    if (rereadBrowser(runtime, request, who) === null) return refusal(response, 403, "session");
    const on = flexibleAvailable(store);
    const flexible = threadsRead();
    if (flexible === null) return sendChecked(response, 200, "liveThreads", { version: ENGINE_API_VERSION, on, threads: [] } satisfies LiveThreads);
    const read = flexibleThreadsOf(store, flexible, { owner: who.name });
    if (!read.ok) return refusal(response, 404, "thread");
    const body: LiveThreads = { version: ENGINE_API_VERSION, on, threads: read.threads.filter(one => store.accountCanAccess(who.name, one.repo))
      .map(one => ({ id: one.id, title: one.title, project: one.project, level: one.level, live: one.live, waiting: one.waiting, costUsd: one.turn?.costUsd ?? null,
        turn: one.turn?.status ?? null, ended: one.ended !== undefined, stopPending: one.stopPending, ship: one.ship?.state ?? null, turnSeq: one.turn?.seq ?? null,
        shipSeq: one.ship?.seq ?? null })) };
    return sendChecked(response, 200, "liveThreads", body);
  }

  /** POST /agents/live/thread/<id>/answer: the thread's owner answers one request of its agent, naming the request, the
   * card digest they were shown, and their choice; decided and sent only through F2d with their own session. Refused
   * while interactive agent threads are off. */
  async function threadAnswer(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response, posted } = ctx;
    const flexible = threadsOn();
    if (flexible === null) return acted(response, 404, "refused", FLEXIBLE_UNAVAILABLE);
    if (who.via !== "cookie") return acted(response, 403, "refused", "Only a person signed in here can answer an agent.");
    const id = url.pathname.slice("/agents/live/thread/".length, -"/answer".length);
    if (ownedThread(request, who, id) === null) return acted(response, 404, "refused", "There's no such thread.");
    const body = readForm(posted, CONSOLE_FORMS.threadAnswer);
    const decision = body.get("decision"), question = body.get("question"), answer = body.get("answer");
    const choice: FlexibleChoice | null = decision === "accept" || decision === "decline" ? { decision } : question !== null && answer !== null && decision === null ? { question, answer } : null;
    if (choice === null) return acted(response, 400, "refused", "That answer isn't one Toolroll can read. Nothing was sent.");
    // This very session, bound to the decision: its saved authority (the session row, the account's standing at the
    // session's generation, the thread's project) is read again inside F2d's decision and its final attempt.
    // The saved row as it stands now, compared whole with the one admitted here: the same row (its id hash), account,
    // generation and role, the same immutable bindings (authority, local-mode generation, key epoch and key hash,
    // creation), still held in memory, within its lifetime (an expired row that wasn't deleted yet refuses), and the
    // account's standing and the thread's project unchanged.
    const held = sessionHeld(who, id);
    if (held === null) return acted(response, 403, "refused", "Only a person signed in here can answer an agent.");
    const done = await answerFlexibleRequest(store, flexible, { thread: id, request: body.get("request") ?? "", shownDigest: body.get("card") ?? "",
      by: { kind: "person", name: who.name, generation: who.session.generation }, choice, held });
    return done.ok ? acted(response, 200, "done", "Sent to the agent.") : acted(response, 409, "refused", done.message);
  }

  /**
   * POST /agents/live/thread: a new thread in a project of the person's. Starting one is a person's yes to exact terms
   * (flexible-start.ts): posted without `terms`, it answers the terms card (`{ outcome: "thread-terms", key, terms }`)
   * and starts nothing; posted with the card's key, the card is made again now and the thread starts only if its key is
   * exactly the one posted (anything that moved in between is a stale card, refused). The yes is proved as an approval's
   * is (scope.ts authenticateApprover: a password typed now, or, where the existing rules let it stand in, the person's
   * own session in a solo or Passwordless install, or the local owner's own act at this computer); the thread's first
   * launch is held to the network the card showed. Refused while interactive agent threads are off. Claude Code only for
   * now: a thread asked for with any other agent is refused ("Codex threads come later").
   */
  async function threadStart(ctx: HandlerContext): Promise<void> {
    const { who, request, response, posted } = ctx;
    const flexible = threadsOn();
    if (flexible === null) return acted(response, 404, "refused", FLEXIBLE_UNAVAILABLE, store.isInstanceOperator(who.name) ? "turn-on" : "ask-operator");
    if (who.via !== "cookie" || rereadBrowser(runtime, request, who) === null) return acted(response, 403, "refused", "Only a person signed in here can start a thread.");
    if (launcher === null) return acted(response, 409, "refused", "This console can't give a thread its network, so no thread was started.");
    const body = readForm(posted, CONSOLE_FORMS.threadStart);
    const agent = body.get("agent");
    if (agent !== null && agent !== "claude") return acted(response, 409, "refused", FLEXIBLE_CLAUDE_ONLY);
    const repo = body.get("repo") ?? "", message = body.get("message") ?? "";
    if (!store.accountCanAccess(who.name, repo)) return acted(response, 403, "refused", "That project is outside your access.");
    const by = { name: who.name, generation: who.session.generation };
    // What's still missing, in order (on → your own sign-in → the project's terms), named so the terminal can open it.
    const next = flexibleReadiness(store, by, repo);
    if (next !== null) return acted(response, 409, "refused", FLEXIBLE_NEXT_WORDS[next], next);
    const made = flexibleStartCard(store, { repo, by, model: body.get("model"), message });
    if (!made.ok) return acted(response, 409, "refused", made.message);
    const card = made.card;
    const shown = body.get("terms");
    if (shown === null || shown === "") {
      const rows = [...card.summary.decisions, ...card.summary.differs].map(row => ({ label: row.label, words: row.words, lines: row.lines ?? [] }));
      return json(response, 200, { outcome: "thread-terms", key: card.summary.key, terms: rows, notes: card.summary.warnings.map(note => note.words), lines: summaryLines(card.summary) });
    }
    if (shown !== card.summary.key) return acted(response, 409, "refused", "The terms changed since they were shown. Read them again before starting. Nothing was started.");
    const proved = authenticateApprover(store, who.name, body.get("password") ?? "", repo);
    if (!proved.ok || !START_PROOFS.has(proved.method)) return acted(response, 403, "refused", "Starting a thread needs your password here. Nothing was started.");
    // The local owner's own act, exactly this one, still standing (re-read now).
    if (proved.method === "local-owner" && localActNow(store, "start-thread") === null) return acted(response, 403, "refused", "Starting a thread needs your password here. Nothing was started.");
    const started = await startFlexibleThread(store, flexible, { repo, by, digest: card.digest, message, model: card.model, billing: card.billing, startKey: card.summary.key, launcher,
      freshProof: FRESH_PROOFS.has(proved.method), expectNetwork: card.network });
    if (!started.ok) return acted(response, 409, "refused", started.message);
    // The thread itself, so the terminal selects it (the same thread again for a replayed start).
    return json(response, 200, { outcome: "done", words: started.replayed ? "This thread already started." : "The thread started.", thread: started.thread });
  }

  /** The task an address names, in view as its page would be (the route admitted its project already). */
  function familyAt(url: URL, verb: string) {
    const task = matchTaskPath(url.pathname, `/${verb}$`);
    const family = task === null ? null : runtime.familyOf(task.taskId);
    return family === null || (verb !== "steps" && family.problem !== null) ? null : family;
  }

  /** GET /t/<task>/steps: the task's step cards. */
  async function taskSteps(ctx: HandlerContext): Promise<void> {
    const { url, response, who } = ctx;
    // One query key is known: `choices=1` (the model picker's read); anything else is refused as before.
    const keys = [...url.searchParams.keys()];
    const withChoices = url.searchParams.get("choices") === "1";
    if (keys.some(key => key !== "choices") || keys.length > 1 || (keys.length === 1 && !withChoices)) return refusal(response, 400, "request");
    const features = ctx.request.headers["x-toolroll-features"]?.toString().split(",").map(value => value.trim()) ?? [];
    const taskRecovery = features.includes("task.recovery.v1");
    const family = familyAt(url, "steps");
    if (family === null || (!taskRecovery && family.problem !== null)) return refusal(response, 404, "task");
    const includeQuestion = who.via === "cookie" && who.role === "approver";
    const canRecover = taskRecovery && includeQuestion;
    const read = conditional(ctx, [family.root.id, family.current.id, family.current.repo]);
    if (!remoteStillSees(ctx, "steps") || read.hit(() => openingFor(store, who.name, "task:" + family.current.id, ctx.now, null, null).opening)) return;
    const payload = stepCardsOf({ store, family, now: clock(), access: runtime.workAccess(), evidenceRoot, viewer: who.name, withChoices,
      taskRecovery, canRecover, includeQuestion, localRunner: who.via === "cookie" ? runtime.options.localRunner : undefined });
    // Installed terminals compare a 32-character refresh key, then post the full digest from /approval.
    const terms = payload.cards?.find(card => card.key === "approve")?.terms;
    if (terms) terms.key = terms.key.slice(0, 32);
    if (canRecover && !family.problem && !payload.movedToRoadmap && family.current.state !== "cancelled") {
      if (who.authority === "local-owner" && payload.recovery?.kind === "unlink") delete payload.recovery;
      const { refId, repo, id: task } = family.current;
      if (repo === null) {
        const placement = placementOffer(store, task, who.name, ctx.now, runtime);
        if (placement) payload.recovery = placement.offer;
      }
      const ask = taskQuestion(store, refId, repo, payload.liveRun);
      if (ask && !ask.closed) payload.recovery = { kind: "reply", task, run: ask.run, target: String(ask.id), digest: ask.digest, summary: ask.text };
      if (!payload.recovery && !payload.held) {
        const hold = phoneHold(store, refId, repo, ctx.now)?.offer;
        if (hold) payload.recovery = { kind: "unhold", task, target: String(hold.id), digest: hold.digest, summary: hold.reason };
      }
    }
    if (family.problem === null) Object.assign(payload, openingFor(store, who.name, "task:" + family.current.id, ctx.now, null, payload.latestRun));
    if (who.via === "cookie" && family.problem === null && !payload.movedToRoadmap &&
        features.includes("task.finish.v1") &&
        family.versions.every(one => runtime.visible(one.repo) && store.accountCanAccess(who.name, one.repo))) {
      const finish = phoneFinishOf(store, family, who.name, { now: ctx.now, access: runtime.workAccess(), evidenceRoot, git: finishGit });
      if (finish) payload.finish = finish;
    }
    if (payload.review !== null) payload.review.buildNow = who.via === "cookie" && who.role === "approver" && (who.authority === "local-owner" || sessionYesPossible(store, who.name, true));
    if (!remoteStillSees(ctx, "steps")) return;
    // Approval documents, result files, live checks and recovery offers must be inspected on every visit.
    const plain = !withChoices && !taskRecovery && !features.includes("task.finish.v1") && family.problem === null && family.versions.length === 1
      && family.current.state === "queued" && payload.latestRun === null && payload.scopeDigest === null
      && !payload.held && !payload.waiting && !payload.planQueued && !payload.recovery && !payload.review && !payload.approval;
    read.reply(checkEngineResponse("stepCards", payload), plain, payload.opening);
  }

  const conversations = conversationReader(cursorKey);
  /** GET /t/<task>/conversation[?before=]: one page of the task's conversation, newest first. A signed-in session only, like
   * the live output it holds, with the session, the family and every run it used proved again after the read. */
  async function taskConversation(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response } = ctx;
    if (who.via !== "cookie") return refusal(response, 403, "session");
    const before = url.searchParams.get("before");
    if ([...url.searchParams.keys()].some(key => key !== "before") || url.searchParams.size > 1 || (before !== null && before.length > 4_096)) return refusal(response, 400, "request");
    const inView = () => {
      if (rereadBrowser(runtime, request, who) === null) return null;
      const family = familyAt(url, "conversation");
      return family !== null && family.versions.every(one => runtime.visible(one.repo) && store.accountCanAccess(who.name, one.repo)) ? family : null;
    };
    const family = inView();
    if (family === null) return refusal(response, 404, "task");
    const read = await taskConversationOf(conversations, { store, evidenceRoot, family, now: clock(), viewer: who.name, ownNotesOnly: false, before,
      localRunner: runtime.options.localRunner, commands: run => runLiveCommands(store, run, clock()),
      runVisible: run => { const repo = runtime.taskRepoOf(run.taskRef); return repo !== null && runtime.runVisible(run) && store.accountCanAccess(who.name, repo); } });
    if (!read.ok) return refusal(response, 400, "request");
    return inView() !== null && read.stillAllowed() ? sendChecked(response, 200, "taskConversation", read.page) : refusal(response, 404, "task");
  }

  /** GET /t/<task>/approval: the approval waiting on the task's current version, as its page's approval form carries it
   * (contracts/engine-api.ts approvalCardSchema). A terminal client's session presenting its own key only: this read
   * mints, so a cookie alone (a browser, another port) is never enough; browser sessions use the task page. The page's
   * own assembly (taskViewData) decides whether a yes can be taken at all; nothing is minted for a yes this session
   * couldn't give here (it needs a password: the browser asks), and a card read again holds the same nonce
   * (heldApprovalNonce), so reads never grow the shared pool. */
  async function taskApproval(ctx: HandlerContext): Promise<void> {
    const { url, response, who, request } = ctx;
    if (who.via !== "cookie") return refusal(response, 403, "session");
    if (!runtime.browserKeys.terminalKeyed(who, request)) return refusal(response, 403, "key");
    const paramKeys = [...url.searchParams.keys()];
    const allowStepUp = paramKeys.length === 1 && paramKeys[0] === "stepup" && url.searchParams.get("stepup") === "1";
    if (paramKeys.length > 0 && !allowStepUp) return refusal(response, 400, "request");
    const family = familyAt(url, "approval");
    if (family === null) return refusal(response, 404, "task");
    const taskId = family.current.id;
    const none = (problem: string) => sendChecked(response, 200, "approvalCard", { version: ENGINE_API_VERSION, task: taskId, key: null, digest: null, nonce: null, terms: [], problem });
    const waits = (view: NonNullable<ReturnType<typeof runtime.taskViewData>>) => view.nonce !== "" && view.approvalDigest != null && view.approvalSummary != null;
    // The words people typed into the notes this revision was sent back with (read only when there is a revision).
    const sentBackTyped = (view: NonNullable<ReturnType<typeof runtime.taskViewData>>) => view.revision == null || "problem" in view.revision ? []
      : typedNotesFor(runtime.store, taskId, 100).filter(one => one.kind === "sent-back");
    // Read without minting (the page's own conditions say whether a yes can be taken); only a yes this session can give
    // here gets a nonce, the one held for this person, task and digest if there is one. Clients with native password
    // step-up UI (the Mac app) pass ?stepup=1 to still receive terms, digest, and a single-use nonce while POST /approve
    // enforces the exact password/freshness/seal rules unchanged.
    const view = runtime.taskViewData(taskId, who, null, { mintNonce: false });
    if (view === null) return refusal(response, 404, "task");
    if (!waits(view)) return none(view.planUnavailable ? PLAN_UNAVAILABLE : NOTHING_TO_APPROVE);
    const reading = () => {
      if (!view.scope) return undefined;
      const result = planReadingFor(store, evidenceRoot, family.current.refId, view.scope, view.approvalSummary!, view.documentHash ?? null);
      for (const note of view.approvalDecision?.unusual ?? []) {
        if (!view.approvalSummary?.warnings.some(warning => warning.words === note)) result.risks.push(note);
      }
      const decision = view.approvalDecision;
      return { ...result, planner: decision?.from ?? undefined, reviewer: decision?.agents.review ?? undefined,
        estimateMinutes: decision?.estimateMinutes ?? undefined, latestRun: view.runs[0]?.id };
    };
    const contract = view.planContract;
    const currentContract = contract && ("problem" in contract || contract.current) &&
      contract.run === store.latestPlanArtifact(family.current.refId)?.run ? contract : null;
    if (view.approvalLocal?.eligible !== true) {
      if (!allowStepUp) {
        return none(`${view.approvalLocal?.eligible === false ? `${view.approvalLocal.message} ` : "This approval needs your password. "}${APPROVE_IN_BROWSER}`);
      }
      const passwordSet = runtime.store.accountOf(who.name)?.passwordSet === true;
      const problem = !passwordSet
        ? "Set a password to approve this."
        : view.approvalFresh !== null
          ? null
          : "Enter your password to approve.";
      return sendChecked(response, 200, "approvalCard", {
        version: ENGINE_API_VERSION,
        task: taskId,
        reading: reading(),
        key: view.approvalDigest!.slice(0, 32),
        digest: view.approvalDigest,
        nonce: runtime.heldApprovalNonce(who.name, taskId, view.approvalDigest!),
        terms: approvalTermsOf(view.approvalSummary!, currentContract, view.revision ?? null, sentBackTyped(view)),
        problem,
      });
    }
    return sendChecked(response, 200, "approvalCard", { version: ENGINE_API_VERSION, task: taskId, reading: reading(), key: view.approvalDigest!.slice(0, 32), digest: view.approvalDigest,
      nonce: runtime.heldApprovalNonce(who.name, taskId, view.approvalDigest!), terms: approvalTermsOf(view.approvalSummary!, currentContract, view.revision ?? null, sentBackTyped(view)), problem: null });
  }

  /** GET /t/<task>/diff[?run=<id>[&file=<n>[&from=<line>&count=<n>]]]: the result's files, one file's hunks (which needs
   * the run it is of), or at most DIFF_CONTEXT_MAX lines of that file around them (which need the file). */
  async function taskDiff(ctx: HandlerContext): Promise<void> {
    const { url, response } = ctx;
    const params = url.searchParams, runParam = params.get("run"), fileParam = params.get("file"), fromParam = params.get("from"), countParam = params.get("count");
    if ([...params.keys()].some(key => key !== "run" && key !== "file" && key !== "from" && key !== "count")
      || ["run", "file", "from", "count"].some(key => params.getAll(key).length > 1)
      || (runParam !== null && !/^[1-9][0-9]{0,14}$/.test(runParam)) || (fileParam !== null && !/^(0|[1-9][0-9]{0,5})$/.test(fileParam))
      || (fileParam !== null && runParam === null)
      || (fromParam === null) !== (countParam === null) || (fromParam !== null && fileParam === null)
      || (fromParam !== null && !/^[1-9][0-9]{0,6}$/.test(fromParam)) || (countParam !== null && (!/^[1-9][0-9]{0,2}$/.test(countParam) || Number(countParam) > DIFF_CONTEXT_MAX))) {
      return refusal(response, 400, "request");
    }
    const family = familyAt(url, "diff");
    if (family === null) return refusal(response, 404, "task");
    // Only the family's own results, each still in view from its current row.
    const run = resultRunOf(store, family, one => runtime.runVisible(one), runParam === null ? null : Number(runParam))?.run;
    if (run === undefined) return refusal(response, 404, "run");
    const remoteRecheck = (): boolean => remoteStillSees(ctx, "diff");
    if (fileParam === null) {
      const payload = resultDiffOf(store, evidenceRoot, family.root.id, run);
      return remoteRecheck() ? sendChecked(response, 200, "resultDiff", payload) : undefined;
    }
    if (fromParam !== null && countParam !== null) {
      // The project's repository as Toolroll records it for this run (never a path the checkout names).
      const context = resultDiffContextOf(store, evidenceRoot, family.root.id, run!, Number(fileParam), Number(fromParam), Number(countParam), runtime.taskRepoOf(run!.taskRef));
      if (!remoteRecheck()) return;
      return context === null ? refusal(response, 404, "file") : sendChecked(response, 200, "resultDiffContext", context);
    }
    const one = resultDiffFileOf(store, evidenceRoot, family.root.id, run!, Number(fileParam));
    if (!remoteRecheck()) return;
    return one === null ? refusal(response, 404, "file") : sendChecked(response, 200, "resultDiffFile", one);
  }

  /** GET /t/<task>/result[?run=<id>]: the task's verified human-readable result (scout report, builder handoff, and screenshots). */
  async function taskResult(ctx: HandlerContext): Promise<void> {
    const { url, response } = ctx;
    const params = url.searchParams, runParam = params.get("run");
    if ([...params.keys()].some(key => key !== "run")
      || params.getAll("run").length > 1
      || (runParam !== null && !/^[1-9][0-9]{0,14}$/.test(runParam))) {
      return refusal(response, 400, "request");
    }
    const family = familyAt(url, "result");
    if (family === null) return refusal(response, 404, "task");
    const run = resultRunOf(store, family, one => runtime.runVisible(one), runParam === null ? null : Number(runParam))?.run;
    if (run === undefined) return refusal(response, 404, "run");
    const payload = taskResultOf(store, evidenceRoot, family, run, ctx.now, runtime.workAccess());
    return remoteStillSees(ctx, "result") ? sendChecked(response, 200, "taskResult", payload) : undefined;
  }

  /**
   * POST /login/once: the local owner's one-time link, redeemed for a terminal client. The same link the console's
   * socket mints (`toolroll open`'s link verb), the same map and the same local-owner session as GET /login/once/<code>,
   * answered as JSON with the cookie, the form token and the mutation key for that client's memory.
   *
   * - One time: the code is spent the moment it is presented, before any other check, whatever happens next, by either
   *   road; a used or expired code is refused (410). A stolen used link is worthless.
   * - Never a browser's: a request with an Origin or any Sec-Fetch header is refused, and the request must be a JSON POST
   *   carrying `x-toolroll-client: terminal` — headers a cross-origin page can't send without a CORS preflight, which
   *   this console never answers. The code rides in the body, never a URL.
   * - Local owner only, from this computer only, at the console's own loopback address only: never over a forwarded,
   *   remote or tailnet road. Local mode is read again in the same transaction the session is saved in, at the link's
   *   generations.
   * - Always keyed: the session gets a mutation key bound to this console start even where a browser gets none (a
   *   tailnet machine, an --allow-host install), and every change it makes must present it (mutation-key.ts keyed).
   * - No-store, no referrer; nothing here logs the code, the cookie or the key (the ledger notes the sign-in only).
   */
  async function redeemLink(ctx: EdgeContext): Promise<void> {
    const { request, response } = ctx;
    response.setHeader("Pragma", "no-cache");
    const raw = await bodyOf(request, 1024);
    let code: string | null = null;
    if (raw !== null) { try { const read = linkRedemptionRequestSchema.safeParse(JSON.parse(raw)); code = read.success ? read.data.code : null; } catch { code = null; } }
    // The one admission both link roads share (link-redemption.ts), the spend first, whatever happens next.
    const held = spendLink(runtime, code);
    const refused = (status: number, error: string, why?: string): void => {
      if (why !== undefined && held !== undefined) runtime.recordSignIn(held.account, "sign-in refused", "one-time link (terminal)", why);
      return refusal(response, status, error);
    };
    // Never a browser's: these come before the shared admission, and the link is already spent.
    const headers = request.headers;
    if (headers.origin !== undefined || Object.keys(headers).some(name => name.startsWith("sec-fetch-"))) return refused(403, "browser", "opened by a browser page");
    if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(String(headers["content-type"] ?? "")) || headers["x-toolroll-client"] !== "terminal") return refused(400, "request");
    if (code === null) return refused(400, "request");
    const admitted = admitLink(runtime, request, held, "terminal");
    if (!admitted.ok) return refusal(response, admitted.refusal.status, admitted.refusal.why);
    const fields: { keyEpoch: string | null; keyHash: string | null } = { keyEpoch: null, keyHash: null };
    // Its key, always (a tailnet machine's included, where a browser gets none): the cookie alone, which any server on
    // another port of this computer receives, never acts for it. Only at this console's own loopback address.
    const key = runtime.browserKeys.issueForClient(fields, request);
    if (key === null) return refused(403, "host", "not this console's own address");
    const id = randomBytes(32).toString("hex"), csrf = randomBytes(32).toString("hex");
    if (!saveLinkSession(runtime, request, admitted.held, "terminal", { id, csrf, keys: fields })) return refusal(response, 410, "used");
    const body: LinkRedemption = { version: ENGINE_API_VERSION, account: admitted.held.account, cookie: { name: SESSION_COOKIE, value: id }, csrf, key, epoch: runtime.keyEpoch,
      passwordSet: runtime.store.accountOf(admitted.held.account)?.passwordSet === true };
    return sendChecked(response, 200, "linkRedemption", body);
  }

  // ---- threads for everyday use (threads-everyday S4/S5), kept after the reviewed handlers above ----

  /** This very session, as a check run again later (inside a decision's or an admission's own transaction): the saved row
   * as it stands then, compared whole with the one admitted now: the same row (its id hash), account, generation and
   * role, the same immutable bindings (authority, local-mode generation, key epoch and key hash, creation), still held
   * in memory, within its lifetime (an expired row that wasn't deleted yet refuses), and the account's standing and the
   * thread's project unchanged. Null when the session isn't saved here at all. */
  const sessionHeld = (who: Who & { via: "cookie" }, id: string): (() => boolean) | null => {
    const sessionHash = runtime.sessions.hashOf(who.session);
    const admitted = sessionHash === null ? null : store.webSession(sessionHash);
    if (admitted === null || admitted.account !== who.name) return null;
    return (): boolean => {
      const saved = store.webSession(admitted.idHash), account = store.accountOf(who.name);
      return saved !== null && saved.idHash === admitted.idHash && saved.account === admitted.account && saved.generation === admitted.generation && saved.role === admitted.role
        && saved.authority === admitted.authority && saved.localGeneration === admitted.localGeneration && saved.keyEpoch === admitted.keyEpoch && saved.keyHash === admitted.keyHash
        && saved.createdAt === admitted.createdAt && sessionWithinLifetime(saved, clock().getTime()) && runtime.sessions.holds(who.session)
        && account !== null && account.revokedAt === null && account.generation === saved.generation && account.generation === who.session.generation && account.role === saved.role
        && admitFlexibleThreadOwner(store, { thread: id, viewer: { name: who.name }, canAccess: repo => store.accountCanAccess(who.name, repo) }).ok;
    };
  };
  /**
   * POST /agents/live/thread/<id>/turn: Reply. The thread's owner sends its agent their next message (`message`), named
   * by `key` (32 hex, the client's: the same key again never takes a second turn). Proved as a start is (a password typed
   * now, or where the rules let it stand in, the person's own session on a solo or Passwordless install, or the local
   * owner's own act `reply-thread`); their session is re-read inside the admission's own transaction. Refused while
   * interactive agent threads are off.
   */
  async function threadTurn(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response, posted } = ctx;
    const flexible = threadsOn();
    if (flexible === null) return acted(response, 404, "refused", FLEXIBLE_UNAVAILABLE);
    if (who.via !== "cookie" || rereadBrowser(runtime, request, who) === null) return acted(response, 403, "refused", "Only a person signed in here can reply to a thread.");
    const id = url.pathname.slice("/agents/live/thread/".length, -"/turn".length);
    const repo = ownedThread(request, who, id);
    if (repo === null) return acted(response, 404, "refused", "There's no such thread.");
    if (launcher === null) return acted(response, 409, "refused", "This console can't give a thread its network, so nothing was sent.");
    const body = readForm(posted, CONSOLE_FORMS.threadTurn);
    const message = body.get("message") ?? "", key = body.get("key") ?? "";
    if (message.trim() === "" || !/^[0-9a-f]{32}$/.test(key)) return acted(response, 400, "refused", "That reply isn't one Toolroll can read. Nothing was sent.");
    const proved = authenticateApprover(store, who.name, body.get("password") ?? "", repo);
    if (!proved.ok || !START_PROOFS.has(proved.method)) return acted(response, 403, "refused", "Replying here needs your password. Nothing was sent.");
    if (proved.method === "local-owner" && localActNow(store, "reply-thread") === null) return acted(response, 403, "refused", "Replying here needs your password. Nothing was sent.");
    const held = sessionHeld(who, id);
    if (held === null) return acted(response, 403, "refused", "Only a person signed in here can reply to a thread.");
    const sent = await continueFlexibleThread(store, flexible, { thread: id, by: { name: who.name, generation: who.session.generation }, message, key, freshProof: FRESH_PROOFS.has(proved.method),
      held, launcher });
    if (!sent.ok) return acted(response, 409, "refused", sent.message);
    // A resend after an attempt that never reached the agent says so, with why that one ended.
    const again = sent.resent === undefined ? "" : `Your earlier send (turn ${sent.resent.seq}) never reached the agent${sent.resent.detail === null ? "" : ` (${sent.resent.detail.slice(0, 200)})`}, so it was sent again. `;
    return json(response, 200, { outcome: "done", words: again + (sent.replayed ? "That reply was already sent." : `Sent. Turn ${sent.seq} started; the agent has the conversation so far.`),
      turn: sent.turn });
  }

  /**
   * POST /agents/live/thread/<id>/stop and /end: the thread's owner stops its agent's turn (the thread stays open) or
   * ends the thread (final; its work can still be shipped). Each only narrows: their own session (re-read), no
   * password, and a local owner's own act (`stop-thread`, `end-thread`). Answered while interactive agent threads are
   * off too: turning them off never stops anyone stopping or ending a thread.
   */
  const threadClose = (act: "stop" | "end") => async (ctx: HandlerContext): Promise<void> => {
    const owned = ownThread(ctx, `/${act}`, "Only a person signed in here can do that.", act === "end" ? "end-thread" : "stop-thread", true);
    if (owned === null) return;
    const { response, who, flexible, id } = owned;
    const done = await closeFlexibleThread(store, flexible, { thread: id, by: { name: who.name, generation: who.session.generation }, act });
    if (!done.ok) return acted(response, 409, "refused", done.message);
    // Edits its agent left uncommitted are said, with the save that keeps them (stranger 17), once its agent has stopped.
    const left = act === "end" && !done.already && !done.stopPending ? (await flexibleUncommittedFiles(store, { thread: id })).length : 0;
    const words = act === "end"
      ? done.already ? "This thread had already ended." : done.stopPending ? "Ended. Stopping its agent…"
        : left > 0 ? `Ended. Its agent left uncommitted edits in ${left} file${left === 1 ? "" : "s"}: save its work as a branch (S on the thread) to keep them.`
        // Ship promised only where this project can take one; Save as branch works everywhere.
        : flexibleShipNeedsFor(store, id) === null ? "Ended. You can still ship its work, or save it as a branch." : "Ended. You can still save its work as a branch (S on the thread)."
      : done.stopPending ? "Stopping its agent…" : "Stopped. Reply to go on.";
    return acted(response, 200, "done", words);
  };

  /**
   * POST /agents/live/thread/<id>/ship: Ship. Posted without `terms` it answers the exact terms a Ship would sign now
   * (`{ outcome: "ship-terms", key, digest, lines, laptop, command }`) and does nothing. Posted with the terms' key and
   * digest it presses, only on the laptop road (the owner's D1): this computer's local owner, in their live session, with
   * the exact act `ship-thread`, on an install where nobody has a password (flexible-laptop.ts, read again at every step
   * that acts on it). Anywhere else Ship takes a password typed now, which this road never takes: it answers the command
   * that does (`toolroll thread ship <id> --key <key>`, a hidden password prompt). The press's own contract is
   * flexible-ship.ts shipFlexible, unchanged. Its terms and press never check the switch (arming does, inside).
   */
  async function threadShip(ctx: HandlerContext): Promise<void> {
    const owned = ownThread(ctx, "/ship", "Only a person signed in here can ship a thread's work.");
    if (owned === null) return;
    const { response, who, flexible, id } = owned, { posted } = ctx;
    const by = { name: who.name, generation: who.session.generation };
    const shown = await flexibleThreadShipTerms(store, { thread: id, by });
    // A project that can't take a Ship: its words offer Save as branch, whose command goes with them.
    if (!shown.ok) return acted(response, 409, "refused", shown.message, undefined, shown.reason === "no-check" || shown.reason === "no-publishing" ? `toolroll thread save ${id.slice(0, 8)}` : null);
    const laptop = who.authority === "local-owner" && who.session.localGeneration !== null
      && laptopShipProblem(store, { owner: who.name, localGeneration: who.session.localGeneration }) === null;
    const command = `toolroll thread ship ${id} --key ${shown.summary.key}`;
    const body = readForm(posted, CONSOLE_FORMS.threadShip);
    const key = body.get("terms") ?? "";
    if (key === "") return json(response, 200, { outcome: "ship-terms", key: shown.summary.key, digest: shown.digest, lines: summaryLines(shown.summary), laptop, ...(laptop ? {} : { command }) });
    if (!laptop) return acted(response, 403, "refused", `Shipping needs your password typed now. Run \`${command}\` in a terminal. Nothing was shipped.`);
    if (localActNow(store, "ship-thread") === null) return acted(response, 403, "refused", "Shipping from here needs your own act at this computer. Nothing was shipped.");
    const held = sessionHeld(who, id);
    if (held === null || !held()) return acted(response, 403, "refused", "Only a person signed in here can ship a thread's work.");
    // The session goes with the proof: asked again inside the consent's own transaction, after the lock, the agent's
    // stop and the reads of the thread's branch (a session that ended meanwhile consents to nothing).
    const shipped = await shipFlexibleThread(store, flexible, { thread: id, by, proof: { kind: "local-owner", held }, shownDigest: body.get("digest") ?? "", shownKey: key, now: new Date() });
    if (!shipped.ok) return acted(response, 409, "refused", shipped.message);
    const commit = latestFlexibleShip(store, id)?.candidate.slice(0, 12) ?? "";
    return acted(response, 200, "done", `Shipping: checks run on commit ${commit}; Toolroll merges it once they pass.`);
  }

  /** POST /agents/live/thread/<id>/ship/cancel: the owner stops the thread's armed Ship for good (it only narrows). */
  async function threadShipCancel(ctx: HandlerContext): Promise<void> {
    const owned = ownThread(ctx, "/ship/cancel", "Only a person signed in here can do that.", "cancel-ship");
    if (owned === null) return;
    const { response, who, id } = owned;
    const done = cancelFlexibleThreadShip(store, { thread: id, by: { name: who.name, generation: who.session.generation }, now: new Date() });
    return done.ok ? acted(response, 200, "done", "Ship stopped for good. Nothing more is merged from it.") : acted(response, 409, "refused", done.message);
  }

  /** POST /agents/live/thread/<id>/ship/send-back: the owner ends the armed Ship and its `feedback` becomes the thread's
   * next reply, proved as a reply is. */
  async function threadShipSendBack(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response, posted } = ctx;
    const flexible = threadsOn();
    if (flexible === null) return acted(response, 404, "refused", FLEXIBLE_UNAVAILABLE);
    if (who.via !== "cookie" || rereadBrowser(runtime, request, who) === null) return acted(response, 403, "refused", "Only a person signed in here can do that.");
    const id = url.pathname.slice("/agents/live/thread/".length, -"/ship/send-back".length);
    const repo = ownedThread(request, who, id);
    if (repo === null) return acted(response, 404, "refused", "There's no such thread.");
    const body = readForm(posted, CONSOLE_FORMS.threadSendBack);
    const feedback = body.get("feedback") ?? "", key = body.get("key") ?? "";
    if (feedback.trim() === "" || !/^[0-9a-f]{32}$/.test(key)) return acted(response, 400, "refused", "That note isn't one Toolroll can read. Nothing was sent.");
    const proved = authenticateApprover(store, who.name, body.get("password") ?? "", repo);
    if (!proved.ok || !START_PROOFS.has(proved.method)) return acted(response, 403, "refused", "Sending back here needs your password. Nothing was sent.");
    if (proved.method === "local-owner" && localActNow(store, "reply-thread") === null) return acted(response, 403, "refused", "Sending back here needs your password. Nothing was sent.");
    const held = sessionHeld(who, id);
    if (held === null) return acted(response, 403, "refused", "Only a person signed in here can do that.");
    const sent = await sendBackFlexibleThread(store, flexible, { thread: id, by: { name: who.name, generation: who.session.generation }, feedback, key, freshProof: FRESH_PROOFS.has(proved.method),
      held, launcher, now: new Date() });
    if (!sent.ok) return acted(response, 409, "refused", sent.message);
    return acted(response, 200, "done", `Sent back. Turn ${sent.seq} started; the agent has the conversation so far.`);
  }

  /**
   * POST /agents/live/thread/<id>/save: Save as branch (everyday 9, B1). The thread's owner puts its committed work into
   * the project's own repository as `toolroll/code-<id>` through the controlled import (flexible-save.ts), with no pull
   * request, task or merge; the words say the exact `git merge` that puts it on their branch. Their own session
   * (re-read, and asked again inside the save's own transaction) and a local owner's own act `save-thread`; no password:
   * it grants nothing. Answered while interactive agent threads are off too, and after End.
   */
  async function threadSave(ctx: HandlerContext): Promise<void> {
    const owned = ownThread(ctx, "/save", "Only a person signed in here can save a thread's work.", "save-thread", true);
    if (owned === null) return;
    const { response, who, id, held } = owned;
    const saved = await saveFlexibleBranch(store, { thread: id, by: { name: who.name, generation: who.session.generation }, now: new Date(), prove: held! });
    if (!saved.ok) return acted(response, 409, "refused", saved.message);
    return acted(response, 200, "done", `${flexibleSavedWords(saved)} ${saved.next}`, undefined, saved.command);
  }

  // ---- the web's actor, re-proved after a read (kept after the reviewed handlers above) ----

  /** A thread act's road for its owner: the threads read (whatever the switch says), their own browser session read
   * again, the thread theirs; `localAct`: a local owner's own act exactly this one; `held`: the session saved here and
   * still the one admitted. Null once a refusal (in `words`) is sent. */
  const ownThread = (ctx: HandlerContext, suffix: string, words: string, localAct?: LocalOwnerAct, needHeld = false) => {
    const { url, who, request, response } = ctx;
    const flexible = threadsRead();
    if (flexible === null) { acted(response, 404, "refused", "There's no such thread."); return null; }
    if (who.via !== "cookie" || rereadBrowser(runtime, request, who) === null) { acted(response, 403, "refused", words); return null; }
    const id = url.pathname.slice("/agents/live/thread/".length, -suffix.length);
    if (ownedThread(request, who, id) === null) { acted(response, 404, "refused", "There's no such thread."); return null; }
    if (localAct !== undefined && who.authority === "local-owner" && localActNow(store, localAct) === null) { acted(response, 403, "refused", "Sign in with your password to do this."); return null; }
    const held = needHeld ? sessionHeld(who, id) : null;
    if (needHeld && (held === null || !held())) { acted(response, 403, "refused", words); return null; }
    return { response, who, flexible, id, held };
  };

  /** GET /engine/agents' answer (the inventory policy /welcome shares, welcome.ts agentInventoryOf): each agent for an
   * instance operator, who the first task goes to for anyone else's session. */
  const agentsAnswer = (response: JsonResponse, who: Who, project: string | null, diagnostics: boolean): void => {
    const view = agentInventoryOf(who, store);
    const repo = project === null ? null : runtime.managedRepos().find(repo => runtime.visible(repo) && store.accountCanAccess(who.name, repo) && (repo === project || projectName(repo).toLowerCase() === project.toLowerCase())) ?? null;
    const inventory = agentsReadOf(runtime.localAgents, view === "full" ? "full" : "summary", view === "full" ? process.env["HOME"] ?? homedir() : null, threadsStatusNote(store, who.name),
      view === "full" ? { ...(repo === null ? {} : { geminiLocalServices: geminiChatAllowed(store, repo) }), acpModels: acpModelsHere(store), acpChatModels: acpChatModels(store), piChatModels: () => readPiConfiguredModels(), openRouterChatModels: () => openRouterChatModels(store) } : {});
    const reports = diagnostics && who.via === "cookie" && who.role === "approver" && (!project || repo)
      ? toolDiagnostics(store, who.name, runtime.visible, repo, runtime.clock()) : [];
    if (reports.length) return json(response, 200, agentDiagnosticsSchema.parse({ ...inventory, toolDiagnostics: reports }));
    return sendChecked(response, 200, "agents", inventory);
  };
  /** An admitted terminal-remote API token, admitted again after the read (anyone else: nothing to re-prove here). A
   * refused one has its refusal sent, and the read sends nothing it read. */
  const remote = ({ who, request }: HandlerContext): boolean => who.via === "bearer" && who.principal !== undefined && isRemoteTerminalRequest(request);
  const remoteStands = (ctx: HandlerContext): boolean => {
    const { who, request, response } = ctx;
    if (!remote(ctx) || who.via !== "bearer" || who.principal === undefined) return true;
    const after = admitRemoteTerminalRequest(request, store, who.principal, clock);
    if (!after.ok) sendTerminalConnectionRefusal(request, response, after.status, after.error);
    return after.ok;
  };
  /** remoteStands, and the task still in view for that token (else 404 task). */
  const remoteStillSees = (ctx: HandlerContext, verb: string): boolean => {
    if (!remote(ctx)) return true;
    if (!remoteStands(ctx)) return false;
    if (familyAt(ctx.url, verb) !== null) return true;
    refusal(ctx.response, 404, "task");
    return false;
  };

  /** GET /engine/chat[?project=]: the person's central Lead conversation as structured data (never HTML), admitted as
   * `/chat` is (or for an admitted `terminal-remote` approver API token) and re-proved before and after reading. */
  async function leadChat(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response, now } = ctx;
    const remote = who.via === "bearer" && who.principal !== undefined && isRemoteTerminalRequest(request);
    if (who.via !== "cookie" && !remote) return refusal(response, 403, "session");
    const keys = [...url.searchParams.keys()];
    const projectValues = url.searchParams.getAll("project");
    const page = queryPage(url.searchParams);
    const requestedTask = url.searchParams.get("task");
    if (requestedTask !== null && (who.via !== "cookie" || !requestedTask || keys.length !== 1)) return refusal(response, 400, "request");
    if (!page || keys.some(k => !["project","past","task","crewCursor","crewBefore","jobCursor"].includes(k)) || projectValues.length > 1 || url.searchParams.getAll("past").length > 1) return refusal(response, 400, "request");
    // An earlier conversation (New conversation), read only, for this person signed in here; never someone else's.
    const pastAsked = url.searchParams.has("past");
    if (pastAsked && (who.via !== "cookie" || projectValues.length > 0)) return refusal(response, 400, "request");
    const proveCaller = (): boolean => {
      if (who.via === "cookie") return rereadBrowser(runtime, request, who) !== null;
      return who.principal !== undefined && admitRemoteTerminalRequest(request, store, who.principal, clock).ok;
    };
    if (!proveCaller()) return refusal(response, 403, "session");
    const pastId = pastIdOf(url.searchParams.get("past"));
    const past = !pastAsked || pastId === null ? null : pastConversation(store, runtime, who.name, pastId);
    if (pastAsked && past === null) return refusal(response, 404, "conversation");
    let chatProject: string | null = past !== null && past.thread.scope.kind === "project" ? past.thread.scope.key : null;
    if (projectValues.length === 1 && projectValues[0] !== "") {
      const wanted = projectValues[0]!;
      if (!runtime.visible(wanted) || !runtime.managedRepos().includes(wanted)) return refusal(response, 404, "project");
      chatProject = wanted;
    }
    const focus = requestedTask === null ? null : runtime.taskChatFocus(requestedTask, now, who, { mintNonce: false });
    if (requestedTask !== null && !focus) return refusal(response, 404, "conversation");
    const room = requestedTask !== null ? "chat?task=" + encodeURIComponent(requestedTask) : chatProject === null ? "chat" : `chat?project=${encodeURIComponent(chatProject)}`;
    const leadName = leadNameOf(store, who.name);
    const principal = runtime.leadPrincipal(who, "read");
    const enabled = runtime.chatEnablement(chatProject, () => who.via === "cookie" && requestedTask === null &&
      principal?.allProjects === true && store.isInstanceOperator(who.name));
    const chatRead = (session: number | null) => conditional(ctx, [session, principal?.history, principal?.ceilingDigest, principal?.repos, chatProject, leadName,
      enabled.ok ? [enabled.billing, enabled.credentialKey] : [enabled.code, enabled.why]]);
    if (principal === null) {
      const read = chatRead(null);
      if (read.hit()) return;
      return read.reply(checkEngineResponse("leadChat", {
        version: ENGINE_API_VERSION, room, session: null, leadName, canSend: false,
        problem: "Only approvers can chat with the Lead.", recovery: "people",
        project: chatProject, busy: false, pendingProposals: 0, queued: [], messages: [],
      }), true);
    }
    const found = enabled.ok ? store.activeLeadSession(who.name, enabled.credentialKey) : null;
    const notStarted = enabled.ok && enabled.billing === "subscription" && (found === null || !principal.acceptsCeiling(found.ceilingDigest));
    const ceilingStale = !notStarted && found !== null && !principal.acceptsCeiling(found.ceilingDigest);
    const session = notStarted ? NOT_STARTED_SESSION
      : found !== null && !ceilingStale && found.approverGeneration === principal.generation ? found.id : null;
    const canSend = !remote && session !== null && past === null && !focus;
    const read = chatRead(session);
    const stands = () => {
      const current = runtime.leadPrincipal(who, "read");
      return proveCaller() && current?.history === principal.history && current.ceilingDigest === principal.ceilingDigest ? current : null;
    };
    if (!stands()) return remoteStands(ctx) ? refusal(response, 403, "session") : undefined;
    if (read.hit()) return;
    const rows = runtime.leadConversationRows(who, principal, focus, now, chatProject, past?.thread ?? null);
    // A task's own cards carry no crew chat: that belongs to the Lead conversation.
    const leadId = focus || rows.thread === null ? null : "lead:"+rows.thread;
    const crew = leadId === null ? undefined : conversation(store,leadId,who.name,page,now,
      repo => principal.repos.includes(repo) && runtime.visible(repo), run => runtime.runVisible(run));
    // Re-proved after reading: a revoked session/token or changed standing receives nothing read.
    const current = stands();
    if (!current) return remoteStands(ctx) ? refusal(response, 403, "session") : undefined;
    const setup = enabled.ok ? null : chatRecovery(enabled.code, enabled.why, principal.allProjects);
    const problem = setup ? setup.problem : remote
      ? "Remote chat is read-only. Send messages in the browser."
      : ceilingStale
        ? "Project access changed. Start a new conversation in the browser to continue."
        : !canSend
          ? "Start a Lead conversation in the browser first."
          : notStarted ? null : rows.failure ?? null;
    const earlier = remote || focus ? [] : pastConversations(store, runtime, who.name).map(one => ({ id: one.id, title: one.title, place: one.place, at: one.at }));
    return read.reply(checkEngineResponse("leadChat", { ...leadChatOf({
      room,
      session,
      leadName,
      canSend,
      problem: past !== null || focus ? null : problem,
      project: chatProject,
      repos: current.repos.filter(repo => runtime.visible(repo)),
      messages: rows.messages,
      proposals: rows.proposals,
      decisions: rows.decisions,
      pending: rows.pending,
      ask: rows.ask,
      staleAsk: rows.staleAsk,
      asks: rows.asks,
      queue: rows.queue,
    }), ...(leadId && {leadId}), ...(crew && {crew}), ...(!canSend && !past && !focus ? setup ?? { recovery: "chat" } : {}),
      ...(!past && !focus ? leadOpening(store, who.name, now, rows.messages.at(-1)) : {}),
      earlier, past: past === null ? null : { id: past.thread.id, title: past.thread.scope.kind === "lead" ? "Earlier conversation" : `Earlier conversation · ${past.place ?? ""}`, endedAt: past.thread.closedAt ?? "" } }),
      !past && !focus && !crew && !rows.messages.length && !rows.pending && !rows.ask && !rows.proposals.length && !rows.queue.size);
  }

  /**
   * POST /engine/agents/attest (plan-v2 §Slice B #2 & #8): start an ACP agent check (and optionally declare billing as
   * `subscription` or `metered`) from the console without a terminal. In fast mode, authorized by `fastOwnerMay("check-agent")`;
   * in secure mode, requires the operator's credential proof (typed password or fresh SSO). Checked and written in one transaction.
   */
  async function agentsAttest(ctx: HandlerContext): Promise<void> {
    const { who, request, response, posted, now } = ctx;
    if (who.via !== "cookie") return json(response, 403, { ok: false, error: "Only an operator signed in here can check an agent." });
    const current = rereadBrowser(runtime, request, who);
    if (current === null || !store.isInstanceOperator(current.name)) return json(response, 403, { ok: false, error: "Only an installation operator can check an agent." });
    const body = readForm(posted, CONSOLE_FORMS.agentsAttest);
    if (["provider", "model", "runner", "repo", "billing", "password"].some(field => body.sent.getAll(field).length > 1)) {
      return json(response, 400, { ok: false, error: "Submit one value for each field." });
    }
    const provider = (body.get("provider") ?? "").trim();
    if (!isAcpProvider(provider)) return json(response, 400, { ok: false, error: `Choose an ACP agent (${ACP_PROVIDER_IDS.join(", ")}).` });
    const model = (body.get("model") ?? "").trim();
    if (!validModelId(model)) return json(response, 400, { ok: false, error: "Enter a valid model id." });
    const billingRaw = (body.get("billing") ?? "").trim();
    if (billingRaw !== "" && billingRaw !== "subscription" && billingRaw !== "plan" && billingRaw !== "metered") {
      return json(response, 400, { ok: false, error: "Choose subscription or metered billing." });
    }
    const runners = store.listRunners().filter(one => one.retiredAt === null).map(one => one.name);
    const runnerGiven = (body.get("runner") ?? "").trim();
    const runner = runnerGiven !== "" ? runnerGiven : (runtime.options.localRunner ?? (runners.length === 1 ? runners[0]! : ""));
    if (runner === "" || !runners.includes(runner)) return json(response, 400, { ok: false, error: "Choose an active runner." });
    const repoGiven = (body.get("repo") ?? "").trim();
    let repo: string | null = null;
    if (repoGiven !== "") {
      const matched = runtime.managedRepos().find(one => runtime.visible(one) && store.accountCanAccess(current.name, one) && (one === repoGiven || projectName(one).toLowerCase() === repoGiven.toLowerCase())) ?? null;
      if (matched === null) return json(response, 403, { ok: false, error: "Choose a project available to your account." });
      const runnerRow = store.getRunner(runner);
      if (runnerRow !== null && runnerRow.runner.repos.length > 0 && !runnerRow.runner.repos.includes(matched)) {
        return json(response, 409, { ok: false, error: `${runner} is not bound to ${projectName(matched)}.` });
      }
      repo = matched;
    }
    const checkRepo = repo ?? runtime.managedRepos().find(one => runtime.visible(one) && store.accountCanAccess(current.name, one)) ?? null;
    const password = body.get("password") ?? "";
    const fastPrincipal = runtime.fastPrincipalOf(current, ctx.request);
    const done = store.transact((): { ok: true; id: number; billing: "subscription" | "metered" } | { ok: false; status: number; error: string; recovery?: { switchBilling?: "subscription"; spendHref: string } } => {
      if (!store.isInstanceOperator(current.name)) return { ok: false, status: 403, error: "Only an installation operator can check an agent." };
      const fastOk = fastOwnerMay("check-agent", fastPrincipal, now);
      if (!fastOk) {
        if (current.authority !== "full" || !runtime.authenticateCredential(current, password).ok) {
          return { ok: false, status: 403, error: "Enter your Toolroll password to check an agent." };
        }
      }
      const policyRefusal = agentRefusal(store.orgPolicy(), provider, model);
      if (policyRefusal !== null) return { ok: false, status: 403, error: policyRefusal };
      const outstanding = store.acpChecksFor(provider, 0, runner).some(one =>
        one.model === model && one.repo === repo && (one.state === "running" || (one.state === "pending" && one.expiresAt > now.toISOString())));
      if (outstanding) return { ok: false, status: 409, error: "Verification is already in progress for this model and project." };
      if (billingRaw !== "") {
        store.declareAcpBilling({ provider, runner, model, kind: billingRaw === "metered" ? "metered" : "plan", by: current.name }, now);
      }
      const agent = store.agentFor(provider, model, runner);
      if (agent.billing === "api-key") {
        if (store.getSpendDefaults()?.buildPerRunMicrousd != null) {
          return {
            ok: false,
            status: 409,
            error: `A per-run dollar cap is set, and ${ACP_AGENTS[provider].name} on ${model} is metered here. Switch this model to Subscription (no dollar cap needed) or remove the per-run cap in Spend.`,
            recovery: { switchBilling: "subscription", spendHref: "/spend" },
          };
        }
        if (store.budgetGate(now)({ project: checkRepo, person: null, subagent: null, agents: [agent] }).over !== null) {
          return {
            ok: false,
            status: 409,
            error: `A monthly budget holds metered work, and ${ACP_AGENTS[provider].name} on ${model} is metered here. Switch this model to Subscription or raise the monthly budget in Spend.`,
            recovery: { switchBilling: "subscription", spendHref: "/spend" },
          };
        }
      }
      const id = store.requestAcpCheck({ provider, runner, model, repo, by: current.name }, now);
      return { ok: true, id, billing: agent.billing === "subscription" ? "subscription" : "metered" };
    });
    if (!done.ok) return json(response, done.status, done);
    return json(response, 200, { ok: true, id: done.id, provider, runner, model, repo, billing: done.billing });
  }

  return {
    /** The console's upkeep tick (serve.ts, every five seconds): a thread's answers past their deadlines are settled, and
     * every stop not yet verified is tried again (settleFlexibleStops): with interactive agent threads turned off (read
     * now), every thread and launch of this host's. Nothing without a host. */
    upkeep: (): void => {
      // People's Claude sign-ins for threads: retired generations' secrets deleted, expired saves and sign-ins whose
      // account changed retired (flexible-sign-in.ts). Whatever the switch says, and with or without a host.
      if (!tidying) {
        tidying = true;
        void (async () => {
          const file = store.databaseFile();
          if (file === null || file === "" || file === ":memory:") return;
          await tidyFlexibleSignIns(store, dirname(realpathSync(file)), { now: new Date() });
        })().catch(() => { /* the next tick tries again */ }).finally(() => { tidying = false; });
      }
      const host = flexible;
      if (host === null) return;
      try { tickFlexibleSessions(store, host); } catch { /* the next tick tries again */ }
      // Ended threads' working copies, a week after they ended (unless a Ship is open): one pass at a time.
      if (!tidyingEnded) {
        tidyingEnded = true;
        void tidyEndedFlexibleThreads(store, { now: new Date() }).catch(() => { /* the next tick tries again */ }).finally(() => { tidyingEnded = false; });
      }
      if (stopping) return;
      stopping = true;
      void settleFlexibleStops(store, host).catch(() => { /* the next tick tries again */ }).finally(() => { stopping = false; });
    },
    checkAgents,
    /** Shutdown: every thread here stopped, its answers revoked and its relay closed, then every proxy the launcher still
     * holds. Nothing while off. */
    close: async (): Promise<void> => {
      // The launcher's proxies close whatever the threads' shutdown does (it may throw).
      const host = flexible, made = launcher;
      try { if (host !== null) await closeFlexibleSessions(store, host); } finally { await made?.close(); }
    },
    registrations: [
      ...handlersOf("pages", { "engine.hello": hello, "engine.whats-new": whatsNew, "engine.agents": agents, "engine.agents-check": agentsCheck, "engine.agents-attest": agentsAttest, "engine.chat": leadChat, "agents.live.run": liveRun, "agents.live.run.diff": liveRunDiff, "agents.live.thread": liveThread, "agents.live.thread.diff": liveThreadDiff, "agents.live.threads": liveThreads,
        "agents.live.thread.answer": threadAnswer, "agents.live.thread.start": threadStart, "agents.live.thread.turn": threadTurn, "agents.live.thread.stop": threadClose("stop"), "agents.live.thread.end": threadClose("end"), "agents.live.thread.ship": threadShip, "agents.live.thread.ship-cancel": threadShipCancel, "agents.live.thread.ship-send-back": threadShipSendBack, "agents.live.thread.save": threadSave }),
      ...handlersOf("tasks", { "task.steps": taskSteps, "task.conversation": taskConversation, "task.approval": taskApproval, "task.diff": taskDiff, "task.result": taskResult }),
      ...handlersOf("people", {}, { "edge.login-link-json": redeemLink }),
      ...handlersOf("settings", createUpdateEngineHandlers({
        store, clock, checkRelease: runtime.checkRelease, options: runtime.options,
        authenticate: (who, password) => password !== "" && runtime.authenticateApprover(who, password).ok,
      })),
    ],
  };
}

/** Said when a thread is asked for with an agent other than Claude Code. */
export const FLEXIBLE_CLAUDE_ONLY = "Interactive agent threads run Claude Code only for now. Codex threads come later. Nothing was started.";
/** The proofs a thread start takes: an approval's own (never a token's, a lead's or a remembered CLI login). */
const START_PROOFS: ReadonlySet<AuthMethod> = new Set<AuthMethod>(["password-now", "sso-now", "fresh-password", "fresh-sso", "session", "local-owner"]);
/** The ones that are a fresh proof (a start above the terms' password-free level needs one): never a session standing in. */
const FRESH_PROOFS: ReadonlySet<AuthMethod> = new Set<AuthMethod>(["password-now", "sso-now", "fresh-password", "fresh-sso", "local-owner"]);

/** A small request body, or null when it is larger than `cap` bytes (the rest is drained, never kept). */
function bodyOf(request: IncomingMessage, cap: number): Promise<string | null> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0, over = false;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > cap) { over = true; chunks.length = 0; return; }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(over ? null : Buffer.concat(chunks).toString("utf8")));
    request.on("error", () => resolve(null));
  });
}

/** Said when a task has no approval this person could give right now (approved already, still planning, or closed). */
export const NOTHING_TO_APPROVE = "Nothing on this task is waiting for your approval.";
/** Where an approval that needs a password is given: the task page, which asks for it. */
export const APPROVE_IN_BROWSER = "Press w to open it in your browser.";

/** The approval card's terms: the summary whose key the form's digest binds (summaryLines, read as Build's offer reads its
 * terms), then what the plan changed from the terms before it (the task page's amendment, said before the yes), then the
 * notes a revision was sent back with (the page's revision card). */
export function approvalTermsOf(summary: ApprovalSummary, contract: PlanContractView | null, revision: RevisionView | null,
  /** What people typed into the notes that made this revision (store.ts typedNotesFor, by each note's id): a note shows
   * its person's own words, never what the page filled in ahead of them (a quoted requirement, a check's failure). */
  typed: readonly { id: number; author: string; note: string }[] = []): { label: string; words: string }[] {
  const terms = termsOfLines(summaryLines(summary));
  if (contract !== null && "problem" in contract) terms.push({ label: "Plan record", words: contract.problem });
  else if (contract !== null && (contract.filed || contract.revision === true) && contract.changes.length > 0) {
    const count = `${contract.changes.length} change${contract.changes.length === 1 ? "" : "s"}`;
    terms.push({ label: "Plan changes", words: [contract.revision === true ? `The plan makes ${count} from your notes:` : `The plan makes ${count} to what you filed:`,
      ...contract.changeWords, ...(contract.amendment === null ? [] : [`Why: ${contract.amendment}`])].join("\n") });
  }
  if (revision !== null && "problem" in revision) terms.push({ label: "Sent back", words: revision.problem });
  else if (revision !== null && revision.comments.length > 0) {
    // Each note by its own saved id (never by its words: one note can hold another's), only while it still holds them.
    const said = (one: { id?: number | null; note: string; author: string }) =>
      typed.find(words => one.id != null && words.id === one.id && words.author === one.author && words.note !== "" && one.note.includes(words.note))?.note ?? one.note;
    terms.push({ label: "Sent back", words: revision.comments.map(one => `${one.path === null ? "" : `${one.path}${one.line === null ? "" : `:${one.line}`} — `}${said(one)} (${one.author})`).join("\n") });
  }
  return terms;
}

// ---- Toolroll's own update: GET/POST /engine/update, /cancel, /rollback, /check (docs/update-experience.md A) -------

/** What the update routes need from the console: its store (operators, the database), the updates seams and the release
 * check. Tests pass a scratch install. */
export type UpdateEngineRuntime = Pick<ServerRuntime, "store" | "clock" | "checkRelease"> & {
  options: { updates?: ServerRuntime["options"]["updates"] };
  /** A password typed now (scope.ts authenticateApprover): POST /engine/update and /rollback are step-ups. */
  authenticate: (who: Who, password: string) => boolean;
};

const UPDATE_GUARD_FIELDS: ReadonlySet<string> = new Set(CONSOLE_FORMS.mutationGuard.fields);

/** Both authenticated POST routes require the exact backup the person reviewed. Older clients
 * without an identity must reopen Updates. The updater repeats both checks under its state lock. */
export async function reviewedRollback(deps: UpdateActDeps, posted: URLSearchParams): Promise<UpdateActResult> {
  const status = updateStatus({ stateDir: deps.stateDir, current: deps.current.version, now: deps.now });
  if (!status.rollbackAttemptId || !status.rollbackTo) {
    return { ok: false, error: "nothing", message: "There is no completed update to roll back.", id: null };
  }
  if (posted.getAll("attemptId").length !== 1 || posted.getAll("version").length !== 1 ||
      posted.get("attemptId") !== status.rollbackAttemptId || posted.get("version") !== status.rollbackTo ||
      posted.has("when") || posted.has("at") || posted.has("escalate")) {
    return { ok: false, error: "stale", message: "The available backup changed. Review it again.", id: null };
  }
  return rollbackUpdate(deps, { expectedAttemptId: status.rollbackAttemptId, expectedVersion: status.rollbackTo });
}

/** Builds UpdateActDeps from the console's runtime seams, shared by `/engine/update` and companion `update.*.v1` RPCs. */
export function updateActDeps(input: {
  stateDir: string;
  databaseFile: string;
  actor: string;
  now: Date;
  updates?: ServerRuntime["options"]["updates"];
}): UpdateActDeps {
  const version = input.updates?.current ?? PACKAGE_VERSION;
  return {
    stateDir: input.stateDir,
    databaseFile: input.databaseFile,
    current: { version, dist: input.updates?.dist ?? currentRuntime(version).dist },
    method: input.updates?.method ?? installMethod(),
    actor: input.actor,
    now: input.now,
    launch: input.updates?.launch ?? launchRuntimeUpdate,
  };
}

/** The update routes' handlers by route id: the same acts (update-actions.ts) and status (update-status.ts) as
 * Settings → Updates and `toolroll update --status --json`. An instance operator's only. */
export function createUpdateEngineHandlers(runtime: UpdateEngineRuntime) {
  const { store, clock } = runtime;
  const stateDirOf = (): { stateDir: string; databaseFile: string } | null => {
    const databaseFile = store.databaseFile();
    return databaseFile === null || databaseFile === "" || databaseFile === ":memory:" ? null : { stateDir: dirname(databaseFile), databaseFile };
  };
  const current = (): string => runtime.options.updates?.current ?? PACKAGE_VERSION;
  const statusNow = (stateDir: string): UpdateStatusRead => updateStatus({ stateDir, current: current(), now: clock() });
  const operatorOf = (ctx: HandlerContext): boolean => store.isInstanceOperator(ctx.who.name);
  const acted = (response: JsonResponse, stateDir: string, result: UpdateActResult | { ok: false; error: "password"; message: string }): void => {
    const mappedError = result.ok ? null : result.error === "stale" ? "busy" : result.error;
    const status = result.ok ? 200 : mappedError === "password" ? 403 : mappedError === "busy" || mappedError === "past-switch" ? 409 : mappedError === "launch" ? 500 : 400;
    const payload: UpdateActed = { version: ENGINE_API_VERSION, ok: result.ok, error: mappedError, message: result.message, status: statusNow(stateDir) };
    json(response, status, checkUpdateResponse("updateActed", payload));
  };
  const depsOf = (ctx: HandlerContext, at: { stateDir: string; databaseFile: string }): UpdateActDeps =>
    updateActDeps({ ...at, actor: ctx.who.name, now: clock(), ...(runtime.options.updates === undefined ? {} : { updates: runtime.options.updates }) });

  /** GET /engine/update: the status payload, no query. */
  async function updateRead(ctx: HandlerContext): Promise<void> {
    const { url, response } = ctx;
    if ([...url.searchParams.keys()].length > 0) return refusal(response, 400, "request");
    const at = stateDirOf();
    if (at === null || !operatorOf(ctx)) return refusal(response, 403, "operator");
    json(response, 200, checkUpdateResponse("updateStatus", statusNow(at.stateDir)));
  }
  /** POST /engine/update: start (when, at, version) or escalate a waiting update to now. A step-up, except escalating an
   * update an operator already approved. */
  async function updateStart(ctx: HandlerContext): Promise<void> {
    const { response, posted } = ctx;
    const at = stateDirOf();
    if (at === null || !operatorOf(ctx)) return refusal(response, 403, "operator");
    // The console's mutation guard fields (csrf, token…) ride with every post; the body schema is the request's own.
    const sent = Object.fromEntries([...posted.entries()].filter(([key]) => !UPDATE_GUARD_FIELDS.has(key)).map(([key, value]) => [key, key === "escalate" ? value === "true" || value === "1" ? true : value : value]));
    const body = updateRequestSchema.safeParse(sent);
    if (!body.success) return acted(response, at.stateDir, { ok: false, error: "request", message: "Choose when to update: now, when idle, or at a time like 03:00.", id: null });
    if (body.data.escalate !== true && !runtime.authenticate(ctx.who, body.data.password ?? "")) return acted(response, at.stateDir, { ok: false, error: "password", message: "Enter your Toolroll password to update." });
    return acted(response, at.stateDir, await requestUpdate(depsOf(ctx, at), { when: body.data.when ?? "now", at: body.data.at ?? null, version: body.data.version ?? null, escalate: body.data.escalate === true }));
  }
  /** POST /engine/update/cancel: cancel before the switch. */
  async function updateCancel(ctx: HandlerContext): Promise<void> {
    const at = stateDirOf();
    if (at === null || !operatorOf(ctx)) return refusal(ctx.response, 403, "operator");
    return acted(ctx.response, at.stateDir, cancelUpdate({ stateDir: at.stateDir, now: clock() }));
  }
  /** POST /engine/update/rollback: back to the previous version and its backup. A step-up. */
  async function updateRollback(ctx: HandlerContext): Promise<void> {
    const at = stateDirOf();
    if (at === null || !operatorOf(ctx)) return refusal(ctx.response, 403, "operator");
    if (!runtime.authenticate(ctx.who, ctx.posted.get("password") ?? "")) return acted(ctx.response, at.stateDir, { ok: false, error: "password", message: "Enter your Toolroll password to roll back." });
    return acted(ctx.response, at.stateDir, await reviewedRollback(depsOf(ctx, at), ctx.posted));
  }
  /** POST /engine/update/check: ask the release server now; never downloads. */
  async function updateCheck(ctx: HandlerContext): Promise<void> {
    const at = stateDirOf();
    if (at === null || !operatorOf(ctx)) return refusal(ctx.response, 403, "operator");
    const checked = await checkForUpdate(current(), async () => {
      const found = await runtime.checkRelease();
      return "version" in found ? { version: found.version, notes: "", url: `https://github.com/ap9000/toolroll/releases/tag/v${found.version}`, security: false } : null;
    });
    return acted(ctx.response, at.stateDir, checked);
  }
  return { "engine.update": updateRead, "engine.update.start": updateStart, "engine.update.cancel": updateCancel, "engine.update.rollback": updateRollback, "engine.update.check": updateCheck } as const;
}

/** The SSE `update.changed` event for a status (sent when the status's state, step, waiting-on or carry-over changes). */
export function updateChangedEvent(status: UpdateStatusRead): string {
  const payload = checkUpdateResponse("updateChanged", { event: "update.changed" as const, status });
  return `event: update.changed\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** What makes an update.changed worth sending: the parts a person sees change (never the clock alone). */
export { updateChangeKey };
