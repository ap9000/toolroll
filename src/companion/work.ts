/**
 * Starting work and sending a result back from a paired iPhone (`work.v1`): the phone's New task composer and its
 * diff comments. Each call runs for one paired device's account in this process (never a loopback HTTP request, never
 * as this computer's local owner) and is admitted here, explicitly:
 *
 *  - task.projects {}                      the projects the account may file into (ids keyed by this Mac, as Canvas's)
 *  - task.link.read {project, url}         a GitHub issue or pull request read through this Mac's own gh, quoted
 *  - task.create {project, title, description?, planFirst, link?, idempotencyKey}
 *  - task.revise {task, run, source, comments, note?, idempotencyKey}
 *  - task.replan {task, note, idempotencyKey}  request a new plan with feedback; never approves or starts a build
 *  - task.decline {task, note, idempotencyKey} cancel an unstarted, unapproved task with a reason (500 chars max)
 *
 * Authority (Gate 1 + approver, as the console's own doors):
 *  - Filing is the console's `tasks.add` (route-table.ts: scope `act`, no step-up, no password freshness): an approver's
 *    act. A phone filing always waits for a person's approval: it never takes the fast-start road (Build is a yes the
 *    phone doesn't have), never the mode's automatic approval (applyModeToNewFiling is not called), and never an
 *    `after`, a permission mode or a quality choice. With "Read code before planning" it plans first (planning
 *    `required`); without, the plan is written from the words (planning `skip`), as the console's toggle does.
 *  - Sending back is the console's `run.act.comment` with `intent=revise` (no step-up): it seals the notes into ONE
 *    unapproved revision through result-actions.ts createResultRevision, which plans it afresh for its own approval.
 *    The phone never offers "Send back and build" (that is an approval: approve() through a remembered password or the
 *    session), and never the mode's automatic approval (`allowMode: false`). Approving the revision's plan stays on
 *    the passkey verbs (daemon.ts Gate 2).
 *
 * Every call: the device still stands (before, and inside the write's transaction), the account is an approver whose
 * standing verifies over its projects now, the project or task is in the account's view (a hidden one and a missing one
 * answer alike), and a write takes per-iPhone and per-account limits (chat.send's numbers). A write is idempotent per
 * tap: its key and the request's hash are claimed and settled in the same transaction as the filing, so a replay with
 * the same words returns the same task and the same key with other words is refused.
 */
import { TeamLeads } from "../team-leads.js";
import { phoneCrew } from "../crew/phone.js";
import { crewRequests, type CrewRequest } from "../crew/wire.js";
import { resolvedSetup } from "../contracts/workflow-draft.js";
import { readSetup, workflowRoute } from "../task-setup.js";
import { stepMatches } from "../workflow-steps-live.js";
import { withActor } from "../actor.js";
import { canvasProjectId } from "../canvas-reads.js";
import { closedQuestionWords, hasForbiddenControls, validateNote } from "../decision.js";
import { resultDiffOf, resultRunsOf } from "../engine-reads.js";
import { ActLimits, deviceActors, deviceReceipts, EngineError, idempotencyKeyOf as keyOf, idOf, onlyKeys, refuse, sha256, stringOf, TASK_ID } from "../engine-service.js";
import { SECRET_NOTE_REFUSAL } from "../secret-shapes.js";
import { readVerifiedArtifact, scanForSecrets } from "../evidence.js";
import { fileReadGithubItem, parseGithubRef, readGithubItem, type ImportDeps } from "../github-import.js";
import type { VerifiedApprover } from "../principal.js";
import { projectName } from "../project.js";
import { fileTaskProposal } from "../proposal.js";
import { taskSetupSelection, newTaskWorkflows, saveTaskWorkflows, startTaskWorkflow, taskPreset } from "../new-task-workflows.js";
import { createResultRevision } from "../result-actions.js";
import { planSourceOf } from "../local-owner-acts.js";
import { requirementsFromEditor } from "../task-projection.js";
import { CONSOLE_FORMS, readForm } from "../contracts/console-api.js";
import { plannerSourceProblemOf } from "../planner-source.js";
import { familyInWebReach, familyRootOf, getFinding } from "../findings.js";
import { applyRecovery, changedRequest, placeUnassigned, recoveryOffer } from "../native-recovery.js";
import { proveRunStopped } from "../stop-proof.js";
import { closeFinding, resultPins } from "../task-recovery.js";
import { levelOfProfile } from "../policy.js";
import { approvalOf, proposeGuarded } from "../scope.js";
import { commentSourceKey } from "../result-review.js";
import { dismissHarnessProblem } from "../harness-problems.js";
import { moveRoadmapItem, previewRoadmapPromote, promoteRoadmapItem, updateRoadmapItem, type RoadmapWriteContext } from "../roadmap.js";
import { repoVisibleTo, type RoadmapViewerAccess } from "../roadmap-reads.js";
import type { ServerRuntime } from "../server/runtime.js";
import { steerCapabilityOf } from "../steer-capabilities.js";
import { familyStamp, listPreferences, setListPreference } from "./list-actions.js";
import { approverStandsNow } from "../tidy.js";
import { archiveTaskFamily, markTypedByPerson, restoreTaskFamily, PLAN_AGAIN_ACTIONS, planAgain, verifiedAuthor, type Store, type TaskRef } from "../store.js";
import { requestTaskStop } from "../task-control.js";
import { TASK_TEXT_LIMITS, validateTaskText } from "../task-text.js";
import { canvasIdKey } from "./canvas.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { canRetryBuildReview, retryBuildReview } from "../build-review.js";
import { requestFollowUpChecks } from "../result-follow-ups.js";
import { currentFinding, isTaskChange, taskChangeBinding } from "./task-change.js";
import { authorizePhoneChange, familyNeedsLive, phoneAct, taskNeedsLive, workflowNeedsLive } from "./phone-policy.js";
import { parseRoadmapPromoteFields } from "./roadmap-promote-input.js";
import { DURABLE_RECEIPTS_PER_DEVICE } from "./store.js";

/** A refusal the phone sees as an RPC error code (daemon.ts sends `{code, message}`). */
export const CompanionWorkError = EngineError;
export type CompanionWorkError = EngineError;

export interface CompanionWorkHandlers {
  /** `queued`: false for an app too old to read that its task went to the Lead (daemon.ts QUEUED_TASK_FEATURE). */
  call: (principal: PairedDevicePrincipal, method: string, params: Record<string, unknown>, reads?: { queued: boolean }) => Promise<unknown>;
}

type CompanionWorkRuntime = Pick<ServerRuntime, "store" | "clock" | "evidenceRoot" | "visible" | "managedRepos" | "familyOf" | "runVisible"> & Partial<Pick<ServerRuntime, "admissionList">>;

export interface CompanionWorkDeps {
  runtime: CompanionWorkRuntime;
  sendWorkflow?: ReturnType<typeof import("./chat.js").createCompanionChat>["sendWorkflow"];
  /** Test seam over the GitHub read (a stand-in gh). */
  github?: ImportDeps;
  nowMs?: () => number;
  /** Called after a mutation commits so live UI subscribers refresh immediately. */
  onMutated?: () => void;
}

/** Write limits (task.create and task.revise together): chat.send's — per iPhone 6 a minute and 60 an hour; per account,
 * across its phones, 10 a minute and 120 an hour. Link reads (a gh call each) have their own buckets of the same size. */
export const WORK_LIMITS = { device: { perMinute: 6, perHour: 60 }, account: { perMinute: 10, perHour: 120 } } as const;
/** Pinning and putting away start no agent and can be undone, and people clear a list as fast as they can swipe.
 * Restoring a task can restart its work, so it keeps the write limits. */
export const FILING_LIMITS = { device: { perMinute: 120, perHour: 1_200 }, account: { perMinute: 240, perHour: 2_400 } } as const;
/** Comments one send-back carries at most. */
const REVISE_MAX_COMMENTS = 50;
/** What a viewer is told instead. */
export const WORK_NOT_APPROVER = "Only approvers start or send back work. Ask an approver to change your role.";
/** The criterion a described filing carries when the person wrote none (the plan they approve can change it). */
export const PHONE_ACCEPTANCE = "What the description asks for is done.";
/** The most of an issue's text the phone gets to show (the filing quotes it whole, as the console's import does). */
const LINK_BODY_CHARS = 6_000;

const PROJECT_ID = /^p[0-9a-f]{16}$/;
const SHA = /^[0-9a-f]{40}$/;
const NO_TASK = "No such task.";

/** Words that look like a password or a key are refused before anything is written, as a phone chat message is. */
export function noSecrets(...texts: string[]): void {
  if (texts.some(text => scanForSecrets(text).length > 0)) {
    refuse("secret_in_message", SECRET_NOTE_REFUSAL);
  }
}

/** An optional note, checked (null when absent or blank). */
function noteOf(params: Record<string, unknown>): string | null {
  const raw = stringOf(params, "note", false);
  const checked = raw === null || raw.trim() === "" ? null : validateNote(raw);
  if (checked !== null && !checked.ok) refuse("invalid_note", checked.problem);
  const note = checked !== null && checked.ok ? checked.note : null;
  if (note !== null) noSecrets(note);
  return note;
}

