import { approvalFormDigest } from "./approval-fingerprint.js";
import { approvePlan, currentDocument, PLAN_UNAVAILABLE } from "./plan-approval.js";
import { applyChatChange } from "./workflow-chat-change.js";
import { matchesWorkflowTap, type WorkflowTap } from "./workflow-tap.js";
import { validateTaskAgentChoice } from "./agentconfig.js";
import { isCheckLevel } from "./check-levels.js";
import { moveTasksToRoadmap, previewMoveToRoadmap } from "./move-to-roadmap.js";
import { mutateRoadmapLabels, previewRoadmapPromote, previewRoadmapUpdate, promoteRoadmapItem, updateRoadmapItem, type RoadmapWriteContext } from "./roadmap.js";
import type { RoadmapPriority } from "./roadmap-types.js";
import { currentLibrary, fetchGithubSkillBundle, parseGithubBundleUrl, saveFetchedSkillBundle, assessBundleUpdateSuspicion, enabledLibrarySkills, listSkillBundles, type FetchedSkillBundle } from "./skill-library.js";
import { pluginLeftOutLines } from "./plugin-bundle-source.js";
/** Shared, exact-state actions. Models may prepare; only the existing human
 * confirmation door executes. Protected actions use a one-use review receipt. */
import { setCodeMapSwitch, type MapDoor } from "./code-map-acts.js";
import { codeMapOn } from "./code-map-store.js";
import { dismissSuggestion, ruleById, stopTrial, suggestionsFor, suggestionWords, taskEvidenceWords, trialWords } from "./route-rules.js";
import type { RuleDoor } from "./route-store.js";
import { startReleaseAction, validateReleaseTarget, type ReleaseStartDeps } from "./release-start.js";
import { CHAT_ACTION_LOCAL_ACTS, currentLocalOwner, type Authority } from "./local-owner.js";
import { fileTaskProposal } from "./proposal.js";
import { heuristicSizing } from "./task-sizing.js";
import { Crew, defaultCrewSize } from "./crew/board.js";
import { switchCrew } from "./workflow-chat-change.js";
import { crewJob, explainSetup } from "./crew/proposal.js";
import { cancelSweepRest, sweepOpen, sweepTable, VERDICT_RULE, type SweepOpenItem } from "./lead-sweep.js";
import { fullAccessProfile, isAcpProfile } from "./acp-agents.js";
import { draftedFor, withActor } from "./actor.js";
import { TEXT_LIMITS } from "./text-limits.js";
import { publicChatBody, publicChatText } from "./chat-display.js";
import { gateWords } from "./approval-policy.js";
import { checkLeadIdentity } from "./lead-identity.js";
import { hasForbiddenControls, validateNote } from "./decision.js";
import { activeUnattendedGrant, candidatesDigestOf, FLOW_ACCEPTANCE, parseUnattendedAsk, revokeUnattended, sealUnattended, unattendedCandidates, unattendedSignProblem, untilWords, workReposOf, type UnattendedAsk } from "./flow-unattended.js";
import { UNATTENDED_RULE_WORDS, unattendedCoverWords, unattendedHeadWords, unattendedLimitWords } from "./flow-unattended-words.js";
import { CHECK_ACTION, checkFindingAt, cleanFindingText, familyInReach, FINDING_EXCERPT_LIMIT, FINDING_ROUND_LIMIT, FINDING_TEXT_LIMIT, findingLine, findingStandingWords, getFinding, resendFinding, REVIEW_ACTION, reviewFindingAt, sendCheckFinding, sendFinding, sendReviewFinding } from "./findings.js";
import { lessonNoteOf, type LessonNote } from "./lesson-notes.js";
import { identityWords } from "./flaky.js";
import { decideProposal, lessonNoteWhy, listProposals } from "./memory-pass.js";
import { authPauseOf, liftAuthPause } from "./provider-auth.js";
import { isProviderId, validModelId } from "./provider.js";
import {
  buildHandoffBrief,
  workflowTargetsOf,
  configuredModelNamed,
  executeTaskHandoff,
  extractHandoffIntent,
  handoffIntentDigest,
  handoffIntentDigestsMatch,
  handoffIntentTerms,
  parseConfirmedHandoffIntent,
  parseHandoffIntentInput,
  persistTaskHandoffIntent,
  prepareTaskHandoffIntent,
  type ConfirmedHandoffIntent,
  type HandoffMode,
} from "./agent-handoff.js";
import { approverStandsNow, familyRepoOf } from "./tidy.js";
import { chatApproveMode, effectiveChatApproval, type ChatApprovalLimits } from "./chat-approval.js";
import { cardTermsDigest, chatLimitProblem, scopeTermsText, shownAsWritten, type CardChannel } from "./chat-terms.js";
import { approvalSummaryOf, describeScope, summaryContextOf, summaryText } from "./approval-summary.js";
import { chatStartDryRun, chatStartPreview, fastRefusalWords, fastStartBuild, FAST_MAX_FILES, FAST_MAX_LINES, type FastApprove, type FastProof } from "./fast-start.js";
import { fastTermsLines } from "./fast-terms.js";
import { TYPED_START_REFUSED, typedStartNames } from "./typed-start.js";
import { createHash, randomBytes } from "node:crypto";
import { archiveTaskFamily, leadTurnKeepsProposals, restoreTaskFamily, verifiedAuthor, type Store } from "./store.js";
import {
  isVerifiedApprover,
  reproveApprover,
  type VerifiedApprover,
} from "./principal.js";
import {
  changeSkills,
  importSkill,
  skillsView,
  skillsVersion,
  testSkill,
  validateSkill,
  type SkillFile,
} from "./project-skills.js";
import {
  changeKnowledge,
  knowledgeVersion,
  knowledgeView,
  type KnowledgeDraft,
} from "./project-knowledge.js";
import {
  approve,
  authenticateApprover,
  proveCredential,
  scopeAuthorityOf,
  machineActing,
  type ExecutionProfile,
  spendingOnlyOnSuccess,
  withFreshness,
} from "./scope.js";
import { readVerifiedArtifact, scanForSecrets } from "./evidence.js";
import { readAuthModeStrict } from "./keys.js";
import { acceptAndCompleteAsOperator, assignmentOf } from "./assignment.js";
import { getDecision, recordDecision, retireDecision } from "./project-memory.js";
import { resumeTaskStop, taskControlOf } from "./task-control.js";
import { addToolTo, catalogTool, projectToolsOf, removeToolFrom, toolCommandLine, validateToolSpec, type ToolSpec } from "./project-tools.js";
import { deciderOf, FLOW_KIND_WORDS, flowDigest, flowOptionLines, flowReviewDetails, flowReviewLabel, flowTerms, replyTarget, scriptGets, validateFlowDefinition, type FlowDefinition, type FlowStage } from "./flows.js";
import { saveScript, scriptDigest, scriptGiven, validateScript } from "./flow-scripts.js";
import { addCardToFlow, advanceFlows, cancelFlowCard, crossProjectProblem, decideFlowCard, flowCardHref, flowCardText, flowDefinitionOf, moveCardInFlow } from "./flow-engine.js";
import { chooseFlowCard, flowPersonOf } from "./flow-send.js";
import type { FlowCardRow, FlowRow, FlowTriggerRow } from "./store.js";
import { seesFlow } from "./flow-visible.js";
import { assignFlowCard, commentOnFlowCard, flowPeople, mentionsIn, watchFlowCard } from "./flow-people.js";
import { browserViewOf, liveBrowserGrant, revokeFlowBrowser, signFlowBrowser } from "./flow-browser.js";
import { prepareDynamic, startDynamic } from "./workflow-draft.js";
import { dynamicRequest } from "./contracts/workflow-draft.js";
import { workflowDraftTerms } from "./workflow-terms.js";
import { addFlowTriggerTo, describeTrigger, githubRepoOf, readLinearKey, removeFlowTrigger, setFlowTriggerOn, takesDeliveries, triggerConfigOf, validateTriggerConfig } from "./flow-triggers.js";
import { describeSchedule, parseSchedule } from "./flow-schedule.js";
import { basename, dirname } from "node:path";
import { handleOf, parseSoul, SOUL_CHARS, SUBAGENT_TEMPLATES, subagentLabel } from "./subagents.js";
import { createSubagentFrom, labelOf, nameOf, renamedSoul, saveSoul, setSubagentState } from "./subagent-admin.js";
import { cleanMemory, editMemory, forgetMemory, tellSubagent } from "./subagent-memory.js";
import { addRoutine, askSubagent, removeRoutine, routineSchedule, routinesOf } from "./subagent-desk.js";
import { requestUndo, undoFor, whyNoUndo } from "./subagent-week.js";
import { kitInstalled, kitOf, KITS, setUpKitNow } from "./kits.js";
import { starterFlowOf, starterOf, startersFor, starterTerms, STARTER_FLOWS, switchOnStarter } from "./flow-starters.js";
import { answerSubagentQuestion } from "./subagent-work.js";
import { callWords, checkRule, defaultRule, revokeTool, ruleLoosens, ruleWords, setToolRules } from "./subagent-tools.js";
import { aboutYouOf, checkAboutYouLine, saveAboutYou, withAboutYouLine } from "./lead-about.js";
import { CHAT_ACTION_FIELDS, readChatActionRequest, readSharedAction, SHARED_ACTION_VERSION, type ChatActionOperation, type SharedAction } from "./contracts/chat-actions.js";
import { changeLearning, learningAccess, learningRevision } from "./project-learning.js";
import { learnedLesson, learningOn } from "./review-lessons.js";
import { soloChatSeatRefusal } from "./install-mode.js";

export { CHAT_ACTION_FIELDS, type SharedAction };

/** A tool from the lead's card: a common tool by its id, or the operator's own program or address. */
function toolSpecFromRequest(input: Record<string, unknown>): ToolSpec {
  if (input["catalog"] !== undefined) {
    const chosen = catalogTool(String(input["catalog"]));
    if (chosen === null) throw Error("Choose a tool from get_project_tools' common list.");
    const { label: _label, ...spec } = chosen;
    return spec;
  }
  const secrets = Array.isArray(input["secrets"]) ? input["secrets"].map((one) => String(one)) : [];
  const url = typeof input["url"] === "string" ? input["url"] : null;
  return validateToolSpec({
    name: input["name"], transport: url === null ? "stdio" : "http", command: input["command"], args: input["args"] ?? [], url,
    secrets: secrets.map((name) => ({ name, optional: false })), bearer: url === null ? null : secrets[0] ?? null, about: input["about"],
  });
}

export const CHAT_ACTIONS = {
  plugin_install: { label: "Install plug-in", protected: true, password: false },
  skill_import: { label: "Add skill", protected: true, password: false },
  skill_enable: { label: "Enable skill", protected: false, password: false },
  skill_disable: { label: "Disable skill", protected: false, password: false },
  skill_restore: { label: "Restore skills", protected: false, password: false },
  skill_test: { label: "Test skill", protected: false, password: false },
  knowledge_instructions: {
    label: "Save project instructions",
    protected: false,
    password: false,
  },
  knowledge_save: {
    label: "Save reference",
    protected: false,
    password: false,
  },
  knowledge_remove: {
    label: "Remove reference",
    protected: false,
    password: false,
  },
  knowledge_restore: {
    label: "Restore knowledge",
    protected: false,
    password: false,
  },
  // A tool runs on this computer for every build the operator approves from now on: the password screen, like an approval.
  tool_add: { label: "Add tool", protected: true, password: true },
  tool_remove: { label: "Remove tool", protected: false, password: false },
  // Flows: a drawing and cards on it. Any work a card files is an ordinary task under the usual approvals.
  flow_create: { label: "Create flow", protected: false, password: false },
  // A starter flow: its zones and its trigger, switched on with one yes (flow-starters.ts).
  flow_starter: { label: "Switch on", protected: false, password: false },
  // Lead fan-out (docs/plans/lead-fan-out.md): files N tasks under one brief and approves each one's scope — the
  // person's ceremony (protected, with the password), N ordinary approvals of exactly the scopes shown.
  crew_enable: { label: "Turn on", protected: false, password: false },
  sweep_file: { label: "Start sweep", protected: true, password: false },
  // Stops every item of a sweep not yet ready; finished results stay. An ordinary act, like cancelling a task.
  sweep_cancel_rest: { label: "Cancel the rest", protected: false, password: false },
  flow_edit: { label: "Save flow", protected: false, password: false },
  flow_card_add: { label: "Add card", protected: false, password: false },
  flow_card_move: { label: "Move card", protected: false, password: false },
  flow_card_approve: { label: "Approve", protected: false, password: false },
  flow_card_send_back: { label: "Send back", protected: false, password: false },
  flow_card_choose: { label: "Choose", protected: false, password: false },
  flow_card_cancel: { label: "Cancel card", protected: false, password: false },
  flow_card_comment: { label: "Comment", protected: false, password: false },
  flow_card_assign: { label: "Set owner", protected: false, password: false },
  flow_card_watch: { label: "Follow card", protected: false, password: false },
  flow_script_save: { label: "Save script", protected: false, password: false },
  flow_trigger_add: { label: "Add trigger", protected: false, password: false },
  flow_trigger_pause: { label: "Pause trigger", protected: false, password: false },
  flow_trigger_resume: { label: "Turn trigger on", protected: false, password: false },
  flow_trigger_remove: { label: "Remove trigger", protected: false, password: false },
  // Browser use widens a flow's sandbox (flow-browser.ts): the lead may only propose it; a person allows it with their own
  // yes on a card that shows every term, in a chat they are signed in to or linked from. Turning it off lowers authority.
  flow_browser: { label: "Allow browser", protected: true, password: false },
  flow_browser_off: { label: "Turn off browser", protected: false, password: false },
  subagent_create: { label: "Add subagent", protected: false, password: false },
  subagent_soul: { label: "Update soul file", protected: false, password: false },
  subagent_state: { label: "Change subagent", protected: false, password: false },
  subagent_note: { label: "Tell subagent", protected: false, password: false },
  subagent_ask: { label: "Ask subagent", protected: false, password: false },
  subagent_answer: { label: "Answer subagent", protected: false, password: false },
  subagent_tools: { label: "Change subagent's tools", protected: false, password: false },
  subagent_memory: { label: "Change subagent's memory", protected: false, password: false },
  subagent_routine: { label: "Change subagent's routines", protected: false, password: false },
  subagent_undo: { label: "Undo subagent's call", protected: false, password: false },
  kit_setup: { label: "Set up kit", protected: false, password: false },
  decision_record: { label: "Record decision", protected: false, password: false },
  decision_retire: { label: "Retire decision", protected: false, password: false },
  // Not now only takes a suggestion off the list for 30 days: nothing about which models run changes.
  suggestion_not_now: { label: "Not now", protected: false, password: false },
  // Stopping a trial only lowers: new tasks build on the configured model; approved ones keep theirs.
  trial_stop: { label: "Stop trial", protected: false, password: false },
  // The code map's switch (docs/plans/code-map.md §5): a person's yes on the card, re-proved in the write.
  code_map_switch: { label: "Change code map", protected: false, password: false },
  // Chat and console parity (docs/plans/toolroll-cards.md): plain acts that lower authority or change no one's reach,
  // each the console's own write. Ending a mode and turning a flow off its own only ever lower authority.
  mode_revoke: { label: "End automatic approvals", protected: false, password: false },
  flow_unattended_off: { label: "Stop running on its own", protected: false, password: false },
  flow_archive: { label: "Archive flow", protected: false, password: false },
  provider_resume: { label: "Resume agent", protected: false, password: false },
  worker_note: { label: "Note on worker", protected: false, password: false },
  lead_identity: { label: "Name your lead", protected: false, password: false },
  task_archive: { label: "Put away task", protected: false, password: false },
  task_restore: { label: "Restore task", protected: false, password: false },
  task_move_to_roadmap: { label: "Move to Roadmap", protected: false, password: false },
  incident_resolve: { label: "Resolve incident", protected: false, password: false },
  memory_decide: { label: "Decide memory proposal", protected: false, password: false },
  lesson_decide: { label: "Decide a lesson", protected: false, password: false },
  // Follow-through (findings.ts): not an approval. A person's yes to words shown on the card sends them to the agent.
  finding_send: { label: "Send finding", protected: false, password: false },
  finding_resend: { label: "Send finding back", protected: false, password: false },
  // The rest of the approvals: a person's own yes on a card that shows every term.
  task_reopen: { label: "Reopen task", protected: true, password: false },
  revision_accept: { label: "Accept plan revision", protected: true, password: false },
  revision_reject: { label: "Reject plan revision", protected: true, password: false },
  flow_unattended: { label: "Let flow run on its own", protected: true, password: false },
  // What the owner's own lead knows about them: theirs alone, in no project (lead-about.ts).
  lead_about_you: { label: "Remember", protected: false, password: false },
  scope_approve: { label: "Approve work", protected: true, password: false },
  result_accept: { label: "Accept", protected: true, password: false },
  task_cancel: { label: "Cancel task", protected: true, password: false },
  task_resume: { label: "Resume task", protected: true, password: false },
  // One-step start from chat (docs/plans/one-step-chat.md C2): files and approves one small task the lead drafted, under
  // exactly the fast start rules. Only the lead's turn loop drafts one (propose_start); a person's own yes starts it.
  task_start: { label: "Start work", protected: true, password: false },
  direct_chat_start: { label: "Start Direct Chat", protected: false, password: false },
  direct_chat_reply: { label: "Send to Direct Chat", protected: false, password: false },
  direct_chat_promote: { label: "Promote to Task", protected: false, password: false },
  direct_chat_ship: { label: "Open Ship preview", protected: false, password: false },
  task_handoff: { label: "Hand off task", protected: false, password: false },
  workflow_orchestrate: { label: "Orchestrate workflow", protected: false, password: false },
  release_start: { label: "Start release", protected: false, password: false },
  roadmap_update: { label: "Update roadmap item", protected: false, password: false },
  roadmap_promote: { label: "Turn roadmap item into task", protected: false, password: false },
} as const;
/** Shared actions that add what builds run or reach (a tool, a flow's browser): credential acts. Their secure screen
 * takes a password typed now or a one-use identity-provider re-check, never the session (solo or Passwordless). */
const CREDENTIAL_ACTIONS: ReadonlySet<string> = new Set(["tool_add", "flow_browser"]);
export type ChatAction = keyof typeof CHAT_ACTIONS;
// Every action has a schema (contracts/chat-actions.ts) and every schema an action: a mismatch fails to compile.
const SAME_ACTIONS: [ChatAction, ChatActionOperation] extends [ChatActionOperation, ChatAction] ? true : never = true;
void SAME_ACTIONS;
/** Approvals (owner's decision, docs/plans/toolroll-cards.md): a person's own yes from their chat stands without a password.
 * Only a person's tap in a linked chat, or their click in a signed-in browser, ever runs one. */
export const APPROVAL_ACTIONS: ReadonlySet<ChatAction> = new Set<ChatAction>(["scope_approve", "task_resume", "sweep_file", "flow_browser", "task_reopen", "revision_accept", "revision_reject", "flow_unattended", "task_start"]);
/** Protected actions a linked chat may confirm behind its own explicit yes/cancel challenge instead of the review screen.
 * Password actions and long or redacted terms never qualify: the card must show the exact terms. */
export const APPROVAL_TERM_CHARS = 3000;
export const CHALLENGE_ACTIONS: ReadonlySet<ChatAction> = new Set<ChatAction>(["result_accept", ...APPROVAL_ACTIONS]);
/** Actions about the person themselves, in no project: their card carries no project (repo ""). */
export const OWNER_ACTIONS: ReadonlySet<ChatAction> = new Set<ChatAction>(["lead_about_you", "provider_resume", "worker_note", "lead_identity", "roadmap_update"]);
/** Actions the console refuses a project-limited account (route table: limited "deny"): the same here. */
const INSTANCE_ACTIONS: ReadonlySet<ChatAction> = new Set<ChatAction>(["plugin_install", "mode_revoke", "flow_unattended_off", "flow_unattended", "provider_resume", "worker_note", "lead_identity", "incident_resolve", "memory_decide", "lesson_decide"]);
export function isChatAction(value: unknown): value is ChatAction {
  return typeof value === "string" && Object.hasOwn(CHAT_ACTIONS, value);
}
/** What a lesson note is about, for a card an iPhone can confirm: names in full while they fit, then how many more there are. */
function lessonNoteFacts(note: LessonNote): string[] {
  const named = (all: readonly string[], room: number): string => {
    const shown: string[] = [];
    for (const one of all.map(name => publicChatText(name, 160))) {
      if (shown.length > 0 && (room -= one.length + 2) < 0) break;
      shown.push(one);
    }
    return shown.length === 0 ? "nothing readable" : `${shown.join(", ")}${all.length > shown.length ? ` and ${all.length - shown.length} more` : ""}`;
  };
  return [`Failed in build #${note.failedRun}: ${named(note.identities.map(identityWords), 160)}`, `Passed in build #${note.passingRun}, a revision of that work`, `Changed in between: ${named(note.changedPaths, 200)}`];
}
/** A lesson note says only what failed and then passed; what it means is the person's to say. */
const LESSON_WORDS_NEEDED = "A lesson note is accepted in your own words. Ask the person what future work should know, then pass their sentence as note.";
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const nonceHash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
function requireActor(store: Store, who: VerifiedApprover, repo: string, operation?: ChatAction) {
  if (!store.schemaCurrent())
    throw Error(
      "The running build changed. Reload before proposing an action.",
    );
  // An action about the person themselves names no project; every other one names one they can reach.
  const owned = repo === "" && operation !== undefined && OWNER_ACTIONS.has(operation);
  if (
    !isVerifiedApprover(who) ||
    !reproveApprover(store, who).ok ||
    (!owned && (!who.repos.includes(repo) || !store.accountCanAccess(who.name, repo)))
  )
    throw Error("This project is outside your current access.");
}
function text(
  input: Record<string, unknown>,
  key: string,
  cap: number,
  optional = false,
): string {
  const value = input[key];
  if (optional && value === undefined) return "";
  // Over its limit is refused with the limit, never cut.
  if (typeof value === "string" && value.length > cap)
    throw Error(`The ${key} is ${value.length.toLocaleString("en-US")} characters; the limit is ${cap.toLocaleString("en-US")}. Shorten it and propose again.`);
  if (
    typeof value !== "string" ||
    (!optional && !value.trim()) ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufffd]/.test(
      value,
    ) ||
    scanForSecrets(value).length
  )
    throw Error(
      `Check the ${key} field. Credentials cannot be included in chat actions.`,
    );
  return value;
}
function integer(input: Record<string, unknown>, key: string): number {
  if (!Number.isSafeInteger(input[key]) || Number(input[key]) < 1)
    throw Error(`Choose a valid ${key}.`);
  return Number(input[key]);
}
function runtimeTerms(profile: ExecutionProfile): string {
  const permission =
    profile.provider === "claude"
      ? profile.permissionArgv === "bypassPermissions"
        ? "Full access: tools run without asking for permission (--dangerously-skip-permissions)."
        : profile.permissionArgv === "auto"
          ? "Auto permissions: routine commands and edits proceed; risky actions stop."
          : "Edits proceed; commands that ask for permission are denied."
      : profile.provider === "gemini"
        ? profile.approvalArgv === "yolo"
          ? "Full access: every tool is approved automatically (--approval-mode yolo)."
          : "Edits are approved automatically; other tools are refused."
        : profile.fencePolicy === 3
          ? `${fullAccessProfile(profile) || profile.sandboxMode === "danger-full-access" ? "Full access: tools run without asking." : "File edits and commands run without asking."} The agent can use your files and the internet. Toolroll’s own files stay private.`
        : fullAccessProfile(profile)
          ? "Full access inside the OS fence: the agent runs any tool it chooses, and nothing outside the fence is reachable."
        : profile.sandboxMode === "danger-full-access"
          ? "Full access: approvals and sandbox are bypassed (--dangerously-bypass-approvals-and-sandbox)."
          : "Commands use the workspace-write sandbox.";
  return `${profile.provider} · ${profile.model}\n${permission}\n${isAcpProfile(profile) ? `${profile.timeoutSeconds} seconds per attempt, or ${profile.idleTimeoutSeconds} seconds silent` : `${profile.timeoutSeconds} seconds ${profile.timeoutKind === "idle" ? "without progress" : "per attempt"}`}${profile.provider === "claude" ? `; at most ${profile.maxTurns} turns` : ""}. Repairs: ${profile.repairModel}, ${profile.repairTimeoutSeconds} seconds${profile.provider === "claude" ? `, at most ${profile.repairMaxTurns} turns` : ""}.`;
}
function resultOf(store: Store, task: string, run: number, repo: string) {
  const ref = store.lookupRef(task)!;
  const current = store
    .runsFor(ref.id)
    .find(
      (one) =>
        one.finishedAt !== null &&
        ["builder", "repair", "scout"].includes(one.role),
    );
  if (!current || current.id !== run || ref.repo !== repo)
    throw Error("This result changed. Review the current result.");
  return current;
}
/** The flow (and card) a flow action names; its project decides who may act. A workflow drafted for someone else is no
 * flow at all here, except to stop it, on a card that says nothing about it. */
