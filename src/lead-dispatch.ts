/**
 * The lead's one way to its tools, for whichever loop asks: the advertised set, the waits a call needs and the person's
 * standing proved again after each one, the bounds and redaction on what comes back, and what a watcher may see of it.
 * It belongs to one admitted turn (lead.ts) and holds what that turn's calls have read.
 */
import type { Authority } from "./local-owner.js";
import type { ReviewSnapshot } from "./chat-review.js";
import type { TeamChatProviderResolver } from "./team-chat-authorization.js";
import { redactSecretAssignments } from "./builder.js";
import { deterministicJson } from "./canonical-json.js";
import { preparePluginInstallAction } from "./chat-actions.js";
import { LEAD_TOOL_RESULT_CAP_BYTES, LEAD_USE_TOOL, REFUSED_LEAD_TOOL, unwrapLeadCall, type LeadToolCall, type LeadHistoryMessage } from "./converse.js";
import { redactSecretLines, scanForSecrets } from "./evidence.js";
import { prepareChatStart, type FastPreview } from "./fast-start.js";
import { folderAnswers, scopedFolderIdentities, FolderUnavailable } from "./folder-gate.js";
import { reproveApprover } from "./principal.js";
import { projectRowKnown } from "./store.js";
import { canonicalProject } from "./project.js";
import { QUICK_READ_TOOLS } from "./lead-route.js";
import { LEAD_FOLDER_UNAVAILABLE, leadToolFailureReason, leadToolLabel, type LeadLiveTool, type LeadProgress, type LeadToolOutcome } from "./lead-progress.js";
import { leadDirects } from "./lead-direct.js";
import { LeadHeard } from "./lead-heard.js";
import { leadCrewCall } from "./crew/lead.js";
import { executeLeadTool, leadTaskIdentifier, redactForLead, isLeadTool, codeReadInputOf, isLeadCodeTool, loadLeadTool, projectLabelForLead, repoPathOf, sharedBrowserInputOf, startInputOf, toolResultBytes, type LeadToolContext, type LeadToolResult, type LeadViewContext } from "./lead-tools.js";
// Code
import { hasCodeReadAccess } from "./lead-code.js";
import { runLeadCodeOffLoop, type LeadCodeOffLoopOptions } from "./lead-code-off-loop.js";
import { isLeadWebTool, runLeadWebTool, type LeadWebToolDeps } from "./lead-web.js";
import { answeredWords, callWords } from "./lead-words.js";
import { envValue } from "./names.js";

const READ_TOOLS = new Set(["get_brief", "get_project_context", "canvas_list_screens", "canvas_read_pins", "get_code_map", "get_project_activity", "get_actions", "get_action_status", "get_skills", "get_acceptance_evidence", "recap", "list_repos", "list_tasks", "get_task", "get_result", "get_result_images", "get_controls", "get_agents", "get_project_knowledge", "get_flaky_tests", "get_task_conversation", "get_attachment", "get_diff", "get_check_log", "get_project_tools", "get_flows", "get_flow_insights", "list_decisions", "get_decision", "queue", "list_direct_chats", "get_direct_chat", "get_usage_limits", "get_recent_updates", "list_files", "search_code", "read_code"]);

// Counting a read for activity doesn't make it safe to replay. In particular get_result_images
// reserves evidence for delivery, and prepared web and browser calls have already run.
const REPLAYABLE = new Set([
  ...QUICK_READ_TOOLS, "page_list", "page_read", "list_roadmap", "roadmap_schema", "tidy_preview",
  "list_direct_chats", "get_direct_chat", "get_direct_chat_diff", "get_usage_limits", "get_recent_updates",
]);
REPLAYABLE.delete("get_result_images");

/** A tool result as the model sees it, measured as embedded; over the cap it becomes a typed refusal. */
function capped(value: unknown): string {
  const text = deterministicJson(value);
  if (toolResultBytes(text) <= LEAD_TOOL_RESULT_CAP_BYTES) return text;
  return deterministicJson({ ok: false, message: "that result is over the size cap — ask for less: one project, one state, or a smaller limit" });
}

