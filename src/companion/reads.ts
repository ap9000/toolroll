/**
 * The paired phone's reads (Gate 1): the same data the console's Engine API sends, read in this process for one
 * paired device's account — never through a loopback HTTP request, never as this computer's local owner.
 *
 * Each read is admitted explicitly, not by the console's dispatcher (which a phone never passes through):
 *  - the device still stands (not revoked, this recovery generation) and its account is active, before AND after the
 *    read, before a byte leaves (`stands`);
 *  - the read runs under the account as the request actor (`requestContext`), so every shared guard — the console's
 *    project ceiling, the account's projects — answers for that person (guards.ts visible / admissionList / familyOf);
 *  - the task's or run's own project is proved visible to the account again by name (`visible(repo)`), not left to the
 *    list filter alone;
 *  - a task or run the account can't see and one that doesn't exist get the same answer (`not_found`).
 * Nothing here mints an approval nonce or reads a browser session; spend and provider limits are never sent.
 */
import { draftedFor } from "../actor.js";
import { reviewerOffline } from "../runner.js";

import { NEEDS } from "../needs-you.js";
import { phoneFindings, resultStep } from "./result-step.js";
import { openingFor, recordThreadOpening } from "../thread-opening.js";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { defaults, parseAppearance, savedAppearance, writeAppearance } from "../appearance.js";
import { directChatProviderLabel, isDirectChatProvider } from "../agent-thread/direct-host.js";
import type { SessionViewState } from "../contracts/session-view.js";
import { directThreadRoom, phoneChatText, scrubPhoneText } from "./direct-chat.js";
import { ACTIVITY_WORDS } from "../activity-line.js";
import { withSessionUsage } from "../session-usage.js";
import { agentsLiveOf } from "../agents-live.js";
import type { TaskResult, WorkRows } from "../contracts/engine-api.js";
import { checkEngineResponse, ENGINE_API_VERSION } from "../contracts/engine-api.js";
import { readWhatsNew } from "../server/whats-new.js";
import { isProtectedWork, protectedChanges } from "../approval-policy.js";
import { releaseCheckScope } from "../scope.js";
import { resolveAlert, resolveTaskAlert } from "../alert-place.js";
import { createHash } from "node:crypto";
import { FOLLOW_UP_LOG } from "../result-follow-ups.js";
import { assignmentChecksForRun } from "../assignment.js";
import { resultScreenshotPath } from "../result-projection.js";
import { canvasProjectId, imageMime, sipsThumbnail, ThumbnailPool } from "../canvas-reads.js";
import { imageDimensions, screenshotBytes, readVerifiedArtifact } from "../evidence.js";
import { diffTextOf, patchFiles, resultDiffContextOf, resultDiffFileOf, resultDiffOf, runDiffContextOf, runDiffFileOf, runDiffOf, stepCardsOf, taskResultOf } from "../engine-reads.js";
import { lastErrorLineOf } from "../workspace-projection.js";
import { evidencePairsOf } from "../evidence-pair.js";
import { beforeAfterOf, shotWire, type SavedShot, type SavedShots } from "./before-after.js";
import { deviceActors, EngineError, liveWindowOf, onlyKeys, refuse, resultRunOf, stringOf, TASK_ID } from "../engine-service.js";
import { DIFF_CONTEXT_MAX } from "../contracts/engine-api.js";
import { wasInterrupted } from "../run-ending.js";
import { placementOffer } from "../native-recovery.js";
import { revisionSourceOf } from "../result-review.js";
import { boundedContext, phoneDiffPart } from "./diff-parts.js";
import { readChildWindow } from "../live-children-read.js";
import { readMainWindow } from "../live-main-read.js";
import { conversationReader, taskConversationOf } from "../task-conversation.js";
import { familyStamp } from "./list-actions.js";
import { archiveOf, runLiveCommands, type Run, type Store, type TaskFamily } from "../store.js";
import type { HandlerContext } from "../server/handler-context.js";
import { requestContext } from "../server/request-context.js";
import { ROUTES } from "../server/route-table.js";
import type { ServerRuntime } from "../server/runtime.js";
import { recentGitReads } from "../task-base.js";
import { phoneFinishOf } from "./finish.js";
import { canvasIdKey } from "./canvas.js";
import { releaseApprovalCard, releaseCardView } from "../release-approval.js";
import { workVisit } from "../server/work-visit.js";
import { projectName } from "../project.js";

import { activePasskeyLease } from "./passkey-gate.js";
import type { CompanionReadHandlers, PairedDevicePrincipal } from "./daemon.js";
import type { LiveDevice, LiveDeviceRecord } from "../live-device.js";
import { closedQuestionReason } from "../decision.js";
import { phoneHold, recoveryOf, stopCheck, taskQuestion } from "./task-question.js";
import { askingAgent } from "../provider-auth.js";

/** A refusal the phone sees as an RPC error code (daemon.ts sends `{code, message}`). */
const CompanionReadError = EngineError;
type CompanionReadError = EngineError;

export type CompanionReadRuntime = Pick<ServerRuntime, "store" | "clock" | "evidenceRoot" | "visible" | "familyOf" | "runVisible" | "taskRepoOf" | "workAccess" | "options" | "liveCeiling" | "managedRepos"> & Partial<Pick<ServerRuntime, "workReader" | "workRevision" | "identities">>;

export interface CompanionReadDeps {
  runtime: CompanionReadRuntime;
  /** pages.ts readWorkRows: Work's own view and rows for a context. */
  readWorkRows: (ctx: HandlerContext, threadRuns?: Map<string, number>) => Promise<WorkRows | null>;
  /** The workspace's live bus (live-bus.ts): a wake-up when anything changes; the watch re-reads on it. */
  subscribeBus?: (listener: () => void) => () => void;
  /** A label for this Mac in the phone's header. */
  workspaceLabel: () => string;
  toolrollVersion: string;
  /** How often a watch re-reads a run with no bus wake-up (ms). */
  watchPollMs?: number;
  /** The console's room stream (server/live.ts deviceStream) for workspace.events; absent: the route is unsupported. */
  joinLive?: (principal: PairedDevicePrincipal, device: LiveDevice, rooms: readonly string[], onRecord: (record: LiveDeviceRecord) => void, onEnd: () => void) =>
    { ok: true; close: () => void } | { ok: false; code: string; message: string };
  /** The chat's terminal side (server/terminals.ts): included in directThreadRoom fingerprints so live phone views update. */
  sessionViewOf?: (owner: string, threadId: string) => SessionViewState | null;
}

// Checkpoints were validated against the signed plan on write. Send states only, never ids, notes or plan text.
export function checkpointStates(raw: unknown): string[] | null {
  if (typeof raw !== "string" || raw.length > 8192) return null;
  try {
    const steps = JSON.parse(raw)?.milestones;
    if (!Array.isArray(steps) || !steps.length || steps.length > 32) return null;
    const states = steps.map(step => step?.state === "current" ? "in_progress" : step?.state);
    return states.every(state => ["pending", "in_progress", "blocked", "completed"].includes(state)) ? states : null;
  } catch { return null; }
}

function taskReceipt(run: Record<string, unknown> | undefined, reached: boolean) {
  const outcome = run?.["outcome"];
  if (run && wasInterrupted({ outcome: outcome as string | null, reason: run["reason"] as string | null })) return "stopped";
  if (outcome === "built" || outcome === "no-change") return "used";
  if (outcome === "failed" || outcome === "refused") return "failed";
  return reached ? "received" : "sent";
}

const RUN_ID = /^[1-9][0-9]{0,14}$/;
/** A project as task.projects names it (companion/work.ts PROJECT_ID). */
const PROJECT_ID = /^p[0-9a-f]{16}$/;
/** task.result's check output: at most this many lines, ending at the failing line, and this many bytes in all. */
const RESULT_CHECK_LINES = 30;
const RESULT_CHECK_BYTES = 16 * 1024;
const RESULT_CHECK_LINE_CHARS = 400;
/** task.result.image: the largest piece of one screenshot per read (Canvas's size), base64 well under the frame. */
const RESULT_IMAGE_PIECE_BYTES = 256 * 1024;
/** taskResultOf's link to a screenshot: `/r/<run>/evidence/<artifact>`. */
const RESULT_SCREENSHOT_URL = /^\/r\/([0-9]+)\/evidence\/([0-9]+)$/;
/** The phone's view names: the web's own (workspace-ui.ts parseWorkView), and "done" as the web's Finished link says it. */
const WORK_VIEWS = new Map([["archived", "archived"], ["all", "all"], ["needs-you", "needs-you"], ["running", "running"], ["queued", "queued"], ["ready", "ready"], ["completed", "completed"], ["done", "completed"]]);
const MAX_CURSOR = 4_096;
const WORK_ROUTE = ROUTES.find(route => route.id === "work.rows");