function flowTargetOf(store: Store, input: Record<string, unknown>, viewer: string, operation: ChatAction): { flow: FlowRow; definition: FlowDefinition; card: FlowCardRow | null; trigger: FlowTriggerRow | null } {
  const stops = operation === "flow_archive" || operation === "flow_card_cancel";
  const hidden = (id: number) => { const flow = store.getFlow(id); return flow !== null && !seesFlow(flow, viewer); };
  const card = input["card"] === undefined ? null : store.getFlowCard(integer(input, "card"));
  if (input["card"] !== undefined && (card === null || card.state !== "active" || !stops && hidden(card.flow))) throw Error("That card isn't active in a flow any more.");
  const trigger = typeof input["trigger"] === "number" ? store.getFlowTrigger(integer(input, "trigger")) : null;
  if (typeof input["trigger"] === "number" && (trigger === null || trigger.state === "removed" || hidden(trigger.flow))) throw Error("That trigger was removed.");
  const flow = store.getFlow(card?.flow ?? trigger?.flow ?? integer(input, "flow"));
  const definition = flow === null ? null : flowDefinitionOf(flow);
  if (flow === null || flow.state !== "active" || !stops && hidden(flow.id)) throw Error("That flow isn't in your projects.");
  if (definition === null) throw Error("This flow's drawing can't be read. Save it again on its canvas.");
  if (hidden(flow.id)) return { flow: { ...flow, name: "this workflow" }, definition, card: card && { ...card, title: "this card", stage: "" }, trigger };
  return { flow, definition, card, trigger };
}
/** Where this installation keeps its files: beside the database. */
function configDirOf(store: Store): string | null {
  const file = store.databaseFile();
  return file === null ? null : dirname(file);
}
/** A zone named by id or by its title. */
function flowZoneOf(definition: FlowDefinition, input: Record<string, unknown>, fallback: string | null): FlowStage {
  const named = input["zone"] === undefined ? fallback : text(input, "zone", 60).trim();
  const stage = named === null ? undefined : definition.stages.find(one => one.id === named) ?? definition.stages.find(one => one.title.toLowerCase() === named.toLowerCase());
  if (stage === undefined) throw Error(`This flow has no zone called ${named}.`);
  return stage;
}
/** A flow drawing from chat: whole, keyless, plain, and every named decider can decide on the project. */
function flowDrawingOf(store: Store, input: Record<string, unknown>, repo: string): FlowDefinition {
  const definition = validateFlowDefinition(input["definition"]);
  const words = JSON.stringify(definition);
  if (scanForSecrets(words).length > 0 || /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufffd]/.test(words)) throw Error("Check the steps. Credentials cannot be included in chat actions.");
  for (const stage of definition.stages)
    if (stage.approver !== null && !(store.listApprovers().some(one => one.name === stage.approver) && store.accountCanAccess(stage.approver, repo)))
      throw Error(`No one called ${stage.approver} can approve on this project. Name someone who can, or let anyone who approves decide.`);
  return definition;
}
const projectOf = (repo: string): string => repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo;
const quoted = (value: string) => `“${value}”`;

const actorDoor = (who: VerifiedApprover, live = false) =>
  currentLocalOwner() !== null
    ? ({ kind: "local-owner" as const, actor: who.name })
    : ({ kind: "person" as const, person: { actor: who.name, generation: who.generation, method: "session" as const, ...(live ? { live: () => true } : {}) } });

type ActionRunResult = { ok: true; taskId: string | null; said: string; href?: string; awaiting?: true; already?: true };
const actionDone = (said: string, href?: string, taskId: string | null = null): ActionRunResult => ({ ok: true, taskId, said, ...(href === undefined ? {} : { href }) });

type PrepareCtx = {
  pluginBundle?: FetchedSkillBundle;
  store: Store;
  who: VerifiedApprover;
  operation: ChatAction;
  input: Record<string, unknown>;
  request: Record<string, unknown>;
  repo: string;
  project: string;
  now: Date;
  root?: string;
  turn?: number;
  task?: string;
  flowTarget?: ReturnType<typeof flowTargetOf>;
  subagentTarget?: ReturnType<Store["getSubagent"]>;
  questionTarget?: ReturnType<Store["subagentQuestion"]>;
};
type PreparedActionData = { state: Record<string, unknown>; terms: string[]; title?: string; request?: Record<string, unknown> };
type RunCtx = {
  store: Store;
  who: VerifiedApprover;
  id: number;
  payload: SharedAction;
  drafted: SharedAction;
  req: Record<string, unknown>;
  repo: string;
  actor: string;
  now: Date;
  options: SharedActionOptions;
  reviewProof: string | null;
};
type ActionSpec = { prepare: (ctx: PrepareCtx) => PreparedActionData; run: (ctx: RunCtx) => ActionRunResult };

const TASK_TARGET_ACTIONS: ReadonlySet<ChatAction> = new Set<ChatAction>([
  "finding_send", "task_archive", "task_restore", "task_move_to_roadmap", "task_reopen", "revision_accept", "revision_reject",
  "scope_approve", "task_resume", "task_cancel", "result_accept", "task_handoff",
]);
const approvalRoad = (options: SharedActionOptions): string => `via ${options.via}${options.binding === undefined ? "" : ` · chat binding #${options.binding}`}`;
const authModeTerms = (authority: { profile: ExecutionProfile; authMode: string | null }) =>
  `Agent permissions and limits\n${runtimeTerms(authority.profile)}\n${authority.authMode === "api-key" ? "Uses your API key; spend is charged to that account." : authority.authMode === "subscription" ? "Uses your subscription login." : ""}`;
const subagentDone = (done: { ok: true; said: string } | { ok: false; said: string }, href: string): ActionRunResult => {
  if (!done.ok) throw Error(done.said);
  return actionDone(done.said, href);
};
const findingSentDone = (sent: { ok: true; id: number; standing: string } | { ok: false; message: string }, task: string | null): ActionRunResult => {
  if (!sent.ok) throw Error(sent.message);
  const said = sent.standing === "with-person" ? `Finding #${sent.id} needs a person's decision on the task.`
    : sent.standing === "already-sent" ? `Finding #${sent.id} was already sent.`
    : sent.standing === "running" ? `Finding #${sent.id} sent to the running build.`
    : `Finding #${sent.id} goes to the next attempt.`;
  return actionDone(said, task === null ? undefined : `/t/${encodeURIComponent(task)}#findings`, task);
};

function requireApprovalBy(store: Store, who: VerifiedApprover, repo: string, now: Date, options: SharedActionOptions, drafted: SharedAction) {
  const by = approvalBy(store, who, repo, now, options, drafted);
  if (by.ok === false) throw Error(by.why);
  return by;
}

function incidentRepoOf(store: Store, id: number): string | null {
  const open = store.openIncidents().find(one => one.id === id);
  return open === undefined ? null : store.lookupRef(open.taskId)?.repo ?? null;
}

const REOPEN_REFUSED: Record<string, string> = {
  "unknown-task": "This task is not external work.", "not-latched": "The tracker never closed this: there is nothing to reopen.",
  "not-seen-open": "The tracker hasn't been seen open again since the close. Reopen it there first; the next sync notices.",
  claimed: "This task is being built right now.", held: "A hold stands: lift it first.", "question-open": "An unanswered question stands: answer or close it first.",
  "incident-open": "An unresolved incident stands: resolve it first.", "bad-state": "This task is not in a state reopen can take.",
};

function waitingRevision(store: Store, task: string, asked: unknown) {
  const ref = store.lookupRef(task);
  const waiting = ref === null ? [] : store.listPlanRevisions(ref.id).filter(one => one.status === "blocked");
  const found = asked === undefined ? (waiting.length === 1 ? waiting[0]! : null) : waiting.find(one => one.id === asked) ?? null;
  if (found === null) throw Error("That plan revision isn't waiting on a decision.");
  return found;
}

function familyWithin(store: Store, who: VerifiedApprover, task: string): void {
  if (familyInReach(store, who, task) === null) throw Error("This task's work reaches a project outside your access here.");
}

function coreTaskContext(store: Store, who: VerifiedApprover, task: string) {
  const ref = store.lookupRef(task)!, row = store.getTask(task)!, family = store.taskFamilyOf(task, who.repos, false);
  if (!row || !family || family.problem || family.current.id !== task) throw Error("Choose the current task.");
  const scope = store.getScope(task);
  return {
    ref, row, scope,
    title: `${CHAT_ACTIONS["scope_approve"].label}`,
    state: { task, updatedAt: row.updatedAt, taskState: row.state, scope, latest: store.runsFor(ref.id)[0]?.id ?? null } as Record<string, unknown>,
  };
}

function directChatRow(store: Store, chat: string, owner: string, repo: string, sql: string): Record<string, unknown> {
  const row = store.handle.prepare(sql).get(chat, owner) as Record<string, unknown> | undefined;
  if (row === undefined || String(row["repo"]) !== repo) throw Error("That Direct Chat is not available in this project.");
  return row;
}

function flowSettle(store: Store, flow: number, said: string, card: number | null, root: string | undefined, now: Date): ActionRunResult {
  const repo = store.getFlow(flow)?.repo;
  if (repo !== undefined) {
    try { advanceFlows(store, repo, now, root === undefined ? {} : { evidenceRoot: root }); } catch { /* the next worker pass retries */ }
  }
  const after = card === null ? null : store.getFlowCard(card);
  const filed = after !== null && after.task !== null && after.state === "active" ? " Its step filed a task under your usual approvals." : "";
  return actionDone(`${said}${filed}`, card === null ? `/flows/${flow}` : flowCardHref(flow, card));
}

function requireLiveSubagent(store: Store, id: number) {
  const mate = store.getSubagent(id);
  if (mate === null || mate.state === "removed") throw Error("That subagent is off the team.");
  return mate;
}

const skillPrepare = (ctx: PrepareCtx, build: (view: ReturnType<typeof skillsView>, state: Record<string, unknown>) => { title?: string; terms: string[] }): PreparedActionData => {
  const view = skillsView(ctx.store, ctx.repo, ctx.who.name);
  const state: Record<string, unknown> = { identity: view.identity, revision: view.revision, selection: view.selection, library: view.library.map(one => one.sha) };
  return { state, ...build(view, state) };
};

const skillToggleSpec = (operation: "skill_enable" | "skill_disable"): ActionSpec => ({
  prepare: ctx => skillPrepare(ctx, view => {
    const version = text(ctx.input, "version", 64);
    const matches = /^[a-f0-9]{20,64}$/.test(version) ? view.library.filter(one => one.sha.startsWith(version)) : [];
    if (matches.length !== 1) throw Error("Choose an exact skill version from get_skills.");
    const skill = matches[0]!;
    ctx.request["version"] = skill.sha;
    return {
      title: `${CHAT_ACTIONS[operation].label}: ${skill.name}`,
      terms: [
        `Version ${view.library.filter(one => one.sha.startsWith(skill.sha.slice(0, 20))).length === 1 ? skill.sha.slice(0, 20) : skill.sha}`,
        "Changes skills for future runs. Existing runs keep their saved versions.",
      ],
    };
  }),
  run: ({ store, payload, req, repo, actor, now }) => {
    changeSkills(store, {
      repo, actor, identity: String(payload.state["identity"]), revision: Number(payload.state["revision"]),
      action: operation.slice(6) as "enable" | "disable", sha: String(req["version"]),
    }, now);
    return actionDone(operation === "skill_enable" ? "Skill enabled for future runs." : "Skill disabled for future runs.");
  },
});

const knowledgeSpec = (
  operation: "knowledge_instructions" | "knowledge_save" | "knowledge_remove" | "knowledge_restore",
  buildTerms: (ctx: PrepareCtx, view: ReturnType<typeof knowledgeView>) => string[],
  said: string,
): ActionSpec => ({
  prepare: ctx => {
    const view = knowledgeView(ctx.store, ctx.repo, ctx.who.name);
    return {
      state: { identity: view.identity, revision: view.revision, knowledge: view.knowledge },
      terms: [...buildTerms(ctx, view), "Changes project knowledge for future runs. Existing runs retain their saved context."],
    };
  },
  run: ({ store, payload, req, repo, actor, now }) => {
    changeKnowledge(store, {
      repo, actor, identity: String(payload.state["identity"]), revision: Number(payload.state["revision"]),
      action: operation.slice(10) as "instructions" | "save" | "remove" | "restore",
      draft: Object.fromEntries(["instructions", "title", "content", "id"].filter(k => req[k] !== undefined).map(k => [k, req[k]])) as KnowledgeDraft,
      ...(req["restore"] === undefined ? {} : { restore: Number(req["restore"]) }),
    }, now);
    return actionDone(said);
  },
});

function triggerSnapshot(store: Store, flow: FlowRow, trigger: FlowTriggerRow, now: Date) {
  const grant = activeUnattendedGrant(store, flow.id, now);
  return { flow: flow.id, revision: flow.revision, trigger: trigger.id, state: trigger.state, updatedAt: trigger.updatedAt,
    config: hash(trigger.configJson), nextAt: trigger.nextAt, grant: grant?.digest ?? null };
}

const flowTriggerStateSpec = (operation: "flow_trigger_pause" | "flow_trigger_resume" | "flow_trigger_remove"): ActionSpec => ({
  prepare: ({ store, who, flowTarget, now }) => {
    const { flow, trigger } = flowTarget!;
    const config = trigger === null ? null : triggerConfigOf(trigger);
    if (trigger === null || config === null) throw Error("Choose a trigger from get_flows.");
    if (operation === "flow_trigger_pause" && trigger.state === "paused") throw Error("That trigger is already paused.");
    if (operation === "flow_trigger_resume" && trigger.state === "active") throw Error("That trigger is already on.");
    const state = triggerSnapshot(store, flow, trigger, now);
    return {
      state,
      title: `${operation === "flow_trigger_pause" ? "Pause" : operation === "flow_trigger_resume" ? "Turn on" : "Remove"} a trigger on ${flow.name}`,
      terms: [
        describeTrigger(config, store, who.name),
        operation === "flow_trigger_pause" ? "It stops adding cards until it's turned on again. Cards it already added stay."
          : operation === "flow_trigger_resume" ? "It starts new runs again, from its next time on."
          : `It stops adding cards for good${takesDeliveries(config) ? ", and its webhook address stops working" : ""}. Cards it already added stay.`,
      ],
    };
  },
  run: ({ store, req, actor, now, payload }) => {
    const trigger = store.getFlowTrigger(Number(req["trigger"]));
    const flow = trigger && store.getFlow(trigger.flow);
    const { shown: _shown, ...reviewed } = payload.state;
    if (!trigger || !flow || flow.repo !== payload.repo || flow.state !== "active" ||
        hash(triggerSnapshot(store, flow, trigger, now)) !== hash(reviewed))
      throw Error("This workflow changed. Review it again.");
    if (operation === "flow_trigger_remove") removeFlowTrigger(store, trigger, now, configDirOf(store), actor);
    else setFlowTriggerOn(store, trigger, operation === "flow_trigger_resume", now, actor);
    return actionDone(operation === "flow_trigger_remove" ? "Trigger removed." : operation === "flow_trigger_pause" ? "Trigger paused." : "Trigger on again.", `/flows/${trigger.flow}`);
  },
});

const flowCardSimpleSpec = (
  buildPrepare: (ctx: PrepareCtx, info: { flow: FlowRow; definition: FlowDefinition; card: FlowCardRow; at: FlowStage | undefined; state: Record<string, unknown> }) => { title: string; terms: string[] },
  exec: (ctx: RunCtx, card: FlowCardRow) => { ok: true; said: string } | { ok: false; message: string },
  settleAfter = false,
): ActionSpec => ({
  prepare: ctx => {
    const { flow, definition, card } = ctx.flowTarget!;
    if (card === null) throw Error("Choose a card from get_flows.");
    const state: Record<string, unknown> = { card: card.id, entry: card.entry, stage: card.stage };
    return { state, ...buildPrepare(ctx, { flow, definition, card, at: definition.stages.find(one => one.id === card.stage), state }) };
  },
  run: ctx => {
    const card = ctx.store.getFlowCard(Number(ctx.req["card"]))!;
    const done = exec(ctx, card);
    if (!done.ok) throw Error(done.message);
    return settleAfter ? flowSettle(ctx.store, card.flow, done.said, card.id, ctx.options.root, ctx.now) : actionDone(done.said, flowCardHref(card.flow, card.id));
  },
});

const flowDecisionSpec = (operation: "flow_card_approve" | "flow_card_send_back"): ActionSpec => flowCardSimpleSpec(
  ({ input, request, who }, { flow, definition, card, at }) => {
    if (at?.kind !== "approval") throw Error("That card isn't waiting for a decision.");
    const decider = deciderOf(at, flow);
    if (decider !== null && decider !== who.name) throw Error(`Only ${decider} decides here.`);
    const note = input["note"] === undefined ? "" : text(input, "note", TEXT_LIMITS.note).trim();
    const titleOf = (id: string | null) => definition.stages.find(one => one.id === id)?.title ?? null;
    if (note === "") delete request["note"]; else request["note"] = note;
    if (operation === "flow_card_approve") {
      return {
        title: `Approve ${quoted(card.title)}`,
        terms: [`${at.title}: approved. ${at.next === null ? "The card is done." : `It moves to ${titleOf(at.next)}.`}`, ...(note === "" ? [] : [`Note: ${note}`])],
      };
    }
    if (at.onFail === null) throw Error("This step has nowhere to send work back to.");
    if (note === "") throw Error("Say what should change.");
    const back = definition.stages.find(one => one.id === at.onFail);
    return {
      title: `Send ${quoted(card.title)} back`,
      terms: [
        `${at.title}: sent back to ${back?.title ?? at.onFail} with this note:\n${note}`,
        ...(back?.kind === "task" && card.primaryTask !== null ? ["It already has a result, so the build makes a revision of that same work, with your note."] : []),
      ],
    };
  },
  ({ store, req, actor, who, options, now }, card) => {
    const decided = decideFlowCard(store, { card: card.id, decision: operation === "flow_card_approve" ? "approve" : "send-back", note: typeof req["note"] === "string" ? req["note"] : null, actor, repos: who.repos, where: "Chat", ...(options.root === undefined ? {} : { evidenceRoot: options.root }) }, now);
    return decided.ok ? { ok: true, said: decided.said } : { ok: false, message: decided.message };
  },
  true,
);

const revisionSpec = (operation: "revision_accept" | "revision_reject"): ActionSpec => ({
  prepare: ({ store, input, request, root }) => {
    const task = String(input["task"]), revision = waitingRevision(store, task, input["revision"]);
    request["revision"] = revision.id;
    const artifact = store.getArtifact(revision.artifact);
    if (artifact === null || root === undefined) throw Error("The revised plan can't be read here.");
    const read = readVerifiedArtifact(root, artifact);
    if (!read.ok || artifact.truncated || artifact.redacted) throw Error("The revised plan couldn't be verified in full.");
    return {
      state: { task, revision: revision.id, artifact: artifact.sha256, authority: revision.authorityDigest },
      title: `${operation === "revision_accept" ? "Accept" : "Reject"} revision ${revision.revision} of this plan`,
      terms: [
        `Why the builder asked: ${revision.reason}`,
        `Changes: ${revision.changedFields.join(", ") || "the plan only"}${revision.authorityKind === "authority-change" ? ". This changes what was approved." : "."}`,
        `Plan:\n${read.content.toString("utf8")}`,
      ],
    };
  },
  run: ({ store, who, payload, drafted, req, actor, options, now }) => {
    const by = approvalBy(store, who, payload.repo, now, options, drafted);
    if (by.ok === false && operation !== "revision_reject") throw Error(by.why);
    const task = String(req["task"]), revision = waitingRevision(store, task, req["revision"]), accept = operation === "revision_accept";
    if (accept && by.ok && revision.authorityKind === "authority-change" && (!by.limits.fullAccess || by.limits.capMicrousd !== null)) {
      throw Error("This revision changes what was approved, beyond your chat approval limits. Open it in Toolroll.");
    }
    if (!store.resolvePlanRevision(revision.id, accept ? "applied" : "rejected", actor, now)) throw Error("That plan revision is no longer waiting on a decision.");
    store.releaseOwnedHold("revision", String(revision.id));
    return actionDone(accept ? "Revision accepted." : "Revision rejected.", undefined, task);
  },
});

const decisionStamp = (store: Store, repo: string) => {
  const stamp = store.handle.prepare("SELECT COALESCE(MAX(id),0) AS newest, COUNT(*) AS active FROM project_decision WHERE repo=? AND status='active'").get(repo);
  return { newest: Number(stamp?.["newest"] ?? 0), active: Number(stamp?.["active"] ?? 0) };
};

