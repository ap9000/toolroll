/**
 * Local mode's restricted principal (docs: easy-start plan C1). A laptop install made by `up --laptop` starts with one
 * owner who has no password: the browser and the terminal UI drive it as the **local owner**, a principal that may do
 * the everyday acts below and nothing that creates or widens a way in. Everything else stays with **full** authority
 * (a password typed now, an identity-provider sign-in, an API token).
 *
 * Types and pure helpers only: enforcement (route marks, the chat confirm gate, the prover's order) reads these.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { currentActor } from "./actor.js";
import { activeRemote } from "./remote-run.js";
import type { LeadProposalKind, Store } from "./store.js";
import type { ChatAction } from "./chat-actions.js";
import type { ChatTaskAction } from "./chat-task-actions.js";

/** Who a browser session or a terminal command speaks as. Saved sessions from before local mode read "full". */
export type Authority = "full" | "local-owner";
/** A runtime string as an authority; anything else is null (never "full" by default). */
export function authorityOf(value: unknown): Authority | null {
  return value === "full" || value === "local-owner" ? value : null;
}

/**
 * The acts a local owner may do (plan C1). Ids only: each surface (a route row, a chat action, a CLI command) names
 * the act it is, and an act not in this list is refused to a local owner.
 */
export const LOCAL_OWNER_ACTS = Object.freeze([
  "file-task",
  "lead-send",
  "approve-plan",
  // A fast start: file and approve in one step (fast-start.ts). Everything else this act could reach is refused.
  "build-now",
  "answer-question",
  "stop-run",
  "pause-run",
  "resume-run",
  "complete-task",
  // Land accepted work on the project's own branch (everyday-8 #1, local-landing.ts): the same authority as Accept on a
  // solo install. Fast-forward only into a destination Toolroll records and shows first; the writer checks this exact act.
  "land-task",
  "request-revision",
  "archive-task",
  "add-project",
  "choose-default-agent",
  "mark-seen",
  "watch-agent",
  "read",
  // Results routing (docs/plans/results-routing.md, Authority): lowering only — turning an earned rule off (or
  // dropping a paused one), and saying Not now to a suggestion (or switching suggestions off). The writer
  // (route-store.ts proveRuleDoor) checks the in-flight act is exactly the one it needs.
  "routing-turn-off",
  "dismiss-suggestion",
  // Slice 3: stopping a trial of a cheaper model only lowers (proveRuleDoor checks this exact act).
  "trial-stop",
  // The code map (docs/plans/code-map.md §5): on or off for one project only, the same kind of setting as the default
  // agent. Never a refresh (no act exists for one).
  "code-map-switch",
  // Global skill library (v186): a solo owner manages library skills, GitHub bundles, per-project opt-outs, and local
  // tool folder sync without a password ceremony.
  "skill-library",
  // Learning loops (D3): deciding a lesson note or a clean-up of project memory. The writers (memory-pass.ts decideProposal,
  // memory-tidy.ts) check this exact act; instruction proposals stay with full authority.
  "memory-review",
  "reduce-learning",
  // Local-owner slice 2 (docs/plans/local-owner-acts.md §1): ask for a plan. It approves nothing, pins no agent and is
  // never pre-authorized under a mode; the writer (local-owner-acts.ts requestPlanAsLocalOwner) checks this exact act.
  "request-plan",
  // Local-owner slice 3 (§2): retry the owner's own approved build after it stopped. Only the owner's own person yes,
  // on work it could approve again now, three times per seal; the writer (local-owner-acts.ts retryAsLocalOwner) checks it.
  "retry-build",
  // Everyday 9 A6: run a result's checks again from the local owner's session, on a solo install: the already-approved
  // command only (changing a check still takes the password), on work the owner could approve again now, never wider
  // than sign-ins at launch (local-checks.ts). The handler (server/tasks.ts runFollowUp) checks this exact act.
  "run-checks",
  // Settings → Advanced (the eight plan, W4): this person's own "Show advanced features". It hides or shows entry points
  // on their own pages and grants nothing; the writer (advanced.ts setAdvancedPreference) checks this exact act.
  "view-preference",
  // Solo-workbench T4: take over — start, close or remove one's own live terminal, from this computer only, while the
  // install is solo (server/terminals.ts reads solo and the local sign-in again at every proof and right before the
  // program starts). A shell for the person already at this computer; it grants no credential and widens no way in.
  "take-over",
  // Flexible threads (refused while interactive agent threads are off): the laptop owner's yes to a thread's terms card
  // (flexible-start.ts), the thread starting under the project's signed Flexible terms. It grants nothing those terms
  // don't (a start above their password-free level still needs this proof); the start (engine-api.ts threadStart)
  // checks this exact act.
  "start-thread",
  // Reply to one's own interactive agent thread (threads-everyday S4): a new turn under the terms it already runs on,
  // admitted exactly as a start's turn is (the terms, the limits, the person's own sign-in); the handler checks this act.
  "reply-thread",
  // Stop one's own thread's agent (the thread stays open), or end the thread (final): each only narrows.
  "stop-thread",
  "end-thread",
  // The terminal workbench's Agents screen: look again for this computer's agents (the bounded, non-spending status
  // checks every sign-in check uses); never a model call and nothing written but the detection's own answer.
  "check-agents",
  // Run an agent's OWN sign-in (`codex login`, `claude auth login`…) in a terminal pane for the person at this computer,
  // from a fresh empty folder outside every project: the provider's browser sign-in opens and the credential goes into
  // the agent's own files; Toolroll never reads it (server/terminals.ts agentStart).
  "agent-sign-in",
  // Install an agent with its own install command (npm install -g …), shown whole first and run only on the person's
  // confirm of exactly that command, in a pane, from a fresh empty folder (server/terminals.ts agentStart).
  "agent-install",
  // Settings → Models from the terminal workbench on a solo install: which agent and model plans, builds and reviews
  // (model-choices.ts applyModelChoices re-checks this exact act and solo inside its one transaction).
  "change-models",
  // `toolroll project fallback` from the laptop owner's own shell in Fast mode (the same rule as `config set`): a project's
  // fallback agents, clearing them and turning paid fallback off. Turning paid fallback on still takes the password; the
  // write (operate.ts projectFallbackCommand) re-checks this exact act, Fast mode, the install owner and project access.
  "project-fallback",
  // Settings → General's task sizing (task-sizing.ts): whether a quick model call on the owner's own plan sizes new tasks
  // before the yes. It grants no access and approves nothing; the handler checks this exact act inside its write.
  "task-sizing-switch",
  // Settings → General's interactive agent threads (beta; flexible-available.ts): whether threads may start at all. It
  // starts nothing and approves nothing (each thread still needs its project's Flexible terms and its own terms card);
  // the handler checks this exact act inside its write.
  "flexible-switch",
  // Threads' setup steps from the workbench's `w` link (threads-everyday S6, the owner's D2): saving or checking your own
  // Claude sign-in for threads, and a project's Flexible terms (turning them on, lowering, turning off); and removing
  // your own sign-in (it only narrows). Saving, checking and turning terms on take a password typed into the form now
  // (LOCAL_PASSWORD_ACTS), never the local owner's act itself.
  // Ship a thread's work with one key in the workbench (threads-everyday S7, the owner's D1 recorded in
  // docs/plans/local-owner-acts.md): only on an install where nobody has a password, read again at every step that acts
  // on it (flexible-laptop.ts); flexible-ship.ts and approve()'s narrow branch check this exact act.
  "ship-thread",
  // Cancel one's own thread's armed Ship for good (it only narrows).
  "cancel-ship",
  // Save one's own thread's committed work as a branch in its project (everyday 9, B1, flexible-save.ts): the controlled
  // import into `toolroll/code-<thread>`, with no pull request, task or merge. It grants nothing; the person's own git
  // merge lands it. The handler (engine-api.ts threadSave) checks this exact act.
  "save-thread",
  "flexible-sign-in-save",
  "flexible-sign-in-check",
  "flexible-sign-in-clear",
  "project-flexible",
  "project-lead-plans",
  "project-turbo",
  // The Mac app's Project Settings (codex-os-fence.md, 2026-11-22): what a project's builds may reach (local services,
  // hosts, open or not) and whether its builds' shell commands show live. Each takes the password typed into the sheet
  // now (LOCAL_PASSWORD_ACTS); the handlers' own credential checks are unchanged.
  "project-network",
  "project-live-view",
  // The Mac app's per-task Change Models (docs/plans/mac-change-models.md, the owner's decisions of 2026-11-22): the
  // planner or builder of one task, to an agent configured for that role, with no password. On an approved task the pick
  // is the owner's yes to the new agent only (approve()'s narrow branch re-proves that nothing else changed); a running
  // task keeps the pick until its run ends or stops. The writer (local-owner-acts.ts localOwnerChangeAgents) checks this
  // exact act. Not Settings → Models (`change-models`): this changes no default.
  "change-task-agents",
  // The Mac app's Automations screen (docs/plans/mac-automations.md, the owner's decision of 2026-11-22: surfacing
  // existing automations is Work-screen work): pause, resume and run now of a flow's EXISTING trigger, with no password.
  // Pause only lowers; resume and run now cause work only under the flow's already-approved terms (a run now is never
  // the clock's own firing, so it never runs on its own under a grant). Never share, renew, a secret, set-up, sender,
  // scope, remove, unshare or creating or editing a flow. The handler (server/flows.ts triggerAct) checks this exact act;
  // never reuse pause-run or resume-run (those are a task's).
  "trigger-pause",
  "trigger-resume",
  "trigger-run",
  "direct-chat-start",
  "direct-chat-send",
  "direct-chat-stop",
  "direct-chat-manage",
  "direct-chat-ship",
  // Standing Directions: plain-English global or project rules managed from Web Settings, Mac Settings, or Lead chat.
  "manage-directions",
  // Roadmap: creating, editing, moving, labeling, linking, commenting, saving views, and configuring boards/columns.
  // Promoting a Roadmap item into a task still uses `file-task` and obeys every existing approval, fence, and paid rule.
  "roadmap-manage",
  // Shared Browser (`browser.v1`): open, take over, forward human input, trigger host-side 1Password fill, and close.
  "shared-browser",
  "canvas-capture",
  // Fast mode (plan-v2 §Slice B #2): mode sign, ACP Check agent, PR merge, check-access and sandbox settings.
  // Handlers admit local-owner only when fastOwnerMay(...) holds; secure mode keeps refusing local-owner here.
  "mode-sign",
  "check-agent",
  "pr-merge",
  "project-check-access",
  "project-sandbox",
  "start-release",
] as const);
export type LocalOwnerAct = (typeof LOCAL_OWNER_ACTS)[number];
/**
 * The closed list of local-owner acts whose proof is a password typed into the form now (threads-everyday S6, the owner's
 * D2; Codex round 2): proveAccountNow checks it against the account's real password, through the same lockouts as any
 * sign-in, and it counts only for that one act. An empty or wrong password proves nothing, and never falls back to the
 * local owner's own act; nothing it proves stamps a remembered password, stands in for a later step-up, or upgrades the
 * session (its authority stays local-owner).
 */