/** What a turn gives its calls. `recheck`: the turn's own standing, read again; a value ends the turn with it. */
type LeadDispatchTurn<Ended> = {
  turn: number;
  thread: number;
  view: LeadViewContext;
  clock: () => Date;
  deadlineLeft?: () => number;
  progress: (event: LeadProgress) => void;
  /** The tasks of the update that started this turn. Without it, a person's message did. */
  update?: readonly string[];
  /** Someone is watching: the labels of finished calls are kept for the saved activity. */
  watched: boolean;
  recheck: () => Promise<Ended | null>;
  /** Ends with the turn when its person stops it. */
  signal?: AbortSignal;
  /** Everything a tool may use that holds for the whole turn. */
  context: Omit<LeadToolContext, "now" | "step" | "readDecisions" | "readResults" | "startPrepared" | "sharedBrowserResult" | "codeReadResult" | "webResult" | "pluginInstallAction" | "pluginInstallError">;
  instantLocal?: { authority: Authority; evidenceRoot?: string; chatProvider?: TeamChatProviderResolver };
  /** This turn answers a signed-in person's own browser, Mac or iPhone, or it's an update that runs for them. */
  own?: boolean;
  /** The reply has a fixed list of tools. */
  only?: boolean;
  /** Runs the calls of one task's own step (lead-step.ts) instead of the Lead's tools. */
  alone?: (turn: number, call: { name: string; args: Record<string, unknown> }) => LeadToolResult;
  /** What the reply was given before its first call. Without it, nothing is known about what it read. */
  heard?: LeadHeard;
  /** Optional timeout overrides for off-loop code reads (tests). */
  codeReadOptions?: Omit<LeadCodeOffLoopOptions, "signal">;
};

type LeadDispatcher<Ended> = {
  /** One call, start to finish: what the model reads back, or how the turn ended while it waited. */
  call: (call: LeadDispatchCall, at: { step: number; index: number; advertised: ReadonlySet<string> }) => Promise<{ result: string; refused?: true } | { ended: Ended }>;
  reads: () => number;
  changed: () => boolean;
  /** A page shown this turn (show_control): a reply may say it links one. */
  shownControl: () => boolean;
  finished: readonly LeadLiveTool[];
};

export function prepareLeadCalls(calls: readonly LeadToolCall[], history: readonly LeadHistoryMessage[], steps: number, crew = false, only?: readonly string[]): LeadToolCall[] {
  const usedIds = new Set(history.flatMap(entry => entry.role === "assistant" ? entry.calls.map(call => call.id) : []));
  return calls.map((one, index) => {
    let id = one.id;
    if (usedIds.has(id) || (one.refusal && id.startsWith("invalid-"))) {
      let suffix = index;
      do { id = "invalid-" + steps + "-" + suffix++; } while (usedIds.has(id) || calls.some(call => call.id === id));
    }
    usedIds.add(id);
    const meant = unwrapLeadCall(one);
    if (!one.refusal && (isLeadTool(meant.name) || only?.includes(meant.name) || (crew && meant.name === "crew_chat"))) return { ...meant, id };
    const refusal = one.refusal ?? (one.name === LEAD_USE_TOOL.name
      ? "Nothing ran: `name` must be a tool's exact name." : "That tool isn't available. Use find_tools to check the name.");
    return { id, name: REFUSED_LEAD_TOOL, args: {}, refusal };
  });
}

type LeadDispatchCall = { refusal?: string; name: string; args: Record<string, unknown> };