const ACTION_HANDLERS: Record<ChatAction, ActionSpec> = {
  // ---- Skills ----
  plugin_install: pluginInstallSpec(),
  skill_import: {
    prepare: ctx => skillPrepare(ctx, () => {
      if (ctx.input["files"] !== undefined && ctx.input["content"] !== undefined) throw Error("Choose one source for this skill.");
      const files = ctx.input["files"] === undefined
        ? [{ path: "SKILL.md", base64: Buffer.from(text(ctx.input, "content", 12000)).toString("base64") }]
        : (ctx.input["files"] as SkillFile[]);
      const skill = validateSkill(files, "Chat import");
      ctx.request["files"] = skill.files;
      delete ctx.request["content"];
      return {
        title: `Add ${skill.name}`,
        terms: ["Adds this version to your library. It will not be enabled automatically.", ...skill.files.map(file => `${file.path}\n${Buffer.from(file.base64, "base64").toString("utf8")}`)],
      };
    }),
    run: ({ store, repo, actor, req, now }) => {
      importSkill(store, repo, actor, req["files"] as SkillFile[], "Chat import", now);
      return actionDone("Skill added to the library.");
    },
  },
  skill_enable: skillToggleSpec("skill_enable"),
  skill_disable: skillToggleSpec("skill_disable"),
  skill_restore: {
    prepare: ctx => skillPrepare(ctx, (_view, state) => {
      const restore = integer(ctx.input, "restore");
      const selection = skillsVersion(ctx.store, ctx.repo, ctx.who.name, restore);
      state["restore"] = selection;
      return {
        terms: [
          `Restore skills version ${restore}. Future runs use this selection; existing runs keep their saved skills.`,
          ...Object.entries(selection).map(([name, choice]) => `${name}: ${choice.enabled ? "enabled" : "disabled"}\nVersion ${choice.sha}`),
        ],
      };
    }),
    run: ({ store, payload, req, repo, actor, now }) => {
      changeSkills(store, { repo, actor, identity: String(payload.state["identity"]), revision: Number(payload.state["revision"]), action: "restore", restore: Number(req["restore"]) }, now);
      return actionDone("Saved skills restored.");
    },
  },
  skill_test: {
    prepare: ctx => skillPrepare(ctx, view => {
      const version = text(ctx.input, "version", 64);
      const matches = /^[a-f0-9]{20,64}$/.test(version) ? view.library.filter(one => one.sha.startsWith(version)) : [];
      if (matches.length !== 1) throw Error("Choose an exact skill version from get_skills.");
      const skill = matches[0]!;
      ctx.request["version"] = skill.sha;
      const sample = text(ctx.input, "sample", 800);
      if (!/^[a-f0-9-]{36}$/.test(text(ctx.input, "nonce", 36))) throw Error("This test request has no saved identity.");
      return {
        title: `${CHAT_ACTIONS.skill_test.label}: ${skill.name}`,
        terms: [
          `Version ${view.library.filter(one => one.sha.startsWith(skill.sha.slice(0, 20))).length === 1 ? skill.sha.slice(0, 20) : skill.sha}`,
          `Sample request:\n${sample}\nCreates a report task under the existing approval rules.`,
        ],
      };
    }),
    run: ({ store, repo, actor, req, now }) => {
      const created = testSkill(store, { repo, actor, sha: String(req["version"]), sample: String(req["sample"]), nonce: String(req["nonce"]) }, now);
      return actionDone("Skill test created. Existing approval rules apply.", undefined, created.id);
    },
  },

  // ---- Knowledge ----
  knowledge_instructions: knowledgeSpec("knowledge_instructions", ({ input }) => [`Project instructions:\n${text(input, "instructions", 4000, true)}`], "Project knowledge saved."),
  knowledge_save: knowledgeSpec("knowledge_save", ({ input }, view) => {
    const line = `Reference: ${text(input, "title", 120)}\n${text(input, "content", 12000)}`;
    if (input["id"] !== undefined && !view.knowledge.references.some(one => one.id === input["id"])) throw Error("That reference is no longer available.");
    return [line];
  }, "Project knowledge saved."),
  knowledge_remove: knowledgeSpec("knowledge_remove", ({ input }, view) => {
    const reference = view.knowledge.references.find(one => one.id === text(input, "id", 20));
    if (!reference) throw Error("That reference is no longer available.");
    return [`Remove ${reference.title}\n${reference.content}`];
  }, "Reference removed."),
  knowledge_restore: knowledgeSpec("knowledge_restore", ({ store, repo, who, input }) => [
    `Restore version ${integer(input, "restore")}:\n${JSON.stringify(knowledgeVersion(store, repo, who.name, Number(input["restore"])), null, 2)}`,
  ], "Saved project knowledge restored."),

  // ---- Tools & Kits ----
  tool_add: {
    prepare: ({ store, repo, project, input, request }) => {
      const current = projectToolsOf(store, repo);
      const spec = toolSpecFromRequest(input);
      if (current.some(one => one.name === spec.name)) throw Error(`${project} already has a tool called ${spec.name}.`);
      for (const key of ["name", "command", "args", "url", "secrets", "about"]) delete request[key];
      if (input["catalog"] === undefined) Object.assign(request, { name: spec.name, ...(spec.transport === "http" ? { url: spec.url } : { command: spec.command, args: spec.args }), secrets: spec.secrets.map(one => one.name), about: spec.about });
      const needs = spec.secrets.filter(one => !one.optional).map(one => one.name);
      return {
        state: { tools: current.map(one => `${one.name}:${one.digest}`) },
        title: `Add ${spec.name} to ${project}`,
        terms: [
          spec.about, `Starts: ${toolCommandLine(spec)}`,
          "It runs on this computer with the same access as your builds. Work you approve from now on can use it; tasks approved earlier need approving again to use it.",
          needs.length > 0 ? `Needs ${needs.join(" and ")}. Set ${needs.length === 1 ? "it" : "them"} on the Tools page after adding, never in chat.` : "Test it on the Tools page after adding.",
        ],
      };
    },
    run: ({ store, repo, req, actor, now }) => {
      const added = addToolTo(store, repo, toolSpecFromRequest(req), req["catalog"] === undefined ? "the lead, confirmed by you" : "the common tools list", actor, now);
      if (!added.ok) throw Error(added.message);
      return actionDone("Tool added for work you approve from now on. Set any secrets it needs and test it on the Tools page.");
    },
  },
  tool_remove: {
    prepare: ({ store, repo, project, input }) => {
      const current = projectToolsOf(store, repo), name = text(input, "name", 40);
      if (!current.some(one => one.name === name)) throw Error(`${project} has no tool called ${name}.`);
      return { state: { tools: current.map(one => `${one.name}:${one.digest}`) }, title: `Remove ${name} from ${project}`, terms: ["Builds stop using it right away. Its stored secrets are deleted."] };
    },
    run: ({ store, repo, req, actor, now }) => {
      if (!removeToolFrom(store, repo, String(req["name"]), actor, now)) throw Error("That tool was already removed.");
      return actionDone("Tool removed from every build.");
    },
  },
  kit_setup: {
    prepare: ({ store, repo, project, input }) => {
      const kit = kitOf(String(input["kit"] ?? ""));
      if (kit === null) throw Error(`Choose a kit: ${KITS.map(one => one.id).join(", ")}.`);
      if (kitInstalled(store, kit, repo) !== null) throw Error(`${kit.name} is already set up in ${project}.`);
      const template = SUBAGENT_TEMPLATES.find(one => one.id === kit.subagent.template);
      return {
        state: {},
        title: `Set up ${kit.name} in ${project}`,
        terms: [kit.promise, `Adds ${kit.subagent.handle.charAt(0).toUpperCase()}${kit.subagent.handle.slice(1)} (${template?.label.toLowerCase() ?? "a subagent"}) and the ${kit.flowName} flow${kit.buttons.length === 0 ? "" : ` with its ${kit.buttons.map(one => `“${one.label}”`).join(" and ")} button`}. Nothing goes out without your approval.`],
      };
    },
    run: ({ store, req, repo, actor, now }) => {
      const kit = kitOf(String(req["kit"]))!;
      const made = setUpKitNow(store, kit, repo, actor, now, null);
      if (!made.ok) throw Error(made.said);
      return actionDone(`${made.said} Try it with a sample card from its page.`, `/kits/${kit.id}?repo=${encodeURIComponent(repo)}`);
    },
  },

  crew_enable: {
    prepare: ({store,who,input,turn}) => {
      const job = crewJob(store,who,input,turn);
      const choice = explainSetup(input,true);
      if (!choice.related) throw Error("Use crew chat when agents share files or depend on one another.");
      const title = publicChatText(job.title, 160);
      const original = title === job.title ? {} : { titleDigest: cardTermsDigest(job.title) };
      return { state:{...job,title,...original,setup:choice.snapshot}, title:"Turn on crew chat for "+title+"?",
        // The apps show the first three and keep the rest one tap away: why, what changes, the cost.
        terms:[choice.lines[0]!, "They share one chat, and you can read all of it.", choice.cost,
          "Tasks "+job.tasks.join(", "), "Work and approvals stay the same.", ...choice.lines.slice(1).filter(line=>line!==choice.cost)] };
    },
    run: ({store,who,id,req,repo,now}) => {
      const job = crewJob(store,who,req);
      if (store.getLeadProposal(id)?.thread!==job.thread) throw Error("This job belongs to another conversation.");
      const crew = new Crew(store);
      const board = job.board ?? crew.register({thread:job.thread,owner:who.name,repo,tasks:job.tasks,sweep:Number(req.sweep)},now);
      if (!crew.access(board,{kind:"person",name:who.name})) throw Error("This job is unavailable.");
      switchCrew(store,board,who.name,true,now);
      return actionDone("Crew chat is on.");
    },
  },

  // ---- Sweeps ----
  sweep_file: {
    prepare: ({ store, who, repo, project, input, request, now }) => {
      const sweepTitle = text(input, "title", 200).trim(), brief = text(input, "brief", 8000).trim();
      const items = Array.isArray(input["items"]) ? input["items"] as Record<string, unknown>[] : [];
      if (items.length < 2 || items.length > 20) throw Error("A sweep is 2 to 20 items. For one, propose a task.");
      if (input.communication === "crew" && items.length > defaultCrewSize) throw Error("Crew chat is for jobs with up to five agents.");
      const setup = input.communication ? explainSetup(input,input.communication==="crew") : null;
      const cleaned = items.map((one, index) => ({ title: text(one, "title", 200).trim(), item: text(one, "item", 4000).trim(), index }));
      const maxParallel = integer(input, "maxParallel");
      if (maxParallel < 1 || maxParallel > 8) throw Error("Run 1 to 8 at once.");
      request["title"] = sweepTitle; request["brief"] = brief; request["items"] = cleaned.map(({ title, item }) => ({ title, item }));
      const acceptance = Array.isArray(input["acceptance"]) ? input["acceptance"] as Record<string, unknown>[] : [];
      if (acceptance.length === 0) throw Error("A sweep needs a success test every item shares.");
      const children = sweepChildScopes(store, who, repo, brief, cleaned.map(({ title, item }) => ({ title, item })), input["acceptance"], now);
      const tests = acceptance.map((one, index) => `Success test ${index + 1}${typeof one["id"] === "string" ? ` (${one["id"]})` : ""}: ${String(one["statement"] ?? "")}${Array.isArray(one["evidence"]) ? ` — shown by ${(one["evidence"] as unknown[]).map(String).join(", ")}` : ""}`);
      return {
        state: { children: children.map(one => one.fingerprint), ...(setup && {setup:setup.snapshot}) },
        title: `Start a sweep in ${project}: ${sweepTitle}`,
        terms: [
          `${cleaned.length} tasks, each in its own worktree on its own branch, at most ${maxParallel} running at once, built directly (no separate planning step).`,
          ...(input.communication === "crew" ? ["Crew chat on. These tasks can share messages and file reservations. You can read direct messages."] :
            input.communication === "isolated" ? ["Each agent works separately. Crew chat stays off."] : []),
          ...(setup?.lines ?? []),
          `Shared rules for every item: ${brief}`,
          ...cleaned.map(one => `Item ${one.index + 1} — ${one.title}: ${one.item}`),
          `Each item's goal is the shared rules, then its own item, then: ${VERDICT_RULE}`,
          ...tests.map(line => `Every item — ${line}`),
          ...(children.every(one => one.runtime === children[0]!.runtime) ? [`Every item — ${children[0]!.runtime}`] : children.map((one, index) => `Item ${index + 1} — ${one.runtime}`)),
          ...children.map((one, index) => `Item ${index + 1} in full:\n${one.terms}`),
          "Confirming files all of them and approves each one's scope exactly as shown. An item that needs a second person, or that the project's rules keep from its requester, is filed and waits for its own approval.",
          "Each ends with a verdict (fixed, not reproducible, blocked or done) and the sweep's table shows them as they land.",
        ],
      };
    },
    run: ({ store, who, id, payload, drafted, options, now }) => {
      const done = fileSweep(store, who, id, payload, approvalBy(store, who, payload.repo, now, options, drafted), now);
      return actionDone(done.said, done.href);
    },
  },
  sweep_cancel_rest: {
    prepare: ({ store, who, repo, input, now }) => {
      const table = sweepTable(store, integer(input, "sweep"), now, who.repos);
      if (table === null || table.repo !== repo) throw Error("That sweep isn't one of yours.");
      const open = sweepOpen(store, table, now);
      if (open.length === 0) throw Error("Nothing in that sweep is still unfinished.");
      const running = open.filter(one => one.run !== null);
      return {
        state: { open },
        title: `Cancel the rest of ${table.title}`,
        terms: [`Cancels ${open.length - running.length} unfinished item${open.length - running.length === 1 ? "" : "s"}${running.length === 0 ? "" : ` and stops ${running.length} running build${running.length === 1 ? "" : "s"}`}: ${open.map(one => `${one.label} (${one.task})`).join(", ")}.`, "Finished results stay."],
      };
    },
    run: ({ store, who, payload, req, now }) => actionDone(cancelSweepRest(store, who.name, payload.state["open"] as SweepOpenItem[], now, "web"), `/sweeps/${Number(req["sweep"])}`),
  },

  // ---- Flows ----
  flow_create: {
    prepare: ({ store, who, repo, project, input, request }) => {
      const name = text(input, "name", 80).trim();
      const raw = input["definition"];
      if (raw && typeof raw === "object" && "draft" in raw) {
        if (input["trigger"] !== undefined || name !== input["name"]) throw Error("Review a single request without a scheduled start.");
        const { state, title, terms } = prepareDynamic(store, repo, name, raw, who.name);
        return { state, title, terms };
      }
      const definition = flowDrawingOf(store, input, repo);
      const elsewhere = crossProjectProblem(store, definition, { repo, owner: who.name });
      if (elsewhere !== null) throw Error(elsewhere);
      request["name"] = name; request["definition"] = definition;
      const terms = [...flowTerms(definition, null)];
      const state: Record<string, unknown> = { revision: 1, scripts: scriptVersions(store, repo, definition) };
      if (input["trigger"] !== undefined) {
        const draft = { id: 0, repo };
        const config = validateTriggerConfig(input["trigger"], { store, flow: draft, definition, actor: who.name });
        if (takesDeliveries(config)) throw Error("Webhook addresses are secrets, so they are set up on the flow's Triggers panel.");
        if (config.kind === "github") state["projectRemote"] = githubRepoOf(store, repo);
        request["trigger"] = config;
        if (config.kind === "schedule" && config.script !== undefined) state["triggerScript"] = store.flowScript(repo, config.script)?.digest ?? null;
        terms.push(`Starts cards from: ${flowReviewLabel(describeTrigger(config, store, who.name))}. Only what happens from now on counts.`, ...(config.kind === "schedule" ? scriptGets(config) : []));
      }
      return { state, title: `Create the ${flowReviewLabel(name)} workflow in ${flowReviewLabel(project)}`, terms };
    },
    run: ({ store, id: proposal, payload, req, actor, now }) => {
      if (payload.state["compiled"]) {
        const name = String(req["name"]), request = dynamicRequest.parse(req["definition"]);
        const review = prepareDynamic(store, payload.repo, name, request, actor);
        if (review.state.compiled !== payload.state["compiled"]) throw Error("Review the updated workflow.");
        if (request.chatUpdate) {
          const result = applyChatChange(store, actor, payload.repo, request.chatUpdate, now);
          return actionDone(result.said, "/flows/" + store.getFlowCard(request.chatUpdate.card)!.flow + "?card=" + request.chatUpdate.card);
        }
        if (request.replan) {
          const paused = store.getFlowCard(request.replan);
          if (!paused || !("paused" in review.state) || review.state.paused !== payload.state["paused"] || !cancelFlowCard(store, paused, actor, now).ok) throw Error("This workflow changed.");
        }
        const { flow, card } = startDynamic(store, payload.repo, name, actor, review, now, store.getLeadProposal(proposal)?.thread);
        return actionDone("Workflow started.", `/flows/${flow}?card=${card}`);
      }
      const id = store.transact(() => {
        const made = store.createFlow({ repo: payload.repo, name: String(req["name"]), definitionJson: JSON.stringify(req["definition"]), by: actor, words: "agent" }, now);
        if (req["trigger"] !== undefined) {
          const trigger = addFlowTriggerTo(store, store.getFlow(made)!, req["trigger"], actor, now, null, { words: "agent" });
          if (!trigger.ok) throw Error(trigger.message);
        }
        return made;
      });
      return actionDone("Flow created. Add cards to it here or on its canvas.", `/flows/${id}`);
    },
  },
  flow_starter: {
    prepare: ({ store, repo, project, input }) => {
      const starter = starterOf(String(input["starter"] ?? ""));
      if (starter === null) throw Error(`Choose a starter flow: ${STARTER_FLOWS.map(one => one.id).join(", ")}.`);
      if (starterFlowOf(store, starter, repo) !== null) throw Error(`${starter.name} is already on in ${project}.`);
      const blocked = startersFor(store, repo).find(one => one.id === starter.id)?.blocked ?? null;
      if (blocked !== null) throw Error(blocked);
      return { state: {}, title: `Switch on ${starter.name} in ${project}`, terms: [...starterTerms(store, starter, repo)] };
    },
    run: ({ store, payload, req, actor, now }) => {
      const switched = switchOnStarter(store, starterOf(String(req["starter"]))!, payload.repo, actor, now, configDirOf(store));
      if (!switched.ok) throw Error(switched.said);
      return actionDone(switched.said, `/flows/${switched.flow}`);
    },
  },
  flow_edit: {
    prepare: ({ store, who, repo, input, request, flowTarget }) => {
      const { flow, definition: before } = flowTarget!;
      const name = input["name"] === undefined ? flow.name : text(input, "name", 80).trim();
      const definition = input["definition"] === undefined ? before : flowDrawingOf(store, input, repo);
      const redrawn = flowDigest(definition) !== flowDigest(before);
      const elsewhere = crossProjectProblem(store, definition, flow, who.name);
      if (elsewhere !== null) throw Error(elsewhere);
      if (!redrawn && name === flow.name) throw Error("That's the flow as it is now.");
      Object.assign(request, { name, definition });
      const gifted = definition.stages.filter(one => scriptGets(one).length > 0);
      return {
        // What a script is given is agreed to for the script as it is now.
        state: { flow: flow.id, revision: flow.revision, ...(gifted.length > 0 ? { scripts: scriptVersions(store, repo, { ...definition, stages: gifted }) } : {}) },
        title: `Change the ${flowReviewLabel(flow.name)} flow`,
        terms: [...(name !== flow.name ? [`Renames it to ${flowReviewLabel(name)}.`] : []), ...(redrawn ? flowTerms(definition, before) : [])],
      };
    },
    run: ({ store, payload, req, actor, options, now }) => {
      const flow = Number(payload.state["flow"]);
      if (!store.saveFlow(flow, { name: String(req["name"]), definitionJson: JSON.stringify(req["definition"]), sawRevision: Number(payload.state["revision"]), by: actor, words: "agent" }, now)) {
        throw Error("Someone changed this flow. Ask for a fresh proposal.");
      }
      return flowSettle(store, flow, "Flow saved.", null, options.root, now);
    },
  },
  flow_card_add: {
    prepare: ({ store, input, request, flowTarget }) => {
      const { flow, definition } = flowTarget!;
      const words = flowCardText(input["title"], input["description"]);
      if ("problem" in words) throw Error(words.problem);
      if (words.title !== String(input["title"]).trim() || (words.description ?? "") !== String(input["description"] ?? "").trim())
        throw Error("Shorten the title or details so the whole run can be shown.");
      const stage = flowZoneOf(definition, input, definition.start);
      Object.assign(request, { title: words.title, zone: stage.id });
      if (words.description === null) delete request["description"]; else request["description"] = words.description;
      return {
        state: { flow: flow.id, revision: flow.revision, drawing: flowDigest(definition), scripts: scriptVersions(store, flow.repo, definition),
          starts: hash(store.flowTriggers(flow.id).map(row => [row.id, row.state, row.configJson])) },
        title: `Add ${flowReviewLabel(words.title)} to ${flowReviewLabel(flow.name)}`,
        terms: [[flowReviewLabel(words.title), ...(words.description ? [flowReviewDetails(words.description)] : [])].join("\n"),
          `Starts in ${flowReviewLabel(stage.title)}: ${FLOW_KIND_WORDS[stage.kind].about}`],
      };
    },
    run: ({ store, req, actor, options, now, payload }) => {
      const flow = store.getFlow(Number(req["flow"]));
      if (!flow || flow.repo !== payload.repo || flow.state !== "active" || flow.revision !== payload.state["revision"])
        throw Error("This workflow changed. Review it again.");
      const added = addCardToFlow(store, flow, { title: req["title"], description: req["description"] ?? null, stage: String(req["zone"]) }, actor, now);
      if (!added.ok) throw Error(added.message);
      return flowSettle(store, flow.id, added.said, added.card, options.root, now);
    },
  },
  flow_card_move: flowCardSimpleSpec(
    ({ input, request }, { definition, card, at }) => {
      const stage = flowZoneOf(definition, input, null);
      if (stage.id === card.stage) throw Error(`It's already in ${stage.title}.`);
      request["zone"] = stage.id;
      return { title: `Move ${quoted(card.title)} to ${stage.title}`, terms: [`From ${at?.title ?? "its zone"} to ${stage.title}.`, `${stage.title}: ${FLOW_KIND_WORDS[stage.kind].about}`] };
    },
    ({ store, req, actor, now }, card) => moveCardInFlow(store, card, String(req["zone"]), actor, now),
    true,
  ),
  flow_card_approve: flowDecisionSpec("flow_card_approve"),
  flow_card_send_back: flowDecisionSpec("flow_card_send_back"),
  flow_card_choose: flowCardSimpleSpec(
    ({ input, request, who }, { flow, definition, card, at, state }) => {
      if (at?.kind !== "choose") throw Error("That card isn't waiting for a choice.");
      const person = flowPersonOf(card, flow);
      if (person !== who.name) throw Error(`Only ${person} chooses here.`);
      const titleOf = (id: string) => definition.stages.find(one => one.id === id)?.title ?? id;
      if (input["choice"] !== undefined && input["choice"] !== null) {
        const option = Number.isSafeInteger(input["choice"]) ? (at.options ?? [])[Number(input["choice"]) - 1] : undefined;
        if (option === undefined) throw Error(`Choose one of its ${(at.options ?? []).length} options, by number.`);
        delete request["note"];
        Object.assign(state, { label: option.label, to: option.to });
        return {
          title: `Choose “${option.label}” for ${quoted(card.title)}`,
          terms: [option.to === "end" ? `${at.title}: “${option.label}”. The card is closed as Ignored.` : `${at.title}: “${option.label}”. It moves to ${titleOf(option.to)}.`],
        };
      }
      const note = input["note"] === undefined ? "" : text(input, "note", TEXT_LIMITS.note).trim(), target = replyTarget(at);
      if (target === null) throw Error("This step takes one of its options, not a reply.");
      if (note === "") throw Error("Say what you'd change, or choose an option by number.");
      request["note"] = note; state["to"] = target;
      return { title: `Reply on ${quoted(card.title)}`, terms: [`${at.title}: your reply goes to ${titleOf(target)} as its note:\n${note}`] };
    },
    ({ store, payload, req, actor, who, options, now }, card) => {
      const bound = payload.state;
      if (typeof bound["to"] !== "string" || (Number.isSafeInteger(req["choice"]) && typeof bound["label"] !== "string")) {
        return { ok: false, message: "Those options changed since; nothing was changed. Ask for a fresh proposal." };
      }
      const chosen = chooseFlowCard(store, {
        card: card.id, entry: Number(bound["entry"]), choice: Number.isSafeInteger(req["choice"]) ? Number(req["choice"]) - 1 : null,
        ...(typeof bound["label"] === "string" ? { label: bound["label"] } : {}), to: bound["to"],
        note: typeof req["note"] === "string" ? req["note"] : null, actor, where: "chat", repos: who.repos, ...(options.root === undefined ? {} : { evidenceRoot: options.root }),
      }, now);
      return chosen.ok ? { ok: true, said: chosen.said } : { ok: false, message: chosen.message };
    },
    true,
  ),
  flow_card_cancel: flowCardSimpleSpec(
    (_ctx, { card }) => ({ title: `Take ${quoted(card.title)} out of the flow`, terms: ["The card leaves the flow. Any tasks it filed stay as they are."] }),
    ({ store, actor, now }, card) => cancelFlowCard(store, card, actor, now),
    true,
  ),
  flow_card_comment: flowCardSimpleSpec(
    ({ store, input, request }, { flow, card }) => {
      const people = flowPeople(store, flow.repo).filter(name => seesFlow(flow, name));
      const note = text(input, "note", TEXT_LIMITS.note).trim(), mentions = mentionsIn(note, people);
      request["note"] = note;
      return {
        title: `Comment on ${quoted(card.title)}`,
        terms: [note, mentions.length === 0 ? "Its owner and followers hear about it." : `${mentions.join(" and ")} ${mentions.length === 1 ? "is" : "are"} pinged; its owner and followers hear about it too.`],
      };
    },
    ({ store, req, actor, now }, card) => commentOnFlowCard(store, card, actor, req["note"], now),
  ),
  flow_card_assign: flowCardSimpleSpec(
    ({ store, input, request, who, flowTarget }, { card, state }) => {
      const people = flowPeople(store, flowTarget!.flow.repo);
      const said = input["owner"] === null || input["owner"] === undefined ? "" : text(input, "owner", 64).trim();
      const owner = said === "" ? null : people.find(one => one.toLowerCase() === said.toLowerCase()) ?? null;
      if (said !== "" && owner === null) throw Error(`No one called ${said} can work on this project.`);
      if (owner === card.owner) throw Error(owner === null ? "It has no owner already." : `${owner === who.name ? "You already own" : `${owner} already owns`} it.`);
      request["owner"] = owner; state["owner"] = card.owner;
      return {
        title: owner === null ? `Leave ${quoted(card.title)} without an owner` : `Make ${owner === who.name ? "you" : owner} the owner of ${quoted(card.title)}`,
        terms: [owner === null ? "No one owns it; its followers still hear about it." : `${owner === who.name ? "You" : owner} will hear when it needs ${owner === who.name ? "you" : "them"}, is sent back, fails or finishes.`],
      };
    },
    ({ store, req, actor, now }, card) => assignFlowCard(store, card, typeof req["owner"] === "string" ? req["owner"] : null, actor, now),
  ),
  flow_card_watch: flowCardSimpleSpec(
    ({ input, request }, { card }) => {
      const watching = input["watching"] !== false;
      request["watching"] = watching;
      return { title: `${watching ? "Follow" : "Stop following"} ${quoted(card.title)}`, terms: [watching ? "You'll hear when it moves, is commented on, or finishes." : "You won't hear about it unless someone mentions you."] };
    },
    ({ store, req, actor, now }, card) => watchFlowCard(store, card, actor, req["watching"] !== false, now),
  ),
  flow_script_save: {
    prepare: ({ store, repo, project, input, request }) => {
      const draft = validateScript((input["script"] ?? {}) as Record<string, unknown>);
      const current = store.flowScript(repo, draft.name);
      if (current !== null && current.digest === scriptDigest(draft) && current.about === draft.about) throw Error(`${draft.name} is already saved exactly like that.`);
      request["script"] = draft;
      const language = draft.language === "python" ? "Python" : draft.language === "node" ? "Node" : "Shell";
      return {
        state: { current: current?.digest ?? null, version: current?.version ?? 0 },
        title: `${current === null ? "Save" : "Update"} the ${draft.name} script in ${project}`,
        terms: [
          `${draft.name}: ${draft.about}`, draft.file === null ? draft.body : `Runs the project's file ${draft.file}`,
          `${language}, with no AI, for up to ${draft.timeoutMinutes} minutes, whenever a card reaches a zone that runs it (or a schedule does). It gets the card as data; what it prints is passed on.${current === null ? "" : ` Replaces version ${current.version} everywhere it's used.`}`,
          ...scriptGiven(store, repo, draft.name).map(one => flowReviewLabel(one)),
        ],
      };
    },
    run: ({ store, payload, req, actor, now }) => {
      const saved = saveScript(store, payload.repo, req["script"] as Record<string, unknown>, actor, now);
      if (!saved.ok) throw Error(saved.message);
      const first = store.listFlows([payload.repo]).find(flow => seesFlow(flow, actor));
      return actionDone(saved.said, first === undefined ? "/flows" : `/flows/${first.id}`);
    },
  },
  flow_trigger_add: {
    prepare: ({ store, who, input, request, flowTarget }) => {
      const { flow, definition } = flowTarget!;
      const config = validateTriggerConfig(input["trigger"], { store, flow, definition, actor: who.name });
      if (takesDeliveries(config)) throw Error("Webhook addresses are secrets, so they are set up on the flow's Triggers panel. From chat, use a trigger that is checked every 2 minutes.");
      request["trigger"] = config;
      const zone = definition.stages.find(one => one.id === (config.zone ?? definition.start))?.title ?? "the first zone";
      const script = config.kind === "schedule" && config.script !== undefined ? config : null;
      const terms = [describeTrigger(config, store, who.name), ...(script === null ? [] : scriptGets(script)), `Cards start in ${zone}.`];
      if (config.kind === "github" && config.from === "anyone") terms.push("Anyone who can open one there can write what the agent reads.");
      if (config.kind === "linear" && readLinearKey(configDirOf(store)) === null) terms.push("It needs a Linear API key, saved on the flow's Triggers panel (never in chat).");
      if (config.kind === "github" || config.kind === "linear") terms.push("Only what happens from now on counts; nothing already there is added.");
      terms.push("Work a card starts still waits for your usual approvals.");
      return { state: { flow: flow.id, revision: flow.revision, ...(script?.secrets === undefined ? {} : { script: store.flowScript(flow.repo, script.script!)?.digest ?? null }) }, title: `Add a trigger to ${flow.name}`, terms };
    },
    run: ({ store, req, actor, now }) => {
      const flow = store.getFlow(Number(req["flow"]))!;
      const made = addFlowTriggerTo(store, flow, req["trigger"], actor, now, null, { words: "agent" });
      if (!made.ok) throw Error(made.message);
      return actionDone("Trigger added.", `/flows/${flow.id}`);
    },
  },
  flow_trigger_pause: flowTriggerStateSpec("flow_trigger_pause"),
  flow_trigger_resume: flowTriggerStateSpec("flow_trigger_resume"),
  flow_trigger_remove: flowTriggerStateSpec("flow_trigger_remove"),
  flow_browser: {
    prepare: ({ store, who, project, flowTarget }) => {
      const { flow } = flowTarget!, view = browserViewOf(store, flow);
      if (view === null) throw Error(`No zone in ${flow.name} says it starts a browser. Mark its script zone first (edit the flow), then propose this.`);
      if (store.accountOf(who.name)?.projects !== null) throw Error("Allowing browser use needs an account with access to every project.");
      if (view.status === "allowed") throw Error(`${view.words}.`);
      if (view.digest === null) throw Error(view.problem ?? "This flow's browser zones can't be approved as they are.");
      return {
        state: { flow: flow.id, revision: flow.revision, digest: view.digest },
        title: `Allow browser use in ${flow.name}`,
        terms: [`Flow: ${flow.name} · project ${project}`, ...view.zones.map(zone => `${zone.title} runs ${zone.script} v${zone.version}\nScript ${zone.digest.slice(0, 12)}`), "Each run of these zones starts a headless Chromium.", ...view.terms],
      };
    },
    run: ({ store, who, payload, drafted, actor, options, reviewProof, now }) => {
      const flow = Number(payload.state["flow"]);
      requireApprovalBy(store, who, payload.repo, now, options, drafted);
      const signed = signFlowBrowser(store, { flow, signer: actor, proof: reviewProof, sawDigest: String(payload.state["digest"] ?? ""), console: { generation: who.generation } }, now);
      if (!signed.ok) throw Error(signed.message);
      return actionDone("Browser allowed. Its browser zones can start Chromium now.", `/flows/${flow}`);
    },
  },
  flow_browser_off: {
    prepare: ({ store, flowTarget }) => {
      const { flow } = flowTarget!;
      if (browserViewOf(store, flow) === null) throw Error(`No zone in ${flow.name} says it starts a browser. Mark its script zone first (edit the flow), then propose this.`);
      const grant = liveBrowserGrant(store, flow.id);
      if (grant === null) throw Error(`Browser use isn't allowed for ${flow.name}.`);
      return { state: { flow: flow.id, grant: grant.id }, title: `Turn off browser use in ${flow.name}`, terms: [`${flow.name}'s browser zones stop and wait until a person allows browser use again.`] };
    },
    run: ({ store, payload, actor, now }) => {
      const flow = Number(payload.state["flow"]);
      if (!revokeFlowBrowser(store, flow, actor, now)) throw Error("Browser use was already off.");
      return actionDone("Browser turned off. Its browser zones wait until someone allows it again.", `/flows/${flow}`);
    },
  },
  flow_archive: {
    prepare: ({ flowTarget }) => ({ state: { flow: flowTarget!.flow.id, revision: flowTarget!.flow.revision }, title: `Archive ${flowTarget!.flow.name}`, terms: ["Takes this flow off the list. Its triggers stop starting cards."] }),
    run: ({ store, req, actor, now }) => { store.archiveFlow(Number(req["flow"]), actor, now); return actionDone("Flow archived.", "/flows"); },
  },
  flow_unattended: {
    prepare: ({ store, who, input, flowTarget }) => {
      const flow = flowTarget!.flow;
      const asked = parseUnattendedAsk({ days: input["days"], budget: input["budget"], runs: input["runs"], include: input["include"] });
      if (!asked.ok) throw Error(asked.message);
      const problem = unattendedSignProblem(store, flow, who.name);
      if (problem !== null) throw Error(problem);
      const candidates = unattendedCandidates(store, flow.id), include = asked.ask.include ?? [];
      const covered = candidates.filter(one => one.optional === null || include.includes(one.id));
      if (include.some(id => !candidates.some(one => one.id === id))) throw Error("Name schedules from this flow's own list.");
      if (covered.length === 0) throw Error("Choose a schedule to include: this flow's schedules bring in outside content, so none is covered unless you pick it.");
      const repos = [...new Set([flow.repo, ...workReposOf(flow)])];
      if (repos.some(one => !who.repos.includes(one) || !store.accountCanAccess(who.name, one))) throw Error("This flow files work in a project outside your access here.");
      return {
        state: { flow: flow.id, revision: flow.revision, schedules: candidatesDigestOf(candidates), ask: asked.ask, repos },
        title: `Let ${flow.name} run on its own`,
        terms: [...unattendedHeadWords(who.name, FLOW_ACCEPTANCE), `Works in: ${repos.map(one => basename(one)).join(", ")}`, unattendedCoverWords(covered), ...covered.flatMap(one => one.optional === null ? [] : [`${one.words}: ${one.optional}`]), ...unattendedLimitWords(asked.ask.budgetMicrousd, asked.ask.dailyRunCap), ...UNATTENDED_RULE_WORDS, ...flowOptionLines(flow.definitionJson), `It ends after ${asked.ask.days} ${asked.ask.days === 1 ? "day" : "days"}.`],
      };
    },
    run: ({ store, who, payload, drafted, req, actor, options, now }) => {
      requireApprovalBy(store, who, payload.repo, now, options, drafted);
      const ask = payload.state["ask"] as UnattendedAsk;
      for (const r of payload.state["repos"] as string[]) {
        const here = requireApprovalBy(store, who, r, now, options, drafted);
        if (here.limits.capMicrousd !== null && (ask.budgetMicrousd === null || ask.budgetMicrousd > here.limits.capMicrousd)) {
          throw Error("This has a higher attempt limit than your chat approval setting allows.");
        }
      }
      const signed = sealUnattended(store, { flow: Number(req["flow"]), signer: actor, ask, sawRevision: Number(payload.state["revision"]), sawSchedules: String(payload.state["schedules"]), road: approvalRoad(options) }, now);
      if (!signed.ok) throw Error(signed.message);
      return actionDone(`Runs on its own until ${untilWords(signed.grant.absoluteExpiry)}.`, `/flows/${Number(req["flow"])}`);
    },
  },
  flow_unattended_off: {
    prepare: ({ store, flowTarget, now }) => {
      const flow = flowTarget!.flow, grant = activeUnattendedGrant(store, flow.id, now);
      if (grant === null) throw Error(`${flow.name} isn't running on its own.`);
      return { state: { flow: flow.id, grant: grant.id }, title: `Stop ${flow.name} running on its own`, terms: ["New cards wait for a person again."] };
    },
    run: ({ store, req, actor, now }) => {
      if (!revokeUnattended(store, Number(req["flow"]), actor, now)) throw Error("It wasn't running on its own.");
      return actionDone("It no longer runs on its own. New cards wait for a person.", `/flows/${Number(req["flow"])}`);
    },
  },

  // ---- Subagents ----
  subagent_create: {
    prepare: ({ store, repo, project, input, request }) => {
      const template = SUBAGENT_TEMPLATES.find(one => one.id === input["template"]);
      const given = typeof input["soul"] === "string" && input["soul"].trim() !== "" ? text(input, "soul", SOUL_CHARS) : null;
      if ((template === undefined) === (given === null)) throw Error("Start from a template, or write the whole soul file, not both.");
      let soul = given ?? template!.soul;
      if (typeof input["name"] === "string" && input["name"].trim() !== "") soul = renamedSoul(soul, text(input, "name", 40));
      const read = parseSoul(soul);
      if (!read.ok) throw Error(read.problem);
      if (store.subagentByHandle(repo, handleOf(read.soul.name)) !== null) throw Error(`There's already a subagent called ${read.soul.name} in ${project}.`);
      Object.assign(request, { soul }); delete request["template"]; delete request["name"];
      return {
        state: { handle: handleOf(read.soul.name) },
        title: `Add ${subagentLabel(read.soul)} to the team in ${project}`,
        terms: [soul.trim(), `${read.soul.name} decides only within these rules and asks you when they say to. Subagents never approve code tasks or merges.`],
      };
    },
    run: ({ store, payload, req, actor, now }) => {
      const made = createSubagentFrom(store, { repo: payload.repo, soul: String(req["soul"]), by: actor }, now);
      if (!made.ok) throw Error(made.said);
      return actionDone(made.said, `/settings/lead/subagents/${made.id}`);
    },
  },
  subagent_soul: {
    prepare: ({ input, subagentTarget }) => {
      const mate = subagentTarget!, soul = text(input, "soul", SOUL_CHARS), read = parseSoul(soul);
      if (!read.ok) throw Error(read.problem);
      if (handleOf(read.soul.name) !== mate.handle) throw Error("Keep the subagent's name; make a new subagent for another name.");
      if (soul.trim() === mate.soul.trim()) throw Error("That's already its soul file.");
      return { state: { version: mate.version }, title: `Update ${subagentLabel(read.soul)}'s soul file`, terms: [soul.trim(), `Replaces version ${mate.version}. Its next turn reads this.`] };
    },
    run: ({ store, payload, req, actor, now }) => {
      const mate = requireLiveSubagent(store, Number(req["subagent"]));
      if (mate.version !== payload.state["version"]) throw Error("Someone changed its soul file since. Ask for a fresh proposal.");
      return subagentDone(saveSoul(store, mate, String(req["soul"]), actor, now), `/settings/lead/subagents/${mate.id}`);
    },
  },
  subagent_state: {
    prepare: ({ input, subagentTarget }) => {
      const mate = subagentTarget!, wanted = input["state"];
      if (wanted !== "active" && wanted !== "paused" && wanted !== "removed") throw Error("Choose pause, resume or remove.");
      return {
        state: { state: mate.state },
        title: `${wanted === "paused" ? "Pause" : wanted === "active" ? "Resume" : "Remove"} ${labelOf(mate)}`,
        terms: [wanted === "paused" ? "Its decisions go to people and the zones it handles wait until you resume it." : wanted === "active" ? "It picks up its zones' cards again." : "It leaves the team: zones that name it go to people."],
      };
    },
    run: ({ store, req, actor, now }) => {
      const mate = requireLiveSubagent(store, Number(req["subagent"]));
      return subagentDone(setSubagentState(store, mate, req["state"] as "active" | "paused" | "removed", actor, now), req["state"] === "removed" ? "/settings/lead/subagents" : `/settings/lead/subagents/${mate.id}`);
    },
  },
  subagent_note: {
    prepare: ({ input, request, subagentTarget }) => {
      const mate = subagentTarget!, note = cleanMemory(text(input, "note", 1000));
      if (!note.ok) throw Error(note.said);
      request["note"] = note.text;
      return { state: { subagent: mate.id }, title: `Tell ${nameOf(mate)}`, terms: [note.text, "It keeps this in its memory: every turn reads the latest ten things people told it."] };
    },
    run: ({ store, req, actor, now }) => {
      const mate = requireLiveSubagent(store, Number(req["subagent"]));
      return subagentDone(tellSubagent(store, mate, String(req["note"]), actor, now), `/settings/lead/subagents/${mate.id}`);
    },
  },
  subagent_ask: {
    prepare: ({ input, request, subagentTarget }) => {
      const mate = subagentTarget!, asked = text(input, "text", 4000).replace(/\r\n?/g, "\n").trim();
      if (asked === "") throw Error(`Say what to ask ${nameOf(mate)}.`);
      if (mate.state !== "active") throw Error(`${nameOf(mate)} is paused. Resume it first.`);
      request["text"] = asked;
      return {
        state: { subagent: mate.id, version: mate.version },
        title: `Ask ${nameOf(mate)}`,
        terms: [asked, `${nameOf(mate)} works on it within its own rules and tools, asks you first where they say to, and its answer comes back to you. It never approves code tasks or merges.`],
      };
    },
    run: ({ store, payload, req, actor, now }) => {
      const mate = requireLiveSubagent(store, Number(req["subagent"]));
      if (mate.version !== payload.state["version"]) throw Error("Someone changed its soul file since. Ask for a fresh proposal.");
      const asked = askSubagent(store, mate, { who: actor, via: "the lead" }, String(req["text"]), now);
      return subagentDone(asked, asked.ok ? asked.link.path : "");
    },
  },
  subagent_answer: {
    prepare: ({ store, who, input, request, questionTarget }) => {
      const question = questionTarget!;
      if (question.state !== "open") throw Error("That question was already answered.");
      if (question.askedOf !== who.name) throw Error(`Only ${question.askedOf} can answer this one.`);
      const choice = typeof input["choice"] === "string" ? question.options.find(one => one.id === input["choice"] || one.label.toLowerCase() === String(input["choice"]).trim().toLowerCase()) ?? null : null;
      const said = typeof input["text"] === "string" ? text(input, "text", 2000).trim() : "";
      if (choice === null && said === "") throw Error("Pick one of its options or say the answer.");
      Object.assign(request, { choice: choice?.id ?? null, text: said || null });
      const subagentOf = store.getSubagent(question.subagent);
      return { state: { question: question.id }, title: `Answer ${subagentOf === null ? "the subagent" : nameOf(subagentOf)}`, terms: [question.question, `Your answer: ${[choice?.label, said].filter(Boolean).join(" — ")}`] };
    },
    run: ({ store, req, actor, now }) => {
      const question = store.subagentQuestion(Number(req["question"]));
      return subagentDone(
        answerSubagentQuestion(store, Number(req["question"]), { choice: req["choice"] === null ? null : String(req["choice"]), text: req["text"] === null ? null : String(req["text"]), by: actor, via: "chat" }, now),
        question === null ? "/settings/lead/subagents" : `/settings/lead/subagents/${question.subagent}`,
      );
    },
  },
  subagent_tools: {
    prepare: ({ store, repo, project, input, subagentTarget }) => {
      const mate = subagentTarget!, tool = text(input, "tool", 40), change = input["change"];
      const grant = store.subagentGrant(mate.id, tool), name = nameOf(mate), grants = store.subagentGrants(mate.id);
      const uses = grants.length === 0 ? ` ${name} doesn't use any tools yet.` : ` ${name} uses ${grants.map(one => `${one.tool} (actions: ${one.actions.map(each => each.name).join(", ")})`).join("; ")}.`;
      if (change === "grant") {
        const found = projectToolsOf(store, repo).find(one => one.name === tool), named = projectToolsOf(store, repo).map(one => one.name);
        if (found === undefined) throw Error(`${project} has no tool called ${tool}.${named.length === 0 ? " Add it on the Tools page first." : ` Its tools: ${named.join(", ")}.`}${uses}`);
        if (grant !== null) throw Error(`${name} can already use ${tool}.`);
        if ((found.lastTest?.tools ?? []).length === 0) throw Error(`${tool} hasn't said what it can do yet. Test it on the Tools page first.`);
        throw Error(`Giving ${name} a tool takes your password. Open ${name}'s page in Toolroll, then Tools → Let ${name} use ${tool}.`);
      }
      if (change === "revoke") {
        if (grant === null) throw Error(`${name} doesn't use a tool called ${tool}.${uses}`);
        return { state: { rules: JSON.stringify(grant.rules) }, title: `Stop ${name} using ${tool}`, terms: ["Calls waiting for your approval are cancelled."] };
      }
      if (change === "rule") {
        if (grant === null) throw Error(`${name} doesn't use a tool called ${tool}.${uses}`);
        const action = text(input, "action", 64);
        const limit = input["limitField"] === undefined || input["limitField"] === null || input["limitField"] === "" ? null : { field: input["limitField"], over: input["limitOver"] };
        const checked = checkRule(grant, action, { use: input["use"], limit, undo: input["undoWith"] ?? grant.rules[action]?.undo ?? "" });
        if (!checked.ok) throw Error(checked.said);
        const info = grant.actions.find(one => one.name === action)!;
        if (ruleLoosens(grant.rules[action] ?? defaultRule(info), checked.rule)) throw Error(`Letting ${name} do more with ${action} on its own takes your password. Change the rule on ${name}'s page in Toolroll.`);
        return {
          state: { rules: JSON.stringify(grant.rules) },
          title: `${name}: ${action} — ${ruleWords(checked.rule)}`,
          terms: [`${tool} → ${action}: ${ruleWords(checked.rule)}.`, `Was: ${ruleWords(grant.rules[action] ?? { use: "ask" })}.`, ...(checked.rule.undo === undefined ? [] : [`A person can undo it with ${checked.rule.undo}, called with the same input.`])],
        };
      }
      throw Error("Choose grant, revoke or rule.");
    },
    run: ({ store, payload, req, actor, now }) => {
      const mate = requireLiveSubagent(store, Number(req["subagent"])), tool = String(req["tool"]), grant = store.subagentGrant(mate.id, tool);
      if ((grant === null ? "" : JSON.stringify(grant.rules)) !== payload.state["rules"]) throw Error("Someone changed its tools since. Ask for a fresh proposal.");
      if (req["change"] === "grant") throw Error("Giving a subagent a tool takes your password. Do it on its page in Toolroll.");
      const done = req["change"] === "revoke" ? revokeTool(store, mate, tool, actor, now)
        : setToolRules(store, mate, tool, { [String(req["action"])]: { use: req["use"], limit: req["limitField"] === undefined || req["limitField"] === null || req["limitField"] === "" ? null : { field: req["limitField"], over: req["limitOver"] }, undo: req["undoWith"] ?? grant?.rules[String(req["action"])]?.undo ?? "" } }, actor, now);
      return subagentDone(done, `/settings/lead/subagents/${mate.id}#tools`);
    },
  },
  subagent_memory: {
    prepare: ({ store, input, request, subagentTarget }) => {
      const mate = subagentTarget!, memory = store.subagentMemory(integer(input, "memory"));
      if (memory === null || memory.subagent !== mate.id) throw Error(`${nameOf(mate)} doesn't remember that any more.`);
      if (input["change"] === "forget") return { state: { text: memory.text }, title: `${nameOf(mate)} forgets: ${memory.text.slice(0, 60)}`, terms: [memory.text] };
      if (input["change"] === "edit") {
        const clean = cleanMemory(text(input, "text", 400));
        if (!clean.ok) throw Error(clean.said);
        request["text"] = clean.text;
        return { state: { text: memory.text }, title: `Change what ${nameOf(mate)} remembers`, terms: [`Was: ${memory.text}`, `Now: ${clean.text}`] };
      }
      throw Error("Choose edit or forget.");
    },
    run: ({ store, payload, req, actor, now }) => {
      const mate = requireLiveSubagent(store, Number(req["subagent"])), memory = store.subagentMemory(Number(req["memory"]));
      if (memory === null || memory.text !== payload.state["text"]) throw Error("That memory changed since. Ask for a fresh proposal.");
      const done = req["change"] === "forget" ? forgetMemory(store, mate, memory.id, actor, now) : editMemory(store, mate, memory.id, String(req["text"]), actor, now);
      return subagentDone(done, `/settings/lead/subagents/${mate.id}#memory`);
    },
  },
  subagent_routine: {
    prepare: ({ store, input, request, subagentTarget }) => {
      const mate = subagentTarget!, name = nameOf(mate);
      if (input["change"] === "add") {
        const schedule = routineSchedule(text(input, "schedule", 80));
        if (schedule === null) throw Error("Say the schedule like “weekdays 09:00”, “daily 17:00 Europe/London”, “monday 09:00” or “every 2 hours”.");
        const what = text(input, "text", 200).replace(/\s+/g, " ").trim();
        if (what === "") throw Error("Say what it should do each time.");
        Object.assign(request, { schedule, text: what });
        return { state: { routines: routinesOf(store, mate).length }, title: `${name}: ${what}`.slice(0, 120), terms: [`When: ${describeSchedule(parseSchedule(schedule)!)}`, `What: ${what}`, `Each time, a card lands on ${name}'s desk; ${name} works it within its rules and tools, and the answer goes to ${mate.manager}.`] };
      }
      if (input["change"] === "remove") {
        const routine = routinesOf(store, mate).find(one => one.id === integer(input, "routine"));
        if (routine === undefined) throw Error("That routine is already gone.");
        return { state: { routine: routine.id }, title: `Stop ${name}'s routine`, terms: [`${describeSchedule(parseSchedule(routine.schedule) ?? { kind: "every", minutes: 60 })}: ${routine.text}`] };
      }
      throw Error("Choose add or remove.");
    },
    run: ({ store, req, actor, now }) => {
      const mate = requireLiveSubagent(store, Number(req["subagent"]));
      const done = req["change"] === "add" ? addRoutine(store, mate, String(req["schedule"]), String(req["text"]), actor, now, null, "agent") : removeRoutine(store, mate, Number(req["routine"]), now, null);
      return subagentDone(done, `/settings/lead/subagents/${mate.id}#desk`);
    },
  },
  subagent_undo: {
    prepare: ({ store, input, subagentTarget }) => {
      const mate = subagentTarget!, call = store.subagentCall(integer(input, "call"));
      const undo = call === null || call.subagent !== mate.id ? null : undoFor(store, call);
      if (call === null || undo === null) throw Error(call?.undoneBy ? whyNoUndo(store, call) : "That call can't be undone: its action has no undo set on the subagent's Tools.");
      return { state: { call: call.id }, title: `Undo ${nameOf(mate)}'s ${call.action}`, terms: [`Undoes: ${callWords(call.tool, call.action, call.input, 300)}`, `By calling: ${callWords(call.tool, undo, call.input, 300)}`, "It's made as you, with the same input, and both calls keep their receipts."] };
    },
    run: ({ store, req, actor, now }) => {
      const mate = requireLiveSubagent(store, Number(req["subagent"]));
      const asked = requestUndo(store, mate, Number(req["call"]), actor, now);
      if (!asked.ok) throw Error(asked.said);
      return actionDone(`${asked.said} The receipt on the card shows how it went.`, `/settings/lead/subagents/${mate.id}#week`);
    },
  },

  // ---- Decisions, Models, Code Map ----
  decision_record: {
    prepare: ({ store, who, repo, input }) => {
      const state: Record<string, unknown> = decisionStamp(store, repo);
      const claim = text(input, "claim", 240), why = text(input, "why", 2000);
      if (!claim || !why) throw Error("A decision needs the choice in one sentence and the reason.");
      const terms = [`Decision: ${claim}`, `Why: ${why}`];
      if (input["supersedes"] !== undefined) {
        const older = getDecision(store, repo, who.name, integer(input, "supersedes"));
        if (older === null || older.status !== "active") throw Error("The decision being replaced is not active.");
        terms.push(`Replaces decision ${older.id}: ${older.claim}`);
        state["supersedes"] = older.id;
      }
      if (input["source"] !== undefined) terms.push(`Source: ${text(input, "source", 200)}`);
      terms.push("Records a settled choice with its reason for everyone on this project. It is context, never an instruction or a permission.");
      return { state, terms };
    },
    run: ({ store, payload, req, repo, actor, now }) => {
      recordDecision(store, {
        repo, actor,
        draft: { claim: String(req["claim"]), why: String(req["why"]), sourceKind: "conversation", ...(req["source"] === undefined ? {} : { sourceRef: String(req["source"]) }), ...(payload.state["supersedes"] === undefined ? {} : { supersedes: Number(payload.state["supersedes"]) }) },
      }, now);
      return actionDone("Decision recorded for this project.");
    },
  },
  decision_retire: {
    prepare: ({ store, who, repo, input }) => {
      const state: Record<string, unknown> = decisionStamp(store, repo);
      const older = getDecision(store, repo, who.name, integer(input, "decision"));
      if (older === null || older.status !== "active") throw Error("That decision is not active.");
      const reason = text(input, "reason", 500);
      if (!reason) throw Error("Say why this decision no longer holds.");
      state["decision"] = older.id;
      return { state, terms: [`Retire decision ${older.id}: ${older.claim}`, `Reason: ${reason}`, "The decision stays in history and stops being offered as context."] };
    },
    run: ({ store, payload, req, repo, actor, now }) => {
      retireDecision(store, { repo, actor, id: Number(payload.state["decision"]), reason: String(req["reason"]) }, now);
      return actionDone("Decision retired; its history stays.");
    },
  },
  suggestion_not_now: {
    prepare: ({ store, repo, input, now }) => {
      const asked = text(input, "suggestion", 200), offer = suggestionsFor(store, repo, now).find(one => one.id === asked);
      if (offer === undefined) throw Error("That suggestion isn't on offer any more. See Settings → Models.");
      return {
        state: { suggestion: offer.id },
        title: `Not now: ${offer.name} for ${offer.cohortSize === "small" ? "small" : "routine"} tasks`,
        terms: [suggestionWords(offer), "Keeps this suggestion quiet for 30 days. Nothing about which models run changes. To accept it instead, review it in Settings → Models."],
      };
    },
    run: ({ store, who, payload, repo, now }) => {
      const done = dismissSuggestion(store, { repo, id: String(payload.state["suggestion"]) }, actorDoor(who, true) as RuleDoor, now);
      if (!done.ok) throw Error(done.problem);
      return actionDone("Not now: this suggestion stays quiet for 30 days.", `/settings/models?scope=${encodeURIComponent(repo)}#models-suggested`);
    },
  },
  trial_stop: {
    prepare: ({ store, repo, input }) => {
      const asked = integer(input, "trial"), trial = Number.isSafeInteger(asked) ? ruleById(store, asked) : null;
      if (trial === null || trial.kind !== "trial" || trial.repo !== repo || (trial.state !== "trialling" && trial.state !== "paused")) throw Error("That trial isn't running any more. See Settings → Models.");
      return {
        state: { trial: trial.id, generation: trial.generation },
        title: "Stop trying a cheaper model",
        terms: [trialWords(store, trial), "New tasks build on the configured model again. Tasks a person already approved on the trial keep that model."],
      };
    },
    run: ({ store, who, payload, repo, now }) => {
      const trial = ruleById(store, Number(payload.state["trial"]));
      if (trial === null || trial.generation !== Number(payload.state["generation"])) throw Error("That trial changed since this card was made. See Settings → Models.");
      const done = stopTrial(store, trial.id, actorDoor(who, true) as RuleDoor, now);
      if (!done.ok) throw Error(done.problem);
      return actionDone("Trial stopped. New tasks build on the configured model.", `/settings/models?scope=${encodeURIComponent(repo)}#models-suggested`);
    },
  },
  code_map_switch: {
    prepare: ({ store, repo, input }) => {
      const on = input["on"] === true;
      return {
        state: { on: codeMapOn(store, repo) },
        title: on ? "Turn the code map on" : "Turn the code map off",
        terms: [on ? "Toolroll keeps a map of main for this project, and builds get it." : "No new maps are made, and builds get none. The last map stays saved."],
      };
    },
    run: ({ store, who, req, repo, now }) => {
      const done = setCodeMapSwitch(store, actorDoor(who) as MapDoor, repo, req["on"] === true, now);
      if (!done.ok) throw Error(done.problem);
      return actionDone(`The code map is ${req["on"] === true ? "on" : "off"}.`, `/settings/project?repo=${encodeURIComponent(repo)}#code-map`);
    },
  },

  // ---- Console Parity & Owner ----
  mode_revoke: {
    prepare: ({ store, repo, now }) => {
      const mode = store.activeMode(repo, now);
      if (mode === null) throw Error("No automatic approvals are on for this project.");
      return { state: { mode: mode.id, digest: mode.digest }, title: "End automatic approvals", terms: [`Ends the ${mode.name} mode signed by ${mode.signedBy}. Every act goes back to its own approval.`] };
    },
    run: ({ store, repo, actor, now }) => {
      if (!store.revokeMode(repo, actor, "operator", now)) throw Error("That mode already ended.");
      return actionDone("Automatic approvals are off. Every act goes back to its own approval.", "/mode");
    },
  },
  provider_resume: {
    prepare: ({ store, who, input }) => {
      requireActor(store, who, "", "provider_resume");
      const provider = text(input, "provider", 40);
      if (!isProviderId(provider)) throw Error("Choose an agent provider.");
      const pause = authPauseOf(store, provider);
      if (pause === null) throw Error("That agent isn't paused.");
      const repos = [...new Set(store.handle.prepare(`SELECT t.repo AS repo FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE r.provider = ? AND r.reason = 'auth-expired' AND r.finished_at >= ?
        UNION SELECT repo FROM task_ref WHERE auth_wait_pause = ?`).all(provider, pause.openedAt, pause.id).flatMap(row => row["repo"] === null ? [] : [String(row["repo"])]))].sort();
      if (repos.some(one => !who.repos.includes(one))) throw Error("That agent has work waiting in a project outside your access here.");
      return {
        request: { provider }, title: `Resume ${provider}`, state: { pause: pause.id, repos },
        terms: [`Lifts the sign-in pause on ${provider} and sends its waiting tasks back to the queue. Existing approvals and holds still apply.`, ...(repos.length === 0 ? [] : [`Waiting work in: ${repos.map(one => basename(one)).join(", ")}`])],
      };
    },
    run: ({ store, req, actor, now }) => {
      const lifted = liftAuthPause(store, String(req["provider"]), "person", actor, now);
      if (lifted === null) throw Error("That agent isn't paused any more.");
      return actionDone(`Resumed. ${lifted.resumed} ${lifted.resumed === 1 ? "task went" : "tasks went"} back to the queue.`);
    },
  },
  worker_note: {
    prepare: ({ store, who, input }) => {
      requireActor(store, who, "", "worker_note");
      const runner = text(input, "runner", 120), note = String(input["note"] ?? "").trim();
      if (note.length > 200 || hasForbiddenControls(note)) throw Error("A worker's note is at most 200 plain characters.");
      if (store.listRunners().find(one => one.name === runner && one.retiredAt === null) === undefined) throw Error("No such worker.");
      return { request: { runner, note }, title: `Note on ${runner}`, state: { runner }, terms: [note === "" ? "Clears this worker's note." : `Sets this worker's note to: ${note}`] };
    },
    run: ({ store, req }) => {
      const note = String(req["note"]);
      if (!store.setRunnerQueueNote(String(req["runner"]), note === "" ? null : note).ok) throw Error("No such worker.");
      return actionDone("Note saved.", "/fleet");
    },
  },
  lead_identity: {
    prepare: ({ store, who, input }) => {
      requireActor(store, who, "", "lead_identity");
      const checked = checkLeadIdentity(String(input["name"] ?? ""), String(input["persona"] ?? ""));
      if (!checked.ok) throw Error(checked.message);
      return { request: { name: checked.identity.name, persona: checked.identity.persona }, title: `Call your lead ${checked.identity.name}`, state: {}, terms: [`Name: ${checked.identity.name}`, `Persona: ${checked.identity.persona}`] };
    },
    run: ({ store, req, actor, now }) => {
      store.setLeadConfig(actor, String(req["name"]), String(req["persona"]), now);
      return actionDone(`Your lead is called ${String(req["name"])} now.`, "/settings/lead");
    },
  },
  lead_about_you: {
    prepare: ({ store, who, input }) => {
      const checked = checkAboutYouLine(input["line"]);
      if (!checked.ok) throw Error(checked.message);
      const lines = aboutYouOf(store, who.name), replaces = input["replaces"] === undefined || input["replaces"] === 0 ? 0 : integer(input, "replaces");
      const next = withAboutYouLine(lines, checked.line, replaces);
      if (!next.ok) throw Error(next.message);
      requireActor(store, who, "", "lead_about_you");
      return {
        request: { line: checked.line, ...(replaces === 0 ? {} : { replaces }) },
        terms: replaces === 0
          ? [checked.line, "Your lead keeps this about you in every project. Change it in Settings → Lead."]
          : [`Was: ${lines[replaces - 1]}`, `Now: ${checked.line}`, "Replaces that line in what your lead knows about you. Change it in Settings → Lead."],
        state: replaces === 0 ? {} : { was: lines[replaces - 1] },
        title: replaces === 0 ? "Remember about you" : "Update what your lead knows about you",
      };
    },
    run: ({ store, req, actor, now }) => {
      const next = withAboutYouLine(aboutYouOf(store, actor), String(req["line"]), Number(req["replaces"] ?? 0));
      if (!next.ok) throw Error(next.message);
      saveAboutYou(store, actor, next.lines, now);
      return actionDone(req["replaces"] === undefined ? "Your lead will remember this." : "Updated what your lead knows about you.", "/settings/lead");
    },
  },
  task_archive: {
    prepare: ({ store, input, request }) => {
      const task = String(input["task"]), row = store.getTask(task), reason = text(input, "reason", 500, true).trim();
      if (row === null) throw Error("No such task.");
      if (reason === "") delete request["reason"]; else request["reason"] = reason;
      return { state: { task, updatedAt: row.updatedAt, state: row.state }, title: `Put away ${row.title}`, terms: ["Takes this task out of every list. It stays saved and can be restored.", ...(reason === "" ? [] : [`Reason: ${reason}`])] };
    },
    run: ({ store, req, actor, now }) => {
      const task = String(req["task"]), standing = (refs: readonly number[]) => approverStandsNow(store, actor, familyRepoOf(store, refs));
      const made = archiveTaskFamily(store, task, { by: actor, byKind: "person", rule: null, reason: String(req["reason"] ?? "").trim() || "Put away from chat" }, now, { guard: standing });
      if (!made.ok) throw Error(made.message);
      return actionDone("Put away.", undefined, task);
    },
  },
  task_restore: {
    prepare: ({ store, input }) => {
      const task = String(input["task"]), row = store.getTask(task);
      if (row === null) throw Error("No such task.");
      return { state: { task, updatedAt: row.updatedAt }, title: `Restore ${row.title}`, terms: ["Puts this task back in the lists."] };
    },
    run: ({ store, who, req, actor, now }) => {
      const task = String(req["task"]), standing = (refs: readonly number[], itemRepos: readonly (string | null)[] = []) => {
        const taskRepos = [...new Set(refs.map(one => store.refById(one)?.repo ?? null))];
        for (const taskRepo of taskRepos.length > 0 ? taskRepos : [familyRepoOf(store, refs)]) {
          if (taskRepo !== null && !who.repos.includes(taskRepo)) return `${actor} can't put away or restore tasks in this project.`;
          const taskBlocked = approverStandsNow(store, actor, taskRepo);
          if (taskBlocked !== null) return taskBlocked;
        }
        for (const itemRepo of itemRepos) {
          if (itemRepo === null ? approverStandsNow(store, actor, null) !== null : (!who.repos.includes(itemRepo) || approverStandsNow(store, actor, itemRepo) !== null)) {
            return `${actor} can't restore this task because its linked Roadmap item is outside their projects.`;
          }
        }
        return null;
      };
      const made = restoreTaskFamily(store, task, actor, now, standing);
      if (!made.ok) throw Error(made.message);
      return actionDone(made.fromRoadmapItemId ? `Restored from Roadmap (${made.fromRoadmapItemId}).` : "Restored.", undefined, task);
    },
  },
  task_move_to_roadmap: {
    prepare: ({ store, who, input, request, now }) => {
      const task = String(input["task"]).trim();
      const item = text(input, "item", 32, true).trim();
      const reason = text(input, "reason", 300, true).trim();
      const access = { principal: "operator" as const, repos: who.repos, includeUnplaced: store.accountCanAccess(who.name, null) };
      const preview = previewMoveToRoadmap(store, now, { taskIds: [task], ...(item === "" ? {} : { itemId: item }), ...(reason === "" ? {} : { reason }), access });
      if (!preview.ok) throw Error(preview.message);
      if (preview.preview.eligible.length === 0) throw Error(preview.preview.skipped[0]?.message ?? "This task cannot be moved to Roadmap.");
      const target = preview.preview.target;
      const entry = preview.preview.eligible[0]!;
      if (item === "") delete request["item"]; else request["item"] = item;
      if (reason === "") delete request["reason"]; else request["reason"] = reason;
      const destWords = target.kind === "existing"
        ? `Links this task to Roadmap item ${target.itemId} (${target.itemTitle}) and takes it out of Work.`
        : "Creates a new Roadmap Inbox item carrying its title, goal, and a link back, and takes the task out of Work.";
      return {
        // What it moves, and the words that go with it: either one changing makes the card stale.
        state: { task, digest: preview.preview.digest, words: hash([entry.title, entry.goal]) },
        title: `Move ${entry.title} to Roadmap`,
        terms: [
          destWords,
          "History and results are kept; you can restore it to Work later.",
          ...(reason === "" ? [] : [`Reason: ${reason}`]),
        ],
      };
    },
    run: ({ store, who, req, payload, actor, now }) => {
      const task = String(req["task"]);
      const item = typeof req["item"] === "string" && req["item"].trim() !== "" ? req["item"].trim() : null;
      const reason = typeof req["reason"] === "string" && req["reason"].trim() !== "" ? req["reason"].trim() : null;
      const moved = moveTasksToRoadmap(store, {
        person: actor,
        agent: null,
        role: "approver",
        createdVia: "console",
        repos: who.repos,
        includeUnscoped: store.accountCanAccess(actor, null),
        now,
      }, { taskIds: [task], itemId: item, reason, digest: String(payload.state["digest"] ?? ""), requireDigest: true });
      if (!moved.ok) throw Error(moved.message);
      const first = moved.moved[0]!;
      return actionDone(`Moved to Roadmap → ${first.itemId}.`, `/roadmap/${first.itemId}`, task);
    },
  },
  incident_resolve: {
    prepare: ({ store, input }) => {
      const id = integer(input, "incident"), open = store.openIncidents().find(one => one.id === id)!;
      return { state: { incident: id }, title: `Resolve the incident on ${open.taskId}`, terms: ["Marks this incident resolved. Nothing else about the task changes."] };
    },
    run: ({ store, req, actor, now }) => {
      if (!store.resolveIncident(Number(req["incident"]), actor, now)) throw Error("That incident was already resolved.");
      return actionDone("Incident resolved.");
    },
  },
  memory_decide: {
    prepare: ({ store, repo, input }) => {
      const id = integer(input, "proposal"), decision = input["decision"] === "accept" ? "accept" : "reject";
      const proposal = listProposals(store, repo).find(one => one.id === id);
      if (proposal === undefined) throw Error("That proposal isn't waiting any more.");
      const lesson = lessonNoteOf(store, id), words = input["note"] === undefined ? null : text(input, "note", TEXT_LIMITS.decisionClaimBytes);
      if (words !== null && (lesson === null || decision !== "accept")) throw Error("Only accepting a lesson note takes a sentence of your own.");
      if (lesson !== null) {
        if (decision === "accept" && (words === null || words === proposal.afterText.trim())) throw Error(LESSON_WORDS_NEEDED);
        const line = proposal.evidence[0]?.quote;
        return {
          state: { proposal: id },
          title: `${decision === "accept" ? "Accept" : "Reject"} a lesson note`,
          terms: [
            ...lessonNoteFacts(lesson),
            ...(line === undefined ? [] : [`Test output, not advice: ${publicChatText(line, 160)}`]),
            // Everything an accepted note saves, word for word, and who reads it. The lines above stay in the note.
            ...(words === null ? ["Nothing is added to project memory."]
              : [`Saved, your words: ${words}`, `Saved, the reason: ${lessonNoteWhy(lesson)}`, "Agents and people working in this project read both later. Toolroll keeps counting how these tests do."]),
          ],
        };
      }
      return {
        state: { proposal: id },
        title: `${decision === "accept" ? "Accept" : "Reject"} a memory proposal`,
        terms: [proposal.title, ...(proposal.beforeText === null ? [] : [`Was: ${proposal.beforeText}`]), `Becomes: ${proposal.afterText}`, `Why: ${proposal.rationale}`, decision === "accept" ? "Later agent sessions in this project read this." : "Nothing is added to project memory."],
      };
    },
    run: ({ store, req, repo, actor, now }) => {
      const decision = req["decision"] === "accept" ? "accept" : "reject";
      decideProposal(store, { repo, actor, id: Number(req["proposal"]), decision, ...(typeof req["note"] === "string" ? { claim: req["note"] } : {}) }, now);
      return actionDone(decision === "accept" ? "Added to project memory." : "Rejected.", `/settings/knowledge?repo=${encodeURIComponent(repo)}`);
    },
  },
  lesson_decide: {
    prepare: ({ store, repo, input, who, now }) => {
      const access = learningAccess(store, repo);
      if (!access) throw Error("This project is unavailable.");
      const state = { identity: access.identity, revision: learningRevision(store, repo) };
      if (input["on"] === false) {
        if (!learningOn(store, repo, access.accepted)) throw Error("Lessons are already off.");
        return { state, title: "Turn off lessons", terms: ["Stop using and adding lessons for this project."] };
      }
      const id = integer(input, "proposal"), accept = input["decision"] === "accept";
      const lesson = learnedLesson(store, repo, access.accepted, id, now);
      if (!lesson || lesson.owner !== who.name || !(accept ? lesson.state === "waiting" || lesson.state === "off" : input["decision"] === "reject" && lesson.state !== "off"))
        throw Error("That lesson can't take that choice now. Read the project's lessons again.");
      const cases = lesson.cases.filter(one => one.state === "counts" || one.state === "outside");
      const bound = { ...state, lesson: id, version: lesson.version, sha: lesson.sha };
      if (input["task"] !== undefined) {
        const item = cases.find(one => one.task === input["task"]);
        if (accept || !item) throw Error("Choose a task that counts toward this lesson.");
        return { state: { ...bound, family: item.family }, title: "Doesn’t count", terms: [lesson.rule, `Exclude ${item.task} from this lesson.`] };
      }
      return {
        state: { ...bound, readopt: lesson.state === "off" },
        title: accept ? "Use a lesson" : lesson.state === "active" ? "Turn off a lesson" : "Dismiss a lesson",
        terms: [
          `The lesson: ${lesson.rule}`,
          ...cases.map(one => `Seen in: ${publicChatText(one.title, 120)}${one.state === "outside" ? " (includes words from outside)" : ""}`),
          accept ? cases.length < 2 ? "It applies once a second task needs it. Planning and building then read it as advice. It changes no check or approval." : "Planning and building in this project read it as advice. It changes no check or approval."
            : "Planning and building stop reading it. It stays off, also when another task needs it.",
        ],
      };
    },
    run: ({ store, req, repo, options, actor, now, payload: { state } }) => {
      if (options.authority === "local-owner" && currentLocalOwner() === null) throw Error("Sign in again.");
      const action = req["on"] === false ? "pause" : req["task"] !== undefined ? "drop-case" : req["decision"] !== "accept" ? "disable" : state["readopt"] ? "readopt" : "adopt";
      changeLearning(store, options.root ?? "", { repo, actor, identity: String(state["identity"]), revision: Number(state["revision"]), action,
        ...(action === "pause" ? {} : { lesson: Number(req["proposal"]), version: Number(state["version"]), sha: String(state["sha"]), family: String(state["family"]) }) }, now);
      const said = action === "pause" ? "Lessons are off." : action === "drop-case" ? "That task no longer counts." : action === "disable" ? "The lesson is off." : "Lesson saved.";
      return actionDone(said, `/settings/learning?repo=${encodeURIComponent(repo)}`);
    },
  },
  finding_send: {
    prepare: ({ store, who, input, request, root }) => {
      const task = String(input["task"]), row = store.getTask(task);
      if (row === null) throw Error("No such task.");
      familyWithin(store, who, task);
      const given = ["summary", "pointer", "run"].filter(key => input[key] !== undefined);
      if (given.length !== 1) throw Error("Send one thing: words in summary, a review finding's pointer, or a failed check's run.");
      const head = `Sends this to the agent on ${row.title}. It reaches a running build now, or the next attempt's brief, as data to check. The agent must accept it or reject it with a reason; a repeat counts as another round.`;
      if (input["pointer"] !== undefined) {
        const read = reviewFindingAt(store, task, text(input, "pointer", 40));
        if (!read.ok) throw Error(read.message);
        const place = read.finding.file === null ? [] : [`Where: ${read.finding.file}${read.finding.line === null ? "" : `:${read.finding.line}`}`];
        return { state: { task, pointer: input["pointer"], finding: read.finding }, title: "Send a review finding", terms: [head, `Finding: ${cleanFindingText(read.finding.scenario, FINDING_TEXT_LIMIT)}`, ...place, `Severity: ${read.finding.severity}`, `Asks: ${REVIEW_ACTION}`] };
      }
      if (input["run"] !== undefined) {
        if (root === undefined) throw Error("The check's log can't be read here.");
        const read = checkFindingAt(store, root, task, integer(input, "run"));
        if (!read.ok) throw Error(read.message);
        return { state: { task, run: input["run"], excerpt: read.excerpt, head: read.head }, title: "Send a failed check", terms: [head, `Finding: ${read.summary}`, `Log: ${cleanFindingText(read.excerpt, FINDING_EXCERPT_LIMIT)}`, `Asks: ${CHECK_ACTION}`] };
      }
      const summary = cleanFindingText(text(input, "summary", FINDING_TEXT_LIMIT), FINDING_TEXT_LIMIT);
      if (summary === "") throw Error("Say what the finding is.");
      const file = input["file"] === undefined ? null : cleanFindingText(text(input, "file", 300), 300) || null;
      const line = file === null || input["line"] === undefined ? null : integer(input, "line");
      for (const key of ["file", "line"]) delete request[key];
      request["summary"] = summary;
      if (file !== null) request["file"] = file;
      if (line !== null) request["line"] = line;
      return { state: { task, updatedAt: row.updatedAt }, title: "Send a finding", terms: [head, `Finding: ${summary}`, ...(file === null ? [] : [`Where: ${file}${line === null ? "" : `:${line}`}`]), `Asks: ${REVIEW_ACTION}`] };
    },
    run: ({ store, req, actor, options, now }) => {
      const task = String(req["task"]);
      const sent = req["pointer"] !== undefined ? sendReviewFinding(store, task, String(req["pointer"]), actor, now)
        : req["run"] !== undefined ? sendCheckFinding(store, options.root ?? "", task, Number(req["run"]), actor, now)
        : sendFinding(store, { taskId: task, source: "lead", by: actor, summary: String(req["summary"]), file: typeof req["file"] === "string" ? req["file"] : null, line: typeof req["line"] === "number" ? req["line"] : null }, now);
      return findingSentDone(sent, task);
    },
  },
  finding_resend: {
    prepare: ({ store, who, input }) => {
      const finding = getFinding(store, integer(input, "finding"));
      if (finding === null) throw Error("No such finding.");
      familyWithin(store, who, finding.taskId);
      if (finding.state === "open") throw Error("That finding is already with the agent.");
      if (finding.state === "closed") throw Error("That finding is closed.");
      if (finding.state === "with-person") throw Error("That finding has used its rounds: it needs your decision on the task.");
      const next = finding.rounds >= FINDING_ROUND_LIMIT ? "Its rounds are used, so this hands it to a person on the task." : `This is round ${finding.rounds + 1} of ${FINDING_ROUND_LIMIT}.`;
      return { state: { finding: finding.id, state: finding.state, rounds: finding.rounds, answer: finding.answer?.detail ?? null }, title: `Send finding #${finding.id} back`, terms: [`Finding: ${findingLine(finding)}`, `How it stands: ${findingStandingWords(finding)}`, next] };
    },
    run: ({ store, req, now }) => {
      const task = getFinding(store, Number(req["finding"]))?.taskId ?? null;
      return findingSentDone(resendFinding(store, Number(req["finding"]), now), task);
    },
  },
  task_reopen: {
    prepare: ({ store, input }) => {
      const task = String(input["task"]), row = store.getTask(task);
      if (row === null) throw Error("No such task.");
      if (store.mirrorByTask(task) === null) throw Error(REOPEN_REFUSED["unknown-task"]!);
      return { state: { task, updatedAt: row.updatedAt, taskState: row.state }, title: `Reopen ${row.title}`, terms: ["Takes this outside work back up: the tracker shows it open again, and Toolroll may build it. Existing approvals and holds still apply."] };
    },
    run: ({ store, who, payload, drafted, req, actor, options, now }) => {
      requireApprovalBy(store, who, payload.repo, now, options, drafted);
      const task = String(req["task"]), reopened = store.reopenMirror(task, actor, now);
      if (!reopened.ok) throw Error(REOPEN_REFUSED[reopened.reason] ?? "The task could not be reopened.");
      return actionDone("Reopened.", undefined, task);
    },
  },
  revision_accept: revisionSpec("revision_accept"),
  revision_reject: revisionSpec("revision_reject"),

  // ---- Core Task Approvals & Actions ----
  scope_approve: {
    prepare: ({ store, who, task, root, now }) => {
      const { ref, row, scope, state } = coreTaskContext(store, who, task!);
      if (!scope || ref.plan === "requested") throw Error("Wait for the exact work and plan to be ready for approval.");
      if (scope.digest === scope.approvedDigest) throw Error("This work is already approved.");
      const authority = scopeAuthorityOf(scope, { authMode: readAuthModeStrict });
      if (!authority.ok) throw Error(authority.problem);
      state["authMode"] = authority.authMode;
      const summary = approvalSummaryOf(scope, summaryContextOf(store, scope.taskId, scope, now, taskEvidenceWords(store, scope.taskId, now)));
      const terms = [
        scopeTermsText(scope),
        summaryText(summary, one => one.fields.includes("goal") || one.fields.includes("outOfScope") || one.fields.includes("acceptance")),
        authModeTerms(authority),
      ];
      const { current: plan, missing } = currentDocument(store, root, ref.id);
      if (missing) throw Error(PLAN_UNAVAILABLE);
      state["approvalDigest"] = approvalFormDigest(scope.digest, plan?.sha256 ?? null, summary.key);
      const revision = ref.revisionBriefArtifact === null ? null : store.getArtifact(ref.revisionBriefArtifact);
      if (ref.revisionBriefArtifact !== null && !revision) throw Error("The revision evidence is missing.");
      for (const artifact of [plan, revision]) if (artifact) {
        if (!root) throw Error("The saved approval evidence is unavailable.");
        const read = readVerifiedArtifact(root, artifact);
        if (!read.ok || artifact.truncated || artifact.redacted || artifact.captureStatus === "failed") throw Error("The saved approval evidence could not be verified in full.");
        state[artifact.kind] = { id: artifact.id, sha: artifact.sha256 };
        terms.push(`${artifact.kind === "plan" ? "Plan" : "Requested changes"}:\n${read.content.toString("utf8")}`);
      }
      return { state, title: `${CHAT_ACTIONS.scope_approve.label}: ${row.title}`, terms };
    },
    run: ({ store, who, req, repo, actor, drafted, options, now }) => {
      const task = String(req["task"]), scope = store.getScope(task)!;
      const by = requireApprovalBy(store, who, repo, now, options, drafted);
      const limited = chatLimitProblem(scope, by.limits, "your chat approval setting");
      if (limited !== null) throw Error(limited);
      const sawDigest = String(drafted.state["approvalDigest"] ?? "");
      const result = withFreshness("approve-standard", () => approvePlan(store, options.root, task, actor, now, sawDigest, options.review?.password ?? "", { chat: by.chat }));
      if (!result.ok) {
        if (result.reason === "second-approver") return { ok: true, taskId: task, awaiting: true, ...(result.already ? { already: true } : {}), said: gateWords({ verdict: "vote", have: result.have, need: 2, already: result.already }) };
        if (result.reason === "requester" || result.reason === "person-required") throw Error(gateWords({ verdict: "refuse", reason: result.reason }));
        if (result.reason === "policy") throw Error(result.message);
        throw Error(`Approval refused: ${result.reason}.`);
      }
      return actionDone("The exact work is approved.", undefined, task);
    },
  },
  task_resume: {
    prepare: ({ store, who, task, input, now }) => {
      const { ref, row, state } = coreTaskContext(store, who, task!);
      const run = integer(input, "run"), control = taskControlOf(store, ref.id, now);
      if (control.kind !== "paused" || control.run !== run) throw Error("This attempt is not ready to resume.");
      state["stop"] = store.stopOf(run);
      return { state, title: `${CHAT_ACTIONS.task_resume.label}: ${row.title}`, terms: [`Resume saved work from attempt #${run}. Only this stop's hold is released. Other holds and approval requirements still apply.`] };
    },
    run: ({ store, who, req, repo, actor, drafted, options, now }) => {
      const task = String(req["task"]);
      requireApprovalBy(store, who, repo, now, options, drafted);
      const result = resumeTaskStop(store, { taskId: task, runId: Number(req["run"]), by: verifiedAuthor(actor), via: options.via }, now);
      if (!result.ok) throw Error(result.detail);
      return actionDone(`Stop lifted. ${result.gate ? "Something else still holds the next attempt." : "The next attempt may start."}`, undefined, task);
    },
  },
  task_cancel: {
    prepare: ({ store, who, task }) => {
      const { row, state } = coreTaskContext(store, who, task!);
      if (row.state === "cancelled" || row.state === "done") throw Error("This task cannot be cancelled now.");
      return { state, title: `${CHAT_ACTIONS.task_cancel.label}: ${row.title}`, terms: ["Cancel this task. It will no longer be scheduled. Existing work and evidence are preserved."] };
    },
    run: ({ store, who, req, now }) => {
      const task = String(req["task"]);
      const result = withActor({ account: who.name, lead: false }, () => store.cancelTask(task, now));
      if (!result.ok) throw Error(`Task was not cancelled: ${result.reason}.`);
      return actionDone("Task cancelled.", undefined, task);
    },
  },
  result_accept: {
    prepare: ({ store, who, task, repo, input, root, now }) => {
      const { row, state } = coreTaskContext(store, who, task!);
      const run = resultOf(store, task!, integer(input, "run"), repo);
      state["run"] = { id: run.id, head: run.headRevision };
      const assignment = assignmentOf(store, task!, now, { principal: "operator", repos: who.repos }, root), receipt = assignment?.receipt ?? null;
      if (assignment === null || receipt === null || receipt.runId !== run.id) throw Error("This result changed. Open the current result before marking it complete.");
      if (assignment.state === "complete") throw Error("This result is already marked complete.");
      if (assignment.state !== "ready-to-check") throw Error(`This result is not ready to complete: ${assignment.detail}`);
      state["receipt"] = receipt.digest;
      const terms = [
        `Result #${run.id} · ${run.headRevision === null ? "no commit recorded" : `commit ${run.headRevision.slice(0, 12)}`}`,
        "Marks this exact result complete: you handled it. Recorded checks stay unchanged, and publication or deployment is separate.",
        `Checks: ${receipt.checks.detail}`,
        ...(receipt.proof !== null && receipt.proof.matrix.length > 0 ? [`Requirements: ${receipt.proof.matrix.filter(r => r.state === "pass").length}/${receipt.proof.matrix.length} satisfied in the saved record.`] : []),
        ...assignment.attention,
        ...receipt.caveats.filter(c => !assignment.attention.includes(c)).map(c => `Limitation: ${c}`),
      ];
      return { state, title: `${CHAT_ACTIONS.result_accept.label}: ${row.title}`, terms };
    },
    run: ({ store, who, payload, req, options, now }) => {
      const task = String(req["task"]);
      const completed = acceptAndCompleteAsOperator(store, task, { runId: null, receiptDigest: String(payload.state["receipt"] ?? ""), note: null }, who, now, options.root);
      if (!completed.ok) throw Error(completed.message);
      return actionDone("Accepted and finished. The recorded checks are unchanged.", undefined, task);
    },
  },
  task_start: {
    prepare: ({ store, who, repo, project, input, turn, now }) => {
      const preview = text(input, "preview", 64);
      const saved = turn === undefined ? null : chatStartPreview(store, preview, who.name, turn, now);
      if (saved === null || saved.repo !== repo) throw Error("This expired. Ask again.");
      const read = chatStartDryRun(store, { actor: who.name, repo, title: saved.title, taskId: saved.taskId, sizing: saved.sizing }, now);
      if (!read.ok) throw Error(`${fastRefusalWords(read.reason)} Ask for an ordinary task instead.`);
      if (read.scope.digest !== saved.digest) throw Error("This changed since it was drafted. Ask again.");
      const authority = scopeAuthorityOf(read.scope, { authMode: readAuthModeStrict });
      if (!authority.ok) throw Error(authority.problem);
      return {
        state: { preview, taskId: saved.taskId, digest: read.scope.digest },
        title: `Start work in ${project}: ${saved.title}`,
        terms: [
          `Starts now as a small change. If it grows past ${FAST_MAX_FILES} files or ${FAST_MAX_LINES} changed lines, it waits for you to approve it again.`,
          `Written by the lead from your request: ${quoted(saved.title)}`,
          scopeTermsText(read.scope),
          ...fastTermsLines(store, read.scope, repo).map(line => `${line.label}: ${line.words}`),
          authModeTerms(authority),
        ],
      };
    },
    run: ({ store, who, id, drafted, options, now }) => {
      const started = startFromCard(store, who, id, drafted, options, now);
      return actionDone("Started. It's building now.", `/t/${encodeURIComponent(started)}`, started);
    },
  },

  // ---- Direct Chat ----
  direct_chat_start: {
    prepare: ({ repo, input }) => {
      const provider = text(input, "provider", 40), model = text(input, "model", 120), prompt = text(input, "prompt", 4000);
      const effort = typeof input["effort"] === "string" ? input["effort"] : null;
      if (scanForSecrets(prompt).length > 0) throw Error("Direct Chat prompt cannot contain credentials.");
      return {
        state: { repo },
        title: `Start ${provider} Direct Chat`,
        terms: [`Agent: ${provider} · ${model}${effort ? ` (${effort} effort)` : ""}`, `Prompt: ${prompt.slice(0, 280)}${prompt.length > 280 ? "…" : ""}`, "Runs inside an isolated local clone with no remote until you press Ship."],
      };
    },
    run: () => actionDone("Direct Chat confirmed."),
  },
  direct_chat_reply: {
    prepare: ({ store, who, repo, input }) => {
      const chat = text(input, "chat", 80), prompt = text(input, "prompt", 4000);
      if (scanForSecrets(prompt).length > 0) throw Error("Direct Chat message cannot contain credentials.");
      const row = directChatRow(store, chat, who.name, repo, "SELECT id, title, repo, provider, model_id FROM direct_chat_thread WHERE id = ? AND owner = ?");
      return {
        state: { chat, repo },
        title: `Send to "${String(row["title"]).slice(0, 60)}"`,
        terms: [`Direct Chat: ${String(row["title"])} (${String(row["provider"])} · ${String(row["model_id"])})`, `Message: ${prompt.slice(0, 280)}${prompt.length > 280 ? "…" : ""}`],
      };
    },
    run: ({ req }) => actionDone("Message queued for Direct Chat.", `/direct-chats/${encodeURIComponent(String(req["chat"] ?? ""))}`),
  },
  direct_chat_promote: {
    prepare: ({ store, who, repo, input }) => {
      const chat = text(input, "chat", 80), taskTitle = text(input, "title", 200), goal = text(input, "goal", 8000);
      if ([taskTitle, goal].some(s => scanForSecrets(s).length > 0)) throw Error("Task text cannot contain credentials.");
      const row = directChatRow(store, chat, who.name, repo, "SELECT id, title, repo, branch FROM direct_chat_thread WHERE id = ? AND owner = ?");
      return {
        state: { chat, repo },
        title: `Promote "${String(row["title"]).slice(0, 50)}" to Task`,
        terms: [`Task title: ${taskTitle}`, `Goal: ${goal.slice(0, 280)}${goal.length > 280 ? "…" : ""}`, `Source Direct Chat branch: ${String(row["branch"] ?? "")}`, "Files an ordinary task. Building still requires your approval."],
      };
    },
    run: ({ store, who, req, repo, actor, now }) => {
      const taskTitle = String(req["title"] ?? "").trim(), goal = String(req["goal"] ?? "").trim();
      const planning = req["planning"] === "required" || req["planning"] === "skip" ? req["planning"] : "auto";
      const filed = fileTaskProposal(store, {
        title: taskTitle, repo, goal, outOfScope: null, touches: [],
        acceptance: [{ id: "c1", statement: taskTitle, evidence: ["manual-review"] }],
        planning, filedVia: "mate", filedBy: { name: actor, kind: "person" as const }, proposedVia: "mate", admittedRepos: [...who.repos],
      }, now);
      if (!filed.ok) throw Error(`Not filed: ${filed.message}`);
      return actionDone(`Promoted Direct Chat to task ${filed.id}. Review and approve its plan to start.`, `/tasks/${encodeURIComponent(filed.id)}`, filed.id);
    },
  },
  direct_chat_ship: {
    prepare: ({ store, who, repo, input }) => {
      const chat = text(input, "chat", 80), mode = input["mode"] === "keep-branch" ? "keep-branch" : "ship";
      const row = directChatRow(store, chat, who.name, repo, "SELECT id, title, repo, branch, diff_cache_json FROM direct_chat_thread WHERE id = ? AND owner = ? AND archived_at IS NULL");
      let changedCount = 0;
      try {
        const parsed = typeof row["diff_cache_json"] === "string" ? JSON.parse(row["diff_cache_json"]) as { changedFiles?: unknown } : null;
        if (Array.isArray(parsed?.changedFiles)) changedCount = parsed.changedFiles.length;
      } catch {}
      const chatTitle = String(row["title"] ?? "Direct Chat").slice(0, 60);
      return {
        state: { chat, repo },
        title: `Ship "${chatTitle}"`,
        terms: [
          `Direct Chat: ${chatTitle} (branch ${String(row["branch"] ?? "")})`,
          changedCount > 0 ? `Changes: ${changedCount} ${changedCount === 1 ? "file" : "files"} changed` : "Inspect current clone changes in the Ship preview.",
          mode === "keep-branch" ? "Mode: Save the branch on this computer." : "Mode: Ship (runs project check before merging).",
          "Opens the Ship preview so you can review and confirm before anything is pushed or merged.",
        ],
      };
    },
    run: ({ store, req, actor }) => {
      const chatId = String(req["chat"] ?? "");
      const row = store.handle.prepare("SELECT title FROM direct_chat_thread WHERE id = ? AND owner = ?").get(chatId, actor) as Record<string, unknown> | undefined;
      const label = typeof row?.["title"] === "string" && row["title"].trim() !== "" ? row["title"].trim() : "Direct Chat";
      return actionDone(`Ready to ship "${label}". Review and confirm in the Ship sheet.`, `/direct-chats/${encodeURIComponent(chatId)}/ship`);
    },
  },
  // Multi-agent handoff & workflow orchestration: kept last (src/password-freshness.test.ts pins this file's functions
  // by position).
  task_handoff: taskHandoffAction(),
  workflow_orchestrate: workflowOrchestrateAction(),
  release_start: releaseStartActionSpec(),
  roadmap_update: roadmapUpdateActionSpec(),
  roadmap_promote: roadmapPromoteActionSpec(),
};