export const LOCAL_PASSWORD_ACTS: ReadonlySet<LocalOwnerAct> = new Set<LocalOwnerAct>(["flexible-switch", "flexible-sign-in-save", "flexible-sign-in-check", "project-flexible", "project-network", "project-live-view", "project-turbo"]);
/**
 * Local-owner acts added for fast mode (plan-v2 §Slice B #2). In secure mode, the route boundary refuses them with
 * `x-toolroll-refused: local-owner` before the handler even runs; in fast mode, handlers also check `fastOwnerMay`.
 */
export const FAST_ONLY_LOCAL_ACTS: ReadonlySet<LocalOwnerAct> = new Set<LocalOwnerAct>([
  "mode-sign",
  "check-agent",
  "pr-merge",
  "project-check-access",
  "project-sandbox",
  "start-release",
]);
const ACT_SET: ReadonlySet<string> = new Set(LOCAL_OWNER_ACTS);
/** Whether a runtime string names an act a local owner may do. */
export function localOwnerAct(value: unknown): value is LocalOwnerAct {
  return typeof value === "string" && ACT_SET.has(value);
}

/**
 * Every lead proposal kind, decided for the local owner. A new kind fails to compile here until someone decides it
 * (like METHOD_IS_PERSON in person-proof.ts). `action` and `task_action` are allowed only for an operation that is a
 * LOCAL_OWNER_ACTS act; the confirm gate checks that operation too.
 */
