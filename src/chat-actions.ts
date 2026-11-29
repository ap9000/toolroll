/** Shared, exact-state actions. Models may prepare; only the existing human
 * confirmation door executes. Protected actions use a one-use review receipt. */
import { endHoldout, setCodeMapSwitch, type MapDoor } from "./code-map-acts.js";
import { codeMapOn } from "./code-map-store.js";
import { dismissSuggestion, ruleById, stopTrial, suggestionsFor, suggestionWords, taskEvidenceWords, trialWords } from "./route-rules.js";
import type { RuleDoor } from "./route-store.js";
import { CHAT_ACTION_LOCAL_ACTS, currentLocalOwner, type Authority } from "./local-owner.js";
import { fileTaskProposal } from "./proposal.js";
import { heuristicSizing } from "./task-sizing.js";
import { cancelSweepRest, sweepOpen, sweepTable, VERDICT_RULE, type SweepOpenItem } from "./lead-sweep.js";
import { isAcpProfile } from "./acp-agents.js";
import { withActor } from "./actor.js";
import { TEXT_LIMITS } from "./text-limits.js";
import { publicChatText } from "./chat-display.js";
import { gateWords } from "./approval-policy.js";
import { checkLeadIdentity } from "./lead-identity.js";
import { hasForbiddenControls } from "./decision.js";
import { activeUnattendedGrant, candidatesDigestOf, FLOW_ACCEPTANCE, parseUnattendedAsk, revokeUnattended, sealUnattended, unattendedCandidates, unattendedSignProblem, untilWords, workReposOf, type UnattendedAsk } from "./flow-unattended.js";
import { UNATTENDED_RULE_WORDS, unattendedCoverWords, unattendedHeadWords, unattendedLimitWords } from "./flow-unattended-words.js";
import { CHECK_ACTION, checkFindingAt, cleanFindingText, familyInReach, FINDING_EXCERPT_LIMIT, FINDING_ROUND_LIMIT, FINDING_TEXT_LIMIT, findingLine, findingStandingWords, getFinding, resendFinding, REVIEW_ACTION, reviewFindingAt, sendCheckFinding, sendFinding, sendReviewFinding } from "./findings.js";
import { lessonNoteOf } from "./lesson-notes.js";
import { decideProposal, listProposals } from "./memory-pass.js";
import { authPauseOf, liftAuthPause } from "./provider-auth.js";
import { isProviderId } from "./provider.js";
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
import { passwordlessSessionFor,
  approve,
  authenticateApprover,
  proveCredential,
  scopeAuthorityOf,
  machineActing,
  type ExecutionProfile,
  freshnessFor,
  localApprovalEligible,
  spendingOnlyOnSuccess,
  ssoNowAvailable,
  withFreshness,
} from "./scope.js";
import { readVerifiedArtifact, scanForSecrets } from "./evidence.js";
import { readAuthModeStrict } from "./keys.js";
import { acceptAndCompleteAsOperator, assignmentOf } from "./assignment.js";
import { getDecision, recordDecision, retireDecision } from "./project-memory.js";
import { resumeTaskStop, taskControlOf } from "./task-control.js";
import { addToolTo, catalogTool, projectToolsOf, removeToolFrom, toolCommandLine, validateToolSpec, type ToolSpec } from "./project-tools.js";
import { deciderOf, FLOW_KIND_WORDS, flowDigest, flowTerms, replyTarget, validateFlowDefinition, type FlowDefinition, type FlowStage } from "./flows.js";
import { saveScript, scriptDigest, validateScript } from "./flow-scripts.js";
import { addCardToFlow, advanceFlows, cancelFlowCard, crossProjectProblem, decideFlowCard, flowCardHref, flowCardText, flowDefinitionOf, moveCardInFlow } from "./flow-engine.js";
import { chooseFlowCard, flowPersonOf } from "./flow-send.js";
import type { FlowCardRow, FlowRow, FlowTriggerRow } from "./store.js";
import { assignFlowCard, commentOnFlowCard, flowPeople, mentionsIn, watchFlowCard } from "./flow-people.js";
import { browserViewOf, liveBrowserGrant, revokeFlowBrowser, signFlowBrowser } from "./flow-browser.js";
import { addFlowTriggerTo, describeTrigger, readLinearKey, removeFlowTrigger, takesDeliveries, triggerConfigOf, validateTriggerConfig } from "./flow-triggers.js";
import { describeSchedule, parseSchedule } from "./flow-schedule.js";
import { basename, dirname } from "node:path";
import { handleOf, parseSoul, SOUL_CHARS, SUBAGENT_TEMPLATES, subagentLabel } from "./subagents.js";
import { createSubagentFrom, labelOf, nameOf, renamedSoul, saveSoul, setSubagentState } from "./subagent-admin.js";
import { cleanMemory, editMemory, forgetMemory, tellSubagent } from "./subagent-memory.js";
import { addRoutine, askSubagent, removeRoutine, routineSchedule, routinesOf } from "./subagent-desk.js";
import { requestUndo, undoFor } from "./subagent-week.js";
import { kitInstalled, kitOf, KITS, setUpKitNow } from "./kits.js";
import { starterFlowOf, starterOf, startersFor, starterTerms, STARTER_FLOWS, switchOnStarter } from "./flow-starters.js";
import { answerSubagentQuestion } from "./subagent-work.js";
import { callWords, checkRule, defaultRule, grantListed, revokeTool, ruleLoosens, ruleWords, setToolRules } from "./subagent-tools.js";
import { aboutYouOf, checkAboutYouLine, saveAboutYou, withAboutYouLine } from "./lead-about.js";
import { CHAT_ACTION_FIELDS, readChatActionRequest, readSharedAction, SHARED_ACTION_VERSION, type ChatActionOperation, type SharedAction } from "./contracts/chat-actions.js";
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
  // The code map's switch and holdout (docs/plans/code-map.md §5): a person's yes on the card, re-proved in the write.
  code_map_switch: { label: "Change code map", protected: false, password: false },
  code_map_holdout_end: { label: "End holdout", protected: false, password: false },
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
  incident_resolve: { label: "Resolve incident", protected: false, password: false },
  memory_decide: { label: "Decide memory proposal", protected: false, password: false },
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
export const OWNER_ACTIONS: ReadonlySet<ChatAction> = new Set<ChatAction>(["lead_about_you", "provider_resume", "worker_note", "lead_identity"]);
/** Actions the console refuses a project-limited account (route table: limited "deny"): the same here. */
const INSTANCE_ACTIONS: ReadonlySet<ChatAction> = new Set<ChatAction>(["mode_revoke", "flow_unattended_off", "flow_unattended", "provider_resume", "worker_note", "lead_identity", "incident_resolve", "memory_decide"]);
export function isChatAction(value: unknown): value is ChatAction {
  return typeof value === "string" && Object.hasOwn(CHAT_ACTIONS, value);
}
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
        : isAcpProfile(profile)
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
/** The flow (and card) a flow action names; its project decides who may act. */
function flowTargetOf(store: Store, input: Record<string, unknown>): { flow: FlowRow; definition: FlowDefinition; card: FlowCardRow | null; trigger: FlowTriggerRow | null } {
  const card = input["card"] === undefined ? null : store.getFlowCard(integer(input, "card"));
  if (input["card"] !== undefined && (card === null || card.state !== "active")) throw Error("That card isn't active in a flow any more.");
  const trigger = typeof input["trigger"] === "number" ? store.getFlowTrigger(integer(input, "trigger")) : null;
  if (typeof input["trigger"] === "number" && (trigger === null || trigger.state === "removed")) throw Error("That trigger was removed.");
  const flow = store.getFlow(card?.flow ?? trigger?.flow ?? integer(input, "flow"));
  const definition = flow === null ? null : flowDefinitionOf(flow);
  if (flow === null || flow.state !== "active") throw Error("That flow isn't in your projects.");
  if (definition === null) throw Error("This flow's drawing can't be read. Save it again on its canvas.");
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
  const stage = named === null ? undefined : definition.stages.find(one => one.id === named || one.title.toLowerCase() === named.toLowerCase());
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
const quoted = (value: string) => `“${value}”`;
/** No writes, including at preview. Store-derived snapshots are never accepted
 * from a model. Rebuilding the same request before execution catches changes. */
export function prepareSharedAction(
  store: Store,
  who: VerifiedApprover,
  operation: ChatAction,
  input: Record<string, unknown>,
  root?: string,
  now = new Date(),
  /** The lead turn the card is (or is being) drafted in: a Start card's preview must have been prepared in it. Read
   * from the proposal row (or the running turn), never from the request. */
  turn?: number,
): SharedAction {
  if (!isChatAction(operation)) throw Error("Choose an available action.");
  // The action's own schema: its fields and their kinds, refused by path. The request itself is used as given, so a
  // confirmation rebuilds the same stamp from the same bytes.
  const read = readChatActionRequest(operation, input);
  if (!read.ok) throw Error(`This action can't be read — ${read.issues.map(issue => issue.line).join("; ")}.`);
  if (INSTANCE_ACTIONS.has(operation) && store.accountOf(who.name)?.projects !== null) throw Error("That needs an account with access to every project, as in the console.");
  if (operation === "provider_resume" || operation === "worker_note" || operation === "lead_identity") {
    requireActor(store, who, "", operation);
    const { request, terms, state, title } = instanceAction(store, who, operation, input);
    const stamp = hash({ operation, request, repo: "", state, terms, actor: who.name, generation: who.generation, ceiling: who.ceilingDigest });
    return { version: SHARED_ACTION_VERSION, operation, request, repo: "", title, terms, stamp, state };
  }
  if (operation === "lead_about_you") {
    // The owner's own note: the card shows the line, and the line it replaces beside it.
    const checked = checkAboutYouLine(input["line"]);
    if (!checked.ok) throw Error(checked.message);
    const lines = aboutYouOf(store, who.name);
    const replaces = input["replaces"] === undefined || input["replaces"] === 0 ? 0 : integer(input, "replaces");
    const next = withAboutYouLine(lines, checked.line, replaces);
    if (!next.ok) throw Error(next.message);
    requireActor(store, who, "", operation);
    const request = { line: checked.line, ...(replaces === 0 ? {} : { replaces }) };
    const terms = replaces === 0
      ? [checked.line, "Your lead keeps this about you in every project. Change it in Settings → Lead."]
      : [`Was: ${lines[replaces - 1]}`, `Now: ${checked.line}`, "Replaces that line in what your lead knows about you. Change it in Settings → Lead."];
    // An added line goes on the end, so it holds whatever else changed; a replacing card holds only while the line
    // it replaces is still that line.
    const state = replaces === 0 ? {} : { was: lines[replaces - 1] };
    const title = replaces === 0 ? "Remember about you" : "Update what your lead knows about you";
    const stamp = hash({ operation, request, repo: "", state, terms, actor: who.name, generation: who.generation, ceiling: who.ceilingDigest });
    return { version: SHARED_ACTION_VERSION, operation, request, repo: "", title, terms, stamp, state };
  }
  const task =
    operation === "mode_revoke" || operation === "memory_decide" || operation === "incident_resolve" || operation === "finding_resend" || operation.startsWith("code_map_") || operation.startsWith("skill_") || operation.startsWith("knowledge_") || operation.startsWith("decision_") || operation.startsWith("tool_") || operation.startsWith("flow_") || operation.startsWith("subagent_") || operation.startsWith("kit_") || operation.startsWith("sweep_") || operation.startsWith("suggestion_") || operation.startsWith("trial_") || operation === "task_start" || operation.startsWith("direct_chat_")
      ? null
      : text(input, "task", 64);
  const flowTarget = operation.startsWith("flow_") && operation !== "flow_create" && operation !== "flow_script_save" && operation !== "flow_starter" ? flowTargetOf(store, input) : null;
  // v92: a subagent names its project; a question names it through its card's flow.
  const subagentTarget = operation.startsWith("subagent_") && operation !== "subagent_create" && operation !== "subagent_answer" ? store.getSubagent(integer(input, "subagent")) : null;
  if (subagentTarget !== null && subagentTarget.state === "removed") throw Error("That subagent is off the team.");
  const questionTarget = operation === "subagent_answer" ? store.subagentQuestion(integer(input, "question")) : null;
  const questionFlow = questionTarget === null ? null : store.getFlow(store.getFlowCard(questionTarget.card)?.flow ?? -1);
  if (operation === "subagent_answer" && (questionTarget === null || questionFlow === null)) throw Error("That question isn't open any more.");
  const repo =
    operation === "sweep_cancel_rest" ? store.getSweep(integer(input, "sweep"))?.repo
      : operation === "incident_resolve" ? incidentRepoOf(store, integer(input, "incident"))
      : operation === "finding_resend" ? getFinding(store, integer(input, "finding"))?.repo
      : flowTarget !== null ? flowTarget.flow.repo : subagentTarget !== null ? subagentTarget.repo : questionFlow !== null ? questionFlow.repo : task === null ? text(input, "repo", 4096) : store.lookupRef(task)?.repo;
  if (!repo) throw Error("Choose an available project.");
  requireActor(store, who, repo);
  const request = structuredClone(input),
    terms: string[] = [];
  let state: Record<string, unknown>,
    title = CHAT_ACTIONS[operation].label as string;
  if (operation.startsWith("direct_chat_")) {
    if (operation === "direct_chat_start") {
      const provider = text(input, "provider", 40);
      const model = text(input, "model", 120);
      const prompt = text(input, "prompt", 4000);
      const effort = typeof input["effort"] === "string" ? input["effort"] : null;
      if (scanForSecrets(prompt).length > 0) throw Error("Direct Chat prompt cannot contain credentials.");
      state = { repo };
      title = `Start ${provider} Direct Chat`;
      terms.push(
        `Agent: ${provider} · ${model}${effort ? ` (${effort} effort)` : ""}`,
        `Prompt: ${prompt.slice(0, 280)}${prompt.length > 280 ? "…" : ""}`,
        "Runs inside an isolated local clone with no remote until you press Ship.",
      );
    } else if (operation === "direct_chat_reply") {
      const chat = text(input, "chat", 80);
      const prompt = text(input, "prompt", 4000);
      if (scanForSecrets(prompt).length > 0) throw Error("Direct Chat message cannot contain credentials.");
      const row = store.handle.prepare("SELECT id, title, repo, provider, model_id FROM direct_chat_thread WHERE id = ? AND owner = ?").get(chat, who.name) as Record<string, unknown> | undefined;
      if (row === undefined || String(row["repo"]) !== repo) throw Error("That Direct Chat is not available in this project.");
      state = { chat, repo };
      title = `Send to "${String(row["title"]).slice(0, 60)}"`;
      terms.push(
        `Direct Chat: ${String(row["title"])} (${String(row["provider"])} · ${String(row["model_id"])})`,
        `Message: ${prompt.slice(0, 280)}${prompt.length > 280 ? "…" : ""}`,
      );
    } else if (operation === "direct_chat_ship") {
      const chat = text(input, "chat", 80);
      const mode = input["mode"] === "keep-branch" ? "keep-branch" : "ship";
      const row = store.handle.prepare("SELECT id, title, repo, branch, diff_cache_json FROM direct_chat_thread WHERE id = ? AND owner = ? AND archived_at IS NULL").get(chat, who.name) as Record<string, unknown> | undefined;
      if (row === undefined || String(row["repo"]) !== repo) throw Error("That Direct Chat is not available in this project.");
      let changedCount = 0;
      try {
        const parsed = typeof row["diff_cache_json"] === "string" ? JSON.parse(row["diff_cache_json"]) as { changedFiles?: unknown } : null;
        if (Array.isArray(parsed?.changedFiles)) changedCount = parsed.changedFiles.length;
      } catch {}
      state = { chat, repo };
      const chatTitle = String(row["title"] ?? "Direct Chat").slice(0, 60);
      title = `Ship "${chatTitle}"`;
      terms.push(
        `Direct Chat: ${chatTitle} (branch ${String(row["branch"] ?? "")})`,
        changedCount > 0 ? `Changes: ${changedCount} ${changedCount === 1 ? "file" : "files"} changed` : "Inspect current clone changes in the Ship preview.",
        mode === "keep-branch" ? "Mode: Save the branch on this computer." : "Mode: Ship (runs project check before merging).",
        "Opens the Ship preview so you can review and confirm before anything is pushed or merged.",
      );
    } else {
      const chat = text(input, "chat", 80);
      const taskTitle = text(input, "title", 200);
      const goal = text(input, "goal", 8000);
      if ([taskTitle, goal].some(s => scanForSecrets(s).length > 0)) throw Error("Task text cannot contain credentials.");
      const row = store.handle.prepare("SELECT id, title, repo, branch FROM direct_chat_thread WHERE id = ? AND owner = ?").get(chat, who.name) as Record<string, unknown> | undefined;
      if (row === undefined || String(row["repo"]) !== repo) throw Error("That Direct Chat is not available in this project.");
      state = { chat, repo };
      title = `Promote "${String(row["title"]).slice(0, 50)}" to Task`;
      terms.push(
        `Task title: ${taskTitle}`,
        `Goal: ${goal.slice(0, 280)}${goal.length > 280 ? "…" : ""}`,
        `Source Direct Chat branch: ${String(row["branch"] ?? "")}`,
        "Files an ordinary task. Building still requires your approval.",
      );
    }
  } else if (PARITY_ACTIONS.has(operation)) {
    const made = parityAction(store, who, operation, input, repo, flowTarget?.flow ?? null, now, request, root);
    state = made.state;
    title = made.title;
    terms.push(...made.terms);
  } else if (operation.startsWith("skill_")) {
    const view = skillsView(store, repo, who.name);
    state = {
      identity: view.identity,
      revision: view.revision,
      selection: view.selection,
      library: view.library.map((one) => one.sha),
    };
    if (operation === "skill_import") {
      if (input["files"] !== undefined && input["content"] !== undefined)
        throw Error("Choose one source for this skill.");
      const files =
        input["files"] === undefined
          ? [
              {
                path: "SKILL.md",
                base64: Buffer.from(text(input, "content", 12000)).toString(
                  "base64",
                ),
              },
            ]
          : (input["files"] as SkillFile[]);
      const skill = validateSkill(files, "Chat import");
      request["files"] = skill.files;
      delete request["content"];
      title = `Add ${skill.name}`;
      terms.push(
        "Adds this version to your library. It will not be enabled automatically.",
        ...skill.files.map(
          (file) =>
            `${file.path}\n${Buffer.from(file.base64, "base64").toString("utf8")}`,
        ),
      );
    } else if (operation === "skill_restore") {
      const restore = integer(input, "restore");
      const selection = skillsVersion(store, repo, who.name, restore);
      state["restore"] = selection;
      terms.push(
        `Restore skills version ${restore}. Future runs use this selection; existing runs keep their saved skills.`,
        ...Object.entries(selection).map(
          ([name, choice]) =>
            `${name}: ${choice.enabled ? "enabled" : "disabled"}\nVersion ${choice.sha}`,
        ),
      );
    } else {
      const version = text(input, "version", 64);
      const matches = /^[a-f0-9]{20,64}$/.test(version)
        ? view.library.filter((one) => one.sha.startsWith(version))
        : [];
      if (matches.length !== 1)
        throw Error("Choose an exact skill version from get_skills.");
      const skill = matches[0]!;
      request["version"] = skill.sha;
      title = `${CHAT_ACTIONS[operation].label}: ${skill.name}`;
      terms.push(
        `Version ${view.library.filter((one) => one.sha.startsWith(skill.sha.slice(0, 20))).length === 1 ? skill.sha.slice(0, 20) : skill.sha}`,
        operation === "skill_test"
          ? `Sample request:\n${text(input, "sample", 800)}\nCreates a report task under the existing approval rules.`
          : "Changes skills for future runs. Existing runs keep their saved versions.",
      );
      if (
        operation === "skill_test" &&
        !/^[a-f0-9-]{36}$/.test(text(input, "nonce", 36))
      )
        throw Error("This test request has no saved identity.");
    }
  } else if (operation.startsWith("tool_")) {
    // The staleness fence: the project's tools as the card saw them.
    const current = projectToolsOf(store, repo);
    state = { tools: current.map((one) => `${one.name}:${one.digest}`) };
    const project = repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo;
    if (operation === "tool_add") {
      const spec = toolSpecFromRequest(input);
      if (current.some((one) => one.name === spec.name))
        throw Error(`${project} already has a tool called ${spec.name}.`);
      // The request is rewritten to exactly what was checked, so confirming re-checks the same words.
      for (const key of ["name", "command", "args", "url", "secrets", "about"]) delete request[key];
      if (input["catalog"] === undefined) Object.assign(request, { name: spec.name, ...(spec.transport === "http" ? { url: spec.url } : { command: spec.command, args: spec.args }), secrets: spec.secrets.map((one) => one.name), about: spec.about });
      const needs = spec.secrets.filter((one) => !one.optional).map((one) => one.name);
      title = `Add ${spec.name} to ${project}`;
      terms.push(
        spec.about,
        `Starts: ${toolCommandLine(spec)}`,
        "It runs on this computer with the same access as your builds. Work you approve from now on can use it; tasks approved earlier need approving again to use it.",
        needs.length > 0
          ? `Needs ${needs.join(" and ")}. Set ${needs.length === 1 ? "it" : "them"} on the Tools page after adding, never in chat.`
          : "Test it on the Tools page after adding.",
      );
    } else {
      const name = text(input, "name", 40);
      if (!current.some((one) => one.name === name))
        throw Error(`${project} has no tool called ${name}.`);
      title = `Remove ${name} from ${project}`;
      terms.push("Builds stop using it right away. Its stored secrets are deleted.");
    }
  } else if (operation === "kit_setup") {
    // a starter kit — its subagent, its flow and its buttons.
    const project = repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo;
    const kit = kitOf(String(input["kit"] ?? ""));
    if (kit === null) throw Error(`Choose a kit: ${KITS.map(one => one.id).join(", ")}.`);
    if (kitInstalled(store, kit, repo) !== null) throw Error(`${kit.name} is already set up in ${project}.`);
    const template = SUBAGENT_TEMPLATES.find(one => one.id === kit.subagent.template);
    title = `Set up ${kit.name} in ${project}`;
    terms.push(kit.promise, `Adds ${kit.subagent.handle.charAt(0).toUpperCase()}${kit.subagent.handle.slice(1)} (${template?.label.toLowerCase() ?? "a subagent"}) and the ${kit.flowName} flow${kit.buttons.length === 0 ? "" : ` with its ${kit.buttons.map(one => `“${one.label}”`).join(" and ")} button`}. Nothing goes out without your approval.`);
    state = {};
  } else if (operation.startsWith("subagent_")) {
    const project = repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo;
    const mate = subagentTarget;
    if (operation === "subagent_create") {
      const template = SUBAGENT_TEMPLATES.find(one => one.id === input["template"]);
      const given = typeof input["soul"] === "string" && input["soul"].trim() !== "" ? text(input, "soul", SOUL_CHARS) : null;
      if ((template === undefined) === (given === null)) throw Error("Start from a template, or write the whole soul file, not both.");
      let soul = given ?? template!.soul;
      if (typeof input["name"] === "string" && input["name"].trim() !== "") soul = renamedSoul(soul, text(input, "name", 40));
      const read = parseSoul(soul);
      if (!read.ok) throw Error(read.problem);
      if (store.subagentByHandle(repo, handleOf(read.soul.name)) !== null) throw Error(`There's already a subagent called ${read.soul.name} in ${project}.`);
      Object.assign(request, { soul }); delete request["template"]; delete request["name"];
      state = { handle: handleOf(read.soul.name) };
      title = `Add ${subagentLabel(read.soul)} to the team in ${project}`;
      terms.push(soul.trim(), `${read.soul.name} decides only within these rules and asks you when they say to. Subagents never approve code tasks or merges.`);
    } else if (operation === "subagent_soul") {
      const soul = text(input, "soul", SOUL_CHARS);
      const read = parseSoul(soul);
      if (!read.ok) throw Error(read.problem);
      if (handleOf(read.soul.name) !== mate!.handle) throw Error("Keep the subagent's name; make a new subagent for another name.");
      if (soul.trim() === mate!.soul.trim()) throw Error("That's already its soul file.");
      state = { version: mate!.version };
      title = `Update ${subagentLabel(read.soul)}'s soul file`;
      terms.push(soul.trim(), `Replaces version ${mate!.version}. Its next turn reads this.`);
    } else if (operation === "subagent_state") {
      const wanted = input["state"];
      if (wanted !== "active" && wanted !== "paused" && wanted !== "removed") throw Error("Choose pause, resume or remove.");
      state = { state: mate!.state };
      title = `${wanted === "paused" ? "Pause" : wanted === "active" ? "Resume" : "Remove"} ${labelOf(mate!)}`;
      terms.push(wanted === "paused" ? "Its decisions go to people and the zones it handles wait until you resume it." : wanted === "active" ? "It picks up its zones' cards again." : "It leaves the team: zones that name it go to people.");
    } else if (operation === "subagent_tools") {
      // v94: which project tools it may use, and its rule for one action.
      const tool = text(input, "tool", 40);
      const change = input["change"];
      const grant = store.subagentGrant(mate!.id, tool);
      const name = nameOf(mate!);
      const grants = store.subagentGrants(mate!.id);
      const uses = grants.length === 0 ? ` ${name} doesn't use any tools yet.` : ` ${name} uses ${grants.map(one => `${one.tool} (actions: ${one.actions.map(each => each.name).join(", ")})`).join("; ")}.`;
      if (change === "grant") {
        const found = projectToolsOf(store, repo).find(one => one.name === tool);
        const named = projectToolsOf(store, repo).map(one => one.name);
        if (found === undefined) throw Error(`${project} has no tool called ${tool}.${named.length === 0 ? " Add it on the Tools page first." : ` Its tools: ${named.join(", ")}.`}${uses}`);
        if (grant !== null) throw Error(`${name} can already use ${tool}.`);
        if ((found.lastTest?.tools ?? []).length === 0) throw Error(`${tool} hasn't said what it can do yet. Test it on the Tools page first.`);
        // Giving a subagent a tool takes the person's password (chat-management.md §0a.3), which never goes in chat.
        throw Error(`Giving ${name} a tool takes your password. Open ${name}'s page in Toolroll, then Tools → Let ${name} use ${tool}.`);
      } else if (change === "revoke") {
        if (grant === null) throw Error(`${name} doesn't use a tool called ${tool}.${uses}`);
        state = { rules: JSON.stringify(grant.rules) };
        title = `Stop ${name} using ${tool}`;
        terms.push("Calls waiting for your approval are cancelled.");
      } else if (change === "rule") {
        if (grant === null) throw Error(`${name} doesn't use a tool called ${tool}.${uses}`);
        const action = text(input, "action", 64);
        const limit = input["limitField"] === undefined || input["limitField"] === null || input["limitField"] === "" ? null : { field: input["limitField"], over: input["limitOver"] };
        const checked = checkRule(grant, action, { use: input["use"], limit, undo: input["undoWith"] ?? grant.rules[action]?.undo ?? "" });
        if (!checked.ok) throw Error(checked.said);
        // Letting it do more on its own takes the person's password (chat-management.md §0a.3), never a card.
        const info = grant.actions.find(one => one.name === action)!;
        if (ruleLoosens(grant.rules[action] ?? defaultRule(info), checked.rule)) throw Error(`Letting ${name} do more with ${action} on its own takes your password. Change the rule on ${name}'s page in Toolroll.`);
        state = { rules: JSON.stringify(grant.rules) };
        title = `${name}: ${action} — ${ruleWords(checked.rule)}`;
        terms.push(`${tool} → ${action}: ${ruleWords(checked.rule)}.`, `Was: ${ruleWords(grant.rules[action] ?? { use: "ask" })}.`,
          ...(checked.rule.undo === undefined ? [] : [`A person can undo it with ${checked.rule.undo}, called with the same input.`]));
      } else throw Error("Choose grant, revoke or rule.");
    } else if (operation === "subagent_undo") {
      // v97: undo one of its tool calls with the action its manager named for that.
      const call = store.subagentCall(integer(input, "call"));
      const undo = call === null || call.subagent !== mate!.id ? null : undoFor(store, call);
      if (call === null || undo === null) throw Error(call?.undoneBy ? `${call.undoneBy} already undid it.` : "That call can't be undone: its action has no undo set on the subagent's Tools.");
      title = `Undo ${nameOf(mate!)}'s ${call.action}`;
      terms.push(`Undoes: ${callWords(call.tool, call.action, call.input, 300)}`, `By calling: ${callWords(call.tool, undo, call.input, 300)}`, "It's made as you, with the same input, and both calls keep their receipts.");
      state = { call: call.id };
    } else if (operation === "subagent_routine") {
      // v96: a routine: on a schedule, a card on its desk saying what to do; its answer goes to its manager.
      const name = nameOf(mate!);
      if (input["change"] === "add") {
        const schedule = routineSchedule(text(input, "schedule", 80));
        if (schedule === null) throw Error("Say the schedule like “weekdays 09:00”, “daily 17:00 Europe/London”, “monday 09:00” or “every 2 hours”.");
        const what = text(input, "text", 200).replace(/\s+/g, " ").trim();
        if (what === "") throw Error("Say what it should do each time.");
        Object.assign(request, { schedule, text: what });
        title = `${name}: ${what}`.slice(0, 120);
        terms.push(`When: ${describeSchedule(parseSchedule(schedule)!)}`, `What: ${what}`, `Each time, a card lands on ${name}'s desk; ${name} works it within its rules and tools, and the answer goes to ${mate!.manager}.`);
        state = { routines: routinesOf(store, mate!).length };
      } else if (input["change"] === "remove") {
        const routine = routinesOf(store, mate!).find(one => one.id === integer(input, "routine"));
        if (routine === undefined) throw Error("That routine is already gone.");
        title = `Stop ${name}'s routine`;
        terms.push(`${describeSchedule(parseSchedule(routine.schedule) ?? { kind: "every", minutes: 60 })}: ${routine.text}`);
        state = { routine: routine.id };
      } else throw Error("Choose add or remove.");
    } else if (operation === "subagent_memory") {
      // v95: edit or forget one thing it remembers.
      const memory = store.subagentMemory(integer(input, "memory"));
      if (memory === null || memory.subagent !== mate!.id) throw Error(`${nameOf(mate!)} doesn't remember that any more.`);
      if (input["change"] === "forget") {
        title = `${nameOf(mate!)} forgets: ${memory.text.slice(0, 60)}`;
        terms.push(memory.text);
      } else if (input["change"] === "edit") {
        const clean = cleanMemory(text(input, "text", 400));
        if (!clean.ok) throw Error(clean.said);
        request["text"] = clean.text;
        title = `Change what ${nameOf(mate!)} remembers`;
        terms.push(`Was: ${memory.text}`, `Now: ${clean.text}`);
      } else throw Error("Choose edit or forget.");
      state = { text: memory.text };
    } else if (operation === "subagent_ask") {
      // D5: the lead delegates. The card says exactly what goes to the subagent, which works it within its own rules.
      const asked = text(input, "text", 4000).replace(/\r\n?/g, "\n").trim();
      if (asked === "") throw Error(`Say what to ask ${nameOf(mate!)}.`);
      if (mate!.state !== "active") throw Error(`${nameOf(mate!)} is paused. Resume it first.`);
      request["text"] = asked;
      state = { subagent: mate!.id, version: mate!.version };
      title = `Ask ${nameOf(mate!)}`;
      terms.push(asked, `${nameOf(mate!)} works on it within its own rules and tools, asks you first where they say to, and its answer comes back to you. It never approves code tasks or merges.`);
    } else if (operation === "subagent_note") {
      const note = cleanMemory(text(input, "note", 1000));
      if (!note.ok) throw Error(note.said);
      request["note"] = note.text;
      state = { subagent: mate!.id };
      title = `Tell ${nameOf(mate!)}`;
      terms.push(note.text, "It keeps this in its memory: every turn reads the latest ten things people told it.");
    } else {
      const question = questionTarget!;
      if (question.state !== "open") throw Error("That question was already answered.");
      if (question.askedOf !== who.name) throw Error(`Only ${question.askedOf} can answer this one.`);
      const choice = typeof input["choice"] === "string" ? question.options.find(one => one.id === input["choice"] || one.label.toLowerCase() === String(input["choice"]).trim().toLowerCase()) ?? null : null;
      const said = typeof input["text"] === "string" ? text(input, "text", 2000).trim() : "";
      if (choice === null && said === "") throw Error("Pick one of its options or say the answer.");
      Object.assign(request, { choice: choice?.id ?? null, text: said || null });
      state = { question: question.id };
      const subagentOf = store.getSubagent(question.subagent);
      title = `Answer ${subagentOf === null ? "the subagent" : nameOf(subagentOf)}`;
      terms.push(question.question, `Your answer: ${[choice?.label, said].filter(Boolean).join(" — ")}`);
    }
  } else if (operation === "task_start") {
    // A Start card (docs/plans/one-step-chat.md C2). The preview is the one the lead's turn loop prepared in this card's
    // own turn, for this person, on chat (never an id the model chose: the request only names it back), unexpired and
    // unused. Every word below is Toolroll's, from a filing dry-run in a savepoint that is always rolled back, with the
    // fast start rules read on it: the tap files again, and the stamp, approve()'s digest and its whole-terms check refuse
    // anything that differs.
    const preview = text(input, "preview", 64);
    const saved = turn === undefined ? null : chatStartPreview(store, preview, who.name, turn, now);
    if (saved === null || saved.repo !== repo) throw Error("This expired. Ask again.");
    const read = chatStartDryRun(store, { actor: who.name, repo, title: saved.title, taskId: saved.taskId, sizing: saved.sizing }, now);
    if (!read.ok) throw Error(`${fastRefusalWords(read.reason)} Ask for an ordinary task instead.`);
    if (read.scope.digest !== saved.digest) throw Error("This changed since it was drafted. Ask again.");
    const authority = scopeAuthorityOf(read.scope, { authMode: readAuthModeStrict });
    if (!authority.ok) throw Error(authority.problem);
    state = { preview, taskId: saved.taskId, digest: read.scope.digest };
    const project = repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo;
    title = `Start work in ${project}: ${saved.title}`;
    terms.push(
      `Starts now as a small change. If it grows past ${FAST_MAX_FILES} files or ${FAST_MAX_LINES} changed lines, it waits for you to approve it again.`,
      // The goal and its one success test are the lead's words, shown exactly and labelled as the lead's.
      `Written by the lead from your request: ${quoted(saved.title)}`,
      scopeTermsText(read.scope),
      ...fastTermsLines(store, read.scope, repo).map(line => `${line.label}: ${line.words}`),
      `Agent permissions and limits\n${runtimeTerms(authority.profile)}\n${authority.authMode === "api-key" ? "Uses your API key; spend is charged to that account." : authority.authMode === "subscription" ? "Uses your subscription login." : ""}`,
    );
  } else if (operation === "sweep_cancel_rest") {
    // Exactly the items open now: if any settles or starts in between, the card is stale and a fresh one is needed.
    const table = sweepTable(store, integer(input, "sweep"), now, who.repos);
    if (table === null || table.repo !== repo) throw Error("That sweep isn't one of yours.");
    // Exactly the items as they stand now — each one's active task (a revision, after one), state, running attempt and
    // last change: any change makes this card stale, so nothing is acted on that wasn't shown.
    const open = sweepOpen(store, table, now);
    if (open.length === 0) throw Error("Nothing in that sweep is still unfinished.");
    state = { open };
    title = `Cancel the rest of ${table.title}`;
    const running = open.filter(one => one.run !== null);
    terms.push(`Cancels ${open.length - running.length} unfinished item${open.length - running.length === 1 ? "" : "s"}${running.length === 0 ? "" : ` and stops ${running.length} running build${running.length === 1 ? "" : "s"}`}: ${open.map(one => `${one.label} (${one.task})`).join(", ")}.`, "Finished results stay.");
  } else if (operation === "sweep_file") {
    // Everything the person approves is on this screen: the shared rules, every item, the one success test, the
    // limit. Confirming files exactly these and approves exactly these scopes; anything changed is a new card.
    const sweepTitle = text(input, "title", 200).trim(), brief = text(input, "brief", 8000).trim();
    const items = Array.isArray(input["items"]) ? input["items"] as Record<string, unknown>[] : [];
    if (items.length < 2 || items.length > 20) throw Error("A sweep is 2 to 20 items. For one, propose a task.");
    const cleaned = items.map((one, index) => ({ title: text(one, "title", 200).trim(), item: text(one, "item", 4000).trim(), index }));
    const maxParallel = integer(input, "maxParallel");
    if (maxParallel < 1 || maxParallel > 8) throw Error("Run 1 to 8 at once.");
    request["title"] = sweepTitle; request["brief"] = brief; request["items"] = cleaned.map(({ title, item }) => ({ title, item }));
    const project = repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo;
    title = `Start a sweep in ${project}: ${sweepTitle}`;
    // Every word each child's scope will hold is shown here (the security review: nothing approved off-screen): its
    // goal is the shared rules, then its item, then the verdict line; its success test is the shared acceptance.
    const acceptance = Array.isArray(input["acceptance"]) ? input["acceptance"] as Record<string, unknown>[] : [];
    if (acceptance.length === 0) throw Error("A sweep needs a success test every item shares.");
    // Every child's scope exactly as filing would make it — its words AND its agent's permissions, limits and route —
    // found by filing them in a savepoint that is always rolled back (prepare writes nothing). They are on this card and
    // in its state: if a project default changes before confirm, the card is stale and nothing is filed or approved.
    const children = sweepChildScopes(store, who, repo, brief, cleaned.map(({ title, item }) => ({ title, item })), input["acceptance"], now);
    state = { children: children.map(one => one.fingerprint) };
    const tests = acceptance.map((one, index) => `Success test ${index + 1}${typeof one["id"] === "string" ? ` (${one["id"]})` : ""}: ${String(one["statement"] ?? "")}${Array.isArray(one["evidence"]) ? ` — shown by ${(one["evidence"] as unknown[]).map(String).join(", ")}` : ""}`);
    terms.push(
      `${cleaned.length} tasks, each in its own worktree on its own branch, at most ${maxParallel} running at once, built directly (no separate planning step).`,
      `Shared rules for every item: ${brief}`,
      ...cleaned.map(one => `Item ${one.index + 1} — ${one.title}: ${one.item}`),
      `Each item's goal is the shared rules, then its own item, then: ${VERDICT_RULE}`,
      ...tests.map(line => `Every item — ${line}`),
      ...(children.every(one => one.runtime === children[0]!.runtime) ? [`Every item — ${children[0]!.runtime}`] : children.map((one, index) => `Item ${index + 1} — ${one.runtime}`)),
      // Each item's own terms, word for word: its yes is bound to this text.
      ...children.map((one, index) => `Item ${index + 1} in full:\n${one.terms}`),
      "Confirming files all of them and approves each one's scope exactly as shown. An item that needs a second person, or that the project's rules keep from its requester, is filed and waits for its own approval.",
      "Each ends with a verdict (fixed, not reproducible, blocked or done) and the sweep's table shows them as they land.",
    );
  } else if (operation.startsWith("flow_")) {
    const project = repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo;
    if (operation === "flow_create") {
      const name = text(input, "name", 80).trim();
      const definition = flowDrawingOf(store, input, repo);
      const elsewhere = crossProjectProblem(store, definition, { repo, owner: who.name });
      if (elsewhere !== null) throw Error(elsewhere);
      request["name"] = name;
      request["definition"] = definition;
      state = {};
      title = `Create the ${name} flow in ${project}`;
      terms.push(...flowTerms(definition, null));
      // A template's trigger (Issues to PRs: labelled issues) comes with it, checked as the flow will have it.
      if (input["trigger"] !== undefined) {
        const draft: FlowRow = { id: 0, repo, name, definitionJson: JSON.stringify(definition), revision: 1, state: "active", createdBy: who.name, createdAt: now.toISOString(), updatedBy: who.name, updatedAt: now.toISOString(), owner: who.name };
        const config = validateTriggerConfig(input["trigger"], { store, flow: draft, definition, actor: who.name });
        if (takesDeliveries(config)) throw Error("Webhook addresses are secrets, so they are set up on the flow's Triggers panel.");
        request["trigger"] = config;
        terms.push(`Starts cards from: ${describeTrigger(config, store)}. Only what happens from now on counts.`);
      }
    } else if (operation === "flow_starter") {
      const starter = starterOf(String(input["starter"] ?? ""));
      if (starter === null) throw Error(`Choose a starter flow: ${STARTER_FLOWS.map(one => one.id).join(", ")}.`);
      if (starterFlowOf(store, starter, repo) !== null) throw Error(`${starter.name} is already on in ${project}.`);
      const blocked = startersFor(store, repo).find(one => one.id === starter.id)?.blocked ?? null;
      if (blocked !== null) throw Error(blocked);
      state = {};
      title = `Switch on ${starter.name} in ${project}`;
      terms.push(...starterTerms(store, starter, repo));
    } else if (operation === "flow_edit") {
      const { flow, definition: before } = flowTarget!;
      const name = input["name"] === undefined ? flow.name : text(input, "name", 80).trim();
      const definition = input["definition"] === undefined ? before : flowDrawingOf(store, input, repo);
      const redrawn = flowDigest(definition) !== flowDigest(before);
      const elsewhere = crossProjectProblem(store, definition, flow, who.name);
      if (elsewhere !== null) throw Error(elsewhere);
      if (!redrawn && name === flow.name) throw Error("That's the flow as it is now.");
      Object.assign(request, { name, definition });
      state = { flow: flow.id, revision: flow.revision };
      title = `Change the ${flow.name} flow`;
      if (name !== flow.name) terms.push(`Renames it to ${name}.`);
      if (redrawn) terms.push(...flowTerms(definition, before));
    } else if (operation === "flow_card_add") {
      const { flow, definition } = flowTarget!;
      const words = flowCardText(input["title"], input["description"]);
      if ("problem" in words) throw Error(words.problem);
      const stage = flowZoneOf(definition, input, definition.start);
      Object.assign(request, { title: words.title, zone: stage.id });
      if (words.description === null) delete request["description"]; else request["description"] = words.description;
      state = { flow: flow.id, revision: flow.revision };
      title = `Add ${quoted(words.title)} to ${flow.name}`;
      terms.push(words.description === null ? words.title : `${words.title}\n${words.description}`, `Starts in ${stage.title}: ${FLOW_KIND_WORDS[stage.kind].about}`);
    } else if (operation === "flow_script_save") {
      const draft = validateScript((input["script"] ?? {}) as Record<string, unknown>);
      const current = store.flowScript(repo, draft.name);
      if (current !== null && current.digest === scriptDigest(draft) && current.about === draft.about) throw Error(`${draft.name} is already saved exactly like that.`);
      request["script"] = draft;
      state = { current: current?.digest ?? null, version: current?.version ?? 0 };
      title = `${current === null ? "Save" : "Update"} the ${draft.name} script in ${project}`;
      const language = draft.language === "python" ? "Python" : draft.language === "node" ? "Node" : "Shell";
      terms.push(`${draft.name}: ${draft.about}`, draft.file === null ? draft.body : `Runs the project's file ${draft.file}`,
        `${language}, with no AI, for up to ${draft.timeoutMinutes} minutes, whenever a card reaches a zone that runs it (or a schedule does). It gets the card as data; what it prints is passed on.${current === null ? "" : ` Replaces version ${current.version} everywhere it's used.`}`);
    } else if (operation === "flow_trigger_add") {
      const { flow, definition } = flowTarget!;
      const config = validateTriggerConfig(input["trigger"], { store, flow, definition, actor: who.name });
      // A webhook address is a secret: it is made and shown on the flow's own Triggers panel, never through chat.
      if (takesDeliveries(config)) throw Error("Webhook addresses are secrets, so they are set up on the flow's Triggers panel. From chat, use a trigger that is checked every 2 minutes.");
      request["trigger"] = config;
      state = { flow: flow.id, revision: flow.revision };
      title = `Add a trigger to ${flow.name}`;
      const zone = definition.stages.find(one => one.id === (config.zone ?? definition.start))?.title ?? "the first zone";
      terms.push(describeTrigger(config, store), `Cards start in ${zone}.`);
      if (config.kind === "github" && config.from === "anyone") terms.push("Anyone who can open one there can write what the agent reads.");
      if (config.kind === "linear" && readLinearKey(configDirOf(store)) === null) terms.push("It needs a Linear API key, saved on the flow's Triggers panel (never in chat).");
      if (config.kind === "github" || config.kind === "linear") terms.push("Only what happens from now on counts; nothing already there is added.");
      terms.push("Work a card starts still waits for your usual approvals.");
    } else if (operation === "flow_browser" || operation === "flow_browser_off") {
      const { flow } = flowTarget!;
      const view = browserViewOf(store, flow);
      if (view === null) throw Error(`No zone in ${flow.name} says it starts a browser. Mark its script zone first (edit the flow), then propose this.`);
      // As on the flow page (route table: instance access), a project-limited account can't allow browser use.
      if (operation === "flow_browser" && store.accountOf(who.name)?.projects !== null) throw Error("Allowing browser use needs an account with access to every project.");
      if (operation === "flow_browser_off") {
        if (liveBrowserGrant(store, flow.id) === null) throw Error(`Browser use isn't allowed for ${flow.name}.`);
        state = { flow: flow.id, grant: liveBrowserGrant(store, flow.id)!.id };
        title = `Turn off browser use in ${flow.name}`;
        terms.push(`${flow.name}'s browser zones stop and wait until a person allows browser use again.`);
      } else {
        if (view.status === "allowed") throw Error(`${view.words}.`);
        if (view.digest === null) throw Error(view.problem ?? "This flow's browser zones can't be approved as they are.");
        // The approval the person reads and the one their password signs: the digest is re-derived when they confirm.
        state = { flow: flow.id, revision: flow.revision, digest: view.digest };
        title = `Allow browser use in ${flow.name}`;
        terms.push(`Flow: ${flow.name} · project ${project}`,
          // Each script by its short digest: the whole approval, every script's full digest included, is bound in the state.
          ...view.zones.map(zone => `${zone.title} runs ${zone.script} v${zone.version}\nScript ${zone.digest.slice(0, 12)}`),
          "Each run of these zones starts a headless Chromium.", ...view.terms);
      }
    } else if (operation === "flow_trigger_pause" || operation === "flow_trigger_resume" || operation === "flow_trigger_remove") {
      const { flow, trigger } = flowTarget!;
      const config = trigger === null ? null : triggerConfigOf(trigger);
      if (trigger === null || config === null) throw Error("Choose a trigger from get_flows.");
      if (operation === "flow_trigger_pause" && trigger.state === "paused") throw Error("That trigger is already paused.");
      if (operation === "flow_trigger_resume" && trigger.state === "active") throw Error("That trigger is already on.");
      state = { trigger: trigger.id, state: trigger.state, updatedAt: trigger.updatedAt };
      const what = describeTrigger(config, store);
      title = `${operation === "flow_trigger_pause" ? "Pause" : operation === "flow_trigger_resume" ? "Turn on" : "Remove"} a trigger on ${flow.name}`;
      terms.push(what, operation === "flow_trigger_pause" ? "It stops adding cards until it's turned on again. Cards it already added stay." : operation === "flow_trigger_resume" ? "It adds cards again, starting from now." : `It stops adding cards for good${takesDeliveries(config) ? ", and its webhook address stops working" : ""}. Cards it already added stay.`);
    } else {
      const { definition, card } = flowTarget!;
      if (card === null) throw Error("Choose a card from get_flows.");
      const at = definition.stages.find(one => one.id === card.stage);
      state = { card: card.id, entry: card.entry, stage: card.stage };
      if (operation === "flow_card_comment" || operation === "flow_card_assign" || operation === "flow_card_watch") {
        const people = flowPeople(store, flowTarget!.flow.repo);
        if (operation === "flow_card_comment") {
          const note = text(input, "note", TEXT_LIMITS.note).trim();
          const mentions = mentionsIn(note, people);
          request["note"] = note;
          title = `Comment on ${quoted(card.title)}`;
          terms.push(note, mentions.length === 0 ? "Its owner and followers hear about it." : `${mentions.join(" and ")} ${mentions.length === 1 ? "is" : "are"} pinged; its owner and followers hear about it too.`);
        } else if (operation === "flow_card_assign") {
          const said = input["owner"] === null || input["owner"] === undefined ? "" : text(input, "owner", 64).trim();
          const owner = said === "" ? null : people.find(one => one.toLowerCase() === said.toLowerCase()) ?? null;
          if (said !== "" && owner === null) throw Error(`No one called ${said} can work on this project.`);
          if (owner === card.owner) throw Error(owner === null ? "It has no owner already." : `${owner === who.name ? "You already own" : `${owner} already owns`} it.`);
          request["owner"] = owner;
          state["owner"] = card.owner;
          title = owner === null ? `Leave ${quoted(card.title)} without an owner` : `Make ${owner === who.name ? "you" : owner} the owner of ${quoted(card.title)}`;
          terms.push(owner === null ? "No one owns it; its followers still hear about it." : `${owner === who.name ? "You" : owner} will hear when it needs ${owner === who.name ? "you" : "them"}, is sent back, fails or finishes.`);
        } else {
          const watching = input["watching"] !== false;
          request["watching"] = watching;
          title = `${watching ? "Follow" : "Stop following"} ${quoted(card.title)}`;
          terms.push(watching ? "You'll hear when it moves, is commented on, or finishes." : "You won't hear about it unless someone mentions you.");
        }
      } else if (operation === "flow_card_move") {
        const stage = flowZoneOf(definition, input, null);
        if (stage.id === card.stage) throw Error(`It's already in ${stage.title}.`);
        request["zone"] = stage.id;
        title = `Move ${quoted(card.title)} to ${stage.title}`;
        terms.push(`From ${at?.title ?? "its zone"} to ${stage.title}.`, `${stage.title}: ${FLOW_KIND_WORDS[stage.kind].about}`);
      } else if (operation === "flow_card_cancel") {
        title = `Take ${quoted(card.title)} out of the flow`;
        terms.push("The card leaves the flow. Any tasks it filed stay as they are.");
      } else if (operation === "flow_card_choose") {
        // "Person chooses" (flow-send.ts): one of the zone's own options, or a reply that becomes the note.
        if (at?.kind !== "choose") throw Error("That card isn't waiting for a choice.");
        const person = flowPersonOf(card, flowTarget!.flow);
        if (person !== who.name) throw Error(`Only ${person} chooses here.`);
        const titleOf = (id: string) => definition.stages.find(one => one.id === id)?.title ?? id;
        if (input["choice"] !== undefined && input["choice"] !== null) {
          const index = Number(input["choice"]) - 1;
          const option = Number.isSafeInteger(input["choice"]) ? (at.options ?? [])[index] : undefined;
          if (option === undefined) throw Error(`Choose one of its ${(at.options ?? []).length} options, by number.`);
          delete request["note"];
          // Bound to the option as shown: if the flow's options change before it is confirmed, it is refused.
          Object.assign(state, { label: option.label, to: option.to });
          title = `Choose “${option.label}” for ${quoted(card.title)}`;
          terms.push(option.to === "end" ? `${at.title}: “${option.label}”. The card is closed as Ignored.` : `${at.title}: “${option.label}”. It moves to ${titleOf(option.to)}.`);
        } else {
          const note = input["note"] === undefined ? "" : text(input, "note", TEXT_LIMITS.note).trim();
          const target = replyTarget(at);
          if (target === null) throw Error("This step takes one of its options, not a reply.");
          if (note === "") throw Error("Say what you'd change, or choose an option by number.");
          request["note"] = note;
          state["to"] = target;
          title = `Reply on ${quoted(card.title)}`;
          terms.push(`${at.title}: your reply goes to ${titleOf(target)} as its note:\n${note}`);
        }
      } else {
        if (at?.kind !== "approval") throw Error("That card isn't waiting for a decision.");
        const decider = deciderOf(at, flowTarget!.flow);
        if (decider !== null && decider !== who.name) throw Error(`Only ${decider} decides here.`);
        const note = input["note"] === undefined ? "" : text(input, "note", TEXT_LIMITS.note).trim();
        const titleOf = (id: string | null) => definition.stages.find(one => one.id === id)?.title ?? null;
        if (operation === "flow_card_approve") {
          title = `Approve ${quoted(card.title)}`;
          terms.push(`${at.title}: approved. ${at.next === null ? "The card is done." : `It moves to ${titleOf(at.next)}.`}`);
          if (note !== "") terms.push(`Note: ${note}`);
        } else {
          if (at.onFail === null) throw Error("This step has nowhere to send work back to.");
          if (note === "") throw Error("Say what should change.");
          const back = definition.stages.find(one => one.id === at.onFail);
          title = `Send ${quoted(card.title)} back`;
          terms.push(`${at.title}: sent back to ${back?.title ?? at.onFail} with this note:\n${note}`);
          if (back?.kind === "task" && card.primaryTask !== null) terms.push("It already has a result, so the build makes a revision of that same work, with your note.");
        }
        if (note === "") delete request["note"]; else request["note"] = note;
      }
    }
  } else if (operation === "suggestion_not_now") {
    // Only a suggestion on offer now, by its exact id (which binds its evidence, prices and Models generations).
    const asked = text(input, "suggestion", 200);
    const offer = suggestionsFor(store, repo, now).find(one => one.id === asked);
    if (offer === undefined) throw Error("That suggestion isn't on offer any more. See Settings → Models.");
    state = { suggestion: offer.id };
    title = `Not now: ${offer.name} for ${offer.cohortSize === "small" ? "small" : "routine"} tasks`;
    terms.push(suggestionWords(offer), "Keeps this suggestion quiet for 30 days. Nothing about which models run changes. To accept it instead, review it in Settings → Models.");
  } else if (operation === "trial_stop") {
    // Only a live trial of this project, by its number; the card is stale once the trial moves.
    const asked = integer(input, "trial");
    const trial = Number.isSafeInteger(asked) ? ruleById(store, asked) : null;
    if (trial === null || trial.kind !== "trial" || trial.repo !== repo || (trial.state !== "trialling" && trial.state !== "paused")) throw Error("That trial isn't running any more. See Settings → Models.");
    state = { trial: trial.id, generation: trial.generation };
    title = "Stop trying a cheaper model";
    terms.push(trialWords(store, trial), "New tasks build on the configured model again. Tasks a person already approved on the trial keep that model.");
  } else if (operation === "code_map_switch") {
    const on = input["on"] === true;
    state = { on: codeMapOn(store, repo) };
    title = on ? "Turn the code map on" : "Turn the code map off";
    terms.push(on ? "Toolroll keeps a map of main for this project, and builds get it." : "No new maps are made, and builds get none. The last map stays saved.");
  } else if (operation === "code_map_holdout_end") {
    state = { holdout: true };
    title = "End the code map holdout";
    terms.push("No new builds are enrolled. Builds already enrolled keep their arm, so the results stay comparable.");
  } else if (operation.startsWith("decision_")) {
    // The staleness fence: the newest decision id and the active count, so a
    // card drafted before a subagent recorded or retired one is refused.
    const stamp = store.handle.prepare("SELECT COALESCE(MAX(id),0) AS newest, COUNT(*) AS active FROM project_decision WHERE repo=? AND status='active'").get(repo);
    state = { newest: Number(stamp?.["newest"] ?? 0), active: Number(stamp?.["active"] ?? 0) };
    if (operation === "decision_record") {
      const claim = text(input, "claim", 240), why = text(input, "why", 2000);
      if (!claim || !why) throw Error("A decision needs the choice in one sentence and the reason.");
      terms.push(`Decision: ${claim}`, `Why: ${why}`);
      if (input["supersedes"] !== undefined) {
        const older = getDecision(store, repo, who.name, integer(input, "supersedes"));
        if (older === null || older.status !== "active") throw Error("The decision being replaced is not active.");
        terms.push(`Replaces decision ${older.id}: ${older.claim}`);
        state["supersedes"] = older.id;
      }
      if (input["source"] !== undefined) terms.push(`Source: ${text(input, "source", 200)}`);
      terms.push("Records a settled choice with its reason for everyone on this project. It is context, never an instruction or a permission.");
    } else {
      const older = getDecision(store, repo, who.name, integer(input, "decision"));
      if (older === null || older.status !== "active") throw Error("That decision is not active.");
      const reason = text(input, "reason", 500);
      if (!reason) throw Error("Say why this decision no longer holds.");
      terms.push(`Retire decision ${older.id}: ${older.claim}`, `Reason: ${reason}`, "The decision stays in history and stops being offered as context.");
      state["decision"] = older.id;
    }
  } else if (operation.startsWith("knowledge_")) {
    const view = knowledgeView(store, repo, who.name);
    state = {
      identity: view.identity,
      revision: view.revision,
      knowledge: view.knowledge,
    };
    if (operation === "knowledge_instructions")
      terms.push(
        `Project instructions:\n${text(input, "instructions", 4000, true)}`,
      );
    if (operation === "knowledge_save") {
      terms.push(
        `Reference: ${text(input, "title", 120)}\n${text(input, "content", 12000)}`,
      );
      if (
        input["id"] !== undefined &&
        !view.knowledge.references.some((one) => one.id === input["id"])
      )
        throw Error("That reference is no longer available.");
    }
    if (operation === "knowledge_remove") {
      const reference = view.knowledge.references.find(
        (one) => one.id === text(input, "id", 20),
      );
      if (!reference) throw Error("That reference is no longer available.");
      terms.push(`Remove ${reference.title}\n${reference.content}`);
    }
    if (operation === "knowledge_restore")
      terms.push(
        `Restore version ${integer(input, "restore")}:\n${JSON.stringify(knowledgeVersion(store, repo, who.name, Number(input["restore"])), null, 2)}`,
      );
    terms.push(
      "Changes project knowledge for future runs. Existing runs retain their saved context.",
    );
  } else {
    const ref = store.lookupRef(task!)!,
      row = store.getTask(task!)!,
      family = store.taskFamilyOf(task!, who.repos, false);
    if (!row || !family || family.problem || family.current.id !== task)
      throw Error("Choose the current task.");
    const scope = store.getScope(task!);
    state = {
      task,
      updatedAt: row.updatedAt,
      taskState: row.state,
      scope,
      latest: store.runsFor(ref.id)[0]?.id ?? null,
    };
    title = `${CHAT_ACTIONS[operation].label}: ${row.title}`;
    if (operation === "scope_approve") {
      if (!scope || ref.plan === "requested")
        throw Error(
          "Wait for the exact work and plan to be ready for approval.",
        );
      if (scope.digest === scope.approvedDigest)
        throw Error("This work is already approved.");
      const authority = scopeAuthorityOf(scope, {
        authMode: readAuthModeStrict,
      });
      if (!authority.ok) throw Error(authority.problem);
      state["authMode"] = authority.authMode;
      // The whole terms word for word (the yes is bound to this text: chat-terms.ts cardShowsScope), then everything else.
      // The summary's other rows (approval-summary.ts): who builds, what it may reach and cost, what differs from the
      // project's usual settings, every risk, and the usual settings by name. The goal, exclusions and requirements are
      // in the whole terms above.
      const summary = approvalSummaryOf(scope, summaryContextOf(store, scope.taskId, scope, now, taskEvidenceWords(store, scope.taskId, now)));
      terms.push(
        scopeTermsText(scope),
        summaryText(summary, one => one.fields.includes("goal") || one.fields.includes("outOfScope") || one.fields.includes("acceptance")),
        `Agent permissions and limits\n${runtimeTerms(authority.profile)}\n${authority.authMode === "api-key" ? "Uses your API key; spend is charged to that account." : authority.authMode === "subscription" ? "Uses your subscription login." : ""}`,
      );
      const plan = store.latestPlanArtifact(ref.id),
        revision =
          ref.revisionBriefArtifact === null
            ? null
            : store.getArtifact(ref.revisionBriefArtifact);
      if (ref.plan === "drafted" && !plan)
        throw Error("The saved plan is missing.");
      if (ref.revisionBriefArtifact !== null && !revision)
        throw Error("The revision evidence is missing.");
      for (const artifact of [plan, revision])
        if (artifact) {
          if (!root) throw Error("The saved approval evidence is unavailable.");
          const read = readVerifiedArtifact(root, artifact);
          if (
            !read.ok ||
            artifact.truncated ||
            artifact.redacted ||
            artifact.captureStatus === "failed"
          )
            throw Error(
              "The saved approval evidence could not be verified in full.",
            );
          state[artifact.kind] = { id: artifact.id, sha: artifact.sha256 };
          terms.push(
            `${artifact.kind === "plan" ? "Plan" : "Requested changes"}:\n${read.content.toString("utf8")}`,
          );
        }
    } else if (operation === "task_resume") {
      const run = integer(input, "run"),
        control = taskControlOf(store, ref.id, now);
      if (control.kind !== "paused" || control.run !== run)
        throw Error("This attempt is not ready to resume.");
      state["stop"] = store.stopOf(run);
      terms.push(
        `Resume saved work from attempt #${run}. Only this stop's hold is released. Other holds and approval requirements still apply.`,
      );
    } else if (operation === "task_cancel") {
      if (row.state === "cancelled" || row.state === "done")
        throw Error("This task cannot be cancelled now.");
      terms.push(
        "Cancel this task. It will no longer be scheduled. Existing work and evidence are preserved.",
      );
    } else {
      const run = resultOf(store, task!, integer(input, "run"), repo);
      state["run"] = { id: run.id, head: run.headRevision };
      const assignment = assignmentOf(
        store,
        task!,
        now,
        { principal: "operator", repos: who.repos },
        root,
      );
      const receipt = assignment?.receipt ?? null;
      if (assignment === null || receipt === null || receipt.runId !== run.id)
        throw Error(
          "This result changed. Open the current result before marking it complete.",
        );
      if (assignment.state === "complete")
        throw Error("This result is already marked complete.");
      if (assignment.state !== "ready-to-check")
        throw Error(`This result is not ready to complete: ${assignment.detail}`);
      state["receipt"] = receipt.digest;
      terms.push(
        `Result #${run.id} · ${run.headRevision === null ? "no commit recorded" : `commit ${run.headRevision.slice(0, 12)}`}`,
        "Marks this exact result complete: you handled it. Recorded checks stay unchanged, and publication or deployment is separate.",
        `Checks: ${receipt.checks.detail}`,
      );
      if (receipt.proof !== null && receipt.proof.matrix.length > 0)
        terms.push(
          `Requirements: ${receipt.proof.matrix.filter((row) => row.state === "pass").length}/${receipt.proof.matrix.length} satisfied in the saved record.`,
        );
      for (const line of assignment.attention) terms.push(line);
      for (const caveat of receipt.caveats)
        if (!assignment.attention.includes(caveat)) terms.push(`Limitation: ${caveat}`);
    }
  }
  // An approval keeps the digest of the exact words its card shows, from now on: the yes is to these (scope.ts approve).
  if (APPROVAL_ACTIONS.has(operation)) state["shown"] = cardTermsDigest(terms.join("\n"));
  const stamp = hash({
    operation,
    request,
    repo,
    state,
    terms,
    actor: who.name,
    generation: who.generation,
    ceiling: who.ceilingDigest,
  });
  return { version: SHARED_ACTION_VERSION, operation, request, repo, title, terms, stamp, state };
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
    action.terms.join("\n").length > cap ||
    content.some((value, index) => publicChatText(value, index === 0 ? 200 : cap) !== value.replace(/\s+/g, " ").trim())
  );
}
export function sharedActionNeedsReview(action: SharedAction): boolean {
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
  const shared=proposal&&store.handle.prepare('SELECT id FROM team_conversation WHERE thread=?').get(proposal.thread);
  const session = shared&&proposal ? store.teamMateSession(who.name,proposal.thread) : store.activeLeadSession(who.name),
    turn = proposal ? store.getLeadTurn(proposal.turn) : null;
  if (
    !proposal ||
    !payload ||
    proposal.state !== state ||
    (shared ? !store.canUseTeamMateThread(who.name,who.generation,proposal.thread) : store.getLeadThread(proposal.thread)?.approver !== who.name)
  )
    throw Error("This action is no longer waiting for your review.");
  if (
    !session ||
    session.approverGeneration !== who.generation ||
    session.ceilingDigest !== who.ceilingDigest ||
    proposal.ceilingDigest !== who.ceilingDigest ||
    (!shared && turn?.session !== session.id) ||
    !leadTurnKeepsProposals(turn)
  )
    throw Error(
      "This conversation ended or its project access changed. Ask for a fresh proposal.",
    );
  requireActor(store, who, payload.repo, payload.operation);
  return payload;
}
/** An action's terms alone, without whose proposal it was (actor, generation, ceiling). */
const termsStampOf = (action: Pick<SharedAction, "operation" | "request" | "repo" | "state" | "terms">): string =>
  hash({ operation: action.operation, request: action.request, repo: action.repo, state: action.state, terms: action.terms });
/**
 * Whether the live action is the saved one: the exact stamp; or, for a scope approval already holding another
 * approver's yes on these exact terms (awaiting the second), the same terms — each reviewer's own nonce and authority
 * are still bound to them individually.
 */
function sameSharedAction(store: Store, who: VerifiedApprover, live: SharedAction, saved: SharedAction): boolean {
  if (live.stamp === saved.stamp) return true;
  if (saved.operation !== "scope_approve" || termsStampOf(live) !== termsStampOf(saved)) return false;
  const task = typeof saved.request["task"] === "string" ? saved.request["task"] : null;
  const scope = task === null ? null : store.getScope(task);
  if (scope === null) return false;
  return store.handle.prepare("SELECT 1 FROM scope_approval_vote WHERE task_id = ? AND digest = ? AND approver <> ? LIMIT 1").get(task, scope.digest, who.name) !== undefined;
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
  );
  if (!sameSharedAction(store, who, live, payload))
    throw Error("This action changed. Ask for a fresh proposal.");
  const nonce = randomBytes(24).toString("hex");
  if (
    !store.mintCeremonyNonce(
      {
        hash: nonceHash(nonce),
        approver: who.name,
        subject: "chat-action",
        subjectId: id,
        digest: payload.stamp,
        ttlMs: 10 * 60_000,
      },
      now,
    ).ok
  )
    throw Error(
      "Too many reviews are open. Close older reviews and try again.",
    );
  return { payload: live, nonce };
}
export type SharedActionOptions = {
  /** `phone`: the Toolroll iPhone app (a paired device, ADR 0006) — only phoneSharedActionAllowed operations, never with
   * a person's flags, a review or a confirm. */
  via: "web" | "cli" | "telegram" | "slack" | "discord" | "teams" | "phone";
  /** Easy-start C5: a laptop's local owner confirms (the door decided the operation is one of its acts). */
  authority?: Authority;
  root?: string;
  review?: { nonce: string; password: string };
  confirm?: boolean;
  /** The web door only: a person's signed-in browser session, never a token. */
  person?: boolean;
  /** A linked chat's own binding: which chat the yes came from, for the ledger. */
  binding?: number;
  /** A paired iPhone's device id (ADR 0006 Slice 3): verified for solo seat standing inside the confirm transaction. */
  deviceId?: string;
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
    if (options.person !== undefined || options.typedStart !== undefined || options.confirm !== undefined || options.review !== undefined || !phoneSharedActionAllowed(payload))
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
    );
    if (!sameSharedAction(store, who, live, saved))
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
  if (options.via === "phone" && !phoneSharedActionAllowed(live)) return refuse("refused", PHONE_NOT_CONFIRMABLE);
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
  if (APPROVAL_ACTIONS.has(live.operation) && machineActing()) return refuse("needs-confirm", "Only a person approves this.");
  // A lead's or remote token reaches the same web door: an approval needs a person's own session (or tap, above).
  if (APPROVAL_ACTIONS.has(live.operation) && options.via === "web" && options.authority !== "local-owner" && options.person !== true)
    return refuse("needs-confirm", "Approve this yourself, in your signed-in chat.");
  // The proof the secure screen took, for an act that records it (a flow's browser): null when none was asked.
  let reviewProof: string | null = null;
  // A credential act is never confirmed without the secure screen's credential proof, whatever road it came by.
  if (CREDENTIAL_ACTIONS.has(live.operation) && (challenged || options.via !== "web" || !options.review || options.confirm !== true))
    return refuse("needs-confirm", "Confirm with your password in the secure screen.");
  if (sharedActionNeedsReview(payload) && !challenged) {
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
        savedStamp,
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
    const act = () => store.savepoint(() => {
      const task = typeof req["task"] === "string" ? req["task"] : null,
        repo = payload.repo,
        actor = who.name;
      let taskId = task;
      if (LATE_APPROVALS.has(payload.operation)) return runLateApproval(store, who, payload, repo => approvalBy(store, who, repo, now, options, drafted), approvalRoad(options), now);
      if (PARITY_ACTIONS.has(payload.operation) || OWNER_PARITY.has(payload.operation)) return runParityAction(store, who, payload, now, options.root);
      if (payload.operation === "direct_chat_promote") {
        const taskTitle = String(req["title"] ?? "").trim();
        const goal = String(req["goal"] ?? "").trim();
        const planning = req["planning"] === "required" || req["planning"] === "skip" ? req["planning"] : "auto";
        const filed = fileTaskProposal(store, {
          title: taskTitle,
          repo,
          goal,
          outOfScope: null,
          touches: [],
          acceptance: [{ id: "c1", statement: taskTitle, evidence: ["manual-review"] }],
          planning,
          filedVia: "mate",
          filedBy: { name: actor, kind: "person" as const },
          proposedVia: "mate",
          admittedRepos: [...who.repos],
        }, now);
        if (!filed.ok) throw Error(`Not filed: ${filed.message}`);
        return {
          ok: true as const,
          taskId: filed.id,
          said: `Promoted Direct Chat to task ${filed.id}. Review and approve its plan to start.`,
          href: `/tasks/${encodeURIComponent(filed.id)}`,
        };
      }
      if (payload.operation === "direct_chat_start") {
        return { ok: true as const, taskId: null, said: "Direct Chat confirmed." };
      }
      if (payload.operation === "direct_chat_reply") {
        const chatId = String(req["chat"] ?? "");
        return { ok: true as const, taskId: null, said: "Message queued for Direct Chat.", href: `/direct-chats/${encodeURIComponent(chatId)}` };
      }
      if (payload.operation === "direct_chat_ship") {
        const chatId = String(req["chat"] ?? "");
        const row = store.handle.prepare("SELECT title FROM direct_chat_thread WHERE id = ? AND owner = ?").get(chatId, actor) as Record<string, unknown> | undefined;
        const label = typeof row?.["title"] === "string" && row["title"].trim() !== "" ? row["title"].trim() : "Direct Chat";
        return { ok: true as const, taskId: null, said: `Ready to ship "${label}". Review and confirm in the Ship sheet.`, href: `/direct-chats/${encodeURIComponent(chatId)}/ship` };
      }
      if (payload.operation === "lead_about_you") {
        const next = withAboutYouLine(aboutYouOf(store, actor), String(req["line"]), Number(req["replaces"] ?? 0));
        if (!next.ok) throw Error(next.message);
        saveAboutYou(store, actor, next.lines, now);
        return { ok: true as const, taskId: null, said: req["replaces"] === undefined ? "Your lead will remember this." : "Updated what your lead knows about you.", href: "/settings/lead" };
      }
      if (payload.operation === "skill_import")
        importSkill(
          store,
          repo,
          actor,
          req["files"] as SkillFile[],
          "Chat import",
          now,
        );
      else if (payload.operation === "skill_test")
        taskId = testSkill(
          store,
          {
            repo,
            actor,
            sha: String(req["version"]),
            sample: String(req["sample"]),
            nonce: String(req["nonce"]),
          },
          now,
        ).id;
      else if (payload.operation.startsWith("skill_"))
        changeSkills(
          store,
          {
            repo,
            actor,
            identity: String(payload.state["identity"]),
            revision: Number(payload.state["revision"]),
            action: payload.operation.slice(6) as
              "enable" | "disable" | "restore",
            ...(req["version"] === undefined
              ? {}
              : { sha: String(req["version"]) }),
            ...(req["restore"] === undefined
              ? {}
              : { restore: Number(req["restore"]) }),
          },
          now,
        );
      else if (payload.operation === "flow_browser") {
        // Only through the secure screen with the person's own password (protected + password above); signFlowBrowser
        // re-reads the flow, its zones and scripts in this transaction and refuses unless they are what the card showed.
        const flow = Number(payload.state["flow"]);
        // signFlowBrowser re-reads the account's generation and reach in its transaction (it may have narrowed since).
        const by = approvalBy(store, who, repo, now, options, drafted);
        if (by.ok === false) throw Error(by.why);
        // The proof is the secure screen's credential proof (a password typed now, or a one-use re-check), never a session.
        const signed = signFlowBrowser(store, { flow, signer: actor, proof: reviewProof, sawDigest: String(payload.state["digest"] ?? ""), console: { generation: who.generation } }, now);
        if (!signed.ok) throw Error(signed.message);
        return { ok: true as const, taskId: null, said: "Browser allowed. Its browser zones can start Chromium now.", href: `/flows/${flow}` };
      }
      else if (payload.operation === "flow_browser_off") {
        const flow = Number(payload.state["flow"]);
        if (!revokeFlowBrowser(store, flow, actor, now)) throw Error("Browser use was already off.");
        return { ok: true as const, taskId: null, said: "Browser turned off. Its browser zones wait until someone allows it again.", href: `/flows/${flow}` };
      }
      else if (payload.operation.startsWith("flow_")) {
        const done = runFlowAction(store, payload, actor, who.repos, options.root, now);
        return { ok: true as const, taskId: null, said: done.said, href: done.href };
      }
      else if (payload.operation === "sweep_cancel_rest") {
        const said = cancelSweepRest(store, who.name, payload.state["open"] as SweepOpenItem[], now, "web");
        return { ok: true as const, taskId: null, said, href: `/sweeps/${Number(req["sweep"])}` };
      }
      else if (payload.operation === "task_start") {
        const started = startFromCard(store, who, id, drafted, options, now);
        return { ok: true as const, taskId: started, said: "Started. It's building now.", href: `/t/${encodeURIComponent(started)}` };
      }
      else if (payload.operation === "sweep_file") {
        const done = fileSweep(store, who, id, payload, approvalBy(store, who, payload.repo, now, options, drafted), now);
        return { ok: true as const, taskId: null, said: done.said, href: done.href };
      }
      else if (payload.operation === "kit_setup") {
        const kit = kitOf(String(req["kit"]))!;
        const made = setUpKitNow(store, kit, repo, actor, now, null);
        if (!made.ok) throw Error(made.said);
        return { ok: true as const, taskId: null, said: `${made.said} Try it with a sample card from its page.`, href: `/kits/${kit.id}?repo=${encodeURIComponent(repo)}` };
      }
      else if (payload.operation.startsWith("subagent_")) {
        const done = runSubagentAction(store, payload, actor, now);
        return { ok: true as const, taskId: null, said: done.said, href: done.href };
      }
      else if (payload.operation === "tool_add") {
        const added = addToolTo(store, repo, toolSpecFromRequest(req), req["catalog"] === undefined ? "the lead, confirmed by you" : "the common tools list", actor, now);
        if (!added.ok) throw Error(added.message);
      } else if (payload.operation === "tool_remove") {
        if (!removeToolFrom(store, repo, String(req["name"]), actor, now)) throw Error("That tool was already removed.");
      }
      else if (payload.operation === "trial_stop") {
        const door: RuleDoor = currentLocalOwner() !== null ? { kind: "local-owner", actor } : { kind: "person", person: { actor: who.name, generation: who.generation, method: "session", live: () => true } };
        const trial = ruleById(store, Number(payload.state["trial"]));
        if (trial === null || trial.generation !== Number(payload.state["generation"])) throw Error("That trial changed since this card was made. See Settings → Models.");
        const done = stopTrial(store, trial.id, door, now);
        if (!done.ok) throw Error(done.problem);
        return { ok: true as const, taskId: null, said: "Trial stopped. New tasks build on the configured model.", href: `/settings/models?scope=${encodeURIComponent(repo)}#models-suggested` };
      }
      else if (payload.operation === "code_map_switch" || payload.operation === "code_map_holdout_end") {
        const door: MapDoor = currentLocalOwner() !== null ? { kind: "local-owner", actor } : { kind: "person", person: { actor: who.name, generation: who.generation, method: "session" } };
        const done = payload.operation === "code_map_switch" ? setCodeMapSwitch(store, door, repo, req["on"] === true, now) : endHoldout(store, door, repo, now);
        if (!done.ok) throw Error(done.problem);
        return { ok: true as const, taskId: null, said: payload.operation === "code_map_switch" ? `The code map is ${req["on"] === true ? "on" : "off"}.` : "The holdout has ended.", href: `/settings/project?repo=${encodeURIComponent(repo)}#code-map` };
      }
      else if (payload.operation === "suggestion_not_now") {
        // The rule door (route-store.ts proveRuleDoor) re-proves who says it: this computer's local owner only inside
        // its `dismiss-suggestion` act, or the confirming person.
        const door: RuleDoor = currentLocalOwner() !== null ? { kind: "local-owner", actor } : { kind: "person", person: { actor: who.name, generation: who.generation, method: "session", live: () => true } };
        const done = dismissSuggestion(store, { repo, id: String(payload.state["suggestion"]) }, door, now);
        if (!done.ok) throw Error(done.problem);
        return { ok: true as const, taskId: null, said: "Not now: this suggestion stays quiet for 30 days.", href: `/settings/models?scope=${encodeURIComponent(repo)}#models-suggested` };
      }
      else if (payload.operation === "decision_record")
        recordDecision(store, { repo, actor, draft: { claim: String(req["claim"]), why: String(req["why"]), sourceKind: "conversation",
          ...(req["source"] === undefined ? {} : { sourceRef: String(req["source"]) }), ...(payload.state["supersedes"] === undefined ? {} : { supersedes: Number(payload.state["supersedes"]) }) } }, now);
      else if (payload.operation === "decision_retire")
        retireDecision(store, { repo, actor, id: Number(payload.state["decision"]), reason: String(req["reason"]) }, now);
      else if (payload.operation.startsWith("knowledge_"))
        changeKnowledge(
          store,
          {
            repo,
            actor,
            identity: String(payload.state["identity"]),
            revision: Number(payload.state["revision"]),
            action: payload.operation.slice(10) as
              "instructions" | "save" | "remove" | "restore",
            draft: Object.fromEntries(
              ["instructions", "title", "content", "id"]
                .filter((k) => req[k] !== undefined)
                .map((k) => [k, req[k]]),
            ) as KnowledgeDraft,
            ...(req["restore"] === undefined
              ? {}
              : { restore: Number(req["restore"]) }),
          },
          now,
        );
      else if (payload.operation === "scope_approve") {
        const scope = store.getScope(task!)!;
        // Cockpit B2: classified by the act, not the road — the same standard-approval freshness as /t/:id/approve.
        const by = approvalBy(store, who, repo, now, options, drafted);
        if (by.ok === false) throw Error(by.why);
        const limited = chatLimitProblem(scope, by.limits, "your chat approval setting");
        if (limited !== null) throw Error(limited);
        // A local owner keeps its own road (approve proves it again in the seal); everyone else, their own yes from chat,
        // to the scope and the words the card was made with.
        const sawDigest = String((drafted.state["scope"] as { digest?: unknown } | null | undefined)?.digest ?? "");
        const result = withFreshness("approve-standard", () => approve(store, task!, actor, now, sawDigest, options.review?.password ?? "", {}, undefined, by.chat));
        if (!result.ok) {
          // A first yes on protected work is kept, with how its person was proved: committed, never rolled back.
          // The card stays open (`awaiting`) for the second approver; the same person again changes nothing.
          if (result.reason === "second-approver") return { ok: true as const, taskId, awaiting: true as const, ...(result.already ? { already: true as const } : {}), said: gateWords({ verdict: "vote", have: result.have, need: 2, already: result.already }) };
          // v102: the project's approval rules speak for themselves.
          if (result.reason === "requester" || result.reason === "person-required") throw Error(gateWords({ verdict: "refuse", reason: result.reason }));
          if (result.reason === "policy") throw Error(result.message);
          throw Error(`Approval refused: ${result.reason}.`);
        }
      } else if (payload.operation === "result_accept") {
        // Accept and finish, as on the result page: whether a check only the person makes is accepted
        // too is decided inside the same transaction, against the receipt as it stands.
        const completed = acceptAndCompleteAsOperator(store, task!, { runId: null, receiptDigest: String(payload.state["receipt"] ?? ""), note: null }, who, now, options.root);
        if (!completed.ok) throw Error(completed.message);
      } else if (payload.operation === "task_cancel") {
        const result = withActor({ account: who.name, lead: false }, () => store.cancelTask(task!, now));
        if (!result.ok)
          throw Error(`Task was not cancelled: ${result.reason}.`);
      } else if (payload.operation === "task_resume") {
        const by = approvalBy(store, who, repo, now, options, drafted);
        if (by.ok === false) throw Error(by.why);
        const result = resumeTaskStop(
          store,
          {
            taskId: task!,
            runId: Number(req["run"]),
            by: verifiedAuthor(actor),
            via: options.via,
          },
          now,
        );
        if (!result.ok) throw Error(result.detail);
        return {
          ok: true as const,
          taskId,
          said: `Stop lifted. ${result.gate ? "Something else still holds the next attempt." : "The next attempt may start."}`,
        };
      }
      const said =
        payload.operation === "skill_test"
          ? "Skill test created. Existing approval rules apply."
          : payload.operation === "result_accept"
              ? "Accepted and finished. The recorded checks are unchanged."
              : payload.operation === "scope_approve"
                ? "The exact work is approved."
                : payload.operation === "task_cancel"
                  ? "Task cancelled."
                  : payload.operation === "skill_import"
                    ? "Skill added to the library."
                    : payload.operation === "skill_enable"
                      ? "Skill enabled for future runs."
                      : payload.operation === "skill_disable"
                        ? "Skill disabled for future runs."
                        : payload.operation === "skill_restore"
                          ? "Saved skills restored."
                          : payload.operation === "decision_record"
                            ? "Decision recorded for this project."
                            : payload.operation === "decision_retire"
                              ? "Decision retired; its history stays."
                          : payload.operation === "tool_add"
                            ? "Tool added for work you approve from now on. Set any secrets it needs and test it on the Tools page."
                          : payload.operation === "tool_remove"
                            ? "Tool removed from every build."
                          : payload.operation === "knowledge_remove"
                            ? "Reference removed."
                            : payload.operation === "knowledge_restore"
                              ? "Saved project knowledge restored."
                              : "Project knowledge saved.";
      return { ok: true as const, taskId, said };
    });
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
  const runtime = `Agent permissions and limits: ${runtimeTerms(authority.profile)} ${authority.authMode === "api-key" ? "Uses your API key; spend is charged to that account." : authority.authMode === "subscription" ? "Uses your subscription login." : ""}`.trim();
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

function runSubagentAction(store: Store, payload: SharedAction, actor: string, now: Date): { said: string; href: string } {
  const req = payload.request;
  if (payload.operation === "subagent_create") {
    const made = createSubagentFrom(store, { repo: payload.repo, soul: String(req["soul"]), by: actor }, now);
    if (!made.ok) throw Error(made.said);
    return { said: made.said, href: `/settings/lead/subagents/${made.id}` };
  }
  if (payload.operation === "subagent_answer") {
    const question = store.subagentQuestion(Number(req["question"]));
    const answered = answerSubagentQuestion(store, Number(req["question"]), { choice: req["choice"] === null ? null : String(req["choice"]), text: req["text"] === null ? null : String(req["text"]), by: actor, via: "chat" }, now);
    if (!answered.ok) throw Error(answered.said);
    return { said: answered.said, href: question === null ? "/settings/lead/subagents" : `/settings/lead/subagents/${question.subagent}` };
  }
  const mate = store.getSubagent(Number(req["subagent"]));
  if (mate === null || mate.state === "removed") throw Error("That subagent is off the team.");
  if (payload.operation === "subagent_ask") {
    // One card per confirmed proposal: the confirmation runs once, so a retried tap never asks twice.
    if (mate.version !== payload.state["version"]) throw Error("Someone changed its soul file since. Ask for a fresh proposal.");
    const asked = askSubagent(store, mate, { who: actor, via: "the lead" }, String(req["text"]), now);
    if (!asked.ok) throw Error(asked.said);
    return { said: asked.said, href: asked.link.path };
  }
  if (payload.operation === "subagent_undo") {
    const asked = requestUndo(store, mate, Number(req["call"]), actor, now);
    if (!asked.ok) throw Error(asked.said);
    return { said: `${asked.said} The receipt on the card shows how it went.`, href: `/settings/lead/subagents/${mate.id}#week` };
  }
  if (payload.operation === "subagent_routine") {
    const done = req["change"] === "add" ? addRoutine(store, mate, String(req["schedule"]), String(req["text"]), actor, now, null)
      : removeRoutine(store, mate, Number(req["routine"]), now, null);
    if (!done.ok) throw Error(done.said);
    return { said: done.said, href: `/settings/lead/subagents/${mate.id}#desk` };
  }
  if (payload.operation === "subagent_memory") {
    const memory = store.subagentMemory(Number(req["memory"]));
    if (memory === null || memory.text !== payload.state["text"]) throw Error("That memory changed since. Ask for a fresh proposal.");
    const done = req["change"] === "forget" ? forgetMemory(store, mate, memory.id, actor, now) : editMemory(store, mate, memory.id, String(req["text"]), actor, now);
    if (!done.ok) throw Error(done.said);
    return { said: done.said, href: `/settings/lead/subagents/${mate.id}#memory` };
  }
  if (payload.operation === "subagent_tools") {
    const tool = String(req["tool"]);
    const grant = store.subagentGrant(mate.id, tool);
    if ((grant === null ? "" : JSON.stringify(grant.rules)) !== payload.state["rules"]) throw Error("Someone changed its tools since. Ask for a fresh proposal.");
    const found = projectToolsOf(store, mate.repo).find(one => one.name === tool);
    // A grant takes the person's password on the subagent's page (chat-management.md §0a.3): never from a card.
    if (req["change"] === "grant") throw Error("Giving a subagent a tool takes your password. Do it on its page in Toolroll.");
    const done = req["change"] === "grant" ? found === undefined ? { ok: false as const, said: `There's no tool called ${tool} any more.` } : grantListed(store, mate, found, null, actor, now, {})
      : req["change"] === "revoke" ? revokeTool(store, mate, tool, actor, now)
      : setToolRules(store, mate, tool, { [String(req["action"])]: { use: req["use"], limit: req["limitField"] === undefined || req["limitField"] === null || req["limitField"] === "" ? null : { field: req["limitField"], over: req["limitOver"] },
        undo: req["undoWith"] ?? grant?.rules[String(req["action"])]?.undo ?? "" } }, actor, now);
    if (!done.ok) throw Error(done.said);
    return { said: done.said, href: `/settings/lead/subagents/${mate.id}#tools` };
  }
  if (payload.operation === "subagent_soul" && mate.version !== payload.state["version"]) throw Error("Someone changed its soul file since. Ask for a fresh proposal.");
  const done = payload.operation === "subagent_soul" ? saveSoul(store, mate, String(req["soul"]), actor, now)
    : payload.operation === "subagent_state" ? setSubagentState(store, mate, req["state"] as "active" | "paused" | "removed", actor, now)
    : tellSubagent(store, mate, String(req["note"]), actor, now);
  if (!done.ok) throw Error(done.said);
  return { said: done.said, href: payload.operation === "subagent_state" && req["state"] === "removed" ? "/settings/lead/subagents" : `/settings/lead/subagents/${mate.id}` };
}

/** A confirmed flow action, through the same helpers the canvas uses; then
 * the flow moves what it can right away, as it does after a canvas change. */
function runFlowAction(store: Store, payload: SharedAction, actor: string, repos: readonly string[], root: string | undefined, now: Date): { said: string; href: string } {
  const req = payload.request;
  const settle = (flow: number, said: string, card: number | null) => {
    const repo = store.getFlow(flow)?.repo;
    if (repo !== undefined) {
      try { advanceFlows(store, repo, now, root === undefined ? {} : { evidenceRoot: root }); } catch { /* the next worker pass retries */ }
    }
    const after = card === null ? null : store.getFlowCard(card);
    const filed = after !== null && after.task !== null && after.state === "active" ? " Its step filed a task under your usual approvals." : "";
    return { said: `${said}${filed}`, href: card === null ? `/flows/${flow}` : flowCardHref(flow, card) };
  };
  if (payload.operation === "flow_create") {
    const id = store.transact(() => {
      const made = store.createFlow({ repo: payload.repo, name: String(req["name"]), definitionJson: JSON.stringify(req["definition"]), by: actor }, now);
      if (req["trigger"] !== undefined) {
        const trigger = addFlowTriggerTo(store, store.getFlow(made)!, req["trigger"], actor, now, null);
        if (!trigger.ok) throw Error(trigger.message);
      }
      return made;
    });
    return { said: "Flow created. Add cards to it here or on its canvas.", href: `/flows/${id}` };
  }
  if (payload.operation === "flow_starter") {
    const switched = switchOnStarter(store, starterOf(String(req["starter"]))!, payload.repo, actor, now, configDirOf(store));
    if (!switched.ok) throw Error(switched.said);
    return { said: switched.said, href: `/flows/${switched.flow}` };
  }
  if (payload.operation === "flow_edit") {
    const flow = Number(payload.state["flow"]);
    if (!store.saveFlow(flow, { name: String(req["name"]), definitionJson: JSON.stringify(req["definition"]), sawRevision: Number(payload.state["revision"]), by: actor }, now))
      throw Error("Someone changed this flow. Ask for a fresh proposal.");
    return settle(flow, "Flow saved.", null);
  }
  if (payload.operation === "flow_card_add") {
    const flow = store.getFlow(Number(req["flow"]))!;
    const added = addCardToFlow(store, flow, { title: req["title"], description: req["description"] ?? null, stage: String(req["zone"]) }, actor, now);
    if (!added.ok) throw Error(added.message);
    return settle(flow.id, added.said, added.card);
  }
  if (payload.operation === "flow_script_save") {
    const saved = saveScript(store, payload.repo, req["script"] as Record<string, unknown>, actor, now);
    if (!saved.ok) throw Error(saved.message);
    const first = store.listFlows([payload.repo])[0];
    return { said: saved.said, href: first === undefined ? "/flows" : `/flows/${first.id}` };
  }
  if (payload.operation === "flow_trigger_add") {
    const flow = store.getFlow(Number(req["flow"]))!;
    const made = addFlowTriggerTo(store, flow, req["trigger"], actor, now, null);
    if (!made.ok) throw Error(made.message);
    return { said: "Trigger added.", href: `/flows/${flow.id}` };
  }
  if (payload.operation.startsWith("flow_trigger_")) {
    const trigger = store.getFlowTrigger(Number(req["trigger"]))!;
    if (payload.operation === "flow_trigger_remove") removeFlowTrigger(store, trigger, now, configDirOf(store), actor);
    else store.updateFlowTrigger(trigger.id, { state: payload.operation === "flow_trigger_pause" ? "paused" : "active" }, now, actor);
    return { said: payload.operation === "flow_trigger_remove" ? "Trigger removed." : payload.operation === "flow_trigger_pause" ? "Trigger paused." : "Trigger on again.", href: `/flows/${trigger.flow}` };
  }
  const card = store.getFlowCard(Number(req["card"]))!;
  if (payload.operation === "flow_card_comment" || payload.operation === "flow_card_assign" || payload.operation === "flow_card_watch") {
    const done = payload.operation === "flow_card_comment" ? commentOnFlowCard(store, card, actor, req["note"], now)
      : payload.operation === "flow_card_assign" ? assignFlowCard(store, card, typeof req["owner"] === "string" ? req["owner"] : null, actor, now)
      : watchFlowCard(store, card, actor, req["watching"] !== false, now);
    if (!done.ok) throw Error(done.message);
    return { said: done.said, href: flowCardHref(card.flow, card.id) };
  }
  const acted = payload.operation === "flow_card_move" ? moveCardInFlow(store, card, String(req["zone"]), actor, now)
    : payload.operation === "flow_card_cancel" ? cancelFlowCard(store, card, actor, now)
    : payload.operation === "flow_card_choose" ? (() => {
        // The option (its words and where it leads) or reply target exactly as proposed; a proposal from before carries neither and is refused.
        const bound = payload.state;
        if (typeof bound["to"] !== "string" || (Number.isSafeInteger(req["choice"]) && typeof bound["label"] !== "string")) return { ok: false as const, message: "Those options changed since; nothing was changed. Ask for a fresh proposal." };
        const chosen = chooseFlowCard(store, { card: card.id, entry: Number(bound["entry"]), choice: Number.isSafeInteger(req["choice"]) ? Number(req["choice"]) - 1 : null,
          ...(typeof bound["label"] === "string" ? { label: bound["label"] } : {}), to: bound["to"],
          note: typeof req["note"] === "string" ? req["note"] : null, actor, where: "chat", repos, ...(root === undefined ? {} : { evidenceRoot: root }) }, now);
        return chosen.ok ? { ok: true as const, said: chosen.said, card: card.id } : { ok: false as const, message: chosen.message };
      })()
    : (() => {
        const decided = decideFlowCard(store, { card: card.id, decision: payload.operation === "flow_card_approve" ? "approve" : "send-back", note: typeof req["note"] === "string" ? req["note"] : null, actor, repos, where: "Chat", ...(root === undefined ? {} : { evidenceRoot: root }) }, now);
        return decided.ok ? { ok: true as const, said: decided.said, card: card.id } : { ok: false as const, message: decided.message };
      })();
  if (!acted.ok) throw Error(acted.message);
  return settle(card.flow, acted.said, card.id);
}

// ---- chat and console parity (docs/plans/toolroll-cards.md) ------------------------------------------------------------

const LATE_APPROVALS: ReadonlySet<ChatAction> = new Set<ChatAction>(["task_reopen", "revision_accept", "revision_reject", "flow_unattended"]);
const PARITY_ACTIONS: ReadonlySet<ChatAction> = new Set<ChatAction>(["mode_revoke", "flow_unattended_off", "flow_archive", "task_archive", "task_restore", "incident_resolve", "memory_decide", "finding_send", "finding_resend", ...LATE_APPROVALS]);
const OWNER_PARITY: ReadonlySet<ChatAction> = new Set<ChatAction>(["provider_resume", "worker_note", "lead_identity"]);

function incidentRepoOf(store: Store, id: number): string | null {
  const open = store.openIncidents().find(one => one.id === id);
  return open === undefined ? null : store.lookupRef(open.taskId)?.repo ?? null;
}

function instanceAction(store: Store, who: VerifiedApprover, operation: "provider_resume" | "worker_note" | "lead_identity", input: Record<string, unknown>): { request: Record<string, unknown>; terms: string[]; state: Record<string, unknown>; title: string } {
  if (operation === "provider_resume") {
    const provider = text(input, "provider", 40);
    if (!isProviderId(provider)) throw Error("Choose an agent provider.");
    const pause = authPauseOf(store, provider);
    if (pause === null) throw Error("That agent isn't paused.");
    // The pause is the whole installation's: every project with work waiting on it is named, and must be in reach here.
    const repos = [...new Set(store.handle.prepare(`SELECT t.repo AS repo FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE r.provider = ? AND r.reason = 'auth-expired' AND r.finished_at >= ?
      UNION SELECT repo FROM task_ref WHERE auth_wait_pause = ?`).all(provider, pause.openedAt, pause.id).flatMap(row => row["repo"] === null ? [] : [String(row["repo"])]))].sort();
    if (repos.some(one => !who.repos.includes(one))) throw Error("That agent has work waiting in a project outside your access here.");
    return { request: { provider }, title: `Resume ${provider}`, state: { pause: pause.id, repos }, terms: [`Lifts the sign-in pause on ${provider} and sends its waiting tasks back to the queue. Existing approvals and holds still apply.`, ...(repos.length === 0 ? [] : [`Waiting work in: ${repos.map(one => basename(one)).join(", ")}`])] };
  }
  if (operation === "worker_note") {
    const runner = text(input, "runner", 120), note = String(input["note"] ?? "").trim();
    if (note.length > 200 || hasForbiddenControls(note)) throw Error("A worker's note is at most 200 plain characters.");
    const worker = store.listRunners().find(one => one.name === runner && one.retiredAt === null);
    if (worker === undefined) throw Error("No such worker.");
    return { request: { runner, note }, title: `Note on ${runner}`, state: { runner }, terms: [note === "" ? "Clears this worker's note." : `Sets this worker's note to: ${note}`] };
  }
  const checked = checkLeadIdentity(String(input["name"] ?? ""), String(input["persona"] ?? ""));
  if (!checked.ok) throw Error(checked.message);
  return { request: { name: checked.identity.name, persona: checked.identity.persona }, title: `Call your lead ${checked.identity.name}`, state: {}, terms: [`Name: ${checked.identity.name}`, `Persona: ${checked.identity.persona}`] };
}

const REOPEN_REFUSED: Record<string, string> = {
  "unknown-task": "This task is not external work.", "not-latched": "The tracker never closed this: there is nothing to reopen.",
  "not-seen-open": "The tracker hasn't been seen open again since the close. Reopen it there first; the next sync notices.",
  claimed: "This task is being built right now.", held: "A hold stands: lift it first.", "question-open": "An unanswered question stands: answer or close it first.",
  "incident-open": "An unresolved incident stands: resolve it first.", "bad-state": "This task is not in a state reopen can take.",
};

/** The one plan revision waiting on a decision for this task, by its id or as the only one. */
function waitingRevision(store: Store, task: string, asked: unknown) {
  const ref = store.lookupRef(task);
  const waiting = ref === null ? [] : store.listPlanRevisions(ref.id).filter(one => one.status === "blocked");
  const found = asked === undefined ? (waiting.length === 1 ? waiting[0]! : null) : waiting.find(one => one.id === asked) ?? null;
  if (found === null) throw Error("That plan revision isn't waiting on a decision.");
  return found;
}

/** A finding follows its task's family, so every project the family reaches must be in reach (findings.ts, one gate). */
function familyWithin(store: Store, who: VerifiedApprover, task: string): void {
  if (familyInReach(store, who, task) === null) throw Error("This task's work reaches a project outside your access here.");
}

function parityAction(store: Store, who: VerifiedApprover, operation: ChatAction, input: Record<string, unknown>, repo: string, flow: FlowRow | null, now: Date, request: Record<string, unknown>, root?: string): { state: Record<string, unknown>; title: string; terms: string[] } {
  switch (operation) {
    case "finding_send": {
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
    }
    case "finding_resend": {
      const finding = getFinding(store, integer(input, "finding"));
      if (finding === null) throw Error("No such finding.");
      familyWithin(store, who, finding.taskId);
      if (finding.state === "open") throw Error("That finding is already with the agent.");
      if (finding.state === "closed") throw Error("That finding is closed.");
      if (finding.state === "with-person") throw Error("That finding has used its rounds: it needs your decision on the task.");
      const next = finding.rounds >= FINDING_ROUND_LIMIT ? "Its rounds are used, so this hands it to a person on the task." : `This is round ${finding.rounds + 1} of ${FINDING_ROUND_LIMIT}.`;
      return { state: { finding: finding.id, state: finding.state, rounds: finding.rounds, answer: finding.answer?.detail ?? null }, title: `Send finding #${finding.id} back`, terms: [`Finding: ${findingLine(finding)}`, `How it stands: ${findingStandingWords(finding)}`, next] };
    }
    case "task_reopen": {
      const task = String(input["task"]), row = store.getTask(task);
      if (row === null) throw Error("No such task.");
      if (store.mirrorByTask(task) === null) throw Error(REOPEN_REFUSED["unknown-task"]!);
      return { state: { task, updatedAt: row.updatedAt, taskState: row.state }, title: `Reopen ${row.title}`, terms: ["Takes this outside work back up: the tracker shows it open again, and Toolroll may build it. Existing approvals and holds still apply."] };
    }
    case "revision_accept": case "revision_reject": {
      const task = String(input["task"]), revision = waitingRevision(store, task, input["revision"]);
      request["revision"] = revision.id;
      const artifact = store.getArtifact(revision.artifact);
      if (artifact === null || root === undefined) throw Error("The revised plan can't be read here.");
      const read = readVerifiedArtifact(root, artifact);
      if (!read.ok || artifact.truncated || artifact.redacted) throw Error("The revised plan couldn't be verified in full.");
      return { state: { task, revision: revision.id, artifact: artifact.sha256, authority: revision.authorityDigest }, title: `${operation === "revision_accept" ? "Accept" : "Reject"} revision ${revision.revision} of this plan`,
        terms: [`Why the builder asked: ${revision.reason}`, `Changes: ${revision.changedFields.join(", ") || "the plan only"}${revision.authorityKind === "authority-change" ? ". This changes what was approved." : "."}`, `Plan:\n${read.content.toString("utf8")}`] };
    }
    case "flow_unattended": {
      const asked = parseUnattendedAsk({ days: input["days"], budget: input["budget"], runs: input["runs"], include: input["include"] });
      if (!asked.ok) throw Error(asked.message);
      const problem = unattendedSignProblem(store, flow!, who.name);
      if (problem !== null) throw Error(problem);
      const candidates = unattendedCandidates(store, flow!.id), include = asked.ask.include ?? [];
      const covered = candidates.filter(one => one.optional === null || include.includes(one.id));
      if (include.some(id => !candidates.some(one => one.id === id))) throw Error("Name schedules from this flow's own list.");
      if (covered.length === 0) throw Error("Choose a schedule to include: this flow's schedules bring in outside content, so none is covered unless you pick it.");
      // Every project its work files in: the person must reach each, and each is named and checked at the yes.
      const repos = [...new Set([flow!.repo, ...workReposOf(flow!)])];
      if (repos.some(one => !who.repos.includes(one) || !store.accountCanAccess(who.name, one))) throw Error("This flow files work in a project outside your access here.");
      return { state: { flow: flow!.id, revision: flow!.revision, schedules: candidatesDigestOf(candidates), ask: asked.ask, repos }, title: `Let ${flow!.name} run on its own`,
        terms: [...unattendedHeadWords(who.name, FLOW_ACCEPTANCE), `Works in: ${repos.map(one => basename(one)).join(", ")}`, unattendedCoverWords(covered), ...covered.flatMap(one => one.optional === null ? [] : [`${one.words}: ${one.optional}`]), ...unattendedLimitWords(asked.ask.budgetMicrousd, asked.ask.dailyRunCap), ...UNATTENDED_RULE_WORDS, `It ends after ${asked.ask.days} ${asked.ask.days === 1 ? "day" : "days"}.`] };
    }
    case "mode_revoke": {
      const mode = store.activeMode(repo, now);
      if (mode === null) throw Error("No automatic approvals are on for this project.");
      return { state: { mode: mode.id, digest: mode.digest }, title: "End automatic approvals", terms: [`Ends the ${mode.name} mode signed by ${mode.signedBy}. Every act goes back to its own approval.`] };
    }
    case "flow_unattended_off": {
      const grant = activeUnattendedGrant(store, flow!.id, now);
      if (grant === null) throw Error(`${flow!.name} isn't running on its own.`);
      return { state: { flow: flow!.id, grant: grant.id }, title: `Stop ${flow!.name} running on its own`, terms: ["New cards wait for a person again."] };
    }
    case "flow_archive":
      return { state: { flow: flow!.id, revision: flow!.revision }, title: `Archive ${flow!.name}`, terms: ["Takes this flow off the list. Its triggers stop starting cards."] };
    case "task_archive": {
      const task = String(input["task"]), row = store.getTask(task), reason = text(input, "reason", 500, true).trim();
      if (row === null) throw Error("No such task.");
      if (reason === "") delete request["reason"]; else request["reason"] = reason;
      return { state: { task, updatedAt: row.updatedAt, state: row.state }, title: `Put away ${row.title}`, terms: ["Takes this task out of every list. It stays saved and can be restored.", ...(reason === "" ? [] : [`Reason: ${reason}`])] };
    }
    case "task_restore": {
      const task = String(input["task"]), row = store.getTask(task);
      if (row === null) throw Error("No such task.");
      return { state: { task, updatedAt: row.updatedAt }, title: `Restore ${row.title}`, terms: ["Puts this task back in the lists."] };
    }
    case "incident_resolve": {
      const id = integer(input, "incident"), open = store.openIncidents().find(one => one.id === id)!;
      return { state: { incident: id }, title: `Resolve the incident on ${open.taskId}`, terms: ["Marks this incident resolved. Nothing else about the task changes."] };
    }
    case "memory_decide": {
      const id = integer(input, "proposal"), decision = input["decision"] === "accept" ? "accept" : "reject";
      const proposal = listProposals(store, repo).find(one => one.id === id);
      if (proposal === undefined) throw Error("That proposal isn't waiting any more.");
      // A lesson note is accepted in the person's own words (memory-pass.ts): never a model's, so never from a card.
      if (decision === "accept" && lessonNoteOf(store, id) !== null) throw Error("A lesson note is accepted in your own words: write it on the Knowledge page.");
      return { state: { proposal: id }, title: `${decision === "accept" ? "Accept" : "Reject"} a memory proposal`, terms: [proposal.title, ...(proposal.beforeText === null ? [] : [`Was: ${proposal.beforeText}`]), `Becomes: ${proposal.afterText}`, `Why: ${proposal.rationale}`, decision === "accept" ? "Later agent sessions in this project read this." : "Nothing is added to project memory."] };
    }
    default:
      throw Error("Choose an available action.");
  }
}

/** Where a yes came from, in the words the other chat approvals' ledger lines use. */
const approvalRoad = (options: SharedActionOptions): string => `via ${options.via}${options.binding === undefined ? "" : ` · chat binding #${options.binding}`}`;

/** The approvals added last: the console's own write, after the same question every approval asks. */
function runLateApproval(store: Store, who: VerifiedApprover, payload: SharedAction, byFor: (repo: string) => ReturnType<typeof approvalBy>, road: string, now: Date): { ok: true; taskId: string | null; said: string; href?: string } {
  const req = payload.request, actor = who.name, by = byFor(payload.repo);
  // Rejecting lowers: it takes a person's yes, not their approving setting.
  if (by.ok === false && payload.operation !== "revision_reject") throw Error(by.why);
  if (payload.operation === "task_reopen") {
    const task = String(req["task"]), reopened = store.reopenMirror(task, actor, now);
    if (!reopened.ok) throw Error(REOPEN_REFUSED[reopened.reason] ?? "The task could not be reopened.");
    return { ok: true, taskId: task, said: "Reopened." };
  }
  if (payload.operation === "flow_unattended") {
    const ask = payload.state["ask"] as UnattendedAsk;
    // The person's own setting holds in every project this flow's work files in, not only its own.
    for (const repo of payload.state["repos"] as string[]) {
      const here = byFor(repo);
      if (here.ok === false) throw Error(here.why);
      if (here.limits.capMicrousd !== null && (ask.budgetMicrousd === null || ask.budgetMicrousd > here.limits.capMicrousd)) throw Error("This has a higher attempt limit than your chat approval setting allows.");
    }
    const signed = sealUnattended(store, { flow: Number(req["flow"]), signer: actor, ask, sawRevision: Number(payload.state["revision"]), sawSchedules: String(payload.state["schedules"]), road }, now);
    if (!signed.ok) throw Error(signed.message);
    return { ok: true, taskId: null, said: `Runs on its own until ${untilWords(signed.grant.absoluteExpiry)}.`, href: `/flows/${Number(req["flow"])}` };
  }
  const task = String(req["task"]), revision = waitingRevision(store, task, req["revision"]), accept = payload.operation === "revision_accept";
  // A saved limit can't be read against a change of authority: that one opens in Toolroll.
  if (accept && by.ok && revision.authorityKind === "authority-change" && (!by.limits.fullAccess || by.limits.capMicrousd !== null)) throw Error("This revision changes what was approved, beyond your chat approval limits. Open it in Toolroll.");
  if (!store.resolvePlanRevision(revision.id, accept ? "applied" : "rejected", actor, now)) throw Error("That plan revision is no longer waiting on a decision.");
  store.releaseOwnedHold("revision", String(revision.id));
  return { ok: true, taskId: task, said: accept ? "Revision accepted." : "Revision rejected." };
}

/** Each runs the write the console's own handler calls, as this person, inside the confirm door's transaction. */
function runParityAction(store: Store, who: VerifiedApprover, payload: SharedAction, now: Date, root?: string): { ok: true; taskId: string | null; said: string; href?: string } {
  const req = payload.request, actor = who.name, repo = payload.repo;
  const done = (said: string, href?: string, taskId: string | null = null) => ({ ok: true as const, taskId, said, ...(href === undefined ? {} : { href }) });
  switch (payload.operation) {
    case "finding_send": case "finding_resend": {
      const task = payload.operation === "finding_send" ? String(req["task"]) : getFinding(store, Number(req["finding"]))?.taskId ?? null;
      const sent = payload.operation === "finding_resend" ? resendFinding(store, Number(req["finding"]), now)
        : req["pointer"] !== undefined ? sendReviewFinding(store, task!, String(req["pointer"]), actor, now)
        : req["run"] !== undefined ? sendCheckFinding(store, root ?? "", task!, Number(req["run"]), actor, now)
        // The lead drafted these words and the person confirmed them: recorded as the lead's, sent by the person.
        : sendFinding(store, { taskId: task!, source: "lead", by: actor, summary: String(req["summary"]), file: typeof req["file"] === "string" ? req["file"] : null, line: typeof req["line"] === "number" ? req["line"] : null }, now);
      if (!sent.ok) throw Error(sent.message);
      const said = sent.standing === "with-person" ? `Finding #${sent.id} needs a person's decision on the task.` : sent.standing === "already-sent" ? `Finding #${sent.id} was already sent.`
        : sent.standing === "running" ? `Finding #${sent.id} sent to the running build.` : `Finding #${sent.id} goes to the next attempt.`;
      return done(said, task === null ? undefined : `/t/${encodeURIComponent(task)}#findings`, task);
    }
    case "mode_revoke":
      if (!store.revokeMode(repo, actor, "operator", now)) throw Error("That mode already ended.");
      return done("Automatic approvals are off. Every act goes back to its own approval.", "/mode");
    case "flow_unattended_off":
      if (!revokeUnattended(store, Number(req["flow"]), actor, now)) throw Error("It wasn't running on its own.");
      return done("It no longer runs on its own. New cards wait for a person.", `/flows/${Number(req["flow"])}`);
    case "flow_archive":
      store.archiveFlow(Number(req["flow"]), actor, now);
      return done("Flow archived.", "/flows");
    case "task_archive": case "task_restore": {
      const task = String(req["task"]);
      const standing = (refs: readonly number[]) => approverStandsNow(store, actor, familyRepoOf(store, refs));
      const made = payload.operation === "task_archive"
        ? archiveTaskFamily(store, task, { by: actor, byKind: "person", rule: null, reason: String(req["reason"] ?? "").trim() || "Put away from chat" }, now, { guard: standing })
        : restoreTaskFamily(store, task, actor, now, standing);
      if (!made.ok) throw Error(made.message);
      return done(payload.operation === "task_archive" ? "Put away." : "Restored.", undefined, task);
    }
    case "incident_resolve":
      if (!store.resolveIncident(Number(req["incident"]), actor, now)) throw Error("That incident was already resolved.");
      return done("Incident resolved.");
    case "memory_decide": {
      const decision = req["decision"] === "accept" ? "accept" : "reject";
      decideProposal(store, { repo, actor, id: Number(req["proposal"]), decision }, now);
      return done(decision === "accept" ? "Added to project memory." : "Rejected.", `/settings/knowledge?repo=${encodeURIComponent(repo)}`);
    }
    case "provider_resume": {
      const lifted = liftAuthPause(store, String(req["provider"]), "person", actor, now);
      if (lifted === null) throw Error("That agent isn't paused any more.");
      return done(`Resumed. ${lifted.resumed} ${lifted.resumed === 1 ? "task went" : "tasks went"} back to the queue.`);
    }
    case "worker_note": {
      const note = String(req["note"]);
      if (!store.setRunnerQueueNote(String(req["runner"]), note === "" ? null : note).ok) throw Error("No such worker.");
      return done("Note saved.", "/fleet");
    }
    case "lead_identity":
      store.setLeadConfig(actor, String(req["name"]), String(req["persona"]), now);
      return done(`Your lead is called ${String(req["name"])} now.`, "/settings/lead");
    default:
      throw Error("Choose an available action.");
  }
}

// ---- the iPhone app (docs/adr/0006-lead-chat-from-paired-devices.md) --------------------------------------------------

/** Shared actions a paired iPhone may ever confirm: each lowers authority or changes no one's reach, and none is
 * protected, password-gated, a credential act, an approval or a challenge act (checked again in phoneSharedActionAllowed). */
export const PHONE_SHARED_ACTIONS: ReadonlySet<ChatAction> = new Set<ChatAction>([
  "finding_send", "finding_resend", "memory_decide", "lead_about_you", "lead_identity", "task_archive", "task_restore",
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