const stringParam = (params: Record<string, unknown>, key: string): string | null => stringOf(params, key, false);
const runIdParam = (params: Record<string, unknown>, key = "run"): string | null => {
  const value = params[key];
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 999_999_999_999_999) return String(value);
  if (typeof value === "string") return value;
  refuse("invalid_params", `${key} must be a run id`);
};
const liveFileParam = (params: Record<string, unknown>): "main" | "sub" => {
  const value = params["file"];
  if (value === undefined || value === null) return "main";
  if (value === "main" || value === "sub") return value;
  refuse("invalid_params", "file must be main or sub");
};

/** The check a saved log is about, and how it ended. The checkout, a batch's merges and the project's setup are logged
 * before it, so they count only when they failed and no check followed. A result checked again on its own after its
 * batch failed is shown by that check. A check's own output can imitate a heading, so a later exit 0 counts only when
 * the verified receipt says the same. Older logs have no step headings. */
function checkedCommandOf(text: string, verifiedExit: number | null = null): { command: string | null; exitCode: number | null } {
  const steps = [...text.matchAll(/^(?:=== (.+) ===\n)?\$ (.+)\n\(exit (-?\d+)[^\n]*\)$/gm)];
  if (steps.length === 0) {
    const exit = /^\(exit (-?\d+)\)$/m.exec(text)?.[1];
    return { command: /^\$ (.+)$/m.exec(text)?.[1] ?? null, exitCode: exit === undefined ? null : Number(exit) };
  }
  const step = steps.find(one => / on its own · full check on /.test(one[1] ?? "") && (Number(one[3]) !== 0 || verifiedExit === 0))
    ?? steps.find(one => !/(?:^| · )(?:checkout$|merge )|approved project setup/i.test(one[1] ?? "")) ?? [...steps].reverse().find(one => Number(one[3]) !== 0);
  return { command: step?.[2] ?? null, exitCode: step === undefined ? null : Number(step[3]) };
}