export const LOCAL_OWNER_PROPOSALS: Readonly<Record<LeadProposalKind, "allow" | "refuse">> = Object.freeze({
  task: "allow",
  answer: "allow",
  steer: "allow",
  cancel: "allow",
  hold: "allow",
  unhold: "allow",
  action: "allow",
  task_action: "allow",
  next: "refuse",
  reserve: "refuse",
  scope: "refuse",
  repair: "refuse",
  agents: "refuse",
  review: "allow",
  control: "refuse",
});
/** Kinds whose allow also needs the operation itself to be a local-owner act. */
export const OPERATION_KINDS: ReadonlySet<LeadProposalKind> = new Set<LeadProposalKind>(["action", "task_action"]);

/**
 * Whether a local owner may confirm a proposal of this kind. A runtime string: an unknown kind is refused. For
 * `action`/`task_action`, `act` must be the local-owner act the operation is (null or unknown refuses).
 */
export function localOwnerMayConfirm(kind: unknown, act: unknown = null): boolean {
  if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(LOCAL_OWNER_PROPOSALS, kind)) return false;
  if (LOCAL_OWNER_PROPOSALS[kind as LeadProposalKind] !== "allow") return false;
  return OPERATION_KINDS.has(kind as LeadProposalKind) ? localOwnerAct(act) : true;
}