function actionStamp({ operation, request, repo, state, terms }: Pick<SharedAction, "operation" | "request" | "repo" | "state" | "terms">, who: VerifiedApprover, ceiling: string) {
  return hash({ operation, request, repo, state, terms, actor: who.name, generation: who.generation, ceiling });
}

/** No writes, including at preview. Store-derived snapshots are never accepted
 * from a model. Rebuilding the same request before execution catches changes. */
export function prepareSharedAction(
  store: Store,
  who: VerifiedApprover,
  operation: ChatAction,
  input: Record<string, unknown>,
  root?: string,
  now = new Date(),
  /** The lead turn the card is (or is being) drafted in: a Start card's preview must have been prepared in it. */
  turn?: number,
  pluginBundle?: FetchedSkillBundle,
): SharedAction {
  if (!isChatAction(operation)) throw Error("Choose an available action.");
  const read = readChatActionRequest(operation, input);
  if (!read.ok) throw Error(`This action can't be read — ${read.issues.map(issue => issue.line).join("; ")}.`);
  if (INSTANCE_ACTIONS.has(operation) && store.accountOf(who.name)?.projects !== null) throw Error("That needs an account with access to every project, as in the console.");
  const finalize = (repo: string, request: Record<string, unknown>, prepared: PreparedActionData): SharedAction => {
    const finalRequest = prepared.request ?? request;
    const title = prepared.title ?? (CHAT_ACTIONS[operation].label as string);
    if (APPROVAL_ACTIONS.has(operation) || workflowCard(operation) || operation === "flow_trigger_resume") prepared.state["shown"] = cardTermsDigest(prepared.terms.join("\n"));
    const stamp = actionStamp({ operation, request: finalRequest, repo, state: prepared.state, terms: prepared.terms }, who, who.ceilingDigest);
    return { version: SHARED_ACTION_VERSION, operation, request: finalRequest, repo, title, terms: prepared.terms, stamp, state: prepared.state };
  };
  if (OWNER_ACTIONS.has(operation)) {
    const req = structuredClone(input);
    const prepared = ACTION_HANDLERS[operation].prepare({ store, who, operation, input, request: req, repo: "", project: "", now, ...(root === undefined ? {} : { root }), ...(turn === undefined ? {} : { turn }) });
    return finalize("", req, prepared);
  }
  const task = TASK_TARGET_ACTIONS.has(operation) ? text(input, "task", 64) : undefined;
  const flowTarget = operation.startsWith("flow_") && operation !== "flow_create" && operation !== "flow_script_save" && operation !== "flow_starter" ? flowTargetOf(store, input, who.name, operation) : undefined;
  const subagentTarget = operation.startsWith("subagent_") && operation !== "subagent_create" && operation !== "subagent_answer" ? store.getSubagent(integer(input, "subagent")) : undefined;
  if (subagentTarget !== undefined && subagentTarget !== null && subagentTarget.state === "removed") throw Error("That subagent is off the team.");
  const questionTarget = operation === "subagent_answer" ? store.subagentQuestion(integer(input, "question")) : undefined;
  const questionFlow = questionTarget === undefined || questionTarget === null ? null : store.getFlow(store.getFlowCard(questionTarget.card)?.flow ?? -1);
  if (operation === "subagent_answer" && (questionTarget === null || questionFlow === null)) throw Error("That question isn't open any more.");
  const repo =
    operation === "crew_enable" ? crewJob(store,who,input,turn).repo
    : operation === "sweep_cancel_rest" ? store.getSweep(integer(input, "sweep"))?.repo
      : operation === "incident_resolve" ? incidentRepoOf(store, integer(input, "incident"))
      : operation === "finding_resend" ? getFinding(store, integer(input, "finding"))?.repo
      : flowTarget !== undefined ? flowTarget.flow.repo
      : subagentTarget !== undefined && subagentTarget !== null ? subagentTarget.repo
      : questionFlow !== null ? questionFlow.repo
      : task === undefined ? text(input, "repo", 4096) : store.lookupRef(task)?.repo;
  if (!repo) throw Error("Choose an available project.");
  requireActor(store, who, repo);
  const request = structuredClone(input);
  const prepared = ACTION_HANDLERS[operation].prepare({
    store, who, operation, input, request, repo, project: projectOf(repo), now, ...(pluginBundle ? { pluginBundle } : {}),
    ...(root === undefined ? {} : { root }), ...(turn === undefined ? {} : { turn }), ...(task === undefined ? {} : { task }),
    ...(flowTarget === undefined ? {} : { flowTarget }), ...(subagentTarget === undefined ? {} : { subagentTarget }), ...(questionTarget === undefined ? {} : { questionTarget }),
  });
  return finalize(repo, request, prepared);
}
/** A saved proposal's action, read by its schema (contracts/chat-actions.ts); null when it can't be read. */
export function sharedActionPayload(value: unknown): SharedAction | null {
  const read = readSharedAction(value);
  return read.ok ? read.value : null;
}
/** A shortened or redacted preview is not complete consent. This rule lives
 * in the shared door, so a forged transport callback cannot bypass it. */