export function createLeadDispatcher<Ended>(turn: LeadDispatchTurn<Ended>): LeadDispatcher<Ended> {
  const { turn: turnId, view, clock, progress } = turn;
  const { store, who } = turn.context;
  const finished: LeadLiveTool[] = [];
  const completedSearches: NonNullable<LeadWebToolDeps["completedSearches"]> = new Map();
  const readPages: NonNullable<LeadToolContext["readPages"]> = new Map();
  const readDecisions = new Map<number, number>();
  const readResults = new Map<number, { step: number; snapshot: ReviewSnapshot }>();
  const looks = new Map<string, Promise<string | null>>();
  const unavailable = { ok: false, message: LEAD_FOLDER_UNAVAILABLE } as const;
  const denied = { ok: false, message: "Choose an available project from list_repos." } as const;
  const stopped = () => turn.signal?.aborted || (turn.deadlineLeft?.() ?? Infinity) <= 0;
  async function retryRead<T>(repo: string, step: number, retry: () => T): Promise<T | typeof denied | typeof unavailable | { ended: Ended }> {
    const identities = scopedFolderIdentities();
    if (!identities || stopped()) return unavailable;
    // Only a path admitted for this turn, never a checkout pointer, a model argument or a new target.
    if (!who.repos.includes(repo) || !reproveApprover(store, who).ok) return denied;
    const known = identities.known(repo);
    if (typeof known === "string" && known !== repo) return denied;
    const registered = projectRowKnown(store, repo);
    const key = JSON.stringify([step, repo]);
    let looked = looks.get(key);
    if (!looked) {
      looked = identities.resolveNow(repo, turn.deadlineLeft?.()).catch(() => "no-answer");
      looks.set(key, looked);
    }
    const real = await looked;
    const changed = await turn.recheck();
    if (changed !== null) return { ended: changed };
    if (stopped() || real === "no-answer" || real === null) return unavailable;
    if (real !== repo || identities.known(repo) !== repo || !reproveApprover(store, who).ok
        || (registered && !projectRowKnown(store, repo))) return denied;
    if (!identities.answering(repo) || !folderAnswers(repo)) return unavailable;
    try {
      if (!store.accountCanAccess(who.name, repo) || canonicalProject(repo) !== repo) return denied;
    } catch (error) {
      if (error instanceof FolderUnavailable) return unavailable;
      throw error;
    }
    // No further await between these checks and the full input and access checks in the tool.
    return retry();
  }
  let reads = 0;
  let changedWork = false;
  const heard = turn.heard ?? new LeadHeard(true);
  let shownControl = false;
  const call: LeadDispatcher<Ended>["call"] = async (call, { step, index, advertised }) => {
    // Position within this turn is unique even if a provider reuses call ids.
    const progressId = `${turnId}:${step}:${index}`;
    let label = call.refusal ? "Checking the tool call" : leadToolLabel(call.name);
    let projectName: string | undefined;
    let thing: { thing?: string } = {};
    if (advertised.has(call.name) && (call.name === "get_project_context" || call.name === "get_code_map")) {
      const repo = repoPathOf(who, call.args["repo"]);
      if (repo !== null && store.accountCanAccess(who.name, repo)) {
        thing = { thing: `project ${who.repos.indexOf(repo)}` };
        const project = store.listProjects().find(one => one.path === repo)?.name;
        if (project && !/[\\/]/.test(project) && scanForSecrets(project).length === 0) {
          const name = projectLabelForLead(project, who.repos.indexOf(repo), view.names);
          if (scanForSecrets(name).length === 0) { label = `Reading ${name}`; projectName = name; }
        }
      }
    }
    progress({ kind: "tool", turn: turnId, step, id: progressId, label, ...(call.refusal ? {} : { words: { ...callWords(call.name, projectName), ...thing } }) });
    if (call.refusal) {
      const outcome = { state: "failed" as const, reason: "The tool call was too large or invalid." };
      if (turn.watched) finished.push({ id: progressId, label, ...outcome });
      progress({ kind: "tool-result", turn: turnId, step, id: progressId, label, outcome });
      return { result: capped({ ok: false, message: call.refusal }), refused: true };
    }
    // A registered tool this request did not advertise is refused before it is read or run (the only production
    // caller of executeLeadTool). It loads for the next step, as if find_tools had been asked for it, and the reply goes on.
    const toolContext = (): LeadToolContext => ({ ...turn.context, ...(turn.update === undefined && { retriesStuck: true }), now: clock(), step, readDecisions, readResults, readPages });
    // propose_start (docs/plans/one-step-chat.md C3), after the advertisement gate: its input is validated first (so
    // invalid input never reaches the classifier), then Toolroll prepares this call's own preview in this turn (up to
    // the classifier's budget), then the person's standing and the thread are re-proved after that wait, and only then
    // does the tool run, with the preview in this call's own context. The model's arguments never name it.
    let startPrepared: FastPreview | undefined;
    if (call.name === "propose_start" && advertised.has(call.name)) {
      const checked = startInputOf(toolContext(), call.args);
      if (checked.ok) {
        startPrepared = await prepareChatStart(store, { actor: who.name, repo: checked.input.repo, title: checked.input.title, turn: turnId }, clock());
        const changed = await turn.recheck();
        if (changed !== null) return { ended: changed };
      }
    }
    let pluginInstallAction: Awaited<ReturnType<typeof preparePluginInstallAction>> | undefined;
    let pluginInstallError: string | undefined;
    if (advertised.has(call.name) && call.name === "propose_action" && call.args["operation"] === "plugin_install") {
      try {
        const ctx = toolContext();
        const rawRepo = call.args["repo"];
        const repo = repoPathOf(ctx.who, rawRepo);
        if (repo === null) throw Error("Choose a project from list_repos.");
        const input: Record<string, unknown> = { ...call.args, repo }; delete input["operation"];
        pluginInstallAction = await preparePluginInstallAction(ctx.store, ctx.who, input, ctx.evidenceRoot, ctx.now);
      } catch (error) { pluginInstallError = error instanceof Error ? error.message : "Could not read that plug-in."; }
    }
    if (pluginInstallAction || pluginInstallError) { const changed = await turn.recheck(); if (changed !== null) return { ended: changed }; }
    let sharedBrowserResult: LeadToolResult | undefined;
    if (call.name === "shared_browser" && advertised.has(call.name) && turn.context.sharedBrowser !== undefined) {
      const checked = sharedBrowserInputOf(toolContext(), call.args);
      if (checked.ok && (checked.input.action === "open" || checked.input.action === "screenshot")) {
        try {
          if (checked.input.action === "open") {
            const opened = await turn.context.sharedBrowser.open({
              ...(checked.input.profile ? { profile: checked.input.profile } : {}),
              ...(checked.input.url ? { url: checked.input.url } : {}),
            });
            sharedBrowserResult = { ok: true, body: { action: "open", ...opened } };
          } else {
            const snap = await turn.context.sharedBrowser.screenshot(checked.input.session);
            sharedBrowserResult = { ok: true, body: { action: "screenshot", ...snap } };
          }
        } catch (err) {
          sharedBrowserResult = { ok: false, message: err instanceof Error ? err.message : "Shared browser action failed." };
        }
        const changed = await turn.recheck();
        if (changed !== null) return { ended: changed };
      }
    }
    // The web and public GitHub: read outside the engine's own database, then the person's standing is proved again.
    let webResult: LeadToolResult | undefined;
    if (advertised.has(call.name) && isLeadWebTool(call.name)) {
      const webCtx = {
        ...toolContext(),
        ...(turn.thread > 0 ? { thread: turn.thread } : {}),
        ...(turnId > 0 ? { turn: turnId } : {}),
      };
      webResult = await runLeadWebTool(webCtx, call.name, call.args, { completedSearches, ...(turn.signal && { signal: turn.signal }) });
      const changed = await turn.recheck();
      if (changed !== null) return { ended: changed };
    }
    // Code reading (list_files, search_code, read_code): validate input and prove access before
    // queueing off-loop, run on a worker thread (stopping the turn ends both the thread and its
    // git child), re-prove the turn and project access after the wait, then hand the prepared
    // result to executeLeadTool.
    let codeReadResult: LeadToolResult | undefined;
    if (isLeadCodeTool(call.name) && advertised.has(call.name)) {
      const name = call.name;
      const check = () => codeReadInputOf(toolContext(), name, call.args);
      const first = check();
      // A scoped account's access check itself needs the folder. Never replay a started worker.
      const checked = first instanceof FolderUnavailable ? await retryRead(first.path, step, check) : first;
      if ("ended" in checked) return checked;
      if (checked instanceof FolderUnavailable) {
        codeReadResult = unavailable;
      } else if (!checked.ok) {
        codeReadResult = { ok: false, message: checked.message };
      } else {
        const initialTurn = turnId > 0 ? store.getLeadTurn(turnId) : null;
        if (turn.signal?.aborted || (initialTurn !== null && initialTurn.state !== "running")) {
          const changed = await turn.recheck();
          if (changed !== null) return { ended: changed };
          codeReadResult = { ok: false, message: "That read was cancelled." };
        } else {
          const stopController = new AbortController();
          const onTurnAbort = (): void => stopController.abort();
          turn.signal?.addEventListener("abort", onTurnAbort, { once: true });
          let watchTimer: ReturnType<typeof setInterval> | undefined;
          if (initialTurn !== null) {
            const expectedGen = initialTurn.generation;
            watchTimer = setInterval(() => {
              try {
                const live = store.getLeadTurn(turnId);
                if (
                  live === null
                  || live.state !== "running"
                  || live.generation !== expectedGen
                  || !hasCodeReadAccess(store, who, checked.input.repo)
                ) {
                  stopController.abort();
                }
              } catch {
                stopController.abort();
              }
            }, 250);
            watchTimer.unref?.();
          }
          try {
            codeReadResult = await runLeadCodeOffLoop(
              { store, who, repo: checked.input.repo, call: checked.input.call },
              { ...turn.codeReadOptions, signal: stopController.signal },
            );
          } finally {
            if (watchTimer !== undefined) clearInterval(watchTimer);
            turn.signal?.removeEventListener("abort", onTurnAbort);
          }
          const changed = await turn.recheck();
          if (changed !== null) return { ended: changed };
          if (!hasCodeReadAccess(store, who, checked.input.repo)) {
            codeReadResult = { ok: false, message: "not found" };
          }
        }
      }
    }
    if ((call.name.startsWith("page_") || call.name === "crew_chat") && advertised.has(call.name)) {
      const changed = await turn.recheck();
      if (changed !== null) return { ended: changed };
    }
    let held: FolderUnavailable | undefined;
    const run = () => executeLeadTool({
      ...toolContext(),
      ...(pluginInstallAction ? { pluginInstallAction } : {}),
      ...(pluginInstallError ? { pluginInstallError } : {}),
      ...(startPrepared === undefined ? {} : { startPrepared }),
      ...(sharedBrowserResult === undefined ? {} : { sharedBrowserResult }),
      ...(codeReadResult === undefined ? {} : { codeReadResult }),
      ...(webResult === undefined ? {} : { webResult }),
    }, call.name, call.name === "propose_review" ? { ...call.args, build_now: false } : call.args, view, error => { held = error; });
    let outcome = call.name === LEAD_USE_TOOL.name
      ? { ok: false as const, message: "Nothing ran: `name` must be a tool's exact name. Call find_tools with what you want to do, then use a name it lists from your next step." }
      : !advertised.has(call.name) && turn.only
      ? { ok: false as const, message: `This reply can't use ${call.name}, so nothing ran. ${advertised.size === 0 ? "It has no tools." : `It has ${[...advertised].join(" and ")}.`}` }
      : !advertised.has(call.name)
      ? { ok: false as const, message: turn.context.findTools !== undefined && loadLeadTool(turn.context.findTools.found, call.name)
          ? `${call.name} isn't available in this step, so nothing ran. It is loaded now: check its inputs and call it from your next step.`
          : `${call.name} isn't available in this step. Call find_tools with what you want to do; tools it finds can be called from your next step.` }
      : turn.alone ? turn.alone(turnId, call)
      : call.name === "crew_chat" ? leadCrewCall(store, who, turn.thread, turnId, progressId, call.args, clock(), text => redactForLead(text, view),
          { message: turn.context.operatorMessage, setup: turn.context.setup, heard: heard.read, asked: turn.update === undefined, own: turn.own === true && turn.update === undefined, ownWords: heard.ownWords })
      : run();
    if (held && REPLAYABLE.has(call.name)) {
      const retried = await retryRead(held.path, step, run);
      if ("ended" in retried) return retried;
      outcome = retried;
    }
    if (outcome.ok && (turn.alone !== undefined || ["commit_to", "release_commitment", "manage_direct_chat",
      "toolroll_view_set", "roadmap_add", "roadmap_update"].includes(call.name)
      || (call.name === "manage_standing_directions" && call.args["action"] === "add")
      || (call.name === "offer_approval" && (outcome.body as { offered: boolean }).offered)
      || (call.name === "crew_chat" && call.args["change"] !== undefined))) changedWork = true;
    let toolPayload: unknown = outcome.ok ? outcome.body : { ok: false, message: outcome.message };
    const drafted = outcome.ok && typeof outcome.body === "object" && outcome.body !== null ? (outcome.body as Record<string, unknown>)["proposal"] : undefined;
    // Route before adding this call’s result to what the model has read.
    const direction = typeof drafted === "number" ? leadDirects(store, who, { thread: turn.thread, id: turnId,
      update: turn.update ?? null, own: turn.own === true, build: call.name === "propose_review" && call.args["build_now"] === true, ...(turn.instantLocal && { instant: turn.instantLocal }), heard, words: turn.context.operatorMessage ?? null }, drafted, clock()) : undefined;
    if (!outcome.ok || direction && typeof direction === "object" && "said" in direction) heard.read = true;
    else heard.result(call);
    if (outcome.ok && typeof direction === "object") {
      if ("later" in direction) toolPayload = { ...direction.later, task: leadTaskIdentifier(store, view, direction.later.task), executed: false };
      else toolPayload = { ...(outcome.body as Record<string, unknown>), appliedImmediately: true,
        appliedSaid: redactForLead(direction.said, view), awaiting: "none — applied immediately", executed: true };
    }
    let displayOutcome: LeadToolOutcome = { state: "succeeded" };
    if (!outcome.ok) {
      const reason = leadToolFailureReason(call.name, outcome.message);
      displayOutcome = { state: "failed", reason: scanForSecrets(reason).length === 0
        ? reason : `That step didn't work (${leadToolLabel(call.name)}).` };
    }
    // Only a successful authorized read can name a task or a verified diff
    // path. The handler resolved and scrubbed these values, including suffix matches.
    if (outcome.ok && outcome.body && typeof outcome.body === "object") {
      const body = outcome.body as Record<string, unknown>;
      const detail = call.name === "get_task" ? body["title"] : call.name === "get_diff" ? body["file"] : null;
      if (typeof detail === "string" && detail.trim() && !/[\p{Cc}\p{Cf}]|\[(?:approver|digest|path|redacted)\]/iu.test(detail)
          && scanForSecrets(detail).length === 0 && (call.name !== "get_diff" || !/(^~|^[/\\]|^[a-z]:|(?:^|[/\\])\.\.(?:[/\\]|$))/i.test(detail))) {
        label = (call.name === "get_task" ? "Reading the task: " : "Reading ") + detail.trim().slice(0, 96);
      }
    }
    if (turn.watched) finished.push({ id: progressId, label, ...displayOutcome });
    progress({ kind: "tool-result", turn: turnId, step, id: progressId, label, outcome: displayOutcome,
      ...(outcome.ok ? { words: { ...answeredWords(call.name, outcome.body, projectName), ...thing } } : {}) });
    // A call refused because this request did not advertise it read nothing.
    if (READ_TOOLS.has(call.name) && advertised.has(call.name)) reads++;
    if ((call.name === "show_control" || call.name === "show_card") && outcome.ok) shownControl = true;
    // Opt-in, local diagnostics for end-to-end runs: what the lead asked of each tool and what came back (its start), keys
    // blanked. Each line stays whole JSON so a run can assert on what a tool returned rather than on the model's words.
    if (envValue(process.env, "LEAD_TRACE") === "1" || envValue(process.env, "MATE_TRACE") === "1") { // MATE_TRACE: the name before D5
      const blanked = (_: string, value: unknown) => typeof value === "string" ? redactSecretAssignments(redactSecretLines(value, scanForSecrets(value))) : value;
      const args = JSON.stringify(call.args, blanked).slice(0, 1500);
      const result = JSON.stringify(outcome.ok ? outcome.body : null, blanked)?.slice(0, 2000) ?? null;
      process.stderr.write(`mate-trace ${JSON.stringify({ turn: turnId, step, tool: call.name, args: !outcome.ok ? {} : args.length < 1500 ? call.args : args, ok: outcome.ok, ...(outcome.ok ? { result } : { message: outcome.message }) }, blanked)}\n`);
    }
    return { result: capped(toolPayload) };
  };
  return { call, changed: () => changedWork, reads: () => reads, shownControl: () => shownControl, finished };
}