/** Local mode as saved (store.ts `local_mode`, one row): who the owner is, its generation, and whether it is on. */
export type LocalMode = { owner: string; generation: number; enabled: boolean; initializedAt: string; changedAt: string };

/**
 * Whether a local-owner session or link still stands against local mode as read now: on, at the generation it was
 * bound to, for the same owner. Pure: the caller reads `mode` in the same transaction as the act.
 */
export function localBindingStands(mode: LocalMode | null, binding: { account: string; localGeneration: number | null }): boolean {
  return mode !== null && mode.enabled && binding.localGeneration !== null && mode.generation === binding.localGeneration && mode.owner === binding.account;
}

// ---- wave 1b: the principal in flight (easy-start plan C1, C3) ----------------------------------------------------

/** Where a local owner's act came from, for the ledger: the console in a browser, or the terminal UI in-process. */
export type LocalTransport = "browser" | "terminal";

/**
 * A local owner acting now: who, the local-mode and account generations its session (or terminal start) was bound to,
 * the transport, and the act the surface it came through is (a route row, a CLI row, a chat card). Only the console's
 * admission and the CLI's dispatch create one; a request's input never names it.
 */
export type LocalPrincipal = {
  readonly account: string;
  readonly localGeneration: number;
  readonly accountGeneration: number;
  readonly transport: LocalTransport;
  readonly act: LocalOwnerAct;
  /** The browser session's saved hash (web_session.id_hash): a write re-reads that it is still saved. Null in the terminal. */
  readonly sessionHash: string | null;
  /**
   * The browser request it was admitted for, marked ended when its answer is sent. Work that outlives the request (a
   * timer or a turn started in its async chain) is never the local owner proving anything: the prover refuses it, and
   * the write-time re-check no longer applies to it. Null in the terminal (a command runs to its end).
   */
  readonly request: { ended: boolean } | null;
};

const localOwnerScope = new AsyncLocalStorage<LocalPrincipal>();
/** The local owner this async chain acts as, or null (full authority, or nobody). Work that outlived its request still
 * reads it (so it is never mistaken for full authority); `localOwnerInFlight` says whether it may still prove anything. */
export function currentLocalOwner(): LocalPrincipal | null {
  return localOwnerScope.getStore() ?? null;
}
/** Whether a local owner's act is still in its request (or its terminal command): only then may it prove or write. */
export function localOwnerInFlight(principal: LocalPrincipal): boolean {
  return principal.request === null || !principal.request.ended;
}
/** Run `body` as a local owner (the console's admission and the CLI's dispatch only). */
export function asLocalOwner<T>(principal: LocalPrincipal, body: () => T): T {
  return localOwnerScope.run(Object.freeze({ ...principal }), body);
}
/**
 * Narrow the current local owner to one act for `body` (a chat card's own act inside the confirm route). Outside a
 * local owner's chain it changes nothing. It can only ever name an allowlisted act: a caller passing null refuses.
 */
export function withLocalAct<T>(act: LocalOwnerAct, body: () => T): T {
  const current = currentLocalOwner();
  return current === null ? body() : localOwnerScope.run(Object.freeze({ ...current, act }), body);
}

const terminalRequest = new AsyncLocalStorage<true>();
/**
 * The terminal UI's door (plan C3): run CLI commands (`runOperate`) inside `fn` as the local owner. runOperate binds the
 * owner from local mode as it reads it when its database opens, and refuses every command not marked for the local owner
 * (surface.ts LOCAL_ALLOW). Never read from argv or the environment.
 */
export function runAsLocalOwner<T>(fn: () => T): T {
  return terminalRequest.run(true, fn);
}
/** Whether this chain asked to run commands as the local owner (runOperate reads it; nothing else should). */
export function localOwnerRequested(): boolean {
  return terminalRequest.getStore() === true;
}