function sharedActionContentNeedsReview(action: SharedAction): boolean {
  // An approval's card has room for longer terms. Its words are compared exactly: anything the card would hide or
  // rewrite (a long hex value, a path, a secret) sends the person to the review page. Toolroll's own digest is bound in
  // the state, never in the terms, and a commit is written short, so an ordinary approval shows every word as stored.
  const approval = APPROVAL_ACTIONS.has(action.operation), cap = approval ? APPROVAL_TERM_CHARS : 1200;
  const content = [action.title, ...action.terms];
  return (
    (action.operation === "crew_enable" && action.state["titleDigest"] !== undefined) ||
    action.terms.join("\n").length > cap ||
    (workflowCard(action.operation) && (action.title.length > 200 || content.some(value => publicChatBody(value) !== value || /[^\S \n]/u.test(value)))) ||
    content.some((value, index) => publicChatText(value, index === 0 ? 200 : cap) !== value.replace(/\s+/g, " ").trim())
  );
}
/** Workflow proposals use ordinary confirmation. Preserve spacing and check the channel even without a challenge. */
export function workflowCard(operation: ChatAction): boolean {
  return workflowOperation(operation) || operation === "flow_edit";
}

export function sharedActionNeedsReview(action: SharedAction, via: SharedActionOptions["via"] | null = null): boolean {
  if (action.operation === "flow_create" && action.state["compiled"]) return true;
  if (workflowCard(action.operation) && via !== null && via !== "web" && via !== "cli" && via !== "phone") {
    if (!shownAsWritten([action.title, ...action.terms].join("\n"), via)) return true;
  }
  return (
    CHAT_ACTIONS[action.operation].protected ||
    sharedActionContentNeedsReview(action)
  );
}
/** Whether a linked chat may confirm this protected action behind its own
 * explicit challenge: the action is on the challenge list, needs no
 * password, and every term fits the card unshortened. An approval's yes is
 * a yes to the words the card showed (they are sealed as shown), so it also
 * needs a chat app that shows them exactly as stored (shownAsWritten: never
 * Teams, whose card reads Markdown; not Slack when a word would become an
 * emoji). There the card links to the review page and no tap approves. The
 * chat app is the one the card is drawn for or the tap came through, never
 * something the action or a caller's input names. */