export function createCompanionReads(deps: CompanionReadDeps): CompanionReadHandlers {
  const { runtime } = deps;
  const store: Store = runtime.store;
  /** A random key for this console's live-window cursors (a restart makes old cursors start over, as the web's do). */
  const cursorKey = (globalThis.crypto as Crypto).getRandomValues(new Uint8Array(32));
  const cursorKeyBuf = Buffer.from(cursorKey);
  /** Short-lived git reads for the finishing step's landing history (the task page's own cache, task-views.ts baseGit). */
  const finishGit = recentGitReads();
  const thumbnails = new ThumbnailPool();

  const gate = deviceActors(runtime);
  const { stands } = gate;
  /** Runs `work` as the device's account (the shared guards read this actor), refusing before and after. */
  const asDevice = gate.guarded;
  const inContext = gate.as;

  /** What the account may see right now (daemon.ts sends queued data only while this is unchanged): the device's
   * standing, the account's credential generation and projects, and the console's project ceiling. */
  function accessSignature(principal: PairedDevicePrincipal): string {
    const account = store.accountOf(principal.accountName);
    const ceiling = runtime.liveCeiling();
    return JSON.stringify([stands(principal), account?.role, account?.generation ?? null, account?.revokedAt ?? null, account?.projects ?? null,
      runtime.identities?.generation(), [...ceiling.repos].sort(), [...ceiling.roots].sort()]);
  }

  const conversations = conversationReader(cursorKeyBuf);
  const runCommands = (run: number) => runLiveCommands(store, run, runtime.clock());

  /** The project a phone names by its task.projects id (companion/work.ts projectsOf): a known project the console's
   * guard and the account both allow now, else null. */
  function projectInView(principal: PairedDevicePrincipal, id: string): string | null {
    const key = canvasIdKey(store);
    const candidates = new Set([...store.listProjects().map(one => one.path), ...runtime.managedRepos()]);
    for (const repo of candidates) {
      if (canvasProjectId(repo, key) === id) return runtime.visible(repo) && store.accountCanAccess(principal.accountName, repo) ? repo : null;
    }
    return null;
  }

  /** The task's family, in view for the current actor, with its project proved again by name. */
  function familyInView(params: Record<string, unknown>, allowIsolated = false): TaskFamily {
    const task = stringParam(params, "task");
    if (task === null || !TASK_ID.test(task)) refuse("invalid_params", "task is required");
    const family = runtime.familyOf(task);
    if (family === null || (!allowIsolated && family.problem !== null) || !runtime.visible(family.current.repo) || !runtime.visible(family.root.repo)) {
      refuse("not_found", "No such task.");
    }
    return family;
  }

  /** ADR 0005, display only: whether approving or accepting this task always asks for a live passkey on the phone
   * (protected work, a release), and which protected paths it touches. Read from the project's rules and the scope's
   * declared paths — never from separation-of-duties eligibility. The Mac decides again on every act. */
  function passkeyHintsOf(family: TaskFamily): { protectedWork: boolean; release: boolean; protectedPaths: string[] } {
    const scope = store.getScope(family.current.id);
    if (family.current.repo === null) return { protectedWork: false, release: releaseCheckScope(scope), protectedPaths: [] };
    const rules = store.approvalRules(family.current.repo);
    const touches = scope === null ? [] : [...scope.touches];
    return {
      protectedWork: isProtectedWork(rules, touches),
      // Both release forms: release terms (a branch release) and a release check's purpose (a release from main).
      release: releaseCheckScope(scope),
      protectedPaths: rules.protectProject ? [] : protectedChanges(rules, touches).slice(0, 5),
    };
  }

  /** The run named, if the actor can see it on its project (the Live grid's admission, without a browser session). */
  function runInView(runParam: string | null) {
    if (runParam === null || !RUN_ID.test(runParam)) refuse("invalid_params", "run is required");
    const run = store.getRun(Number(runParam));
    const repo = run === null ? null : runtime.taskRepoOf(run.taskRef);
    const actor = requestContext.getStore()?.actor;
    if (run === null || repo === null || actor === undefined || !runtime.runVisible(run) || !runtime.visible(repo) || !store.accountCanAccess(actor, repo)) {
      refuse("not_found", "No such run.");
    }
    return run;
  }

  function runWindowOf(runParam: string | null, file: "main" | "sub", cursor: string | null) {
    const run = runInView(runParam);
    const local = runtime.options.localRunner !== undefined && run.runner === runtime.options.localRunner;
    const read = { key: cursorKeyBuf, commands: runCommands(run.id) };
    const window = local ? (file === "sub" ? readChildWindow(runtime.evidenceRoot, run.id, cursor, read) : readMainWindow(runtime.evidenceRoot, run.id, cursor, read)) : null;
    // Re-proved after the read (a narrowed account or a run gone from view gets nothing it read).
    runInView(runParam);
    const stillAllowed = () => !read.commands || runCommands(run.id);
    if (!stillAllowed()) refuse("not_found", "No such run.");
    return { run, window, stillAllowed };
  }

  /** The result run task.result and task.result.image read: the task in view, the run one of its results in view
   * (task.diff's own admission). */
  function resultRunInView(params: Record<string, unknown>): { family: TaskFamily; run: Run | null } {
    const runParam = stringParam(params, "run");
    if (runParam !== null && !RUN_ID.test(runParam)) refuse("invalid_params", "run must be a run id");
    const family = familyInView(params);
    const { run } = resultRunOf(store, family, one => runtime.runVisible(one), runParam === null ? null : Number(runParam)) ?? refuse("not_found", "No such run.");
    return { family, run };
  }

  function diffPage(run: Run, file: number | undefined, cursor: unknown, live?: { repo: string | null; local: boolean; nowMs: number }) {
    const source = diffTextOf(store, runtime.evidenceRoot, run, live);
    const patch = file === undefined ? source?.patch : source && patchFiles(source.patch)[file];
    if (!source || patch == null) refuse("not_found", "These changes are unavailable.");
    const stamp = createHash("sha256").update(JSON.stringify([run.id, file])).update(patch).digest("hex");
    const offset = cursor === "" ? 0 : typeof cursor === "string" && cursor.startsWith(stamp + ":") ? Number(cursor.slice(stamp.length + 1)) : NaN;
    if (!Number.isSafeInteger(offset) || offset < 0 || (offset && offset >= patch.length) ||
        (cursor !== "" && cursor !== stamp + ":" + offset) || /[\uDC00-\uDFFF]/.test(patch.charAt(offset)))
      refuse("invalid_cursor", "These changes have been updated. Reload them.");
    // Even control characters escaped as six JSON bytes fit in the existing part budget.
    let end = Math.min(patch.length, offset + 24_000);
    if (end < patch.length && /[\uD800-\uDBFF]/.test(patch.charAt(end - 1))) end--;
    return { run: run.id, file, text: patch.slice(offset, end), next: end < patch.length ? stamp + ":" + end : null, truncated: source.truncated };
  }

  /** The screenshots the web's result shows for this run (taskResultOf: verified proof screenshots), with their
   * artifact rows. Only these artifacts are ever served by task.result.image. */
  function resultScreenshotsOf(family: TaskFamily, run: Run, screens = taskResultOf(store, runtime.evidenceRoot, family, run, runtime.clock()).screenshots): SavedShot[] {
    const artifacts = store.artifactsFor(run.id);
    return screens.flatMap(shot => {
      const match = RESULT_SCREENSHOT_URL.exec(shot.url);
      if (match === null || Number(match[1]) !== run.id) return [];
      const artifact = artifacts.find(one => one.id === Number(match[2]) && one.run === run.id && one.kind === "screenshot");
      return artifact === undefined ? [] : [{ caption: shot.caption, path: shot.path, artifact }];
    });
  }

  /** The result's before/after comparisons. Every run one names must be in this person's view, checked again after the
   * read, and each picture is one task.result.image serves for that run. */
  function comparisonsOf(family: TaskFamily, run: Run, own: SavedShots) {
    const inView = (id: number): Run | null => resultRunOf(store, family, one => runtime.runVisible(one), id)?.run ?? null;
    const pairs = evidencePairsOf(store, runtime.evidenceRoot, family.root.id, runtime.clock())
      .filter(pair => [pair.before.run, pair.after?.run, pair.latestRun].every(id => id == null || inView(id) !== null));
    const shown = beforeAfterOf(run.id, own, pairs, id => {
      const other = inView(id);
      if (other === null) return { shots: [], unread: false };
      const result = taskResultOf(store, runtime.evidenceRoot, family, other, runtime.clock());
      return { shots: resultScreenshotsOf(family, other, result.screenshots), unread: (result.unavailableScreens ?? 0) > 0 };
    });
    return shown.filter(one => [one.before, one.after].every(side => side === null || inView(side.run) !== null));
  }

  /** The run's check as the result's Checks section reads it (status, exit and command from its receipt), with the
   * saved check log's failing lines: a bounded block ending at the line the check failed on (lastErrorLineOf), the line
   * the result page's failure links to. Null when the run saved no check at all. */
  function resultChecksOf(run: Run, proof: TaskResult["proof"], before?: number) {
    const checks = assignmentChecksForRun(store, runtime.evidenceRoot, run.id, runtime.clock());
    const artifacts = store.artifactsFor(run.id);
    const logArtifact = checks.logArtifactId !== null
      ? artifacts.find(one => one.id === checks.logArtifactId && (one.kind === "check-log" || (one.kind === "structured-output" && one.capture === FOLLOW_UP_LOG))) ?? null
      : [...artifacts].reverse().find(one => one.kind === "check-log") ?? null;
    let text: string | null = null;
    if (logArtifact !== null) {
      try {
        const read = readVerifiedArtifact(runtime.evidenceRoot, logArtifact);
        text = read.ok ? read.content.toString("utf8") : null;
      } catch { text = null; }
    }
    const logged = text === null ? null : checkedCommandOf(text, checks.exitCode);
    const logExit = logged?.exitCode ?? null;
    const recorded = checks.status === "passed" || checks.status === "failed";
    if (!recorded && text === null && checks.command === null) return { checks: null };
    // As explainAttempt reads a failure: the receipt's, else the saved log's own exit line.
    // An exit line alone cannot prove success. A temporary merge or a shortened log
    // must not turn into a pass in an older phone's summary either.
    const matching = proof?.filter(row => row.artifact !== null && row.artifact === checks.logArtifactId);
    const exact = matching?.length && matching.every(row => row.result === "Passed");
    const status = checks.status === "passed" && !exact ? "unavailable"
      : !recorded && logExit !== null && logExit !== 0 ? "failed" : checks.status;
    const exitCode = checks.exitCode ?? logExit;
    const command = logArtifact?.capture === FOLLOW_UP_LOG ? logged?.command ?? null : checks.command ?? logged?.command ?? null;
    let lines: Array<{ line: number; text: string }> = [];
    let cut = false;
    const found = text !== null && status === "failed" ? lastErrorLineOf(text) : null;
    if (text !== null && found !== null) {
      const end = before === undefined ? found.line : before - 1;
      if (end < 1 || end >= found.line && before !== undefined) refuse("invalid_cursor", "Reload the check output.");
      const first = Math.max(1, end - RESULT_CHECK_LINES + 1);
      cut = first > 1;
      lines = text.split("\n").slice(first - 1, end).map((one, index) => {
        if (one.length > RESULT_CHECK_LINE_CHARS) cut = true;
        return { line: first + index, text: one.length > RESULT_CHECK_LINE_CHARS ? `${one.slice(0, RESULT_CHECK_LINE_CHARS)}…` : one };
      });
      // Within the byte bound: the oldest lines go first; the failing line always stays.
      let bytes = lines.reduce((sum, one) => sum + Buffer.byteLength(one.text, "utf8") + 1, 0);
      while (bytes > RESULT_CHECK_BYTES && lines.length > 1) { bytes -= Buffer.byteLength(lines.shift()!.text, "utf8") + 1; cut = true; }
      if (before === undefined) while (lines.length > 1 && lines[0]!.text.trim() === "") lines.shift();
    }
    const output = { status, exitCode, command, detail: recorded && status === checks.status ? checks.detail ?? null : null, failingLine: found?.line ?? null, lines, cut };
    return { checks: output, outputArtifact: text !== null ? logArtifact?.id : undefined };
  }

  // Only the saved command and exit for other attempts. Never attach the latest
  // attempt's failure excerpt to an earlier log or send the phone a raw log.
  function otherOutputs(run: Run, proof: TaskResult["proof"], selected?: number) {
    const ids = new Set(proof?.map(row => row.artifact));
    const outputs: Record<string, unknown> = {};
    let remaining = RESULT_CHECK_BYTES;
    for (const file of store.artifactsFor(run.id)) {
      if (!ids.has(file.id) || selected === file.id || !(file.kind === "check-log" || (file.kind === "structured-output" && file.capture === FOLLOW_UP_LOG))) continue;
      const read = readVerifiedArtifact(runtime.evidenceRoot, file);
      if (!read.ok) continue;
      const logged = checkedCommandOf(read.content.toString("utf8"));
      if (logged?.command == null || logged.exitCode === null) continue;
      const output = { status: "unavailable", command: logged.command.slice(0, RESULT_CHECK_LINE_CHARS), exitCode: logged.exitCode, lines: [], cut: true };
      remaining -= Buffer.byteLength(JSON.stringify(output));
      if (remaining < 0) break;
      outputs[file.id] = output;
    }
    return outputs;
  }

  return {
    accessSignature, runCommands,
    deviceHello: principal => asDevice(principal, () => ({
      version: ENGINE_API_VERSION,
      workspaceId: principal.workspaceId,
      workspaceLabel: deps.workspaceLabel(),
      account: principal.accountName,
      deviceId: principal.deviceId,
      toolroll: deps.toolrollVersion,
    })),

    whatsNew: (principal, params) => asDevice(principal, () => {
      onlyKeys(params, ["before"]);
      const page = readWhatsNew(stringParam(params, "before"), runtime.clock());
      if (!page) refuse("invalid_params", "Use a version like 0.9.202.");
      return checkEngineResponse("whatsNew", page);
    }),

    workRows: (principal, params) => asDevice(principal, async () => {
      if (WORK_ROUTE === undefined) refuse("unavailable", "Work isn't available.");
      if ("alert" in params) {
        onlyKeys(params, ["alert"]);
        const alert = stringParam(params, "alert");
        const found = resolveAlert(runtime, principal.accountName, alert);
        if (found?.target.place === "models" && found.project && runtime.managedRepos().includes(found.project)) {
          return { ...found.target, project: canvasProjectId(found.project, canvasIdKey(store)) };
        }
        return found?.target ?? resolveTaskAlert(runtime, principal.accountName, alert) ?? {};
      }
      const view = WORK_VIEWS.get(stringParam(params, "view") ?? "all");
      const cursor = stringParam(params, "cursor");
      if (view === undefined) refuse("invalid_params", "Unknown view.");
      if (cursor !== null && (cursor.length === 0 || cursor.length > MAX_CURSOR)) refuse("invalid_cursor", "Open the first page.");
      // One project's rows (the id task.projects lists), proved by path for this account before and after the read; a
      // hidden project and a missing one answer alike.
      const projectId = stringParam(params, "project");
      if (projectId !== null && !PROJECT_ID.test(projectId)) refuse("invalid_params", "project must be a project id");
      const project = projectId === null ? null : projectInView(principal, projectId) ?? refuse("not_found", "No such project.");
      // What waits on the person, newest or oldest raised first (the phone's own choice); a cursor keeps its order.
      const order = stringParam(params, "order") ?? "newest";
      if (order !== "newest" && order !== "oldest") refuse("invalid_params", "Unknown order.");
      const url = new URL("http://companion.invalid/work/rows");
      if (view !== "all") url.searchParams.set("view", view);
      if (cursor !== null) url.searchParams.set("cursor", cursor);
      if (order === "oldest") url.searchParams.set("order", order);
      const account = store.accountOf(principal.accountName)!;
      // A detached exchange: nothing is sent anywhere; a refusal Work writes is read back as its status only.
      const request = new IncomingMessage(new Socket());
      request.method = "GET";
      request.url = url.pathname + url.search;
      const response = new ServerResponse(request);
      const ctx: HandlerContext = {
        url, request, response, route: WORK_ROUTE, now: runtime.clock(), project, chosenProject: project, posted: new URLSearchParams(),
        // The least authority a Who can carry: a viewer by API token without a token principal — no browser session,
        // no local owner, no remote-terminal path, no instance-operator spend.
        who: { name: principal.accountName, via: "bearer", role: "viewer", generation: account.generation },
      };
      // An approver's iPhone lists what else waits on them (held releases, flow decisions) beside its tasks, scoped to
      // the projects this device may see; setup and folder access stay with the Mac that serves them.
      if (account.role === "approver") {
        const flows = runtime.managedRepos().filter(repo => runtime.visible(repo));
        ctx.companionAsks = { name: principal.accountName, phone: true, managed: [], flows, steps: null, blocked: [] };
      }
      const signature = accessSignature(principal);
      ctx.proveWork = () => {
        gate.admit(principal);
        if (signature !== accessSignature(principal)) refuse("standing_revoked", "Your access changed.");
        if (projectId !== null && projectInView(principal, projectId) !== project) refuse("not_found", "No such project.");
        return true;
      };
      const threadRuns = new Map<string, number>();
      const rows = await deps.readWorkRows(ctx, threadRuns);
      ctx.proveWork();
      if (rows === null) {
        if (response.statusCode === 403) refuse("standing_revoked", "Your access changed.");
        if (response.statusCode === 503) refuse("unavailable", "Work is unavailable. Try again shortly.");
        if (cursor !== null) refuse("invalid_cursor", "This page has expired. Open the first page.");
        refuse("invalid_params", "Work refused that view.");
      }
      // The web's `next` is a link to the next page; the phone gets that page's cursor itself.
      const nextCursor = rows.next === null ? null : new URL(rows.next, "http://companion.invalid").searchParams.get("cursor");
      const stamp = (task: string) => familyStamp(store, task, repo => gate.canSee(principal, repo));
      // Use the work index's chosen attempt, including a revision whose task id differs from the row's.
      const providers = store.handle.prepare(`SELECT r.id,r.provider,r.outcome,t.repo FROM json_each(?) j
        JOIN run r ON r.id=j.value JOIN task_ref t ON t.id=r.task_ref`).all(JSON.stringify([...threadRuns.values()]));
      const admitted = new Set([...new Set(providers.map(r => r["repo"]))].filter(repo => typeof repo === "string" && gate.canSee(principal, repo)));
      const attempts = new Map(providers.filter(r => admitted.has(r["repo"])).map(r => [r["id"], r]));
      const tasks = rows.rows.map(row => {
        const threadRun = threadRuns.get(row.id);
        const attempt = threadRun === undefined ? undefined : attempts.get(threadRun);
        const provider = attempt?.["provider"];
        // A question can lead Needs you while its run still prevents Archive and Delete.
        const running = !row.archived && attempt?.["outcome"] === null;
        return { ...row, ...(account.role === "approver" ? { familyStamp: running ? null : stamp(row.id) } : {}),
          ...(isDirectChatProvider(provider) ? { threadRun, threadAgent: directChatProviderLabel(provider) } : {}) };
      });
      // A flow may be held on its current or primary task. Never infer the task from the displayed text.
      const needs = rows.needs.map(group => ({ ...group, rows: group.rows.map(need => {
        if (account.role !== "approver" || !/^flow:[1-9][0-9]*$/.test(need.id)) return need;
        const card = store.getFlowCard(Number(need.id.slice(5)));
        if (!card || !gate.canSee(principal, store.getFlow(card.flow)?.repo ?? null)) return need;
        for (const task of [card.task, card.primaryTask]) {
          if (!task || !archiveOf(store, task)) continue;
          const familyStamp = stamp(task);
          if (familyStamp) return { ...need, restoreTask: task, familyStamp };
        }
        return need;
      }) }));
      return { ...rows, rows: tasks, needs, next: nextCursor, spend: null, limits: null };
    }),

    appearance: (principal, params, save) => store.transact(() => {
      gate.admit(principal);
      onlyKeys(params, save ? ["theme", "scheme", "interface", "accent", "migrate"] : []);
      if (!save) {
        const saved = savedAppearance(store, principal.accountName);
        return { ...saved ?? defaults, saved: saved !== null };
      }
      const value = parseAppearance(params) ?? refuse("invalid_params", "Choose an available appearance.");
      return { ...writeAppearance(store, principal.accountName, value, params["migrate"] === "1"), saved: true };
    }),
    decideDeck: (principal, params) => asDevice(principal, async () => {
      onlyKeys(params, ["project", "cursor", "order"]);
      const rawProject = stringParam(params, "project");
      const asked = rawProject !== null && rawProject !== "" && rawProject !== "__all" ? rawProject : null;
      // By its id, as the phone knows it. Two folders with one name are two projects.
      const project = asked !== null && PROJECT_ID.test(asked) ? projectInView(principal, asked) : asked;
      if (asked !== null && (project === null || !runtime.visible(project))) refuse("not_found", "No such project.");
      const order = stringParam(params, "order");
      if (order !== null && order !== "newest" && order !== "oldest") refuse("invalid_params", "Unknown order.");
      const rawCursor = stringParam(params, "cursor");
      const cursor = rawCursor !== null && rawCursor !== "" ? rawCursor : null;
      const account = store.accountOf(principal.accountName);
      if (account === null || account.revokedAt !== null) refuse("standing_revoked", "This iPhone is no longer paired.");
      const signature = accessSignature(principal);
      const prove = () => {
        gate.admit(principal);
        if (signature !== accessSignature(principal) || (project !== null && !runtime.visible(project))) refuse("standing_revoked", "Your access changed.");
      };
      return workVisit(runtime, null, () => {
        const access = runtime.workAccess();
        const approver = account.role === "approver";
        const lease = approver ? activePasskeyLease(store, principal.deviceId, principal.accountName, runtime.clock()) : null;
        const managed = runtime.managedRepos().filter(repo => runtime.visible(repo));
        return {
          kind: "deck", withEvidence: true, access, evidenceRoot: runtime.evidenceRoot, project, cursor, ...(order === null ? {} : { order }),
          projects: managed.map(path => ({ path, name: projectName(path) })),
          viewer: {
            name: principal.accountName,
            role: approver ? "approver" : "viewer",
            via: "companion",
            localOwner: false,
            freshAt: null,
            passwordless: false,
            repos: access.repos,
            includeUnscoped: access.repos === null && runtime.visible(null),
            passkeyUnlocked: lease !== null,
            passkeySession: lease?.session === true,
          },
          surface: "companion",
          asks: approver ? { name: principal.accountName, phone: true, managed: [], flows: managed, steps: null, blocked: [] } : null,
        };
      }, result => {
        if (result.kind !== "deck") refuse("unavailable", "Work is unavailable. Try again shortly.");
        // A ready merge has no row in what waits, so its card carries what Archive checks.
        const cards = result.deck.cards.map(card => {
          const stamp = card.kind === "merge" ? familyStamp(store, card.rootId ?? card.taskId!, repo => gate.canSee(principal, repo)) : null;
          return stamp === null ? card : { ...card, familyStamp: stamp };
        });
        return checkEngineResponse("decideDeck", { ...result.deck, cards });
      }, undefined, prove);
    }),

    threadOpened: (principal, params) => asDevice(principal, () => {
      onlyKeys(params, ["opening"]);
      const opening = stringParam(params, "opening");
      if (!opening) return refuse("invalid_params", "Missing thread.");
      const name = principal.accountName;
      const viewer = { name, generation: store.accountOf(name)!.generation };
      const result = recordThreadOpening(store, viewer, opening.split("|")[0]!, opening, runtime.clock(),
        { enrolled: runtime.managedRepos() }, repo => gate.canSee(principal, repo), () => stands(principal));
      if (!result) return refuse("not_found", "No such thread.");
      return { ok: true };
    }),

    taskSteps: (principal, params, taskRecovery = false) => asDevice(principal, () => {
      const family = familyInView(params, taskRecovery);
      const now = runtime.clock();
      const visible = family.problem === null && family.versions.every(v => gate.canSee(principal, v.repo));
      const { findings, earlier } = visible ? phoneFindings(store, family, principal.accountName) : { findings: [], earlier: [] };
      const approver = store.accountOf(principal.accountName)?.role === "approver";
      const canAct = (id: number) => {
        const run = store.getRun(id);
        return visible && approver && run !== null && runtime.runVisible(run);
      };
      let project: (cards: ReturnType<typeof stepCardsOf>) => ReturnType<typeof resultStep> = () => undefined;
      const cards = stepCardsOf({ store, family, now, localRunner: runtime.options.localRunner, phone: { findings, status: (status, assignment) => {
        project = shown => resultStep(store, shown, status, assignment, family.current.repo, canAct);
      } }, access: runtime.workAccess(), evidenceRoot: runtime.evidenceRoot, viewer: principal.accountName,
        taskRecovery, canRecover: taskRecovery && approver, withChoices: false, includeQuestion: visible, canSee: repo => runtime.visible(repo) });
      if (family.problem !== null) {
        const isolated = checkEngineResponse("stepCards", cards);
        if (cards.headline === "Archived" || cards.task.state === "cancelled") return isolated;
        return { ...isolated, resultAsk: { act: cards.recovery ? "task" : "mac", label: "",
          sentence: NEEDS.history.sentence({}) } };
      }
      if (taskRecovery && family.current.repo === null) {
        const placement = placementOffer(store, family.current.id, principal.accountName, now, runtime);
        if (placement) cards.recovery = placement.offer;
      }
      Object.assign(cards, openingFor(store, principal.accountName, "task:" + family.current.id, now, null, cards.latestRun));
      const passkey = passkeyHintsOf(family);
      const finish = phoneFinishOf(store, family, principal.accountName, { now, access: runtime.workAccess(), evidenceRoot: runtime.evidenceRoot, git: finishGit });
      // Open blocking question for this task (with per-option reversibility so the phone can arm irreversible choices).
      const decisions = store.decisionsForTask(family.current.refId);
      const openDecision = decisions.find(d => d.state !== "answered" && d.answeredAt === null && d.supersededReason === null) ?? null;
      const decisionRun = cards.question ? store.getDecision(cards.question.id)?.run ?? null : openDecision?.run ?? null;
      const question = cards.question ? { ...cards.question, text: phoneChatText(cards.question.text, 2000) } : (openDecision === null ? null : {
        id: openDecision.id,
        text: phoneChatText(openDecision.question, 2000),
        recap: openDecision.recap,
        agent: askingAgent(store, openDecision.run),
        options: openDecision.options.map(one => ({
          id: one.id,
          label: one.label,
          consequence: one.consequence,
          recommended: one.id === openDecision.recommendation,
          reversible: one.reversible,
        })),
      });
      // Only the author's own latest answer and note. A later, unrelated run is never delivery.
      const messages = [];
      const ref = family.current.refId;
      if (gate.canSee(principal, family.current.repo)) {
        const answer = decisions.find(d => d.answeredBy === principal.accountName && d.choice !== null && d.supersededReason === null);
        const label = answer?.options.find(o => o.id === answer.choice)?.label;
        if (answer && label) {
          const attempt = store.handle.prepare(`SELECT r.provider, r.outcome, r.reason, a.at AS signal FROM run_decision d
            JOIN run r ON r.id=d.run LEFT JOIN run_activity a ON a.run=r.id
            WHERE d.decision=? AND d.choice=? AND d.note IS ? AND r.task_ref=? ORDER BY r.id DESC LIMIT 1`)
            .get(answer.id, answer.choice, answer.note, ref);
          const provider = attempt?.["provider"] ?? store.getRun(answer.run)?.provider;
          messages.push({ answer: true, text: phoneChatText([label, answer.note].filter(Boolean).join("\n"), 500),
            agent: isDirectChatProvider(provider) ? directChatProviderLabel(provider) : null,
            receipt: taskReceipt(attempt, !!attempt?.["signal"]) });
        }
        const note = store.handle.prepare(`SELECT s.note, s.delivered_at, r.outcome, r.reason, r.provider FROM task_steer s
          LEFT JOIN run r ON r.id=s.attached_run AND r.task_ref=s.task_ref
          WHERE s.task_ref=? AND s.author IN (?,?) AND s.authorship_state='verified' AND s.superseded_at IS NULL
          ORDER BY s.id DESC LIMIT 1`).get(ref, principal.accountName, draftedFor(principal.accountName, "lead", true));
        if (note) messages.push({ answer: false, text: phoneChatText(String(note["note"]), 500),
          agent: isDirectChatProvider(note["provider"]) ? directChatProviderLabel(note["provider"]) : null,
          receipt: note["delivered_at"] ? taskReceipt(note, true) : "sent" });
      }
      if (!taskRecovery) {
        familyInView(params);
        return { ...checkEngineResponse("stepCards", cards), passkey, finish, ...(question === null ? {} : { question }), ...(messages.length ? { messages } : {}) };
      }
      const latest = cards.latestRun === null ? null : store.getRun(cards.latestRun);
      const build = cards.review?.run ?? (latest?.role === "reviewer" || latest?.role === "repair" ? latest.parentRun : cards.latestRun);
      const closed = decisions.find(d => d.run === build && d.state !== "answered" && d.answeredAt === null && d.supersededReason !== null);
      const agentQuestion = taskQuestion(store, ref, family.current.repo, build) ?? (closed?.supersededReason ? {
        id: closed.id, run: closed.run, agent: askingAgent(store, closed.run), text: phoneChatText(closed.question, 2000),
        closed: closedQuestionReason(closed.supersededReason), digest: "",
      } : null);
      const holdReason = cards.movedToRoadmap ? null : recoveryOf(store, ref, now);
      const ruleProject = holdReason === "rule" && family.current.repo ? canvasProjectId(family.current.repo, canvasIdKey(store)) : null;
      const recheck = cards.movedToRoadmap || family.current.state === "cancelled" ? null : stopCheck(store, ref, build);
      const releasable = cards.movedToRoadmap || family.current.state === "cancelled"
        ? null : phoneHold(store, ref, family.current.repo, now)?.offer ?? null;
      const resultAsk = project(cards);
      if (resultAsk?.act === "mac" && (releasable || recheck || holdReason === "deleting")) resultAsk.act = "task";
      familyInView(params);
      return { ...checkEngineResponse("stepCards", cards), held: releasable && cards.held ? { ...cards.held, reason: releasable.reason } : null,
        resultAsk, ...(earlier.length ? { earlier } : {}), passkey, finish, ...(question === null ? {} : { question }), decisionRun, taskReplies: true, agentQuestion,
        scopedHolds: true, releasable, holdReason, ruleProject, recheck, ...(messages.length ? { messages } : {}) };
    }),

    taskConversation: (principal, params) => asDevice(principal, async () => {
      onlyKeys(params, ["task", "before"]);
      const before = stringParam(params, "before");
      if (before !== null && before.length > MAX_CURSOR) refuse("invalid_cursor", "Start again.");
      const inView = () => {
        const family = familyInView(params);
        if (!family.versions.every(one => gate.canSee(principal, one.repo))) refuse("not_found", "No such task.");
        return family;
      };
      const read = await taskConversationOf(conversations, { store, evidenceRoot: runtime.evidenceRoot, family: inView(), now: runtime.clock(), viewer: principal.accountName, ownNotesOnly: true, before,
        localRunner: runtime.options.localRunner, commands: runCommands, clean: scrubPhoneText,
        runVisible: run => runtime.runVisible(run) && gate.canSee(principal, runtime.taskRepoOf(run.taskRef)) });
      if (!read.ok) refuse("invalid_cursor", "Start again.");
      // Asked again after the read, and by the daemon until the last of the page has left.
      const valid = () => stands(principal) && inContext(principal, () => { try { inView(); return read.stillAllowed(); } catch { return false; } });
      if (!valid()) refuse("not_found", "No such task.");
      return { page: checkEngineResponse("taskConversation", read.page), valid };
    }),

    taskDiff: (principal, params) => asDevice(principal, () => {
      const runParam = stringParam(params, "run");
      const fileRaw = params["file"];
      const intParam = (key: string, min: number, max: number): number | null => {
        const value = params[key];
        if (value === undefined) return null;
        if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) refuse("invalid_params", `${key} must be a whole number from ${min} to ${max}`);
        return value;
      };
      if (runParam !== null && !RUN_ID.test(runParam)) refuse("invalid_params", "run must be a run id");
      if (fileRaw !== undefined && (typeof fileRaw !== "number" || !Number.isInteger(fileRaw) || fileRaw < 0 || fileRaw > 999_999)) {
        refuse("invalid_params", "file must be a file index");
      }
      // work.v1: one file in parts (`part`), or lines a hunk hides (`from`, `count`: the console's context read).
      const part = intParam("part", 0, 9_999);
      const from = intParam("from", 1, 1_000_000), count = intParam("count", 1, DIFF_CONTEXT_MAX);
      if (fileRaw !== undefined && runParam === null) refuse("invalid_params", "file needs run");
      if ((part !== null || from !== null || count !== null) && fileRaw === undefined) refuse("invalid_params", "part, from and count need file");
      if ((from === null) !== (count === null) || (part !== null && from !== null)) refuse("invalid_params", "Ask for a part, or for lines from and count.");
      const family = familyInView(params);
      const { results, run } = resultRunOf(store, family, one => runtime.runVisible(one), runParam === null ? null : Number(runParam)) ?? refuse("not_found", "No such run.");
      if (params.cursor !== undefined) {
        if (!run || !runParam || part !== null || from !== null) refuse("invalid_params", "Choose a result to read.");
        const page = diffPage(run, fileRaw as number | undefined, params.cursor);
        resultRunInView(params);
        return page;
      }
      if (fileRaw === undefined) {
        const list = resultDiffOf(store, runtime.evidenceRoot, family.root.id, run);
        // The phone's own addition (not the Engine API's): the terms this list was read against, which a send-back
        // (companion/work.ts task.revise) names so a change of terms since is refused, as the result page's form does.
        const runTask = run === null ? null : store.externalIdFor(run.taskRef);
        const source = runTask === null ? null : revisionSourceOf(store.getScope(runTask)?.digest ?? null);
        familyInView(params);
        return { ...checkEngineResponse("resultDiff", list), source, current: run !== null && results[0]?.id === run.id && family.current.id === runTask };
      }
      if (from !== null && count !== null) {
        // The project's repository as Toolroll records it for this run (never a path the checkout names).
        const context = resultDiffContextOf(store, runtime.evidenceRoot, family.root.id, run!, fileRaw as number, from, count, runtime.taskRepoOf(run!.taskRef));
        familyInView(params);
        if (context === null) refuse("not_found", "No such file.");
        // The terminal's key hint ("Press w…") never reaches the phone: the phone says where to look instead.
        const problem = context.problem === null ? null : context.problem.replace(/\s*Press w to see it in the browser\.$/, " Open the full result to see the rest.");
        return boundedContext(checkEngineResponse("resultDiffContext", { ...context, problem }));
      }
      const one = resultDiffFileOf(store, runtime.evidenceRoot, family.root.id, run!, fileRaw as number);
      familyInView(params);
      if (one === null) refuse("not_found", "No such file.");
      // Always within the framing's unary limit: a file is sent in parts the phone asks for one by one; a phone that
      // asks for none (an older app) gets the first part, marked cut, never a response the frame can't carry.
      return phoneDiffPart(checkEngineResponse("resultDiffFile", one), part);
    }),

    // work.result.v1 + readable result: proof screenshots (served via task.result.image), check output, plus the
    // scout's report (with web-only artifact URLs stripped) and the build's handoff for one result run.
    taskResult: (principal, params) => asDevice(principal, () => {
      onlyKeys(params, ["task", "run", "beforeLine", "outputArtifact"]);
      const { family, run } = resultRunInView(params);
      const before = params["beforeLine"];
      if (before !== undefined || params["outputArtifact"] !== undefined) {
        if (!run || params["run"] === undefined || typeof before !== "number" || !Number.isSafeInteger(before) || before <= 1)
          refuse("invalid_cursor", "Reload the check output.");
        const page = resultChecksOf(run, undefined, before);
        if (!page.outputArtifact || page.outputArtifact !== params["outputArtifact"] || !page.checks?.lines.length)
          refuse("invalid_cursor", "The check changed. Reload the result.");
        resultRunInView(params);
        return { run: run.id, outputArtifact: page.outputArtifact, lines: page.checks.lines };
      }
      const readable = run === null ? null : checkEngineResponse("taskResult", taskResultOf(store, runtime.evidenceRoot, family, run, runtime.clock(), runtime.workAccess()));
      const selected = run === null ? null : resultChecksOf(run, readable?.proof);
      const report = readable === null || readable.report === null || !readable.report.ok
        ? (readable?.report ?? null)
        : { ...readable.report, shots: readable.report.shots.map(shot => ({ ...shot, artifactUrl: null })) };
      const shots = run === null ? [] : resultScreenshotsOf(family, run, readable?.screenshots);
      const beforeAfter = run === null ? [] : comparisonsOf(family, run, { shots, unread: (readable?.unavailableScreens ?? 0) > 0 });
      if (run && readable?.report?.ok) {
        for (const shot of readable.report.shots) {
          const match = shot.artifactUrl && RESULT_SCREENSHOT_URL.exec(shot.artifactUrl);
          if (shot.problem || !match || Number(match[1]) !== run.id || shots.some(one => one.artifact.id === Number(match[2]))) continue;
          const artifact = store.artifactForRun(run.id, Number(match[2]));
          if (artifact?.kind === "screenshot") shots.push({ caption: shot.caption, path: shot.file, artifact });
        }
      }
      const answer = run === null
        ? {
          version: ENGINE_API_VERSION,
          task: family.root.id,
          deliverable: "code",
          run: null,
          summary: null,
          report: null,
          handoff: null,
          screenshots: [],
          checks: null,
        }
        : {
          version: ENGINE_API_VERSION,
          task: family.root.id,
          deliverable: readable?.deliverable ?? "code",
          run: run.id,
          summary: readable?.summary ?? null,
          report,
          handoff: readable?.handoff ?? null,
          screenshots: shots.map(shotWire),
          ...(readable?.evidence ? { evidence: readable.evidence } : {}),
          ...(beforeAfter.length > 0 ? { beforeAfter } : {}),
          checks: selected?.checks ?? null,
          unavailableScreens: readable?.unavailableScreens,
          ...(selected?.outputArtifact ? { outputArtifact: selected.outputArtifact } : {}),
          ...(readable?.proof ? { revision: readable.revision, proof: readable.proof,
            otherOutputs: otherOutputs(run, readable.proof, selected?.outputArtifact) } : {}),
        };
      // Re-proved after the read: a task or run gone from view sends nothing it read.
      resultRunInView(params);
      return answer;
    }),

    taskResultImage: (principal, params) => asDevice(principal, async () => {
      onlyKeys(params, ["task", "run", "artifact", "offset", "length", "thumbnail"]);
      const small = params.thumbnail === true;
      if (params.thumbnail !== undefined && !small) refuse("invalid_params", "Unknown image size.");
      const artifactParam = params["artifact"], offset = params["offset"] ?? 0, length = params["length"] ?? RESULT_IMAGE_PIECE_BYTES;
      if (typeof artifactParam !== "number" || !Number.isSafeInteger(artifactParam) || artifactParam < 1) refuse("invalid_params", "artifact must be a screenshot id");
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) refuse("invalid_params", "offset must be a whole number");
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 1 || length > RESULT_IMAGE_PIECE_BYTES) {
        refuse("invalid_params", `length must be a whole number from 1 to ${RESULT_IMAGE_PIECE_BYTES}`);
      }
      if (stringParam(params, "run") === null) refuse("invalid_params", "run is required");
      const { run } = resultRunInView(params);
      const missing = () => refuse("not_found", "No such screenshot.");
      const lookup = (one: Run | null) => {
        const row = one && store.artifactForRun(one.id, artifactParam);
        if (!one || !row || row.kind !== "screenshot" || row.truncated || row.captureStatus === "failed") return missing();
        if (!resultScreenshotPath(one, row)) {
          const { family } = resultRunInView(params);
          const report = taskResultOf(store, runtime.evidenceRoot, family, one, runtime.clock(), runtime.workAccess()).report;
          if (!report?.ok || !report.shots.some(shot => !shot.problem && shot.artifactUrl === `/r/${one.id}/evidence/${row.id}`)) return missing();
        }
        return row;
      };
      const artifact = lookup(run);
      const read = screenshotBytes(runtime.evidenceRoot, artifact, small ? 0 : offset, small ? undefined : length);
      if (!read.ok) return missing();
      let data = read.content, total = artifact.bytesStored, digest = artifact.sha256;
      let mime = read.mime;
      if (small) {
        const kind = imageMime(data);
        const size = kind && imageDimensions(data, kind === "image/png" ? "png" : "jpeg");
        if (!size || size.width * size.height > 16_000_000 || Math.max(size.width, size.height) > 8192) return missing();
        const made = await thumbnails.run(principal.deviceId, digest, () => sipsThumbnail(read.content, 400))
          .catch(() => refuse("busy", "The preview couldn’t be made."));
        const current = lookup(resultRunInView(params).run);
        const dimensions = imageDimensions(made.bytes, made.mime === "image/png" ? "png" : "jpeg");
        if (!dimensions || Math.max(dimensions.width, dimensions.height) > 400 || current.sha256 !== digest || !screenshotBytes(runtime.evidenceRoot, current, 0, 1).ok ||
            made.bytes.length > RESULT_IMAGE_PIECE_BYTES || imageMime(made.bytes) !== made.mime) return missing();
        total = made.bytes.length;
        digest = createHash("sha256").update(made.bytes).digest("hex");
        mime = made.mime;
        data = made.bytes.subarray(offset, offset + length);
      } else {
        resultRunInView(params);
      }
      if (offset >= total) refuse("invalid_params", "offset is past the end");
      return {
        artifact: artifact.id, mime, digest,
        offset,
        length: data.length,
        total,
        data: data.toString("base64"),
      };
    }),

    // Gate 1: the phone reads approval terms from its step cards (stepCardsOf, the web's own source). This route stays
    // on the allowlist for a later gate and answers that there is nothing to take here.
    taskApprovalRead: (principal, params) => asDevice(principal, () => {
      const family = familyInView(params);
      return { version: ENGINE_API_VERSION, task: family.current.id, key: null, digest: null, nonce: null, terms: [], problem: "Approve on your Mac." };
    }),

    // A release waiting for its person: the same card the web sheet shows (release-approval.ts releaseApprovalCard), and
    // the card digest release.approve is checked against. A task that isn't a release waiting for approval: not_found.
    releaseCard: (principal, params) => asDevice(principal, () => {
      onlyKeys(params, ["task"]);
      const family = familyInView(params);
      if (family.current.repo === null || !store.accountCanAccess(principal.accountName, family.current.repo)) refuse("not_found", "No such task.");
      const built = releaseApprovalCard(store, family.current.id, { evidenceRoot: runtime.evidenceRoot, now: runtime.clock() });
      if (!built.ok) refuse("not_found", "This isn't a release waiting for approval.");
      return { version: ENGINE_API_VERSION, card: releaseCardView(built.card) };
    }),

    agentsLive: (principal, params) => asDevice(principal, async () => {
      onlyKeys(params, ["usage"]);
      if (params["usage"] !== undefined && typeof params["usage"] !== "boolean") refuse("invalid_params", "usage must be a boolean");
      const canSee = (run: { taskRef: number; repo: string | null }) =>
        run.repo !== null && runtime.visible(run.repo) && store.accountCanAccess(principal.accountName, run.repo);
      const tiles = agentsLiveOf(store, runtime.clock(), {
        canSee, account: principal.accountName,
        localRunner: runtime.options.localRunner,
        evidenceRoot: runtime.evidenceRoot,
      });
      const sampled = params["usage"] === true ? await withSessionUsage(store, tiles) : tiles;
      const shown = sampled.filter(tile => {
        const run = store.getRun(tile.runId);
        const repo = run === null ? null : runtime.taskRepoOf(run.taskRef);
        return run !== null && repo !== null && runtime.runVisible(run) && runtime.visible(repo) && store.accountCanAccess(principal.accountName, repo);
      });
      const signals = store.handle.prepare(`SELECT j.value AS run, a.kind, a.at,
        c.created_at AS checkpoint, substr(c.snapshot_json,1,8193) AS snapshot
        FROM json_each(?) j LEFT JOIN run_activity a ON a.run=j.value LEFT JOIN run_checkpoint c
        ON c.id=(SELECT id FROM run_checkpoint WHERE run=j.value ORDER BY id DESC LIMIT 1)`).all(JSON.stringify(shown.map(tile => tile.runId)));
      const activity = new Map(signals.map(row => {
        const checkpoint = String(row["checkpoint"] ?? ""), at = String(row["at"] ?? "");
        const kind = checkpoint > at ? "progress" : String(row["kind"]);
        return [row["run"], { stepStates: checkpointStates(row["snapshot"]), signalAt: (checkpoint > at ? checkpoint : at) || null,
          activity: Object.hasOwn(ACTIVITY_WORDS, kind) ? ACTIVITY_WORDS[kind] : null }];
      }));
      return {
        version: ENGINE_API_VERSION,
        tiles: shown.map(tile => ({
          ...activity.get(tile.runId),
          ...(tile.cpuPercent !== undefined ? { cpuPercent: tile.cpuPercent, rssBytes: tile.rssBytes } : {}),
          runId: tile.runId,
          taskId: tile.taskId,
          ...(tile.rootId ? { rootId: tile.rootId } : {}),
          role: tile.role,
          state: tile.state,
          ...(tile.seen === undefined ? {} : { seen: tile.seen }),
          why: tile.why,
          quietSince: tile.quietSince,
          agent: tile.agent,
          provider: tile.agent,
          model: tile.model,
          project: tile.project,
          title: tile.title,
          startedAt: tile.startedAt,
          endedAt: tile.endedAt,
          local: tile.local,
          pause: tile.pause, canSteer: tile.canSteer, stopRun: tile.stopRun,
          parentRun: tile.parentRun,
          now: tile.now ?? null,
          ...(tile.current?.fileOverlap ? { fileOverlap: tile.current.fileOverlap } : {}),
          ...(tile.current && tile.current.text !== tile.now ? { current: { text: tile.current.text } } : {}),
          ...(tile.activeStepAt ? { activeStepAt: tile.activeStepAt } : {}),
          ...(tile.current?.plan ? { plan: tile.current.plan } : {}),
          ...(tile.subagentCount !== undefined ? { subagentCount: tile.subagentCount } : {}),
          ...(tile.changedFiles !== undefined ? { changedFiles: tile.changedFiles } : {}),
        })),
      };
    }),

    runDiff: (principal, params) => asDevice(principal, () => {
      onlyKeys(params, ["run", "file", "part", "from", "count", "cursor"]);
      const runParam = runIdParam(params, "run");
      const fileRaw = params["file"];
      const intParam = (key: string, min: number, max: number): number | null => {
        const value = params[key];
        if (value === undefined) return null;
        if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) refuse("invalid_params", `${key} must be a whole number from ${min} to ${max}`);
        return value;
      };
      if (fileRaw !== undefined && (typeof fileRaw !== "number" || !Number.isInteger(fileRaw) || fileRaw < 0 || fileRaw > 999_999)) {
        refuse("invalid_params", "file must be a file index");
      }
      const part = intParam("part", 0, 9_999);
      const from = intParam("from", 1, 1_000_000), count = intParam("count", 1, DIFF_CONTEXT_MAX);
      if ((part !== null || from !== null || count !== null) && fileRaw === undefined) refuse("invalid_params", "part, from and count need file");
      if ((from === null) !== (count === null) || (part !== null && from !== null)) refuse("invalid_params", "Ask for a part, or for lines from and count.");
      const run = runInView(runParam);
      const repo = runtime.taskRepoOf(run.taskRef);
      const local = runtime.options.localRunner !== undefined && run.runner === runtime.options.localRunner;
      // Parts and expanded lines may straddle a refresh of the live worktree.
      let snapshot: string | undefined;
      const opts = { local, repo, nowMs: runtime.clock().getTime(), onFile: (patch: string) => {
        snapshot = createHash("sha256").update(patch).digest("hex");
      } };
      if (params.cursor !== undefined) {
        if (part !== null || from !== null) refuse("invalid_params", "Choose a page of changes.");
        const page = diffPage(run, fileRaw as number | undefined, params.cursor, opts);
        runInView(runParam);
        return page;
      }
      if (fileRaw === undefined) {
        const list = runDiffOf(store, runtime.evidenceRoot, run, opts);
        runInView(runParam);
        return { ...checkEngineResponse("resultDiff", list), live: list.live };
      }
      if (from !== null && count !== null) {
        const context = runDiffContextOf(store, runtime.evidenceRoot, run, fileRaw as number, from, count, opts);
        runInView(runParam);
        if (context === null) refuse("not_found", "No such file.");
        const problem = context.problem === null ? null : context.problem.replace(/\s*Press w to see it in the browser\.$/, " Open the full result to see the rest.");
        return { ...boundedContext(checkEngineResponse("resultDiffContext", { ...context, problem })), live: context.live, snapshot };
      }
      const one = runDiffFileOf(store, runtime.evidenceRoot, run, fileRaw as number, opts);
      runInView(runParam);
      if (one === null) refuse("not_found", "No such file.");
      return { ...phoneDiffPart(checkEngineResponse("resultDiffFile", one), part), live: one.live, snapshot };
    }),

    runWindowRead: (principal, params) => asDevice(principal, () => {
      const cursor = stringParam(params, "cursor");
      if (cursor !== null && cursor.length > MAX_CURSOR) refuse("invalid_cursor", "Start again.");
      const file = liveFileParam(params);
      const { run, window } = runWindowOf(runIdParam(params, "run"), file, cursor);
      return checkEngineResponse("liveSessionWindow", {
        version: ENGINE_API_VERSION,
        session: { kind: "run", id: run.id, task: null },
        room: `run:${run.id}`,
        live: run.finishedAt === null && !reviewerOffline(store, run, runtime.clock()),
        file,
        window: liveWindowOf(window),
      });
    }),

    runWatchSubscribe: (principal, params, emit, end) => {
      // Admitted once now; every tick re-proves the device, the account and the run before anything is emitted.
      // `file: "all"`: the main log and the helpers' on one watch (each record names its `file`), so watching a build
      // takes one of the phone's watches, not two; `cursor` is the main log's, `subCursor` the helpers'.
      let runParam: string | null;
      let files: Array<{ file: "main" | "sub"; cursor: string | null }>;
      let tagged = false;
      try {
        runParam = runIdParam(params, "run");
        const cursor = stringParam(params, "cursor");
        if (params["file"] === "all") {
          const subCursor = stringParam(params, "subCursor");
          if (subCursor !== null && subCursor.length > MAX_CURSOR) refuse("invalid_cursor", "Start again.");
          files = [{ file: "main", cursor }, { file: "sub", cursor: subCursor }];
          tagged = true;
        } else {
          if (params["subCursor"] !== undefined) refuse("invalid_params", "subCursor needs file all");
          files = [{ file: liveFileParam(params), cursor }];
        }
        if (!stands(principal)) return { ok: false, code: "standing_revoked", message: "This iPhone is no longer paired." };
        inContext(principal, () => runInView(runParam));
      } catch (error) {
        const code = error instanceof CompanionReadError ? error.code : "invalid_params";
        return { ok: false, code, message: error instanceof Error ? error.message : "Can't watch that run." };
      }
      let closed = false, reading = false, again = false;
      const tick = (): void => {
        if (closed) return;
        if (reading) { again = true; return; }
        reading = true;
        try {
          let finished = false, drained = true;
          for (const one of files) {
            // Lost standing or sight of the run: the watch ends as refused, and nothing it queued is sent.
            if (!stands(principal)) { stop(); end?.("denied"); return; }
            const read = inContext(principal, () => {
              try { return runWindowOf(runParam, one.file, one.cursor); } catch { return null; }
            });
            if (read === null) { stop(); end?.("denied"); return; }
            const window = read.window;
            if (window !== null && window.ok) {
              // Another file, or this one cut: what it holds doesn't follow what was sent. The phone reads again from its start.
              if (window.restarted && one.cursor !== null) { stop(); end?.(); return; }
              one.cursor = window.cursor;
              for (const record of window.records) {
                if (closed) return;
                if (!stands(principal) || !read.stillAllowed()) { stop(); end?.("denied"); return; }
                emit(Buffer.from(JSON.stringify(tagged ? { ...record, file: one.file } : record), "utf8"));
              }
              if (window.more) drained = false;
            }
            finished = read.run.finishedAt !== null || reviewerOffline(store, read.run, runtime.clock());
          }
          // The run is over and everything it wrote has been sent: END, then stop.
          if (finished && drained) { stop(); end?.(); }
        } finally {
          reading = false;
          if (again && !closed) { again = false; queueMicrotask(tick); }
        }
      };
      // A run's log is a file the worker appends to, not a database write: the bus wakes this on every write (a step,
      // a finish), and the poll is what hears the log grow between them.
      const timer = setInterval(tick, deps.watchPollMs ?? 2_000);
      timer.unref?.();
      const unsubscribeBus = deps.subscribeBus?.(() => tick()) ?? (() => {});
      function stop(): void {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        unsubscribeBus();
      }
      queueMicrotask(tick);
      return { ok: true, unsubscribe: stop };
    },

    /** The room stream (server/live.ts deviceStream): `{ rooms: ["workspace", "task:<id>", "agent:<run>", "summary",
     * "chat" | "chat?task=<id>"] }`, admitted as GET /live admits a page's rooms, for this device's account. Records
     * name a room and what happened (`change`, `gone`), or say `reload` / `tick`; never content. */
    workspaceEvents: (principal, params, emit, end) => {
      if (deps.joinLive === undefined) return { ok: false, code: "unsupported", message: "Live updates aren't available on this Mac." };
      const rooms = params["rooms"];
      if (Object.keys(params).some(key => key !== "rooms") || !Array.isArray(rooms) || !rooms.every(one => typeof one === "string" && one.length <= 1_024)) {
        return { ok: false, code: "invalid_params", message: "rooms must be a list of room names" };
      }
      if (!stands(principal)) return { ok: false, code: "standing_revoked", message: "This iPhone is no longer paired." };
      let joined: { close: () => void } | null = null, ended = false;
      const device: LiveDevice = { threads: () => directThreadRoom(runtime, principal, deps.sessionViewOf), name: principal.accountName, stands: () => stands(principal), as: read => inContext(principal, read) };
      const result = deps.joinLive(principal, device, rooms as string[], record => {
        if (!ended) emit(Buffer.from(JSON.stringify(record), "utf8"));
      }, () => {
        if (ended) return;
        ended = true;
        // Every room went (a lost standing says `gone` first): the phone hears END once those went out.
        end?.();
      });
      if (!result.ok) return result;
      joined = result;
      return { ok: true, unsubscribe: () => { ended = true; joined?.close(); } };
    },
  };
}