/**
 * The act each lead proposal kind is when a local owner confirms it (null: refused, as LOCAL_OWNER_PROPOSALS says).
 * `action` and `task_action` take their operation's act instead (CHAT_ACTION_LOCAL_ACTS, CHAT_TASK_ACTION_LOCAL_ACTS).
 */
export const PROPOSAL_LOCAL_ACTS: Readonly<Record<LeadProposalKind, LocalOwnerAct | null>> = Object.freeze({
  task: "file-task",
  answer: "answer-question",
  steer: "lead-send",
  cancel: "stop-run",
  hold: "pause-run",
  unhold: "resume-run",
  action: null,
  task_action: null,
  next: null,
  reserve: null,
  scope: null,
  repair: null,
  agents: null,
  review: "request-revision",
  control: null,
});

/** Every chat action (chat-actions.ts CHAT_ACTIONS), decided for the local owner: its act, or null (refused). A new
 * action fails to compile here until someone decides it. */
export const CHAT_ACTION_LOCAL_ACTS: Readonly<Record<ChatAction, LocalOwnerAct | null>> = Object.freeze({
  plugin_install: "skill-library",
  skill_import: null, skill_enable: null, skill_disable: null, skill_restore: null, skill_test: null,
  knowledge_instructions: null, knowledge_save: null, knowledge_remove: null, knowledge_restore: null,
  tool_add: null, tool_remove: null,
  flow_create: null, flow_starter: null, sweep_file: null, crew_enable: null, sweep_cancel_rest: null, flow_edit: null,
  flow_card_add: null, flow_card_move: null, flow_card_approve: null, flow_card_send_back: null, flow_card_choose: null,
  flow_card_cancel: null, flow_card_comment: null, flow_card_assign: null, flow_card_watch: null, flow_script_save: null,
  flow_trigger_add: null, flow_trigger_pause: null, flow_trigger_resume: null, flow_trigger_remove: null,
  flow_browser: null, flow_browser_off: null,
  subagent_create: null, subagent_soul: null, subagent_state: null, subagent_note: null, subagent_ask: null,
  subagent_answer: null, subagent_tools: null, subagent_memory: null, subagent_routine: null, subagent_undo: null,
  kit_setup: null, decision_record: null, decision_retire: null, lead_about_you: null,
  // Only reductions are allowed without a password. changeLearning rechecks the exact action.
  mode_revoke: null, flow_unattended_off: null, flow_archive: null, provider_resume: null, worker_note: null, lead_identity: null,
  task_archive: null, task_restore: null, task_move_to_roadmap: null, incident_resolve: null, memory_decide: null, lesson_decide: "reduce-learning",
  finding_send: null, finding_resend: null,
  task_reopen: null, revision_accept: null, revision_reject: null, flow_unattended: null,
  // Results routing: Not now only lowers (the rule door checks this exact act).
  suggestion_not_now: "dismiss-suggestion",
  // Stopping a trial only lowers (the rule door checks this exact act).
  trial_stop: "trial-stop",
  // On or off for one project.
  code_map_switch: "code-map-switch",
  scope_approve: "approve-plan",
  result_accept: "complete-task",
  task_cancel: "stop-run",
  task_resume: "resume-run",
  // A Start card: the fast start's own act (approve() allows it only with a fast marker).
  task_start: "build-now",
  direct_chat_start: "direct-chat-start",
  direct_chat_reply: "direct-chat-send",
  direct_chat_promote: "file-task",
  direct_chat_ship: "direct-chat-ship",
  task_handoff: "change-task-agents",
  workflow_orchestrate: "file-task",
  release_start: "start-release",
  roadmap_update: "roadmap-manage",
  roadmap_promote: "file-task",
});

/** Every task card operation (chat-task-actions.ts), decided for the local owner. */
export const CHAT_TASK_ACTION_LOCAL_ACTS: Readonly<Record<ChatTaskAction, LocalOwnerAct | null>> = Object.freeze({
  stop: "stop-run",
  resume: "resume-run",
  retry: null,
  plan: null,
  wait_for: null,
  stop_waiting: null,
  run_checks: null,
  run_full_checks: null,
  add_tests: null,
});

/**
 * The act a saved proposal is for the local owner, read from its kind and (for operation kinds) its saved operation;
 * null refuses. A runtime read of saved JSON: anything unknown is null.
 */