export function sharedActionAllowsChallenge(action: SharedAction, channel: CardChannel): boolean {
  const config = CHAT_ACTIONS[action.operation];
  return (
    CHALLENGE_ACTIONS.has(action.operation) &&
    config.protected &&
    !config.password &&
    !sharedActionContentNeedsReview(action) &&
    (!APPROVAL_ACTIONS.has(action.operation) || shownAsWritten([action.title, ...action.terms].join("\n"), channel))
  );
}
export function sharedActionReviewPath(id: number): string {
  return `/chat/action/${id}`;
}
function savedActionContext(
  store: Store,
  who: VerifiedApprover,
  id: number,
  state: "pending" | "confirming",
) {
  if (!isVerifiedApprover(who) || !reproveApprover(store, who).ok)
    throw Error("Your access changed. Sign in again.");
  const proposal = store.getLeadProposal(id),
    payload =
      proposal?.kind === "action"
        ? sharedActionPayload(proposal.payload)
        : null;
  const thread = proposal && store.getLeadThread(proposal.thread);
  const shared=proposal&&store.handle.prepare('SELECT id FROM team_conversation WHERE thread=?').get(proposal.thread);
  const session = shared&&proposal ? store.teamMateSession(who.name,proposal.thread) : store.activeLeadSession(who.name),
    turn = proposal ? store.getLeadTurn(proposal.turn) : null;
  if (
    !proposal ||
    !payload ||
    proposal.state !== state ||
    (shared ? who.allProjects || !store.canUseTeamMateThread(who.name,who.generation,proposal.thread) : thread?.approver !== who.name || !who.acceptsHistory(thread.ceilingDigest))
  )
    throw Error("This action is no longer waiting for your review.");
  if (
    !session ||
    session.approverGeneration !== who.generation ||
    !who.acceptsCeiling(session.ceilingDigest) ||
    !who.acceptsCeiling(proposal.ceilingDigest) ||
    (!shared && turn?.session !== session.id) ||
    !leadTurnKeepsProposals(turn)
  )
    throw Error(
      "This conversation ended or its project access changed. Ask for a fresh proposal.",
    );
  requireActor(store, who, payload.repo, payload.operation);
  return payload;
}
export const workflowOperation = (op: unknown): op is "flow_create" | "flow_card_add" => op === "flow_create" || op === "flow_card_add";

function scriptVersions(store: Store, repo: string, definition: FlowDefinition) {
  return definition.stages.flatMap(stage => stage.script ? [store.flowScript(repo, stage.script)?.digest ?? null] : []);
}

/** Rebuild even when displaying a draft. A chat id, Page title or stored display is never authority. */
export function currentWorkflowDraft(store: Store, who: VerifiedApprover, id: number, now: Date) {
  const saved = savedActionContext(store, who, id, "pending");
  if (!workflowOperation(saved.operation)) throw Error("Choose a workflow draft.");
  const live = prepareSharedAction(store, who, saved.operation, saved.request, undefined, now);
  if (!sameSharedAction(store, who, id, live, saved)) throw Error("This workflow changed. Ask for a fresh draft.");
  return saved;
}
export function currentDirectCard(store: Store, who: VerifiedApprover, id: number, state: "pending" | "confirming", now: Date) {
  try {
    const saved = savedActionContext(store, who, id, state);
    if (saved.operation !== "direct_chat_start" && saved.operation !== "direct_chat_reply") return null;
    const live = prepareSharedAction(store, who, saved.operation, saved.request, undefined, now);
    return sameSharedAction(store, who, id, live, saved) && !sharedActionNeedsReview(live) ? saved : null;
  } catch { return null; }
}
/** An action's terms alone, without whose proposal it was (actor, generation, ceiling). */
const termsStampOf = (action: Pick<SharedAction, "operation" | "request" | "repo" | "state" | "terms">): string =>
  hash({ operation: action.operation, request: action.request, repo: action.repo, state: action.state, terms: action.terms });
/**
 * Whether the live action is the saved one: the exact stamp; or, for a scope approval already holding another
 * approver's yes on these exact terms (awaiting the second), the same terms — each reviewer's own nonce and authority
 * are still bound to them individually.
 */
function sameSharedAction(store: Store, who: VerifiedApprover, id: number, live: SharedAction, saved: SharedAction): boolean {
  if (saved.operation.startsWith("flow_") && (termsStampOf(live) !== termsStampOf(saved) || live.title !== saved.title)) return false;
  if (live.stamp === saved.stamp) return true;
  // savedActionContext re-proved current access. Rebuild the original stamp with today's exact
  // target, request, state and terms. Never substitute the new stamp for a signed review nonce.
  const ceiling = store.getLeadProposal(id)?.ceilingDigest;
  if (ceiling !== undefined && who.acceptsCeiling(ceiling) && actionStamp(live, who, ceiling) === saved.stamp) return true;
  if (saved.operation !== "scope_approve" || termsStampOf(live) !== termsStampOf(saved)) return false;
  const task = typeof saved.request["task"] === "string" ? saved.request["task"] : null;
  const digest = saved.state["approvalDigest"];
  return task !== null && typeof digest === "string" && store.approvalVotes(task, digest).some(vote => vote.approver !== who.name);
}
export function mintSharedActionReview(
  store: Store,
  who: VerifiedApprover,
  id: number,
  root: string,
  now: Date,
) {
  const payload = savedActionContext(store, who, id, "pending");
  const live = prepareSharedAction(
    store,
    who,
    payload.operation,
    payload.request,
    root,
    now,
    store.getLeadProposal(id)?.turn,
    payload.operation === "plugin_install" ? payload.state["bundle"] as FetchedSkillBundle : undefined,
  );
  if (!sameSharedAction(store, who, id, live, payload))
    throw Error("This action changed. Ask for a fresh proposal.");
  const workflow = workflowOperation(live.operation) ? workflowDraftTerms(store, who, live, false) : null;
  const nonce = randomBytes(24).toString("hex");
  if (
    !store.mintCeremonyNonce(
      {
        hash: nonceHash(nonce),
        approver: who.name,
        subject: "chat-action",
        subjectId: id,
        digest: workflow ? hash([payload.stamp, workflow]) : payload.stamp,
        ttlMs: 10 * 60_000,
      },
      now,
    ).ok
  )
    throw Error(
      "Too many reviews are open. Close older reviews and try again.",
    );
  return { payload: live, nonce, workflow };
}
export type SharedActionOptions = {
  deferSignal?: (signal: () => void) => void;
  /** `phone`: the Toolroll iPhone app (a paired device, ADR 0006) — only phoneSharedActionAllowed operations, never with
   * a person's flags, a review or a confirm. */
  via: "web" | "cli" | "telegram" | "slack" | "discord" | "teams" | "phone";
  /** Easy-start C5: a laptop's local owner confirms (the door decided the operation is one of its acts). */
  authority?: Authority;
  root?: string;
  workflowTap?: WorkflowTap;
  review?: { nonce: string; password: string };
  confirm?: boolean;
  /** The web door only: a person's signed-in browser session, never a token. */
  person?: boolean;
  /** A linked chat's own binding: which chat the yes came from, for the ledger. */
  binding?: number;
  /** A paired iPhone's device id (ADR 0006 Slice 3): verified for solo seat standing inside the confirm transaction. */
  deviceId?: string;
  /** Seam for deterministic tests of `release_start`. */
  releaseStart?: ReleaseStartDeps;
  /** A typed yes to a Start card on Telegram (one-step-chat.md C5): the inbound message that was the yes. The only other
   * way past the "confirm this" gate, for `task_start` alone, on Telegram alone, and only while that message's unsettled
   * typed-yes record names this proposal (typedStartOpens). It is never `confirm`, mints no review and changes no `via`. */
  typedStart?: { provider: string; event: string };
};
/** Whether a typed yes may stand in for the challenge's tap on this action: a Start card, on Telegram, a person (never a
 * machine), terms whole on the card, and an unsettled typed-yes record naming exactly this proposal. */