export function createCompanionWork(deps: CompanionWorkDeps): CompanionWorkHandlers {
  const { runtime } = deps;
  const store: Store = runtime.store;
  const nowMs = deps.nowMs ?? (() => runtime.clock().getTime());
  const gate = deviceActors(runtime, { sameWorkspace: true });
  const { admit, canSee } = gate;
  const asAccount = gate.as;
  const writeLimits = new ActLimits(WORK_LIMITS), linkLimits = new ActLimits(WORK_LIMITS), filingLimits = new ActLimits(FILING_LIMITS);
  const take = (limits: ActLimits, principal: PairedDevicePrincipal): void => {
    const taken = limits.take(principal.deviceId, principal.accountName, nowMs());
    if (taken === "minute") refuse("rate_limited", "You're going quickly. Wait a moment, then try again.");
    if (taken === "hour") refuse("rate_limited", "You've done a lot this hour. Try again later, or use Toolroll on your Mac.");
  };
  const receipts = deviceReceipts(store, runtime.clock, admit, {
    conflict: "This was already sent with different details. Check Work on your Mac.",
    unknown: "An earlier try didn't finish cleanly. Check Work, then try again.",
    full: `This iPhone has filed or sent back ${DURABLE_RECEIPTS_PER_DEVICE.toLocaleString("en-US")} times, as many as Toolroll keeps for one phone. Remove it in Settings → Phone on your Mac and pair it again to go on.`,
  }, () => deps.onMutated?.());
  const receiptOf = receipts.replay;
  const claimAndFile = receipts.claim;

  function authorize(principal: PairedDevicePrincipal, method: string, params: Record<string, unknown>, repo: string | null,
    task: string, defer: (signal: () => void) => void, run?: number) {
    const live = isTaskChange(method) ? taskChangeBinding(store, runtime.evidenceRoot, method, task, params, principal.accountName)
      : taskNeedsLive(store, task, repo) || (run !== undefined && store.proofAcceptance(run)?.note != null);
    const use = authorizePhoneChange(store, principal, method, params, repo, runtime.clock(), live);
    if (use) defer(() => use.committed(runtime.clock()));
  }

  /** The account as an approver over the projects the console admits for it now (chat.ts's own check), or not_approver. */
  const approverOf = (principal: PairedDevicePrincipal): VerifiedApprover => gate.approver(principal, WORK_NOT_APPROVER);

  /** The account's projects, each with its id (the same id Canvas uses: keyed by this Mac's host key, never a path). */
  function projectsOf(principal: PairedDevicePrincipal): Array<{ id: string; name: string; repo: string }> {
    const key = canvasIdKey(store);
    const candidates = [...new Set([...store.listProjects().map(one => one.path), ...asAccount(principal, () => runtime.managedRepos())])];
    return candidates.filter(repo => canSee(principal, repo)).slice(0, 200)
      .map(repo => ({ id: canvasProjectId(repo, key), name: projectName(repo).slice(0, 200), repo }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The project a phone named, proved again by path; a hidden one and a missing one answer alike. */
  function projectNamed(principal: PairedDevicePrincipal, id: string | null): string {
    if (id === null || !PROJECT_ID.test(id)) return refuse("invalid_params", "project is required");
    const repo = projectsOf(principal).find(one => one.id === id)?.repo;
    if (repo === undefined || !canSee(principal, repo)) return refuse("not_found", "No such project.");
    return repo;
  }

  /** The approver again inside a write: the same person, or the phone no longer stands for them. */
  const sameApprover = (principal: PairedDevicePrincipal, who: VerifiedApprover): void => {
    if (approverOf(principal).name !== who.name) refuse("standing_revoked", "This iPhone is no longer paired.");
  };

  const planningOf = (taskId: string): boolean => store.lookupRef(taskId)?.plan === "requested";

  // ---- task.projects -----------------------------------------------------------------------------------------------

  function projects(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    onlyKeys(params, []);
    admit(principal);
    const account = store.accountOf(principal.accountName);
    if (account?.role !== "approver") return { canCreate: false, problem: WORK_NOT_APPROVER, projects: [] };
    approverOf(principal);
    const list = projectsOf(principal).map(({ id, name }) => ({ id, name }));
    return { canCreate: list.length > 0, problem: list.length > 0 ? null : "Add a project in Toolroll on your Mac first.", projects: list };
  }

  // ---- task.link.read ----------------------------------------------------------------------------------------------

  async function linkRead(principal: PairedDevicePrincipal, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    onlyKeys(params, ["project", "url"]);
    const url = stringOf(params, "url", true)!.trim();
    if (url.length > 400) refuse("invalid_params", "That isn't a link to a GitHub issue or pull request.");
    admit(principal);
    approverOf(principal);
    const repo = projectNamed(principal, stringOf(params, "project", true));
    const ref = parseGithubRef(url);
    if ("ok" in ref) refuse("bad_link", ref.message);
    take(linkLimits, principal);
    const read = await readGithubItem(store, { url, repo }, deps.github);
    if (!read.ok) return refuse("bad_link", read.message);
    // Outside words that look like a password or key are refused as typed ones are: never shown, never filed.
    noSecrets(read.item.title, read.item.body);
    // Read through this Mac's gh as the account: proved again after the await.
    admit(principal);
    if (!canSee(principal, repo)) refuse("not_found", "No such project.");
    const item = read.item;
    return {
      url: item.url, kind: item.kind, number: item.number, title: item.title.slice(0, TASK_TEXT_LIMITS.title * 2),
      body: item.body.length > LINK_BODY_CHARS ? item.body.slice(0, LINK_BODY_CHARS) : item.body, bodyTruncated: item.body.length > LINK_BODY_CHARS,
      author: item.author, head: item.head,
    };
  }

  // ---- task.create -------------------------------------------------------------------------------------------------

  async function create(principal: PairedDevicePrincipal, params: Record<string, unknown>, readsQueued = true): Promise<Record<string, unknown>> {
    // 1. Parameters and words, before anything is read or written.
    onlyKeys(params, ["project", "title", "description", "planFirst", "preset", "link", "idempotencyKey", "planning", "communication"]);
    const key = keyOf(params);
    const projectId = stringOf(params, "project", true);
    const planFirst = params["planFirst"];
    if (typeof planFirst !== "boolean") refuse("invalid_params", "planFirst must be true or false");
    const presetRaw = stringOf(params, "preset", false);
    const preset = presetRaw !== null && presetRaw.trim() !== "" ? taskPreset(presetRaw.trim()) : null;
    if (presetRaw !== null && presetRaw.trim() !== "" && preset === null) refuse("invalid_params", "Unknown workflow preset.");
    const linkRaw = params["link"];
    let link: { url: string; head: string | null } | null = null;
    if (linkRaw !== undefined && linkRaw !== null) {
      if (typeof linkRaw !== "object" || Array.isArray(linkRaw)) refuse("invalid_params", "link must be an object");
      const given = linkRaw as Record<string, unknown>;
      onlyKeys(given, ["url", "head"]);
      const url = stringOf(given, "url", true)!.trim();
      const head = stringOf(given, "head", false);
      if (url.length > 400) refuse("invalid_params", "That isn't a link to a GitHub issue or pull request.");
      if (head !== null && !SHA.test(head)) refuse("invalid_params", "head must be a commit id");
      link = { url, head };
    }
    const title = (stringOf(params, "title", link === null) ?? "").trim();
    const description = (stringOf(params, "description", false) ?? "").trim();
    if (link === null) {
      if (title === "") refuse("empty_title", "Say what should change first.");
      if (title.length > TASK_TEXT_LIMITS.title) refuse("too_long", `Keep the title to ${TASK_TEXT_LIMITS.title} characters; put the rest in the description.`);
      const bad = validateTaskText({ title, ...(description === "" ? {} : { goal: description }) });
      if (bad !== null) refuse("invalid_text", bad.message);
      noSecrets(title, description);
    } else if (title !== "" || description !== "") {
      refuse("invalid_params", "A task from a link takes its words from the link.");
    } else if (planFirst) {
      // As the console's import: the link's text is the plan to approve; there is no code-reading choice for it.
      refuse("invalid_params", "A task from a link is planned from its text.");
    }
    const message = [title, description].filter(Boolean).join("\n\n");
    admit(principal);
    const person = approverOf(principal);
    const repo = projectNamed(principal, projectId);
    const asked = params["planning"] === undefined && params["communication"] === undefined ? undefined :
      { planning: params["planning"] ?? "auto", communication: params["communication"] ?? "auto" };
    const hash = sha256(JSON.stringify({ v: 1, method: "task.create", repo, title, description, planFirst, preset: preset?.start ?? null, link, setup: asked }));
    // 3. The receipt: the same key and request is the same task.
    const replay = receiptOf(principal, key, "task.create", hash);
    if (replay !== null) return replay;
    let selected;
    try { selected = taskSetupSelection(store, person, repo, preset); }
    catch { return refuse("not_filed", "This workflow changed. Choose it again."); }
    // A link or "plan first" says how to file this one: the project's default doesn't reach it, and only a workflow the
    // person asked for by name is refused below.
    const plain = link === null && !planFirst;
    const { setup, problem } = readSetup(store, params["planning"], params["communication"], plain || preset ? selected : undefined);
    if (problem) refuse("invalid_params", problem);
    const { workflow, otherwise } = workflowRoute(store, { planning: params["planning"], communication: params["communication"], setup, preset: preset !== null, text: plain ? message : "" });
    if ((preset !== null || workflow) && (link !== null || planFirst)) refuse("invalid_params", "A workflow has its own steps. Start it from a title, without a link or a plan.");
    // 4. Limits on new filings only.
    take(writeLimits, principal);
    const actor = principal.accountName;

    if (link !== null) {
      // Read (and quoted) through this Mac's own gh, then filed on what was read, in one transaction with the receipt.
      const read = await readGithubItem(store, { url: link.url, repo }, deps.github);
      if (!read.ok) return refuse("bad_link", read.message);
      // Read again for the filing: what it would file is checked, not only what was shown.
      noSecrets(read.item.title, read.item.body);
      if (read.item.kind === "pull" && (link.head === null || link.head !== read.item.head)) {
        refuse("head_moved", "That pull request moved since you read it. Read it again.");
      }
      return claimAndFile(principal, key, "task.create", hash, () => {
        approverOf(principal);
        if (!canSee(principal, repo)) refuse("not_found", "No such project.");
        const filed = fileReadGithubItem(store, read, { repo, actor }, runtime.clock());
        if (!filed.ok) return refuse("not_filed", filed.message);
        store.recordAction({ at: runtime.clock().toISOString(), actor, repo, taskId: filed.taskId, runId: null, action: "task filed from iPhone", outcome: "filed", source: "work", detail: `device ${principal.deviceId}` });
        return { task: filed.taskId, title: filed.item.title, planning: planningOf(filed.taskId), ...(setup && { setup }) };
      });
    }

    const file = (workflow: boolean, setup: ReturnType<typeof readSetup>["setup"]) => claimAndFile(principal, key, "task.create", hash, defer => {
      const who = approverOf(principal);
      if (!canSee(principal, repo)) refuse("not_found", "No such project.");
      const now = runtime.clock();
      if (workflow) {
        if (preset) taskSetupSelection(store, who, repo, preset);
        if (!deps.sendWorkflow) return refuse("not_filed", "The Lead is unavailable.");
        const queued = deps.sendWorkflow(principal, { thread: { kind: "project", project: projectId }, text: message,
          idempotencyKey: key }, defer, setup);
        return { title, setup, queued: true, message: queued["message"], project: projectId };
      }
      if (preset !== null) {
        // Its own steps file the work, so no task is filed beside it.
        const started = startTaskWorkflow(store, who, repo, preset, title, description, now, { words: "own" }, terms => {
          const use = authorizePhoneChange(store, principal, "task.create", params, repo, now, workflowNeedsLive(store, repo, terms));
          if (use) defer(() => use.committed(runtime.clock()));
        }, setup);
        if (!started.ok) return refuse("not_filed", started.message);
        store.recordAction({ at: now.toISOString(), actor, repo, taskId: null, runId: null, action: "workflow started from iPhone", outcome: "started", source: "work",
          detail: `device ${principal.deviceId} · preset ${preset.id} flow #${started.flowId} card #${started.cardId}` });
        const kept = store.getFlowCard(started.cardId)?.outputs["__setup"];
        return { title, ...(setup && { setup: kept ? resolvedSetup.parse(JSON.parse(kept)) : setup }), planning: false, preset: preset.id, flow: started.flowId, card: started.cardId, flowHref: started.href };
      }
      // Without reading code first, the words are the terms to approve (the title, when there is no description), so
      // the filing lands at its approval as the console's Build offer does; with it, the planner writes them.
      const goal = description !== "" ? description : planFirst ? "" : title;
      const filed = fileTaskProposal(store, {
        title, repo,
        ...(goal === "" ? {} : { goal, acceptance: [{ id: "c1", statement: PHONE_ACCEPTANCE, how: null, evidence: ["manual-review"] }] }),
        planning: planFirst ? "required" : "skip",
        filedVia: "phone", filedBy: { name: actor, kind: "person" as const }, admittedRepos: [repo],
      }, now);
      if (!filed.ok) return refuse(filed.reason === "backlog-full" ? "backlog_full" : "not_filed", filed.message);
      store.recordAction({
        at: now.toISOString(), actor, repo, taskId: filed.id, runId: null,
        action: "task filed from iPhone", outcome: "filed", source: "work",
        detail: `device ${principal.deviceId}`,
      });
      return {
        task: filed.id, title, ...(setup && { setup }), planning: planningOf(filed.id),
      };
    });
    if (!otherwise) return file(workflow, setup);
    if (!readsQueued) return file(false, otherwise.setup);
    // Refused, the first try left nothing behind; the second makes every check of its own again.
    try { return file(true, setup); }
    catch (error) { if (error instanceof EngineError) return file(false, otherwise.setup); throw error; }
  }

  /** `typed`: the words of a note that came from the app's own text field, typed or dictated, without anything the app
   * filled in. Recorded with the note as this account's (store.ts markTypedByPerson), so a reader may say "you". An app
   * that can't tell leaves it out, and an older one never sends it: the note is then only sent with their sign-in. It
   * changes no approval and no rule. A Mac that knows it lists `task.conversation.v1`. */
  function typedOf(given: Record<string, unknown>): { typed?: string } {
    const typed = stringOf(given, "typed", false);
    return typed === null || typed.trim() === "" ? {} : { typed };
  }

  // ---- task.revise -------------------------------------------------------------------------------------------------

  type PhoneComment = { path: string | null; line: number | null; side: "new" | "old" | null; note: string; typed?: string };

  function commentsOf(params: Record<string, unknown>): PhoneComment[] {
    const raw = params["comments"];
    if (!Array.isArray(raw)) return refuse("invalid_params", "comments must be a list");
    if (raw.length > REVISE_MAX_COMMENTS) refuse("too_many", `Send at most ${REVISE_MAX_COMMENTS} comments at once.`);
    return raw.map((one): PhoneComment => {
      if (one === null || typeof one !== "object" || Array.isArray(one)) return refuse("invalid_params", "each comment must be an object");
      const given = one as Record<string, unknown>;
      onlyKeys(given, ["path", "line", "side", "note", "typed"]);
      const path = stringOf(given, "path", true)!.trim();
      if (path === "" || path.length > 300 || hasForbiddenControls(path)) refuse("invalid_params", "Each comment names a changed file.");
      const line = given["line"];
      if (typeof line !== "number" || !Number.isInteger(line) || line < 1 || line > 1_000_000) refuse("invalid_params", "Each comment names a line from 1 to 1,000,000.");
      const side = given["side"];
      if (side !== "new" && side !== "old") refuse("invalid_params", "side must be new or old");
      const note = validateNote(stringOf(given, "note", true)!);
      if (!note.ok) return refuse("invalid_note", note.problem);
      return { path, line: line as number, side: side as "new" | "old", note: note.note, ...typedOf(given) };
    });
  }

  function revise(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    // 1. Parameters and words.
    onlyKeys(params, ["task", "run", "source", "comments", "note", "typed", "idempotencyKey", "decision"]);
    const key = keyOf(params);
    const task = stringOf(params, "task", true)!;
    if (!TASK_ID.test(task)) refuse("invalid_params", "task is required");
    const run = idOf(params, "run", "run must be a run id");
    const source = stringOf(params, "source", true)!;
    if (!/^[A-Za-z0-9:._-]{1,200}$/.test(source)) refuse("invalid_params", "source must be the terms the diff was read against");
    const comments = commentsOf(params);
    const overallRaw = stringOf(params, "note", false), typed = typedOf(params);
    const overall = overallRaw === null || overallRaw.trim() === "" ? null : validateNote(overallRaw);
    if (overall !== null && !overall.ok) refuse("invalid_note", overall.problem);
    if (comments.length === 0 && overall === null) refuse("empty_message", "Add a comment or a note first.");
    noSecrets(...comments.map(one => one.note), overall !== null && overall.ok ? overall.note : "");
    // 2. Who, the task and its result, in view.
    admit(principal);
    const who = approverOf(principal);
    const family = asAccount(principal, () => runtime.familyOf(task));
    if (family === null || family.problem !== null || !canSee(principal, family.current.repo) || !canSee(principal, family.root.repo)) refuse("not_found", NO_TASK);
    const results = resultRunsOf(store, family!).filter(one => runtime.runVisible(one));
    const result = results.find(one => one.id === run);
    if (result === undefined) return refuse("not_found", "No such result.");
    const decision = params.decision;
    const hash = sha256(JSON.stringify({ v: 1, method: "task.revise", decision, root: family!.root.id, run, source, comments, note: overall !== null && overall.ok ? overall.note : null, ...typed }));
    // 3. The receipt.
    const replay = receiptOf(principal, key, "task.revise", hash);
    if (replay !== null) return replay;
    // Only the current result: a newer build or a revision already filed means this diff is no longer the one to answer
    // (read here to refuse early, and again inside the write).
    const currentProblem = (): void => {
      const now = asAccount(principal, () => runtime.familyOf(task));
      if (now === null || now.problem !== null || !canSee(principal, now.current.repo) || !canSee(principal, now.root.repo)) refuse("not_found", NO_TASK);
      if (decision !== undefined) {
        if (!decision || typeof decision !== "object" || Array.isArray(decision)) return refuse("invalid_params", "Name the finding.");
        const pins = decision as Record<string, unknown>;
        onlyKeys(pins, ["finding", "round", "head", "digest"]);
        currentFinding(store, now!.current.id, { ...pins, run }, who.name);
        if (!familyInWebReach(store, who, task, repo => canSee(principal, repo))) refuse("not_found", NO_TASK);
      }
      const latest = resultRunsOf(store, now!).filter(one => runtime.runVisible(one))[0];
      const runTask = store.externalIdFor(result.taskRef);
      if (runTask === null || now!.current.id !== runTask || latest?.id !== run) {
        refuse("stale_result", "A newer version of this task is current. Open it before sending changes back.");
      }
    };
    currentProblem();
    // The files each comment names are files this result changed.
    const changed = new Set(resultDiffOf(store, runtime.evidenceRoot, family!.root.id, result).files.flatMap(one => [one.path, ...(one.oldPath === null ? [] : [one.oldPath])]));
    if (comments.some(one => one.path !== null && !changed.has(one.path))) refuse("invalid_params", "A comment names a file this result didn't change.");
    // 4. Limits on new sends only.
    take(writeLimits, principal);

    return claimAndFile(principal, key, "task.revise", hash, defer => {
      const now = runtime.clock();
      sameApprover(principal, who);
      currentProblem();
      authorize(principal, "task.revise", params, family!.current.repo, family!.current.id, defer, run);
      const terminal = store.artifactsFor(run).find(one => one.kind === "terminal-diff");
      if (terminal === undefined || !readVerifiedArtifact(runtime.evidenceRoot, terminal).ok) refuse("unverified", "The saved changes could not be verified. Open the result on your Mac.");
      // Each note under its own request key, made from this tap's key: a retry finds the same notes.
      const notes: Array<{ path: string | null; line: number | null; note: string; typed?: string }> = [
        ...comments.map(one => ({ path: one.path, line: one.side === "new" ? one.line : null, note: one.side === "old" ? `On the removed line ${one.line}: ${one.note}` : one.note, ...typedOf(one) })),
        ...(overall !== null && overall.ok ? [{ path: null, line: null, note: overall.note, ...typed }] : []),
      ];
      const ids: number[] = [];
      notes.forEach((one, index) => {
        const sourceKey = commentSourceKey(who.name, sha256(`phone-revise\0${principal.deviceId}\0${key}\0${index}`).slice(0, 32))!;
        const inserted = store.addDiffComment({ artifactId: terminal!.id, runId: run, path: one.path, line: one.line, note: one.note, author: who.name, words: "own", sourceKey, image: null }, now);
        if (inserted !== null) markTypedByPerson(store, { comment: inserted }, who.name, one.typed, now);
        const id = inserted ?? store.diffCommentBySourceKey(sourceKey)?.id ?? null;
        if (id === null) refuse("idempotency_key_conflict", "This was already sent with different details. Check the task on your Mac.");
        ids.push(id!);
      });
      const revised = createResultRevision(store, runtime.evidenceRoot, {
        run, batch: [...new Set(ids)].sort((a, b) => a - b).join(","), source, actor: who.name,
        repos: who.repos, includeUnplaced: false,
        // Never the mode's automatic approval, never an approval in the same act: the revision waits for its plan's yes.
        allowMode: false,
        // A person, on their own paired iPhone, in their own words.
        origin: "person",
      }, now);
      if (!revised.ok) return refuse(revised.status === 404 ? "not_found" : revised.status === 400 ? "invalid_params" : "stale_result", revised.message);
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: family!.current.repo, taskId: revised.id, runId: run, action: "sent back from iPhone", outcome: `${notes.length} note${notes.length === 1 ? "" : "s"}`, source: "work", detail: `device ${principal.deviceId}` });
      return { task: revised.id, planning: planningOf(revised.id), notes: notes.length };
    });
  }

  // ---- decision.answer (work.v2) -----------------------------------------------------------------------------------

  function answerDecision(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    onlyKeys(params, ["decision", "choice", "note", "confirm", "idempotencyKey"]);
    const key = keyOf(params);
    const decisionId = idOf(params, "decision", "decision must be a decision id");
    const choice = stringOf(params, "choice", true)!.trim();
    if (choice === "" || choice.length > 120) refuse("invalid_params", "choice is required");
    const confirm = params["confirm"];
    if (confirm !== undefined && typeof confirm !== "boolean") refuse("invalid_params", "confirm must be true or false");
    const cleanNote = noteOf(params);

    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
    /** The question, its task in view and the option chosen, as they stand now (read before, and again in the write). */
    const asked = () => {
      const live = store.getDecision(decisionId) ?? refuse("not_found", "No such question.");
      const run = store.getRun(live.run);
      const ref = run === null ? null : store.refById(run.taskRef);
      if (ref === null || ref.repo === null || !canSee(principal, ref.repo)) refuse("not_found", "No such question.");
      return { live, ref: ref! };
    };
    const { live: existing } = asked();
    const hash = sha256(JSON.stringify({ v: 1, method: "decision.answer", decision: decisionId, choice, note: cleanNote, confirm: confirm === true }));
    const replay = receiptOf(principal, key, "decision.answer", hash);
    if (replay !== null) return replay;
    const optionOf = (decision: typeof existing) => {
      const chosen = decision.options.find(one => one.id === choice) ?? refuse("bad_option", "Choose one of the offered options.");
      if (!chosen.reversible && confirm !== true) refuse("needs_confirm", `“${chosen.label}” can't be undone. Confirm it explicitly before answering.`);
      return chosen;
    };
    optionOf(existing);

    take(writeLimits, principal);
    return claimAndFile(principal, key, "decision.answer", hash, defer => {
      sameApprover(principal, who);
      const { live, ref } = asked();
      const option = optionOf(live);
      const now = runtime.clock();
      authorize(principal, "decision.answer", params, ref.repo, ref.externalId, defer, live.run);
      const done = store.answerDecisionLocked({ id: decisionId, choice, by: who.name, via: "phone", ...(cleanNote === null ? {} : { note: cleanNote }) }, now);
      if (!done.ok) {
        if (done.reason === "closed") {
          const closed = store.getDecision(decisionId)?.supersededReason ?? null;
          refuse("closed", closed !== null ? closedQuestionWords(closed) : "This question was closed.");
        }
        if (done.reason === "already-answered") refuse("already_answered", "Already answered — somebody got there first.");
        if (done.reason === "bad-option") refuse("bad_option", "Choose one of the offered options.");
        if (done.reason === "bad-note") refuse("invalid_note", "That note couldn't be saved.");
        if (done.reason === "unknown-decision") refuse("not_found", "No such question.");
        refuse("bad_option", done.reason);
      }
      return { decision: decisionId, choice, label: option.label, task: ref.externalId };
    });
  }

  // ---- task controls (work.v2): unhold, requeue, plan, replan, decline, steer, stop ---------------------------------

  /** Decision-card acts stop at the first build or approval. Checked inside taskControl's write transaction. */
  function unstartedTask(task: string, ref: TaskRef, now: Date): void {
    const state = store.getTask(task)?.state;
    if (state === "running" || store.hasLiveClaim(ref.id, now)) refuse("refused", "This task is running. Only an unstarted task can be replanned or declined.");
    if (state === "done" || state === "cancelled") refuse("refused", "This task has already ended.");
    if (state !== "queued" || store.runsFor(ref.id).some(run => run.role === "builder")) refuse("refused", "This task has already started. Only an unstarted task can be replanned or declined.");
    const scope = store.getScope(task);
    if (scope !== null && approvalOf(scope).approved) refuse("refused", "This task is already approved. Only an unapproved task can be replanned or declined.");
  }

  function decisionNote(params: Record<string, unknown>): string {
    const checked = validateNote(stringOf(params, "note", true)!);
    const note = checked.ok ? checked.note : refuse("invalid_note", checked.problem);
    noSecrets(note);
    return note;
  }

  /**
   * One task control from the phone: its parameters first (`parse`, whose fields the request's identity hashes, in
   * order); then the device, the approver, no demo, the task in view; the receipt; the write limits; then, in one
   * transaction with the receipt, the same approver and the task in view again, and the act.
   */
  type TaskAct = (done: { who: VerifiedApprover; task: string; ref: TaskRef & { repo: string }; now: Date; key: string; defer: (signal: () => void) => void }) => Record<string, unknown>;

  function taskControl(principal: PairedDevicePrincipal, params: Record<string, unknown>, method: string, keys: readonly string[],
    parse: () => Record<string, unknown>, act: TaskAct): Record<string, unknown> {
    return prepareTaskControl(principal, params, method, keys, parse).commit(act);
  }

  function prepareTaskControl(principal: PairedDevicePrincipal, params: Record<string, unknown>, method: string, keys: readonly string[],
    parse: () => Record<string, unknown>) {
    const step = params["step"];
    onlyKeys(params, ["task", ...keys, ...(method === "task.stop" || method === "task.requeue" ? ["step"] : []), "idempotencyKey", ...(isTaskChange(method) ? ["challenge", "assertion", "useFreshSession"] : [])]);
    const key = keyOf(params);
    const task = stringOf(params, "task", true)!;
    if (!TASK_ID.test(task)) refuse("invalid_params", "task is required");
    const fields = parse();
    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
    const inView = (): TaskRef & { repo: string } => {
      const ref = store.lookupRef(task);
      return ref === null || ref.repo === null || !canSee(principal, ref.repo) ? refuse("not_found", NO_TASK) : ref as TaskRef & { repo: string };
    };
    const ref = inView();
    const hash = sha256(JSON.stringify({ v: 1, method, task, ...fields, step }));
    const replay = receiptOf(principal, key, method, hash);
    if (replay === null) take(method === "task.archive" || method === "task.delete" ? filingLimits : writeLimits, principal);
    const commit = (act: TaskAct) => replay ?? claimAndFile(principal, key, method, hash, defer => {
      sameApprover(principal, who);
      const ref = inView();
      if (step !== undefined && (method === "task.stop" || method === "task.requeue") &&
        !stepMatches(store, runtime.clock(), who.name, step, method, { task, run: Number(params["run"]), digest: String(params["digest"]) }))
        refuse("stale_task", "The step changed. Refresh the workflow.");
      // Family changes authorize once the archive guard has the full set of affected projects.
      // Stopping never waits for a passkey, on protected work too.
      if (method !== "task.stop" && method !== "task.archive" && method !== "task.restore" && method !== "task.delete")
        authorize(principal, method, params, ref.repo, task, defer);
      return act({ who, task, ref, now: runtime.clock(), key, defer });
    }, method === "task.result.retry" && fields["kind"] === "review" ? () => {
      const run = Number(fields["run"]);
      if (store.getRun(run)?.taskRef !== ref.id) return;
      const retry = canRetryBuildReview(store, run);
      if (retry) store.askAboutReview(run, retry.passKind);
    } : undefined);
    return { task, ref, who, replay, commit };
  }

  function changeFamily(principal: PairedDevicePrincipal, params: Record<string, unknown>, method: "task.archive" | "task.delete" | "task.restore") {
    const stamp = stringOf(params, "stamp", true)!;
    return taskControl(principal, params, method, ["stamp"], () => ({ stamp }), ({ who, task, ref, now, defer }) => {
      if (familyStamp(store, task, repo => canSee(principal, repo)) !== stamp)
        refuse("stale_task", "The task changed. Refresh Work and try again.");
      const guard = (refs: readonly number[], linked: readonly (string | null)[] = []) => {
        const repos = new Set([...refs.map(id => store.refById(id)?.repo ?? null), ...linked]);
        for (const repo of repos) {
          if (!canSee(principal, repo) || approverStandsNow(store, who.name, repo)) refuse("not_found", NO_TASK);
        }
        const live = method === "task.archive" ? taskChangeBinding(store, runtime.evidenceRoot, method, task, params, principal.accountName)
          : familyNeedsLive(store, task, who.name, linked);
        const use = authorizePhoneChange(store, principal, method, params, ref.repo, now, live);
        if (use) defer(() => use.committed(runtime.clock()));
        return null;
      };
      const changed = method === "task.restore"
        ? restoreTaskFamily(store, task, who.name, now, guard)
        : archiveTaskFamily(store, task, { by: who.name, byKind: "person", rule: null,
            reason: method === "task.delete" ? "Deleted from iPhone" : "Archived from iPhone" }, now, { guard });
      if (!changed.ok) refuse("refused", changed.message);
      return { ok: true };
    });
  }

  const controls: Record<string, (principal: PairedDevicePrincipal, params: Record<string, unknown>, guard?: () => void) => Record<string, unknown>> = {
    "task.archive": (p, params) => changeFamily(p, params, "task.archive"),
    "task.restore": (p, params) => changeFamily(p, params, "task.restore"),
    "task.delete": (p, params) => changeFamily(p, params, "task.delete"),
    "task.unhold": (principal, params) => {
      // The exact hold the person saw (Codex Wave 2 #2): never "whatever holds it now".
      let hold = 0;
      return taskControl(principal, params, "task.unhold", ["hold"], () => ({ hold: hold = idOf(params, "hold", "hold must be the hold id you saw") }), ({ who: approver, task, ref, now }) => {
        const state = store.getTask(task)?.state;
        if (state === "cancelled") refuse("refused", "This task was cancelled, so there is nothing to resume.");
        const released = store.unhold(ref.id, {}, now, hold);
        if (!released) refuse("stale_hold", "This task's hold changed since you read it. Refresh before resuming.");
        store.recordAction({ at: now.toISOString(), actor: approver.name, repo: ref.repo, taskId: task, runId: null, action: "unheld from iPhone", outcome: released ? "released" : "no-hold", source: "work", detail: `device ${principal.deviceId}` });
        return { task, released };
      });
    },
    "task.requeue": (principal, params) => {
      let pins = { run: 0, digest: "" }, note: string | null = null;
      return taskControl(principal, params, "task.requeue", ["run", "digest", "note"], () => {
        const run = params["run"], digest = stringOf(params, "digest", false);
        // The exact build and plan the Retry was pressed on (Codex Wave 2 #4): never "whatever failed last".
        if (typeof run !== "number" || !Number.isSafeInteger(run) || run < 1 || digest === null || !/^[a-f0-9]{32}$/.test(digest)) {
          refuse("invalid_params", "run and digest (the build and plan you saw) are required");
        }
        pins = { run: run as number, digest: digest! };
        note = noteOf(params);
        return { pins, note };
      }, ({ who, task, ref, now }) => {
        // A phone's retry is never a person's new act: it doesn't renew a fast start's window (only the person's own
        // tap on their Mac or a linked chat does).
        const requeued = store.requeueTask(task, who.name, now, undefined, { ...pins, workflowReport: params["step"] !== undefined && ref.deliverable === "report" }, { renewsFastStart: false });
        if (!requeued.ok) refuse(requeued.reason === "stale" ? "stale_task" : "refused", requeued.reason === "stale" ? "This task changed since you read it. Refresh and try again." : `Couldn't retry this task (${requeued.reason}).`);
        const noteFiled = note !== null && store.fileSteerNote(task, verifiedAuthor(who.name), note, now).ok;
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: task, runId: pins.run, action: "retried from iPhone", outcome: "requeued", source: "work", detail: `device ${principal.deviceId}` });
        return { task, requeued: true, noteFiled };
      });
    },
    "task.result.retry": (principal, params) => {
      const run = idOf(params, "run", "Name the build."), kind = stringOf(params, "kind", true);
      const { head, digest, attempt, pass } = params;
      if (!["review", "quick", "full"].includes(kind!) || typeof head !== "string" || typeof digest !== "string")
        return refuse("invalid_params", "Name the review or check on this result.");
      return taskControl(principal, params, "task.result.retry", ["run", "kind", "head", "digest", "attempt", "pass"],
        () => ({ run, kind, head, digest, attempt, pass }), ({ who, task, ref, now }) => {
          const family = asAccount(principal, () => runtime.familyOf(task));
          const pins = resultPins(store, task, ref.id);
          const current = store.getRun(run);
          if (!family || family.problem || family.current.id !== task || family.current.state !== "done" ||
              !pins || pins.run !== run || pins.head !== head || pins.digest !== digest ||
              !current || !asAccount(principal, () => runtime.runVisible(current)) ||
              !familyInWebReach(store, who, task, repo => canSee(principal, repo))) return refuse("stale_task", "Refresh the result.");
          const retry = kind === "review" ? canRetryBuildReview(store, run) : null;
          if (kind === "review" && (!retry || retry.attempts !== attempt || retry.passKind !== pass))
            return refuse("stale_task", "This review changed. Refresh the result.");
          const result = kind === "review" ? retryBuildReview(store, { runId: run, taskId: task, by: verifiedAuthor(who.name), now })
            : requestFollowUpChecks(store, { runId: run, level: kind === "quick" ? "quick" : "full", actor: who.name }, now);
          if (!result.ok) return refuse("refused", result.message);
          return { ok: true };
        });
    },
    "finding.close": (principal, params) => {
      const finding = idOf(params, "finding", "Name the finding.");
      const expectedRound = idOf(params, "round", "Name the round.");
      const runId = params["run"] === undefined ? null : idOf(params, "run", "Name the build.");
      const head = stringOf(params, "head", false), scopeDigest = stringOf(params, "digest", false);
      const note = decisionNote(params);
      return taskControl(principal, params, "finding.close", ["finding", "round", "run", "head", "digest", "note"],
        () => ({ finding, expectedRound, runId, head, scopeDigest, note }), ({ who, task, ref, now }) => {
          const one = getFinding(store, finding);
          if (!one || one.state !== "with-person" || one.repo !== ref.repo || one.familyRoot !== familyRootOf(store, task)
            || !familyInWebReach(store, who, task, repo => canSee(principal, repo))) refuse("not_found", NO_TASK);
          const result = closeFinding(store, { id: finding, expectedRound, runId, head, scopeDigest, note, by: who.name }, now);
          if (!result.ok) refuse("refused", result.message);
          return { ok: true };
        });
    },
    "task.scope": (principal, params) => {
      const source = stringOf(params, "source", true)!, goal = stringOf(params, "goal", true)!;
      const paths = stringOf(params, "paths", false) ?? "", exclusions = stringOf(params, "exclusions", false) ?? "";
      const requirements = params["requirements"];
      if (!Array.isArray(requirements) || !requirements.every(line => typeof line === "string"))
        refuse("invalid_params", "Review the requirements.");
      noSecrets(goal, paths, exclusions);
      return taskControl(principal, params, "task.scope", ["source", "goal", "paths", "exclusions", "requirements"],
        () => ({ source, goal, paths, exclusions, requirements }), ({ who, task, ref, now }) => {
          unstartedTask(task, ref, now);
          const before = store.getScope(task);
          if (!before || before.digest !== source || ref.plan !== "requested" || !plannerSourceProblemOf(store, task))
            refuse("stale_task", "The request changed. Review it again.");
          if (requirements.length !== before.acceptance.length) refuse("stale_task", "Review the requirements again.");
          const editor = new URLSearchParams();
          for (const line of requirements) {
            noSecrets(line);
            editor.append("requirement", line);
          }
          const acceptance = requirementsFromEditor(readForm(editor, CONSOLE_FORMS.taskScope), before.acceptance);
          const saved = proposeGuarded(store, { taskId: task, taskRef: ref.id, author: who.name, sawDigest: source, now,
            goal, outOfScope: exclusions, touches: paths.split(/[\n,]/), acceptance,
            ...(before.candidate ? { candidate: before.candidate } : {}),
            ...(before.computerUse ? { computerUse: before.computerUse } : {}),
            permissionMode: ref.permissionMode ?? store.permissionDefault().mode, qualityMode: before.qualityMode ?? store.qualityDefault().mode,
            ...(before.budgetMicrousd == null ? {} : { budgetMicrousd: before.budgetMicrousd }) });
          if (!saved.ok) refuse("refused", saved.message ?? "Check the request and try again.");
          if (before.profile && saved.scope.profile && levelOfProfile(before.profile) !== levelOfProfile(saved.scope.profile))
            refuse("refused", "This would change the agent’s permissions.");
          const issue = plannerSourceProblemOf(store, task);
          if (issue) refuse("refused", issue.detail);
          return { ok: true };
        });
    },
    "task.plan": (principal, params) => {
      if (params["digest"] !== undefined) {
        const digest = stringOf(params, "digest", true)!;
        return taskControl(principal, params, "task.plan", ["digest"], () => ({ digest }), ({ who, task, now }) => {
          if (!applyRecovery(store, task, who.name, now, "initial", digest, repo => canSee(principal, repo)))
            refuse("stale_task", changedRequest);
          return { task, planned: true };
        });
      }
      if (params["source"] !== undefined) {
        const source = stringOf(params, "source", true)!;
        return taskControl(principal, params, "task.plan", ["source"], () => ({ source }), ({ task, ref, now }) => {
          const family = store.taskFamilyOf(task, [ref.repo], false);
          if (!family || family.problem || family.current.state !== "done" || !family.otherActive.some(v => v.id === task)
            || ref.plan !== null || planSourceOf(store, task) !== source || store.coordinatorProvenanceOf(task))
            refuse("stale_task", "The earlier version changed. Review it again.");
          const asked = store.requestPlan(ref.id, now);
          if (!asked.ok) refuse("refused", "This version can no longer be planned.");
          return { task, planned: true };
        });
      }
      let incident = 0;
      return taskControl(principal, params, "task.plan", ["incident"], () => ({ incident: incident = idOf(params, "incident", "incident must be an incident id") }), ({ who, task, now }) => {
        const done = planAgain(store, { taskId: task, incident, by: who.name, actor: `operator:${who.name}`, action: PLAN_AGAIN_ACTIONS.person, detail: { via: "phone", deviceId: principal.deviceId }, now });
        if (!done.ok) refuse(done.reason === "stale" ? "stale_task" : "refused", done.message);
        return { task, planned: true };
      });
    },
    "task.replan": (principal, params) => {
      let note = "";
      return taskControl(principal, params, "task.replan", ["note"], () => ({ note: note = decisionNote(params) }), ({ who, task, ref, now }) => withActor({ account: who.name, lead: false }, () => {
        unstartedTask(task, ref, now);
        const filed = store.fileSteerNote(task, verifiedAuthor(who.name), note, now);
        if (!filed.ok) refuse("refused", "Couldn't save the note for the planner.");
        // Reuse the console's planning transitions, retaining this task and its history. A draft starts a new
        // generation; a task with no plan takes requestPlan's own guards. Nothing authorizes the new plan.
        if (ref.plan === null) {
          const asked = store.requestPlan(ref.id, now);
          if (!asked.ok) refuse("refused", `Couldn't request a new plan: ${asked.reason}.`);
        } else if (!store.restartPlanning(ref.id, now)) {
          refuse("refused", "This plan changed. Refresh and try again.");
        }
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: task, runId: null, action: "plan sent back from iPhone", outcome: "requested", source: "work", detail: `device ${principal.deviceId}` });
        return { task, planning: true, noteId: filed.id };
      }));
    },
    "task.decline": (principal, params) => {
      let note = "";
      return taskControl(principal, params, "task.decline", ["note"], () => {
        note = decisionNote(params);
        if (note.length > 500) refuse("invalid_note", "Keep the reason for declining to 500 characters.");
        return { note };
      }, ({ who, task, ref, now }) => withActor({ account: who.name, lead: false }, () => {
        unstartedTask(task, ref, now);
        const cancelled = store.cancelTask(task, now, note);
        if (!cancelled.ok) refuse("refused", `Couldn't decline this task (${cancelled.reason}).`);
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: task, runId: null, action: "declined from iPhone", outcome: "cancelled", source: "work", detail: JSON.stringify({ device: principal.deviceId, note }) });
        return { task, declined: true };
      }));
    },
    "task.steer": (principal, params, guard) => {
      let runId: number | null = null, note = "";
      const typed = typedOf(params);
      return taskControl(principal, params, "task.steer", guard ? ["board", "run", "note"] : ["run", "note", "typed"], () => {
        runId = params["run"] === undefined || params["run"] === null ? null : idOf(params, "run", "run must be a run id");
        const checked = validateNote(stringOf(params, "note", true)!);
        note = checked.ok ? checked.note : refuse("invalid_note", checked.problem);
        noSecrets(note);
        return { run: runId, note, ...typed };
      }, ({ who, task, ref, now, key }) => {
        guard?.();
        if (runId !== null) {
          const run = store.getRun(runId);
          if (run === null || run.taskRef !== ref.id) refuse("not_found", "That run is not part of this task.");
          const capability = steerCapabilityOf(store, runId, now);
          if (capability !== null && capability.send === null) refuse("cannot_steer", capability.words);
          const bound = store.fileSteerNoteForRun(task, verifiedAuthor(who.name), note, now, { run: runId, key });
          if (!bound.ok) {
            if (bound.reason === "attempt-ended" || bound.reason === "task-finished") refuse("attempt_ended", "That attempt ended before your note arrived. Refresh to check the task.");
            refuse(bound.reason === "invalid-note" ? "invalid_note" : "refused", bound.reason === "invalid-note" ? "That note couldn't be saved." : "Couldn't send that note.");
          }
          if (bound.ok && !bound.replayed) markTypedByPerson(store, { steer: bound.id }, who.name, typed.typed, now);
          return { task, run: runId, noteId: (bound as { id: number }).id };
        }
        const filed = store.fileSteerNote(task, verifiedAuthor(who.name), note, now);
        if (!filed.ok) {
          if (filed.reason === "task-finished") refuse("attempt_ended", "This task is finished, so a note has no next attempt to reach.");
          if (filed.reason === "invalid-note") refuse("invalid_note", filed.problem ?? "That note couldn't be saved.");
          refuse("not_found", NO_TASK);
        }
        if (filed.ok) markTypedByPerson(store, { steer: filed.id }, who.name, typed.typed, now);
        return { task, run: null, noteId: (filed as { id: number }).id };
      });
    },
    "task.stop": (principal, params, guard) => {
      let runId = 0;
      return taskControl(principal, params, "task.stop", guard ? ["board", "run"] : ["run"], () => ({ run: runId = idOf(params, "run", "run must be a run id") }), ({ who, task, ref, now, defer }) => {
        guard?.();
        const asked = requestTaskStop(store, { taskId: task, runId, by: verifiedAuthor(who.name), via: "phone", deferSignal: defer }, now);
        if (!asked.ok) {
          const words: Record<string, string> = {
            "no-run": `There is no run #${runId}.`,
            "wrong-task": `Run #${runId} is not one of this task's attempts.`,
            finished: `Run #${runId} already ended before the stop.`,
            "not-live": `Run #${runId} is not the attempt running right now.`,
            publication: `Run #${runId} already started publishing and can't be recalled by a stop.`,
          };
          refuse(asked.reason === "no-run" ? "not_found" : "refused", words[asked.reason] ?? asked.detail);
        }
        const repeated = (asked as { repeated: boolean }).repeated;
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: task, runId, action: "stop requested from iPhone", outcome: repeated ? "repeated" : "stopping", source: "work", detail: `device ${principal.deviceId}` });
        return { task, run: runId, stopping: true, repeated };
      });
    },
    "task.pause": (principal, params) => {
      let runId = 0, note: string | null = null, mode: "pause" | "resume" = "pause";
      return taskControl(principal, params, "task.pause", ["run", "note", "mode"], () => {
        runId = idOf(params, "run", "run must be a run id");
        const modeRaw = params["mode"];
        if (modeRaw !== undefined && modeRaw !== "pause" && modeRaw !== "resume") {
          refuse("invalid_params", "mode must be pause or resume");
        }
        mode = modeRaw === "resume" ? "resume" : "pause";
        note = mode === "resume" ? null : noteOf(params);
        if (mode === "resume" && params["note"] !== undefined && params["note"] !== null && String(params["note"]).trim() !== "") {
          refuse("invalid_params", "resume takes no note");
        }
        return { run: runId, mode, note };
      }, ({ who, task, ref, now, key }) => {
        const run = store.getRun(runId);
        if (run === null || run.taskRef !== ref.id) refuse("not_found", "That run is not part of this task.");
        if (mode === "resume") {
          const asked = store.requestResume({ taskId: task, runId, by: verifiedAuthor(who.name), via: "phone", requestId: key }, now);
          if (!asked.ok) {
            const words: Record<string, string> = {
              stale: `build #${runId} has stopped taking notes — refresh to see the current attempt`,
              "not-paused": `build #${runId} isn't paused any more — refresh to see where it stands`,
              "invalid-request": "that request was incomplete — try again",
              duplicate: "that request id was already used for another build",
              "task-finished": "this task is finished",
              "unknown-task": "no such task",
            };
            refuse(asked.reason === "unknown-task" ? "not_found" : "refused", words[asked.reason] ?? asked.detail);
          }
          const ok = asked as Extract<typeof asked, { ok: true }>;
          store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: task, runId, action: "pause resumed from iPhone", outcome: ok.duplicate ? "repeated" : "resuming", source: "work", detail: `device ${principal.deviceId}` });
          return { task, run: runId, paused: false, resumed: true, duplicate: ok.duplicate };
        }
        const asked = store.requestPause({ taskId: task, runId, by: verifiedAuthor(who.name), via: "phone", requestId: key, ...(note === null ? {} : { note }) }, now);
        if (!asked.ok) {
          const words: Record<string, string> = {
            stale: `build #${runId} has stopped taking notes — refresh to see the current attempt`,
            "invalid-request": "that request was incomplete — try again",
            duplicate: "that request id was already used for another build",
            "task-finished": "this task is finished",
            "unknown-task": "no such task",
          };
          refuse(asked.reason === "invalid-note" ? "invalid_note" : asked.reason === "unknown-task" ? "not_found" : "refused", words[asked.reason] ?? asked.detail);
        }
        const ok = asked as Extract<typeof asked, { ok: true }>;
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: task, runId, action: "pause requested from iPhone", outcome: ok.duplicate ? "repeated" : "pausing", source: "work", detail: `device ${principal.deviceId}` });
        return { task, run: runId, paused: true, resumed: false, pause: ok.pause, note: ok.note, duplicate: ok.duplicate };
      });
    },
    "task.resume": (principal, params) => {
      let runId = 0;
      return taskControl(principal, params, "task.resume", ["run"], () => ({ run: runId = idOf(params, "run", "run must be a run id") }), ({ who, task, ref, now, key }) => {
        const run = store.getRun(runId);
        if (run === null || run.taskRef !== ref.id) refuse("not_found", "That run is not part of this task.");
        const asked = store.requestResume({ taskId: task, runId, by: verifiedAuthor(who.name), via: "phone", requestId: key }, now);
        if (!asked.ok) {
          const words: Record<string, string> = {
            stale: `build #${runId} has stopped taking notes — refresh to see the current attempt`,
            "not-paused": `build #${runId} isn't paused any more — refresh to see where it stands`,
            "invalid-request": "that request was incomplete — try again",
            duplicate: "that request id was already used for another build",
            "task-finished": "this task is finished",
            "unknown-task": "no such task",
          };
          refuse(asked.reason === "unknown-task" ? "not_found" : "refused", words[asked.reason] ?? asked.detail);
        }
        const ok = asked as Extract<typeof asked, { ok: true }>;
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: task, runId, action: "pause resumed from iPhone", outcome: ok.duplicate ? "repeated" : "resuming", source: "work", detail: `device ${principal.deviceId}` });
        return { task, run: runId, resumed: true, duplicate: ok.duplicate };
      });
    },
  };

  const methods: Record<string, (principal: PairedDevicePrincipal, params: Record<string, unknown>) => unknown> = {
    "task.recover": async (principal, params) => {
      const action = stringOf(params, "action", true)!, digest = stringOf(params, "digest", true)!;
      const target = stringOf(params, "target", false) ?? undefined;
      if (action === "place") {
        onlyKeys(params, ["task", "action", "digest", "target", "idempotencyKey"]);
        const key = keyOf(params), task = stringOf(params, "task", true)!;
        admit(principal);
        const who = approverOf(principal);
        if (!target || !TASK_ID.test(task) || store.isDemo() || !store.isInstanceOperator(who.name)) return refuse("not_found", NO_TASK);
        const hash = sha256(JSON.stringify({ task, action, digest, target }));
        const ref = store.lookupRef(task);
        if (!ref || (ref.repo !== null && !canSee(principal, ref.repo))) return refuse("not_found", NO_TASK);
        const replay = receiptOf(principal, key, "task.recover", hash);
        if (replay) return replay;
        take(writeLimits, principal);
        return claimAndFile(principal, key, "task.recover", hash, defer => {
          sameApprover(principal, who);
          const placed = asAccount(principal, () => placeUnassigned(store, task, who.name, runtime.clock(), runtime, digest, target,
            repo => authorize(principal, "task.recover", params, repo, task, defer)));
          if (!placed) refuse("stale_task", changedRequest);
          return { ok: true };
        });
      }
      if (!["retry", "unlink", "resume", "recheck", "route"].includes(action)) refuse("invalid_params", changedRequest);
      const control = prepareTaskControl(principal, params, "task.recover", ["action", "digest", "target"],
        () => ({ action, digest, target }));
      if (action === "recheck" && !control.replay) {
        const { task, ref, who } = control;
        const now = runtime.clock();
        authorizePhoneChange(store, principal, "task.recover", params, ref.repo, now, taskNeedsLive(store, task, ref.repo), undefined, true);
        const offer = recoveryOffer(store, task, who.name, now, action, repo => canSee(principal, repo));
        if (!offer?.run || offer.digest !== digest || target !== undefined) return refuse("stale_task", changedRequest);
        const row = store.getRun(offer.run);
        if (!row || !asAccount(principal, () => runtime.runVisible(row))) return refuse("not_found", NO_TASK);
        await proveRunStopped(store, offer.run, runtime.clock);
        admit(principal);
        if (store.stopQuiescenceFact(offer.run)) refuse("refused", "The build may still be running. Close anything using its folder and check again.");
      }
      const receipt = control.commit(({ who, task, now }) => {
        const offer = applyRecovery(store, task, who.name, now, action, digest, repo => canSee(principal, repo), target);
        if (!offer) return refuse("stale_task", changedRequest);
        return { ok: !offer.problem, run: offer.run, problem: offer.problem };
      });
      if (typeof receipt["problem"] === "string") refuse("refused", receipt["problem"]);
      return receipt;
    },
    "list.preferences": (principal, params) => {
      onlyKeys(params, []);
      admit(principal);
      return { items: listPreferences(store, principal.accountName) };
    },
    "list.set": (principal, params) => {
      onlyKeys(params, ["item", "state", "idempotencyKey"]);
      const key = keyOf(params), item = stringOf(params, "item", true)!, state = stringOf(params, "state", true)!;
      if (!/^[0-9a-f]{64}$/.test(item) || !["normal", "pinned", "archived", "deleted"].includes(state)) refuse("invalid_params", "Unknown list change.");
      admit(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
      const hash = sha256(JSON.stringify({ v: 1, method: "list.set", item, state }));
      const replay = receiptOf(principal, key, "list.set", hash);
      if (replay !== null) return replay;
      take(filingLimits, principal);
      return claimAndFile(principal, key, "list.set", hash, () => {
        setListPreference(store, principal.accountName, item, state);
        return { ok: true };
      });
    },
    "task.workflows": (p, params) => {
      onlyKeys(params, ["project", "before"]);
      admit(p);
      const repo = projectNamed(p, stringOf(params, "project", true));
      return newTaskWorkflows(store, approverOf(p), repo, params.before);
    },
    "task.workflows.save": (p, params) => {
      onlyKeys(params, ["project", "all", "digest", "starts", "setups", "idempotencyKey"]);
      admit(p);
      const key = keyOf(params), method = "task.workflows.save";
      const hash = sha256(JSON.stringify([method, params.project, params.all, params.digest, params.starts, ...(params.setups === undefined ? [] : [params.setups])]));
      const replay = receiptOf(p, key, method, hash);
      if (replay) return replay;
      take(filingLimits, p);
      return claimAndFile(p, key, method, hash, defer => {
        const repo = projectNamed(p, stringOf(params, "project", true)), now = runtime.clock();
        const who = approverOf(p);
        if (!store.isInstanceOperator(who.name)) refuse("not_operator", "Only a workspace operator can change New task.");
        const use = authorizePhoneChange(store, p, method, params, params.all === true ? null : repo, now);
        if (use) defer(() => use.committed(runtime.clock()));
        return saveTaskWorkflows(store, who, repo, params.all, params.digest, params.starts, now, params.setups);
      });
    },
    "task.projects": projects, "task.link.read": linkRead, "task.create": create, "task.revise": revise, "decision.answer": answerDecision, ...controls,
    "roadmap.move": (principal, params) => {
      onlyKeys(params, ["itemId", "columnId", "version", "idempotencyKey"]);
      const key = keyOf(params);
      const itemId = stringOf(params, "itemId", true)!;
      const columnId = stringOf(params, "columnId", true)!;
      const rawVersion = params["version"];
      const version = rawVersion === undefined || rawVersion === null ? undefined : idOf(params, "version", "version must be a positive integer");
      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
      const hash = sha256(JSON.stringify({ v: 1, method: "roadmap.move", itemId, columnId, version: version ?? null }));
      const replay = receiptOf(principal, key, "roadmap.move", hash);
      if (replay !== null) return replay;
      take(writeLimits, principal);
      return claimAndFile(principal, key, "roadmap.move", hash, () => {
        sameApprover(principal, who);
        const { writeCtx } = roadmapAccessOf(principal, who);
        const moved = moveRoadmapItem(store, writeCtx, itemId, { columnId, ...(version === undefined ? {} : { version }) });
        if (!moved.ok) refuse(moved.status === 404 ? "not_found" : moved.status === 409 ? "stale_task" : "refused", moved.message);
        return { ok: true, itemId: moved.itemId, itemVersion: moved.itemVersion, seq: moved.seq };
      });
    },
    "roadmap.archive": (principal, params) => {
      onlyKeys(params, ["itemId", "version", "fromSwipe", "idempotencyKey"]);
      const key = keyOf(params);
      const itemId = stringOf(params, "itemId", true)!;
      const rawVersion = params["version"];
      const version = rawVersion === undefined || rawVersion === null ? undefined : idOf(params, "version", "version must be a positive integer");
      const fromSwipe = params["fromSwipe"] === true;
      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
      const hash = sha256(JSON.stringify({ v: 1, method: "roadmap.archive", itemId, version: version ?? null, fromSwipe }));
      const replay = receiptOf(principal, key, "roadmap.archive", hash);
      if (replay !== null) return replay;
      take(writeLimits, principal);
      return claimAndFile(principal, key, "roadmap.archive", hash, () => {
        sameApprover(principal, who);
        const { writeCtx } = roadmapAccessOf(principal, who);
        if (fromSwipe) {
          const idMatch = /^rm-([1-9][0-9]*)$/i.exec(itemId.trim());
          const row = idMatch ? store.handle.prepare("SELECT schema_id, repo FROM roadmap_item WHERE id = ?").get(Number(idMatch[1])) as { schema_id?: string; repo?: string | null } | undefined : undefined;
          if (row?.schema_id === "security-finding@1" && repoVisibleTo({ repos: writeCtx.repos, includeUnscoped: writeCtx.includeUnscoped }, row.repo ?? null)) {
            refuse("security_finding", "Security findings can't be closed by swipe. Open the item to review it.");
          }
        }
        const updated = updateRoadmapItem(store, writeCtx, itemId, { archived: true, ...(version === undefined ? {} : { version }) });
        if (!updated.ok) refuse(updated.status === 404 ? "not_found" : updated.status === 409 ? "stale_task" : "refused", updated.message);
        return { ok: true, itemId: updated.itemId, itemVersion: updated.itemVersion, seq: updated.seq };
      });
    },
    "harness_problem.dismiss": (principal, params) => {
      onlyKeys(params, ["id", "idempotencyKey"]);
      const key = keyOf(params);
      const id = idOf(params, "id", "id must be a positive harness problem id");
      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
      const hash = sha256(JSON.stringify({ v: 1, method: "harness_problem.dismiss", id }));
      const replay = receiptOf(principal, key, "harness_problem.dismiss", hash);
      if (replay !== null) return replay;
      take(writeLimits, principal);
      return claimAndFile(principal, key, "harness_problem.dismiss", hash, () => {
        sameApprover(principal, who);
        const account = store.accountOf(who.name);
        const res = dismissHarnessProblem(store, {
          id,
          actor: who.name,
          approver: true,
          canAccessProject: repo => store.accountCanAccess(who.name, repo) && asAccount(principal, () => runtime.visible(repo)),
          allowUnscoped: account?.projects === null && asAccount(principal, () => runtime.visible(null)),
          now: runtime.clock(),
        });
        if (!res.ok) refuse(res.status === 404 ? "not_found" : res.status === 403 ? "forbidden" : "invalid_params", res.message);
        return { ok: true, id: res.id, resolved: res.resolved };
      });
    },
    "roadmap.promote.preview": (principal, params) => {
      onlyKeys(params, ["itemId", "repo"]);
      const itemId = stringOf(params, "itemId", true)!;
      const repo = stringOf(params, "repo", false);
      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
      const { access } = roadmapAccessOf(principal, who);
      const preview = previewRoadmapPromote(store, access, itemId, repo !== null && repo !== "" ? { repo } : {});
      if (!preview.ok) refuse(preview.status === 404 ? "not_found" : preview.status === 409 ? "stale_task" : "refused", preview.message);
      return preview.preview;
    },
    "roadmap.promote": (principal, params) => {
      onlyKeys(params, ["itemId", "itemVersion", "proposalDigest", "repo", "title", "goal", "acceptance", "planning", "deliverable", "checks", "allowAdditionalTask", "idempotencyKey"]);
      const key = keyOf(params);
      const itemId = stringOf(params, "itemId", true)!;
      const itemVersion = idOf(params, "itemVersion", "itemVersion must be a positive integer");
      const proposalDigest = stringOf(params, "proposalDigest", true)!;
      const repo = stringOf(params, "repo", true)!;
      const title = stringOf(params, "title", true)!;
      const goal = stringOf(params, "goal", true)!;
      const { acceptance, planning, deliverable, checks, allowAdditionalTask } = parseRoadmapPromoteFields(params);

      admit(principal);
      const who = approverOf(principal);
      if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
      if (!canSee(principal, repo)) refuse("not_found", "No such project.");
      const hash = sha256(JSON.stringify({ v: 1, method: "roadmap.promote", itemId, itemVersion, proposalDigest, repo, title, goal, acceptance, planning, deliverable, checks, allowAdditionalTask }));
      const replay = receiptOf(principal, key, "roadmap.promote", hash);
      if (replay !== null) return replay;
      take(writeLimits, principal);
      return claimAndFile(principal, key, "roadmap.promote", hash, () => {
        sameApprover(principal, who);
        if (!canSee(principal, repo)) refuse("not_found", "No such project.");
        const { writeCtx } = roadmapAccessOf(principal, who);
        const promoted = promoteRoadmapItem(store, writeCtx, itemId, {
          itemVersion,
          proposalDigest,
          repo,
          title,
          goal,
          acceptance,
          planning,
          deliverable,
          checks,
          allowAdditionalTask,
        });
        if (!promoted.ok) refuse(promoted.status === 404 ? "not_found" : promoted.status === 409 ? "stale_task" : "refused", promoted.message);
        return { ok: true, itemId: promoted.itemId, taskId: promoted.taskId, taskHref: promoted.taskHref };
      });
    },
  };

  function roadmapAccessOf(principal: PairedDevicePrincipal, who: VerifiedApprover): { access: RoadmapViewerAccess; writeCtx: RoadmapWriteContext } {
    const account = store.accountOf(who.name);
    if (account === null || account.revokedAt !== null) refuse("standing_revoked", "This iPhone is no longer paired.");
    const includeUnscoped = account.projects === null && asAccount(principal, () => runtime.visible(null));
    const admitted = runtime.admissionList !== undefined ? asAccount(principal, () => runtime.admissionList!()) : undefined;
    const repos = admitted === null
      ? (account.projects === null ? null : [...new Set(account.projects)].filter(repo => canSee(principal, repo)))
      : admitted !== undefined
        ? [...new Set(admitted)].filter(repo => canSee(principal, repo))
        : projectsOf(principal).map(one => one.repo);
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

  return { call: async (principal, method, params, reads) => {
    phoneAct(method, params);
    const actions = { "lead.pins.read":"pins", "lead.pins.set":"pin", "lead.pins.reorder":"reorder-pins", "lead.crew.read":"crew" } as const;
    if (Object.hasOwn(actions, method)) return gate.guarded(principal, () => {
      const op = actions[method as keyof typeof actions], who = approverOf(principal);
      const input = { ...params };
      if (op === "pin" || op === "reorder-pins") {
        if ("requestId" in input) return refuse("invalid_params","Use one request key.");
        input.requestId = keyOf(params);
        delete input.idempotencyKey;
      }
      const team = new TeamLeads(store, () => who.repos.filter(repo => canSee(principal, repo)), {
        beforeChange: () => { admit(principal); take(writeLimits, principal); },
        runVisible: run => asAccount(principal, () => runtime.runVisible(run)),
      });
      const result = team.execute({ name:who.name, generation:who.generation }, { operation:op, args:input }, runtime.clock());
      if (!result.ok) return refuse(result.code,result.message);
      if (op === "pin" || op === "reorder-pins") deps.onMutated?.();
      return result.result;
    });
    if (Object.hasOwn(crewRequests, method)) return gate.guarded(principal, () => phoneCrew(store, method as keyof CrewRequest, params, runtime.clock, {
      who: () => approverOf(principal), visible: repo => canSee(principal, repo), runVisible: run => runtime.runVisible(run),
      control: (act, fields, guard) => controls[act]!(principal, fields, guard),
      authorize: (repo, defer, live) => {
        const use = authorizePhoneChange(store, principal, method, params, repo, runtime.clock(), live());
        if (use) defer(() => use.committed(runtime.clock()));
      },
      write: (key, hash, act) => {
        const replay = receiptOf(principal, key, method, hash);
        if (replay) return replay;
        take(writeLimits, principal);
        return claimAndFile(principal, key, method, hash, act);
      },
    }));
    if (method === "task.create") return create(principal, params, reads?.queued !== false);
    return (methods[method] ?? (() => refuse("route_not_allowed", "Not allowed")))(principal, params);
  } };
}