export function proposalLocalAct(kind: unknown, operation: unknown): LocalOwnerAct | null {
  if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(PROPOSAL_LOCAL_ACTS, kind)) return null;
  const own = (table: Readonly<Record<string, LocalOwnerAct | null>>): LocalOwnerAct | null =>
    typeof operation === "string" && Object.prototype.hasOwnProperty.call(table, operation) ? table[operation] ?? null : null;
  const act = kind === "action" ? own(CHAT_ACTION_LOCAL_ACTS) : kind === "task_action" ? own(CHAT_TASK_ACTION_LOCAL_ACTS) : PROPOSAL_LOCAL_ACTS[kind as LeadProposalKind];
  return act !== null && localOwnerMayConfirm(kind, act) ? act : null;
}

/** The words every local-owner refusal says, and where it leads: set a first password, or sign in with the one set. */
export function localOwnerRefusal(passwordSet: boolean, returnTo: string): { message: string; action: string; href: string } {
  return passwordSet
    ? { message: "Sign in with your password to do this.", action: "Sign in with your password", href: `/login?return=${encodeURIComponent(returnTo)}` }
    // /password/set continues to the refused page once the password is set (http.ts passwordSetNext re-checks it there).
    : { message: "Set a password to do this.", action: "Set a password", href: returnTo === "/" ? "/password/set" : `/password/set?next=${encodeURIComponent(returnTo)}` };
}

/** Whether local mode is on now (absent is off). Read straight from its one row, so the store's own checks can use it. */
export function localModeOn(store: Pick<Store, "handle">): boolean {
  const row = store.handle.prepare("SELECT enabled FROM local_mode WHERE id = 1").get();
  return row !== undefined && Number(row["enabled"]) === 1;
}

/**
 * The write-time re-check (plan C1): a local owner acting now still stands — local mode on, at the generation it was
 * bound to, for the same owner; the owner an active approver at the account generation it was bound to; and (a browser)
 * its session still saved. Read in the caller's transaction: Store.transact runs it inside every write a local owner's
 * chain makes, and the prover runs it inside the approval's own transaction.
 */
export function localOwnerStandsNow(store: Pick<Store, "handle" | "accountOf" | "webSession">, principal: LocalPrincipal): boolean {
  const mode = store.handle.prepare("SELECT owner, generation, enabled FROM local_mode WHERE id = 1").get();
  if (mode === undefined || Number(mode["enabled"]) !== 1 || Number(mode["generation"]) !== principal.localGeneration || String(mode["owner"]) !== principal.account) return false;
  const account = store.accountOf(principal.account);
  if (account === null || account.revokedAt !== null || account.role !== "approver" || account.generation !== principal.accountGeneration) return false;
  return principal.sessionHash === null || store.webSession(principal.sessionHash) !== null;
}

/** What a local owner's write hears when it no longer stands (local mode turned off or moved, the owner changed, the
 * session ended). */
export const LOCAL_OWNER_LAPSED = "This local sign-in no longer stands. Run `toolroll` to sign in again.";
/** What widening a launch's confinement hears while local mode is on (plan C5). */
export const LOCAL_MODE_CONFINES = "Turn off local mode first.";
/** What a local owner's browser session hears from anywhere but this computer (another address, a proxy, a tailnet or
 * LAN name): it works only on the computer running Toolroll (local-owner slice 0). */
export const LOCAL_OWNER_ELSEWHERE = "This sign-in works only on the computer running Toolroll. To use Toolroll from here, set a password on that computer (run `toolroll password set`) and sign in with it.";

/**
 * The local owner acting now as exactly `act` (local-owner slice 1, `localActNow`), or null: the one in flight (its
 * terminal command, or its browser request not yet answered), still standing (re-read here, so call it inside the
 * write's own transaction), with exactly this act. A lead's token or a remote API run in the chain is never the local
 * owner, so it is null there too. Every password-free writer that needs one act calls this; none relies on
 * `proveAccountNow` saying yes to any act.
 */
export function localActNow(store: Pick<Store, "handle" | "accountOf" | "webSession">, act: LocalOwnerAct): LocalPrincipal | null {
  if (activeRemote() !== null || currentActor()?.lead === true || currentActor()?.grok === true) return null;
  const local = currentLocalOwner();
  if (local === null || local.act !== act || !localOwnerInFlight(local) || !localOwnerStandsNow(store, local)) return null;
  return local;
}