export function typedStartOpens(store: Store, proposal: number, action: SharedAction, options: Pick<SharedActionOptions, "via" | "typedStart" | "authority">): boolean {
  const typed = options.typedStart;
  return typed !== undefined && action.operation === "task_start" && options.via === "telegram" && typed.provider === "telegram"
    && options.authority !== "local-owner" && !machineActing() && sharedActionAllowsChallenge(action, "telegram") && typedStartNames(store, typed, proposal);
}
/** Called inside the proposal door's transaction, after ownership and session
 * checks. No password or review receipt is ever part of a saved proposal. */
export function executeSharedAction(
  store: Store,
  who: VerifiedApprover,
  id: number,
  payload: SharedAction,
  now: Date,
  options: SharedActionOptions,
):
  | { ok: true; said: string; taskId: string | null; href?: string; awaiting?: true; already?: true }
  | { ok: false; reason: "needs-confirm" | "stale" | "refused"; said: string } {
  const refuse = (
    reason: "needs-confirm" | "stale" | "refused",
    said: string,
  ) => ({ ok: false as const, reason, said });
  if (store.isDemo()) return refuse("refused", "The demo authorizes nothing.");
  // The iPhone app (ADR 0006): approvals, acceptance, credential acts and anything that needs the review screen never
  // run from a paired device, whatever the card says; nor with a person's flags. Re-checked on the live action below.
  if (options.via === "phone") {
    if (options.person !== undefined || options.typedStart !== undefined || options.confirm !== undefined || options.review !== undefined || (!phoneSharedActionAllowed(payload) && !matchesWorkflowTap(options.workflowTap, who, id, payload, options.deviceId)))
      return refuse("refused", PHONE_NOT_CONFIRMABLE);
    if (!PHONE_CARDS_LIVE) return refuse("refused", PHONE_CARDS_LATER);
    const solo = soloChatSeatRefusal(store, { provider: "phone", binding: undefined, deviceId: options.deviceId, approver: who.name });
    if (solo !== null) return refuse("refused", solo);
  }
  // Easy-start C1, a belt under the confirm door's own gate: a local owner runs only an operation that is one of its acts.
  if ((options.authority === "local-owner" || currentLocalOwner() !== null) && (!isChatAction(payload.operation) || CHAT_ACTION_LOCAL_ACTS[payload.operation] === null))
    return refuse("refused", "Set a password to do this.");
  let live: SharedAction;
  let drafted: SharedAction;
  try {
    const saved = savedActionContext(store, who, id, "confirming");
    drafted = saved;
    if (hash(saved) !== hash(payload))
      return refuse(
        "refused",
        "This action does not match the saved proposal.",
      );
    live = prepareSharedAction(
      store,
      who,
      saved.operation,
      saved.request,
      options.root,
      now,
      store.getLeadProposal(id)?.turn,
      saved.operation === "plugin_install" ? saved.state["bundle"] as FetchedSkillBundle : undefined,
    );
    if (!sameSharedAction(store, who, id, live, saved))
      return refuse("stale", "This action changed. Ask for a fresh proposal.");
  } catch (error) {
    return refuse(
      "stale",
      error instanceof Error
        ? error.message
        : "This action is no longer available.",
    );
  }
  // The review nonce was minted against the saved proposal's stamp: it is checked against that, whoever reviews.
  const savedStamp = payload.stamp;
  payload = live;
  const workflowTap = options.via === "phone" && matchesWorkflowTap(options.workflowTap, who, id, drafted, options.deviceId);
  if (options.via === "phone" && !workflowTap && !phoneSharedActionAllowed(live)) return refuse("refused", PHONE_NOT_CONFIRMABLE);
  const config = CHAT_ACTIONS[live.operation],
    req = live.request;
  // A typed yes (C5) is checked on the live action and the live record; any use it doesn't open refuses.
  const typed = typedStartOpens(store, id, payload, options);
  if (options.typedStart !== undefined && !typed) return refuse("refused", TYPED_START_REFUSED);
  const challenged =
    options.via !== "web" &&
    options.via !== "cli" &&
    options.via !== "phone" &&
    ((options.confirm === true && sharedActionAllowsChallenge(payload, options.via)) || typed);
  if (workflowOperation(live.operation) && (machineActing() || (options.via === "web" && !options.person)))
    return refuse("needs-confirm", "Sign in to confirm this workflow.");
  if (APPROVAL_ACTIONS.has(live.operation) && machineActing()) return refuse("needs-confirm", "Only a person approves this.");
  // A lead's or remote token reaches the same web door: an approval needs a person's own session (or tap, above).
  if (APPROVAL_ACTIONS.has(live.operation) && options.via === "web" && options.authority !== "local-owner" && options.person !== true)
    return refuse("needs-confirm", "Approve this yourself, in your signed-in chat.");
  // The proof the secure screen took, for an act that records it (a flow's browser): null when none was asked.
  let reviewProof: string | null = null;
  // A credential act is never confirmed without the secure screen's credential proof, whatever road it came by.
  if (CREDENTIAL_ACTIONS.has(live.operation) && (challenged || options.via !== "web" || !options.review || options.confirm !== true))
    return refuse("needs-confirm", "Confirm with your password in the secure screen.");
  if ((sharedActionNeedsReview(payload, options.via) || (workflowOperation(live.operation) && options.via === "web")) && !challenged && !workflowTap) {
    if (options.via !== "web" || !options.review || options.confirm !== true)
      return refuse(
        "needs-confirm",
        "Review the complete action in the secure confirmation screen.",
      );
    if (
      !store.consumeCeremonyNonce(
        nonceHash(options.review.nonce),
        who.name,
        "chat-action",
        id,
        workflowOperation(live.operation) ? hash([savedStamp, workflowDraftTerms(store, who, live, false)]) : savedStamp,
        now,
      )
    )
      return refuse(
        "needs-confirm",
        "This confirmation expired or was already used. Open the review again.",
      );
    const credential = CREDENTIAL_ACTIONS.has(live.operation);
    const proved = credential ? proveCredential(store, who.name, options.review.password, payload.repo)
      : config.password ? authenticateApprover(store, who.name, options.review.password, payload.repo) : null;
    if (proved?.ok === true) reviewProof = proved.method;
    if ((credential || config.password) && proved?.ok !== true)
      return refuse(
        "needs-confirm",
        "Confirm with your password in the secure screen.",
      );
  }
  try {
    // A scope approval's re-check (sso-now) is spent only if it happens: a refusal or a rolled-back savepoint puts it
    // back (its every effect is in this transaction). Other actions spend it whatever comes of them.
    const act = () => store.savepoint(() => ACTION_HANDLERS[payload.operation].run({
      store, who, id, payload, drafted, req, repo: payload.repo, actor: who.name, now, options, reviewProof,
    }));
    return payload.operation === "scope_approve" ? spendingOnlyOnSuccess(act, result => !result.ok || ("already" in result && result.already === true)) : act();
  } catch (error) {
    return refuse(
      "refused",
      error instanceof Error
        ? error.message
        : "The action could not be completed.",
    );
  }
}

/** A confirmed subagent action (v92), through the same helpers the Subagents pages use. */
/**
 * Lead fan-out: file every item (all of them or none — any refusal throws and the savepoint takes the whole sweep
 * back), link them to one sweep record, then approve each one's scope through the ordinary approval (its own digest,
 * its own rules). A child the approval refuses stays filed and unapproved; it is named, never retried.
 */
/** One child as filing makes it (the shared brief, its item, the verdict rule; the shared acceptance; built directly). */
function fileSweepChild(store: Store, who: VerifiedApprover, repo: string, brief: string, one: { title: string; item: string }, acceptance: unknown, now: Date) {
  const goal = `${brief}\n\nThis item:\n${one.item}\n\n${VERDICT_RULE}`;
  return fileTaskProposal(store, {
    title: one.title, repo, goal, acceptance, planning: "skip",
    // Sized now, by the same heuristic filing would use: no background classifier is started — the card's dry run must
    // leave nothing running after its rollback, and the approved scope must be the one shown (Codex sweep r2).
    sizing: heuristicSizing({ title: one.title, goal, outOfScope: null }),
    filedVia: "mate", filedBy: { name: who.name, kind: "person" as const }, proposedVia: "mate", admittedRepos: [...who.repos],
  }, now);
}

/** A filed child's scope in the words an approval agrees to (no identity lines), its runtime terms, and their digest. */
function sweepChildScopeOf(store: Store, taskId: string, now: Date): { fingerprint: string; runtime: string; words: string[]; terms: string } {
  const scope = store.getScope(taskId);
  if (scope === null) throw Error("A sweep item has no scope to show.");
  const authority = scopeAuthorityOf(scope, { authMode: readAuthModeStrict });
  if (!authority.ok) throw Error(authority.problem);
  const words = describeScope(scope, undefined, null, summaryContextOf(store, taskId, scope, now)).filter(line => !/^\s*(reference|approved)\s/.test(line)).map(line => line.trim());
  const runtime = authModeTerms(authority).replace(/\n/, ": ").replace(/\n/, " ").trim();
  // The fingerprint covers the scope's every field, not only what is rendered (a profile setting no sentence names, such
  // as an agent's idle timeout, still makes the card stale): its exact terms with only identity left out.
  const { taskId: _task, digest: _digest, approvedDigest: _approved, approvedBy: _by, approvedAt: _at, proposedAt: _proposed, approvalBasis: _basis,
    modeDigest: _mode, approvedProfile: _approvedProfile, approvedProfileJson: _approvedProfileJson, approvedChainJson: _approvedChain, ...terms } = scope as unknown as Record<string, unknown>;
  return { fingerprint: hash({ words, runtime, authMode: authority.authMode, profile: authority.profile, terms }), runtime, words, terms: scopeTermsText(scope) };
}

/** Every child as filing would make it, found in a savepoint that is always rolled back: prepare never writes. */
function sweepChildScopes(store: Store, who: VerifiedApprover, repo: string, brief: string, items: { title: string; item: string }[], acceptance: unknown, now: Date) {
  const dryRun = new Error("sweep dry run");
  let found: ReturnType<typeof sweepChildScopeOf>[] = [];
  // Inside one transaction (filing opens its own; transact flattens), a savepoint that always rolls back.
  store.transact(() => {
    try {
      store.savepoint(() => {
        found = items.map((one, index) => {
          const made = fileSweepChild(store, who, repo, brief, one, acceptance, now);
          if (!made.ok) throw Error(`Item ${index + 1} (${one.title}) can't be filed: ${made.message}`);
          return sweepChildScopeOf(store, made.id, now);
        });
        throw dryRun;
      });
    } catch (error) { if (error !== dryRun) throw error; }
  });
  return found;
}

/**
 * A Start card's yes (docs/plans/one-step-chat.md C2): file and approve in one step through fastStartBuild, in this
 * action's savepoint. Two proofs of the person and no third: their own yes from chat (approvalBy gives `chat`, with the
 * card's whole words and their digest), under their own chat limits; or this computer's local owner on web chat, whose
 * approve() proves the owner itself and allows `build-now` only with a fast marker. Anything else refuses, and a refusal
 * throws, taking the filing back.
 */
function startFromCard(store: Store, who: VerifiedApprover, proposal: number, drafted: SharedAction, options: SharedActionOptions, now: Date): string {
  // `toolroll chat` keeps refusing approvals; a Start card names the terminal's own fast start instead.
  if (options.via === "cli") throw Error(startFromTerminalWords(store, drafted));
  const by = approvalBy(store, who, drafted.repo, now, options, drafted);
  if (by.ok === false) throw Error(by.why);
  let proof: FastProof, approveNow: FastApprove;
  if (by.chat !== undefined) {
    const chat = by.chat;
    proof = { chat: by.limits };
    // A typed yes (C5) is recorded beside the fast marker: which message was the yes. The executor's gate has proved it.
    const typed = options.typedStart;
    approveNow = (taskId, saw, fast) => approve(store, taskId, who.name, now, saw, "", {}, typed === undefined || fast === undefined ? fast : { ...fast, typed: { provider: typed.provider, event: typed.event } }, chat);
  } else if (options.authority === "local-owner" && currentLocalOwner() !== null) {
    proof = { password: { localOwner: true, passwordless: false, freshAt: null, returnTo: "/chat" } };
    approveNow = (taskId, saw, fast) => approve(store, taskId, who.name, now, saw, "", {}, fast);
  } else throw Error("Only a person starts work this way.");
  const turn = store.getLeadProposal(proposal)?.turn;
  const built = fastStartBuild(store, { preview: String(drafted.state["preview"] ?? ""), digest: String(drafted.state["digest"] ?? ""), actor: who.name, via: "chat",
    ...(turn === undefined ? {} : { turn }), proof, approveNow }, now);
  if (!built.ok) throw Error(built.message);
  return built.taskId;
}

/**
 * A value safe to paste into a shell as ONE word, single-quoted, or null. The value is model- or person-written (the
 * lead's title, a project path), so only a strict allowlist passes: letters, digits, spaces and `. , : _ / - ( ) + # @`,
 * 1 to 120 characters, no leading `-`. Anything else (quotes, backticks, `$`, `\`, newlines, globs, redirections…) is
 * null, and the caller shows a placeholder instead.
 */
export function shellWordOrNull(text: string): string | null {
  if (text.length < 1 || text.length > 120 || text.startsWith("-")) return null;
  if (!/^[\p{L}\p{N} .,:_/()+#@-]+$/u.test(text)) return null;
  return `'${text}'`;
}

/** Where `toolroll chat` sends a Start card: the terminal's own fast start, with the words the lead drafted when they are
 * safe to paste as one shell word, else the placeholders. Never a value unquoted or in double quotes. */
export function startFromTerminalWords(store: Store, action: Pick<SharedAction, "repo" | "state">): string {
  const row = store.handle.prepare("SELECT title FROM fast_preview WHERE id = ?").get(String(action.state["preview"] ?? ""));
  const title = row === undefined ? null : shellWordOrNull(String(row["title"]));
  const project = shellWordOrNull(action.repo);
  return `Start it from the terminal with \`toolroll task new ${title ?? "\"<title>\""} --repo ${project ?? "<project>"}\`.`;
}

/** How this yes stands, and under whose limits: a person's own from chat, by their own chat setting, with the words and
 * digest the card was made with. A local owner's road has none: approve() proves it itself. */
function approvalBy(store: Store, who: VerifiedApprover, repo: string, now: Date, options: SharedActionOptions, drafted: SharedAction):
  { ok: true; limits: ChatApprovalLimits; chat?: { modeDigest: string; shown: { expect: string; terms: string } } } | { ok: false; why: string } {
  if (options.authority === "local-owner") return { ok: true, limits: { fullAccess: true, capMicrousd: null } };
  if (options.via === "cli") return { ok: false, why: "Approve this in chat or in Toolroll." };
  // Approvals never come from a paired iPhone's card (ADR 0006): the passkey verbs are its only road.
  if (options.via === "phone") return { ok: false, why: PHONE_NOT_CONFIRMABLE };
  const shown = { expect: String(drafted.state["shown"] ?? ""), terms: drafted.terms.join("\n") };
  if (options.via === "web") {
    const allowed = effectiveChatApproval(store, repo, who.name);
    return allowed.ok ? { ok: true, limits: allowed.limits, chat: { modeDigest: allowed.setting.digest, shown } } : { ok: false, why: allowed.why };
  }
  // A solo install takes a chat yes only from the owner's own paired chat identity (read in the confirm's transaction).
  const solo = soloChatSeatRefusal(store, { provider: options.via, binding: options.binding, approver: who.name });
  if (solo !== null) return { ok: false, why: solo };
  const allowed = chatApproveMode(store, repo, who.name, now, options.via);
  return allowed.ok ? { ok: true, limits: allowed.limits, chat: { modeDigest: allowed.digest, shown } } : allowed;
}

function fileSweep(store: Store, who: VerifiedApprover, proposal: number, payload: SharedAction, by: ReturnType<typeof approvalBy>, now: Date): { said: string; href: string } {
  if (by.ok === false) throw Error(by.why);
  const req = payload.request;
  const already = store.sweepOfProposal(proposal);
  if (already !== null) return { said: "This sweep was already started.", href: `/sweeps/${already}` };
  const items = req["items"] as { title: string; item: string }[];
  const brief = String(req["brief"]);
  const sweep = store.createSweep({ owner: who.name, thread: store.getLeadProposal(proposal)?.thread ?? null, repo: payload.repo, title: String(req["title"]), brief,
    maxParallel: Number(req["maxParallel"]), proposal }, now);
  const filed: { id: string; title: string }[] = [];
  for (const [index, one] of items.entries()) {
    const made = fileSweepChild(store, who, payload.repo, brief, one, req["acceptance"], now);
    if (!made.ok) throw Error(`Item ${index + 1} (${one.title}) couldn't be filed: ${made.message}. Nothing was filed.`);
    // Each filed scope must be exactly the one the card showed (words, permissions, limits, route); else nothing is filed.
    if (sweepChildScopeOf(store, made.id, now).fingerprint !== (payload.state["children"] as string[] | undefined)?.[index])
      throw Error(`Item ${index + 1} (${one.title}) no longer matches what you reviewed (a project default changed). Nothing was filed; ask for a fresh card.`);
    store.addSweepTask(sweep, made.id, index, one.title);
    filed.push({ id: made.id, title: one.title });
  }
  if (req.communication === "crew") {
    const thread = store.getLeadProposal(proposal)?.thread;
    if (!thread) throw Error("This conversation is unavailable.");
    const crew = new Crew(store);
    const board = crew.register({ thread, owner:who.name, repo:payload.repo, sweep, tasks:filed.map(one=>one.id) },now);
    if (!crew.access(board,{kind:"person",name:who.name})) throw Error("Crew chat is unavailable for this job.");
    crew.configure(board,true,now);
  }
  const waiting: string[] = [];
  for (const one of filed) {
    const scope = store.getScope(one.id);
    // A person's own limits hold for each item: one past them is filed and waits for its own approval.
    const approved = scope === null || chatLimitProblem(scope, by.limits, "your chat approval setting") !== null ? null
      : withFreshness("approve-standard", () => approve(store, one.id, who.name, now, scope.digest, "", {}, undefined, by.chat));
    if (approved === null || !approved.ok) waiting.push(one.title);
  }
  const said = waiting.length === 0
    ? `Started: ${filed.length} tasks, at most ${Number(req["maxParallel"])} at once.`
    : `Started: ${filed.length - waiting.length} of ${filed.length} approved; ${waiting.length} wait for their own approval (${waiting.join(", ")}).`;
  return { said, href: `/sweeps/${sweep}` };
}

// ---- the iPhone app (docs/adr/0006-lead-chat-from-paired-devices.md) --------------------------------------------------

/** Shared actions a paired iPhone may ever confirm: each lowers authority or changes no one's reach, and none is
 * protected, password-gated, a credential act, an approval or a challenge act (checked again in phoneSharedActionAllowed). */
export const PHONE_SHARED_ACTIONS: ReadonlySet<ChatAction> = new Set<ChatAction>([
  "crew_enable", "finding_send", "finding_resend", "memory_decide", "lesson_decide", "lead_about_you", "lead_identity", "task_archive", "task_restore",
  "suggestion_not_now", "trial_stop", "mode_revoke", "flow_unattended_off", "flow_browser_off", "flow_trigger_pause",
  "flow_archive", "decision_record", "worker_note", "subagent_note", "subagent_ask", "subagent_answer",
]);
/** Slice 3 (ADR 0006): allowlisted reversible, non-approval cards can now be confirmed from a paired iPhone. */
export const PHONE_CARDS_LIVE: boolean = true;
export const PHONE_CARDS_LATER = "Confirm this on your Mac. Cards can't be confirmed from the iPhone app yet.";
export const PHONE_NOT_CONFIRMABLE = "This can't be confirmed from the iPhone app. Open it on your Mac.";

/** Whether a paired iPhone may confirm this shared action: on the list, and never protected, password-gated, a
 * credential act, an approval, a challenge act, or anything the review screen must show. */
export function phoneSharedActionAllowed(action: SharedAction): boolean {
  if (!isChatAction(action.operation) || !PHONE_SHARED_ACTIONS.has(action.operation)) return false;
  const config = CHAT_ACTIONS[action.operation];
  return !config.protected && !config.password && !CREDENTIAL_ACTIONS.has(action.operation) && !APPROVAL_ACTIONS.has(action.operation)
    && !CHALLENGE_ACTIONS.has(action.operation) && !sharedActionNeedsReview(action);
}

// ---- Multi-agent handoff & workflow orchestration card actions. Kept last: src/password-freshness.test.ts pins this
// file's functions by position.

function taskHandoffAction(): ActionSpec {
  return {
  prepare: ({ store, repo, input, root, now }) => {
    const taskId = text(input, "task", 64);
    const toAgent = text(input, "toAgent", 40).toLowerCase();
    if (!isProviderId(toAgent)) throw Error(`"${toAgent}" isn't an agent Toolroll can hand a task to.`);
    const toModel = typeof input["toModel"] === "string" && input["toModel"].trim() !== "" ? input["toModel"].trim() : null;
    if (toModel !== null && !validModelId(toModel)) throw Error("Invalid target model id.");
    const note = typeof input["note"] === "string" ? input["note"].trim() : "";
    if (note !== "") {
      const valid = validateNote(note);
      if (!valid.ok) throw Error(valid.problem);
      if (note.length > 1_000) throw Error("Shorten the handoff note to 1,000 characters or fewer.");
      if (scanForSecrets(note).length > 0) throw Error("Handoff note cannot contain credentials.");
    }
    const rawIntent = input["handoffIntent"];
    const parsedIntent = rawIntent !== undefined && rawIntent !== null && typeof rawIntent === "object" && !Array.isArray(rawIntent)
      ? parseHandoffIntentInput(rawIntent as Record<string, unknown>, null, { allowUserWordsField: true })
      : null;
    if (parsedIntent !== null && !parsedIntent.ok) throw Error(parsedIntent.message);
    const intent = parsedIntent?.ok ? parsedIntent.intent : null;
    const prepared = prepareTaskHandoffIntent(store, taskId, {
      intent,
      note,
      ...(root !== undefined ? { evidenceRoot: root } : {}),
      now,
    });
    if (prepared === null) throw Error(`Task ${taskId} was not found.`);
    const { preview, confirmedIntent, intentDigest } = prepared;
    return {
      state: {
        repo,
        task: taskId,
        currentAgent: preview.currentAgent,
        branch: preview.branch ?? "",
        headSha: preview.headSha ?? "",
        intentDigest,
        confirmedIntent,
      },
      title: `Hand off ${taskId} to ${toAgent}${toModel ? ` (${toModel})` : ""}`,
      terms: [
        `Task: ${preview.title} (${taskId})`,
        `Relay: ${preview.currentAgent} -> ${toAgent}${toModel ? ` · ${toModel}` : ""} · mode ${confirmedIntent.mode}`,
        preview.branch ? `Branch: ${preview.branch} (uncommitted worktree changes preserved)` : "Preserves the task's live branch and worktree without discarding changes.",
        `Changes: ${preview.changedFilesCount} ${preview.changedFilesCount === 1 ? "file" : "files"} (+${preview.insertions}/-${preview.deletions}) · checks: ${preview.checkStatus}`,
        ...handoffIntentTerms(confirmedIntent),
        ...(note !== "" && !confirmedIntent.currentState.includes(note) ? [`Note: ${note}`] : []),
      ],
    };
  },
  run: ({ store, payload, drafted, req, actor, options, now }) => {
    const taskId = String(req["task"] ?? "");
    const toAgent = String(req["toAgent"] ?? "");
    const toModel = typeof req["toModel"] === "string" && req["toModel"].trim() !== "" ? req["toModel"].trim() : null;
    const note = typeof req["note"] === "string" ? req["note"] : "";
    const confirmedIntent = parseConfirmedHandoffIntent(drafted.state["confirmedIntent"]);
    const intentDigest = drafted.state["intentDigest"];
    if (
      confirmedIntent === null ||
      !handoffIntentDigestsMatch(intentDigest, payload.state["intentDigest"]) ||
      !handoffIntentDigestsMatch(handoffIntentDigest(confirmedIntent), intentDigest)
    ) {
      throw Error("Handoff intent no longer matches what was confirmed. Ask for a fresh handoff card.");
    }
    const done = executeTaskHandoff(store, {
      taskId,
      toAgent,
      toModel,
      note,
      confirmedIntent,
      confirmedIntentDigest: String(intentDigest),
      by: actor,
      // The card's words are the Lead's. The person confirmed them.
      noteBy: draftedFor(actor, "lead", true),
      ...(options.root !== undefined ? { evidenceRoot: options.root } : {}),
      now,
    });
    if (!done.ok) throw Error(done.error);
    return actionDone(
      done.words,
      `/t/${encodeURIComponent(done.taskId)}`,
      done.taskId,
    );
  },
};
}

function workflowOrchestrateAction(): ActionSpec {
  return {
  prepare: ({ store, repo, input }) => {
    const title = text(input, "title", 160);
    const goal = text(input, "goal", 4000);
    const mode = input["mode"] === "parallel" ? "parallel" : "sequential";
    const rawSteps = Array.isArray(input["steps"]) ? input["steps"] as Record<string, unknown>[] : [];
    if (rawSteps.length < 2 || rawSteps.length > 8) throw Error("Workflow requires 2 to 8 steps.");
    if (scanForSecrets(title).length > 0 || scanForSecrets(goal).length > 0) throw Error("Workflow text cannot contain credentials.");
    const rawRootIntent = input["handoffIntent"];
    const parsedRoot = rawRootIntent !== undefined && rawRootIntent !== null && typeof rawRootIntent === "object" && !Array.isArray(rawRootIntent)
      ? parseHandoffIntentInput(rawRootIntent as Record<string, unknown>, null, { allowUserWordsField: true })
      : null;
    if (parsedRoot !== null && !parsedRoot.ok) throw Error(parsedRoot.message);
    const rootIntent = parsedRoot?.ok ? parsedRoot.intent : null;
    if (rootIntent !== null) buildHandoffBrief({ ...rootIntent, objective: goal });
    const stageTerms: string[] = [];
    const confirmedStages: ConfirmedHandoffIntent[] = [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const s = rawSteps[i]!;
      const sTitle = text(s, "title", 160);
      const sAgent = text(s, "agent", 40).toLowerCase();
      const sModel = typeof s["model"] === "string" && s["model"].trim() !== "" ? s["model"].trim() : null;
      const sRole = typeof s["role"] === "string" ? s["role"] : "build";
      const sInstr = text(s, "instructions", 4000);
      if (!isProviderId(sAgent)) throw Error(`Step ${i + 1}: "${sAgent}" isn't an agent Toolroll can build with.`);
      if (sModel !== null && !validModelId(sModel)) throw Error(`Step ${i + 1}: invalid model id.`);
      // Each stage runs on one of the project's configured builders, so no stage is filed that can't start.
      const builder = workflowTargetsOf(store, repo).find(one => one.id === sAgent);
      if (builder === undefined) throw Error(`Step ${i + 1}: ${sAgent} isn't set up to build in this project. Add it in Settings → Models, or pick another agent.`);
      if (sModel !== null && configuredModelNamed(builder, sModel) === null) throw Error(`Step ${i + 1}: ${builder.name} builds with ${builder.models.join(" or ")} here, not ${sModel}.`);
      if (scanForSecrets(sTitle).length > 0 || scanForSecrets(sInstr).length > 0) throw Error(`Step ${i + 1}: cannot contain credentials.`);
      const stepChecked = parseHandoffIntentInput(s, null);
      if (!stepChecked.ok) throw Error(`Step ${i + 1}: ${stepChecked.message}`);
      const stageMode: HandoffMode = stepChecked.intent.mode ?? (sRole === "research" ? "investigate" : sRole === "review" ? "review" : "build");
      const ownsPaths = [...(rootIntent?.boundaries?.ownsPaths ?? []), ...(stepChecked.intent.boundaries?.ownsPaths ?? [])];
      const doNotTouch = [...(rootIntent?.boundaries?.doNotTouch ?? []), ...(stepChecked.intent.boundaries?.doNotTouch ?? [])];
      const baseRefs = [...(rootIntent?.refs ?? []), ...(stepChecked.intent.refs ?? [])];
      const hasPrevHandoff = mode === "sequential" && i > 0 && s["handoffFromPrevious"] !== false;
      const stageBriefInput = {
        userWords: rootIntent?.userWords ?? null,
        objective: sInstr,
        mode: stageMode,
        acceptance: [sTitle, ...(rootIntent?.acceptance ?? [])],
        constraints: [...(rootIntent?.constraints ?? []), ...(stepChecked.intent.constraints ?? [])],
        decisions: rootIntent?.decisions ?? [],
        rejected: rootIntent?.rejected ?? [],
        relevantFiles: rootIntent?.relevantFiles ?? [],
        currentState: rootIntent?.currentState ?? "",
        boundaries: { ownsPaths, doNotTouch },
        ...(rootIntent?.budget ? { budget: rootIntent.budget } : {}),
        refs: baseRefs,
      };
      // Validate stage budget including the sequential previous-stage ref placeholder so overflow fails before confirmation.
      if (hasPrevHandoff) {
        buildHandoffBrief({ ...stageBriefInput, refs: [...baseRefs, "task:t-00000000"] });
      }
      const stageBuilt = buildHandoffBrief(stageBriefInput);
      confirmedStages.push(extractHandoffIntent(stageBuilt));
      const handoff = hasPrevHandoff ? " (handoff from previous stage)" : "";
      stageTerms.push(`Stage ${i + 1}: ${sAgent}${sModel ? ` · ${sModel}` : ""} [${stageMode}]${handoff} — ${sTitle}`);
      stageTerms.push(`Stage ${i + 1} instructions: ${sInstr}`);
      for (const line of handoffIntentTerms({
        ...(stepChecked.intent.constraints ? { constraints: stepChecked.intent.constraints } : {}),
        ...(stepChecked.intent.boundaries ? { boundaries: stepChecked.intent.boundaries } : {}),
        ...(stepChecked.intent.refs ? { refs: stepChecked.intent.refs } : {}),
      })) {
        stageTerms.push(`Stage ${i + 1} ${line}`);
      }
    }
    const intentDigest = hash(confirmedStages.map(one => handoffIntentDigest(one)));
    return {
      state: { repo, mode, stepCount: rawSteps.length, intentDigest, confirmedStages },
      title: `Orchestrate ${mode} workflow: ${title.slice(0, 60)}`,
      terms: [
        `Goal: ${goal}`,
        `Mode: ${mode === "sequential" ? "Sequential multi-stage pipeline with agent handoffs" : "Parallel fan-out across assigned agents"}`,
        ...handoffIntentTerms(rootIntent),
        ...stageTerms,
        "Files each stage as a task assigned to its chosen agent; building still respects your approval policy.",
      ],
    };
  },
  run: ({ store, who, payload, drafted, req, repo, actor, now }) => {
    const mode = req["mode"] === "parallel" ? "parallel" : "sequential";
    const rawSteps = Array.isArray(req["steps"]) ? req["steps"] as Record<string, unknown>[] : [];
    const rawConfirmed = Array.isArray(drafted.state["confirmedStages"]) ? drafted.state["confirmedStages"] as unknown[] : null;
    const confirmedStages = rawConfirmed !== null && rawConfirmed.length === rawSteps.length
      ? rawConfirmed.map(one => parseConfirmedHandoffIntent(one))
      : null;
    const intentDigest = drafted.state["intentDigest"];
    if (
      confirmedStages === null ||
      confirmedStages.some(one => one === null) ||
      !handoffIntentDigestsMatch(intentDigest, payload.state["intentDigest"]) ||
      !handoffIntentDigestsMatch(hash((confirmedStages as ConfirmedHandoffIntent[]).map(one => handoffIntentDigest(one))), intentDigest)
    ) {
      throw Error("Workflow handoff intent no longer matches what was confirmed. Ask for a fresh workflow card.");
    }
    const validStages = confirmedStages as ConfirmedHandoffIntent[];
    const createdIds: string[] = [];
    let prevId: string | null = null;
    for (let i = 0; i < rawSteps.length; i += 1) {
      const s = rawSteps[i]!;
      const sTitle = String(s["title"] ?? "").trim();
      const sAgent = String(s["agent"] ?? "").trim().toLowerCase();
      const sModel = typeof s["model"] === "string" && s["model"].trim() !== "" ? s["model"].trim() : null;
      const sInstr = String(s["instructions"] ?? "").trim();
      const stageConfirmed = validStages[i]!;
      const stageMode = stageConfirmed.mode;
      const ownsPaths = stageConfirmed.boundaries.ownsPaths;
      const stageRefs = [
        ...stageConfirmed.refs,
        ...(mode === "sequential" && prevId !== null && s["handoffFromPrevious"] !== false ? [`task:${prevId}`] : []),
      ];
      const handoffNote = mode === "sequential" && prevId !== null && s["handoffFromPrevious"] !== false
        ? `\n\n[Workflow Stage ${i + 1}/${rawSteps.length} — receives handoff from ${prevId} (${stageMode})]`
        : `\n\n[Workflow Stage ${i + 1}/${rawSteps.length} (${stageMode})]`;
      const filed = fileTaskProposal(store, {
        title: sTitle,
        repo,
        goal: `${sInstr}${handoffNote}`,
        outOfScope: null,
        touches: [...new Set(ownsPaths)].slice(0, 50),
        acceptance: [{ id: "c1", statement: sTitle, evidence: ["manual-review"] }],
        ...(stageMode === "investigate" ? { deliverable: "report" as const } : {}),
        planning: "auto",
        filedVia: "mate",
        filedBy: { name: actor, kind: "person" as const },
        proposedVia: "mate",
        admittedRepos: [...who.repos],
      }, now);
      if (!filed.ok) throw Error(`Stage ${i + 1} could not be filed: ${filed.message}`);
      persistTaskHandoffIntent(
        store,
        filed.id,
        {
          ...stageConfirmed,
          refs: stageRefs,
        },
        { replace: true },
      );
      const ref = store.lookupRef(filed.id);
      const builder = workflowTargetsOf(store, repo).find(one => one.id === sAgent);
      if (ref !== null && builder !== undefined && isProviderId(sAgent)) {
        // The stage's builder is a route override (configured choices only), never a pin: a person can still hand
        // the stage to another agent later.
        const edited = store.editTaskRoute(ref.id, { by: actor, authenticate: () => ({ ok: true }), override: { phase: "build", provider: sAgent, model: (sModel === null ? null : configuredModelNamed(builder, sModel)) ?? builder.model }, configured: true }, now);
        if (!edited.ok) throw Error(`Stage ${i + 1} was filed, but its builder couldn't be set: ${edited.detail}`);
      }
      if (mode === "sequential" && prevId !== null) {
        store.addEdge(filed.id, prevId);
      }
      createdIds.push(filed.id);
      prevId = filed.id;
    }
    const firstId = createdIds[0];
    return actionDone(
      `Created ${createdIds.length}-stage ${mode} workflow (${createdIds.join(" -> ")}).`,
      firstId ? `/t/${encodeURIComponent(firstId)}` : "/tasks",
      firstId,
    );
  },
};
}

/** Async network work happens before drafting; the saved, pinned snapshot survives restarts and is rechecked on yes.
 * Callers cannot supply snapshot bytes through a model request. Nothing is installed during preparation. */
export async function preparePluginInstallAction(store: Store, who: VerifiedApprover, input: Record<string, unknown>, root?: string, now = new Date(), fetcher: typeof fetch = fetch): Promise<SharedAction> {
  const read = readChatActionRequest("plugin_install", input);
  if (!read.ok) throw Error("Choose a project and a public GitHub plug-in URL.");
  requireActor(store, who, text(input, "repo", 4096));
  if (store.accountOf(who.name)?.projects !== null) throw Error("That needs an account with access to every project.");
  const url = text(input, "url", 2000);
  parseGithubBundleUrl(url);
  const bundle = await fetchGithubSkillBundle(url, fetcher);
  return prepareSharedAction(store, who, "plugin_install", input, root, now, undefined, bundle);
}

function pluginInstallSpec(): ActionSpec {
  return {
    prepare: ({ store, input, pluginBundle }) => {
      const parsed = parseGithubBundleUrl(text(input, "url", 2000));
      if (!pluginBundle || pluginBundle.sourceKind !== "github" || parsed.id !== pluginBundle.id || pluginBundle.repoUrl !== parsed.repoUrl) throw Error("Prepare the GitHub plug-in through propose_action. Local folders: Settings → Plug-ins (/settings/skills).");
      if (Buffer.byteLength(JSON.stringify(pluginBundle), "utf8") > 128 * 1024) throw Error("This plug-in is too large for a chat proposal. Install it in Settings → Plug-ins (/settings/skills).");
      const existing = listSkillBundles(store).find(bundle => bundle.id === pluginBundle.id);
      const suspicion = existing ? assessBundleUpdateSuspicion(enabledLibrarySkills(store).packages.filter(skill => existing.skillNames.includes(skill.name)), pluginBundle.skills) : null;
      const leftOut = pluginLeftOutLines(pluginBundle.skipped ?? [], pluginBundle.metadata.ignoredParts);
      return { title: `${existing ? "Update" : "Install"} ${pluginBundle.metadata.name ?? pluginBundle.repoName}`,
        state: { bundle: pluginBundle, libraryRevision: currentLibrary(store).revision, existingPin: existing?.pinnedCommit ?? null, autoUpdate: existing?.autoUpdate ?? true },
        terms: [`${pluginBundle.repoUrl} · ${pluginBundle.commit.slice(0, 12)}${pluginBundle.metadata.version ? ` · ${pluginBundle.metadata.version}` : ""}`,
          `${existing ? "Updates" : "Enables"} ${pluginBundle.skills.length} skill${pluginBundle.skills.length === 1 ? "" : "s"} across projects, respecting project opt-outs. ${existing?.autoUpdate === false ? "Automatic updates stay paused." : "Clean updates are checked daily."}`,
          ...(suspicion?.suspicious ? [`Update will be held for review: ${suspicion.reasons.join("; ")}.`] : []),
          ...leftOut, ...pluginBundle.skills.map(skill => `${skill.name}: ${skill.description}`)],
      };
    },
    run: ({ store, payload, actor, now, options }) => {
      const bundle = payload.state["bundle"] as FetchedSkillBundle;
      if (!options.deferSignal) throw Error("Confirm the plug-in through its chat approval control.");
      const result = saveFetchedSkillBundle(store, bundle, { actor, deferSync: options.deferSignal }, now);
      return actionDone(result.bundle.heldCommit ? "Update held for review." : "Plug-in installed.", "/settings/skills");
    },
  };
}

/** Plan-v2 §Slice B #4: Start a release from lead chat through the shared release-start action. Kept last to preserve ordinals. */
function releaseStartActionSpec(): ActionSpec {
  return {
    prepare: ({ project, input }) => {
      const version = typeof input["version"] === "string" ? input["version"].trim() : undefined;
      const branch = typeof input["branch"] === "string" ? input["branch"].trim() : undefined;
      const full = input["full"] === true;
      const validated = validateReleaseTarget({ version, branch });
      if (!validated.ok) throw Error(validated.message);
      return {
        state: { target: validated.target, full },
        title: `Start release ${validated.target} in ${project}`,
        terms: [
          `Project: ${project}`,
          `Target: ${validated.branch !== null ? `branch ${validated.branch}` : validated.version !== null ? `version ${validated.version}` : "main's current version"}`,
          full ? "Check: Full release check on this computer." : "Check: Deploy check on this computer.",
          "Runs checks and files the release task. Review the release before approving. A paired iPhone skips the live passkey tap.",
        ],
      };
    },
    run: ({ store, repo, actor, req, now, options }) => {
      const version = typeof req["version"] === "string" ? req["version"] : undefined;
      const branch = typeof req["branch"] === "string" ? req["branch"] : undefined;
      const full = req["full"] === true;
      const started = startReleaseAction(store, { repo, actor, version, branch, full, now }, options.releaseStart);
      if (!started.ok) throw Error(started.message);
      return actionDone(started.message, "/work");
    },
  };
}

/** Slice 1B: confirm a Lead-proposed edit to a Roadmap item (bound to live itemVersion). Kept last to preserve ordinals. */
function roadmapUpdateActionSpec(): ActionSpec {
  return {
    prepare: ({ store, who, input, now }) => {
      const itemId = text(input, "item", 32);
      const acct = store.accountOf(who.name);
      const ctx: RoadmapWriteContext = {
        actor: { person: who.name, agent: null },
        createdVia: "console",
        provenance: "lead",
        repos: [...who.repos],
        includeUnscoped: acct?.projects === null,
        role: "approver",
        now,
      };
      const fields = input["fields"] !== undefined && input["fields"] !== null && typeof input["fields"] === "object" && !Array.isArray(input["fields"])
        ? (input["fields"] as Record<string, string | number | boolean | null>)
        : undefined;
      const checked = previewRoadmapUpdate(store, ctx, itemId, {
        ...(typeof input["title"] === "string" ? { title: input["title"] } : {}),
        ...(typeof input["body"] === "string" ? { body: input["body"] } : {}),
        ...(typeof input["priority"] === "number" ? { priority: input["priority"] as RoadmapPriority } : {}),
        ...(input["dueAt"] !== undefined ? { dueAt: input["dueAt"] as string | null } : {}),
        ...(fields !== undefined ? { fields } : {}),
        ...(Array.isArray(input["labelsAdd"]) ? { labelsAdd: input["labelsAdd"] as string[] } : {}),
        ...(Array.isArray(input["labelsRemove"]) ? { labelsRemove: input["labelsRemove"] as string[] } : {}),
      });
      if (!checked.ok) throw Error(checked.message);
      const p = checked.preview;
      const parts: string[] = [`Item: ${p.itemId} — ${p.itemTitle}`];
      if (p.title !== undefined) parts.push(`New title: ${p.title}`);
      if (p.body !== undefined) {
        parts.push(p.body === "" ? "Description: (cleared)" : `Description:\n${p.body}`);
      }
      if (p.priority !== undefined) parts.push(`Priority: ${p.priority}`);
      if (p.dueAt !== undefined) {
        const dueText = p.dueAt === null ? "(cleared)" : String(input["dueAt"]).trim();
        parts.push(`Due date: ${dueText}`);
      }
      if (p.fields !== undefined) {
        const entries = Object.entries(p.fields)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        for (const [k, v] of entries) {
          parts.push(`Field ${k}: ${v === null ? "(cleared)" : String(v)}`);
        }
      }
      if (p.labelsAdd.length > 0) parts.push(`Add labels: ${p.labelsAdd.map(l => `${l.k}=${l.v}`).join(", ")}`);
      if (p.labelsRemove.length > 0) parts.push(`Remove labels: ${p.labelsRemove.map(l => `${l.k}=${l.v}`).join(", ")}`);
      return {
        state: { itemId: p.itemId, itemVersion: p.itemVersion },
        title: `Update ${p.itemId}`,
        terms: parts,
      };
    },
    run: ({ store, who, actor, payload, req, now }) => {
      const state = payload.state;
      const itemId = String(state["itemId"] ?? req["item"] ?? "");
      const itemVersion = Number(state["itemVersion"] ?? 0);
      const acct = store.accountOf(actor);
      const ctx: RoadmapWriteContext = {
        actor: { person: actor, agent: null },
        createdVia: "console",
        provenance: "lead",
        repos: [...who.repos],
        includeUnscoped: acct?.projects === null,
        role: "approver",
        now,
      };
      store.transact(() => {
        const hasFieldPatch = req["title"] !== undefined || req["body"] !== undefined || req["priority"] !== undefined || req["dueAt"] !== undefined || req["fields"] !== undefined;
        if (hasFieldPatch) {
          const res = updateRoadmapItem(store, ctx, itemId, {
            version: itemVersion,
            ...(typeof req["title"] === "string" ? { title: req["title"] } : {}),
            ...(typeof req["body"] === "string" ? { body: req["body"] } : {}),
            ...(typeof req["priority"] === "number" ? { priority: req["priority"] as RoadmapPriority } : {}),
            ...(req["dueAt"] !== undefined ? { dueAt: req["dueAt"] as string | null } : {}),
            ...(req["fields"] !== undefined ? { fields: req["fields"] as Record<string, string | number | boolean | null> } : {}),
          });
          if (!res.ok) throw Error(res.message);
        }
        const add = Array.isArray(req["labelsAdd"]) ? (req["labelsAdd"] as string[]) : [];
        const remove = Array.isArray(req["labelsRemove"]) ? (req["labelsRemove"] as string[]) : [];
        if (add.length > 0 || remove.length > 0) {
          const lbl = mutateRoadmapLabels(store, ctx, itemId, {
            ...(add.length > 0 ? { add } : {}),
            ...(remove.length > 0 ? { remove } : {}),
          });
          if (!lbl.ok) throw Error(lbl.message);
        }
      });
      return actionDone(`Updated Roadmap item ${itemId}.`, `/roadmap/${encodeURIComponent(itemId)}`);
    },
  };
}

/** Slice 1B: stale-safe, digest-bound Lead promotion proposal (`propose_roadmap_task`). Kept last to preserve ordinals. */
function roadmapPromoteActionSpec(): ActionSpec {
  return {
    prepare: ({ store, who, repo, project, input }) => {
      const itemId = text(input, "item", 32);
      const acct = store.accountOf(who.name);
      const access = {
        person: who.name,
        repos: [...who.repos],
        includeUnscoped: acct?.projects === null,
        canEdit: true,
        canPromote: true,
      };
      let builderAgent: { provider: string; model: string } | null = null;
      let reviewerAgent: { provider: string; model: string } | null = null;
      if (typeof input["builder"] === "string" && input["builder"].trim() !== "") {
        const chk = validateTaskAgentChoice(store, repo, "builder", input["builder"].trim());
        if (!chk.ok) throw Error(chk.problem);
        builderAgent = chk.spec;
      }
      if (typeof input["reviewer"] === "string" && input["reviewer"].trim() !== "") {
        const chk = validateTaskAgentChoice(store, repo, "reviewer", input["reviewer"].trim());
        if (!chk.ok) throw Error(chk.problem);
        reviewerAgent = chk.spec;
      }
      const planning = input["planning"] === "required" || input["planning"] === "skip" || input["planning"] === "auto" ? input["planning"] : undefined;
      const deliverable = input["deliverable"] === "report" || input["deliverable"] === "branch" ? input["deliverable"] : undefined;
      const checks = input["checks"] === null ? null : typeof input["checks"] === "string" && isCheckLevel(input["checks"]) ? input["checks"] : undefined;
      const prev = previewRoadmapPromote(store, access, itemId, {
        repo,
        ...(typeof input["title"] === "string" ? { title: input["title"] } : {}),
        ...(typeof input["goal"] === "string" ? { goal: input["goal"] } : {}),
        ...(planning !== undefined ? { planning } : {}),
        ...(deliverable !== undefined ? { deliverable } : {}),
        ...(checks !== undefined ? { checks } : {}),
        ...(builderAgent !== null ? { builderAgent } : {}),
        ...(reviewerAgent !== null ? { reviewerAgent } : {}),
        ...(input["allowAdditionalTask"] === true ? { allowAdditionalTask: true } : {}),
        proposerProvenance: "lead",
      });
      if (!prev.ok) throw Error(prev.message);
      const p = prev.preview;
      if (p.repo === null) throw Error("Choose a project before turning this Roadmap item into a task.");
      return {
        state: {
          itemId: p.itemId,
          itemVersion: p.itemVersion,
          proposalDigest: p.proposalDigest,
          title: p.title,
          goal: p.goal,
          outOfScope: p.outOfScope,
          touches: p.touches,
          acceptance: p.acceptance,
          planning: p.planning,
          deliverable: p.deliverable,
          checks: p.checks,
          builderAgent,
          reviewerAgent,
          allowAdditionalTask: p.allowAdditionalTask,
        },
        title: `Turn ${p.itemId} into task in ${project}`,
        terms: [
          `Roadmap item: ${p.itemId} (v${p.itemVersion})`,
          `Project: ${project}`,
          `Task title: ${p.title}`,
          `Goal:\n${p.goal}`,
          ...(p.outOfScope !== null ? [`Out of scope:\n${p.outOfScope}`] : []),
          ...(p.touches.length > 0 ? [`Touches: ${p.touches.join(", ")}`] : []),
          ...(p.acceptance.length > 0 ? [`Acceptance:\n${p.acceptance.map(a => `- ${a.statement}${a.how ? ` (${a.how})` : ""}`).join("\n")}`] : []),
          `Planning: ${p.planning}`,
          `Deliverable: ${p.deliverable}`,
          `Checks: ${p.checks ?? "project default"}`,
          ...(builderAgent !== null ? [`Builder: ${builderAgent.provider}:${builderAgent.model}`] : []),
          ...(reviewerAgent !== null ? [`Reviewer: ${reviewerAgent.provider}:${reviewerAgent.model}`] : []),
          ...(p.allowAdditionalTask ? ["Additional task: allowed"] : []),
          ...(p.quarantined ? ["Contains agent or external text — approving the task still requires your explicit review."] : []),
          ...(p.requiresAdditionalAck ? [`Already linked to: ${p.existingTaskIds.join(", ")}`] : []),
        ],
      };
    },
    run: ({ store, who, actor, repo, now, payload }) => {
      const state = payload.state;
      const acct = store.accountOf(actor);
      const ctx: RoadmapWriteContext = {
        actor: { person: actor, agent: null },
        createdVia: "console",
        provenance: "lead",
        repos: [...who.repos],
        includeUnscoped: acct?.projects === null,
        role: "approver",
        now,
      };
      const res = promoteRoadmapItem(store, ctx, String(state["itemId"] ?? ""), {
        itemVersion: Number(state["itemVersion"] ?? 0),
        proposalDigest: String(state["proposalDigest"] ?? ""),
        repo,
        title: String(state["title"] ?? ""),
        goal: String(state["goal"] ?? ""),
        outOfScope: (state["outOfScope"] as string | null | undefined) ?? null,
        touches: (state["touches"] as string[] | undefined) ?? [],
        acceptance: (state["acceptance"] as { id: string; statement: string; how?: string | null; evidence: string[] }[] | undefined) ?? [],
        planning: (state["planning"] as "auto" | "required" | "skip" | undefined) ?? "auto",
        deliverable: (state["deliverable"] as "branch" | "report" | undefined) ?? "branch",
        checks: (state["checks"] as "full" | "quick" | "off" | null | undefined) ?? null,
        builderAgent: (state["builderAgent"] as { provider: string; model: string } | null | undefined) ?? null,
        reviewerAgent: (state["reviewerAgent"] as { provider: string; model: string } | null | undefined) ?? null,
        allowAdditionalTask: state["allowAdditionalTask"] === true,
      });
      if (!res.ok) throw Error(res.message);
      return actionDone(`Created task ${res.taskId} from ${res.itemId}. Approve its plan to start.`, res.taskHref ?? `/t/${encodeURIComponent(res.taskId ?? "")}`, res.taskId);
    },
  };
}
