/**
 * THE ROUTE TABLE: every address this server answers, in one ordered list.
 *
 * Each row declares its method, its exact pattern, which callers may reach it,
 * the scope it needs, how its project is found, and what a project-limited
 * account may do there. The server matches a request against this table before
 * any handler runs; a request no row declares is refused (fail closed). The
 * scattered allowlists that used to repeat these facts by hand (the limited
 * account's read/write sets, the viewer's POST set, the selected-project
 * exceptions) are projections of this table.
 *
 * A row's `role` says who among its admitted callers may use it (an approver,
 * or an instance operator), with the words a caller without it hears. Every
 * row has exactly one handler (handler-registry.ts); handlers do not re-match
 * paths or restate these checks. They still re-prove what can change after
 * admission: passwords, nonces, webhook signatures, object membership, stale
 * sessions and revoked tokens.
 */

import { MAX_PAGE_BYTES } from "../contracts/canvas-page.js";
import type { LocalOwnerAct } from "../local-owner.js";
import { CHANGE_DOCUMENTS } from "./settings-section-table.js";

/** Who presents the request. `service` is a verified external sender (a signed webhook, an OAuth return carrying its one-time state). */
export type Caller = "anonymous" | "service" | "cookie" | "bearer" | "oauth" | "coordinator" | "lead";
/** What the caller must hold: nothing, read, act (an approver or an `act` token), or a fresh password/provider check on top. */
export type RouteScope = "none" | "read" | "act" | "step-up";
/** Where the request's project comes from. */
export type ProjectResolver =
  | "none" // instance-wide or pre-sign-in
  | "session" // the session's open project, or the bearer's X-Standing-Orders-Project header
  | "form" // a `repo` field in the posted form (falls back to the session)
  | "form-path" // project selection/opening names `path`; blank explicitly means no project
  | "library-item" // admitted item, including explicitly shared General items
  | "task" // the task named in /t/:id
  | "task-ref" // the task ref number in /approve/:n (a release's opaque push locator)
  | "run" // the run behind /r/:id
  | "decision" // the run behind /d/:id
  | "incident" // the run behind /i/:id
  | "flow" // the flow behind /flows/:id
  | "proposal" // the saved chat proposal's project
  | "conversation" // the shared conversation's projects
  | "coding" // the saved coding session's project
  | "adapter"; // the protocol adapter resolves it (CLI, MCP, team, session)
/**
 * What a project-limited account may do here:
 * - `deny`: instance access only.
 * - `collection`: a listing within a concrete visible project.
 * - `unscoped`: allowed without a concrete project (the handler filters to the account's projects).
 * - `resource`: the named object's project must be visible, and so must the request's project.
 * - `self`: the caller's own settings or saved objects; the handler proves ownership and each project named.
 * - `proposal`: a chat proposal: the saved owner/room and project must be visible.
 * - `conversation`: a shared room's own audience admission, else instance access.
 */
export type LimitedAccess = "deny" | "collection" | "unscoped" | "resource" | "self" | "proposal" | "conversation";
export type Domain = "tasks" | "flows" | "chat" | "settings" | "people" | "remote" | "pages" | "live";
/** `edge`: answered before the console's sign-in (its own protocol proves the caller). `console`: after identify(). */
export type Stage = "edge" | "console";
type RouteMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE" | "GET,HEAD";
const isWriteMethod = (method: RouteMethod): boolean => method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";
/** Who among the admitted callers may use the route: anyone, an approver, or an instance operator (an approver with instance-wide access). */
export type RouteRole = "any" | "approver" | "operator";
/** What a caller without the role hears: the console's refusal page (plain text for a token), or a protocol answer. */
export type RouteRefusal = { readonly message: string; readonly back?: string } | { readonly status: number; readonly type: string; readonly body: string };

export interface RouteDeclaration {
  readonly id: string;
  readonly domain: Domain;
  readonly stage: Stage;
  readonly method: RouteMethod;
  /** An anchored regular expression source matched against the decoded-free pathname. */
  readonly pattern: string;
  readonly callers: readonly Caller[];
  readonly scope: RouteScope;
  readonly project: ProjectResolver;
  readonly limited: LimitedAccess;
  /** A cookie session with no open project is sent to the project opener first (console GET only). */
  readonly needsProject: boolean;
  /** A viewer (watch-only) account may POST here. */
  readonly viewer: boolean;
  /** Signed hooks and health are the only roads exposed before Host validation. */
  readonly host: "before" | "after";
  /** Protocol authentication stays in its adapter, before its operation handler. */
  readonly proof: "console" | "public" | "adapter";
  /** A concrete path this row must win, for the precedence test. */
  readonly sample: string;
  /** The exact answer to a caller the row does not admit, when the route has its own protocol (else a plain 403). */
  readonly scopeRefusal?: string;
  readonly callerRefusal?: { readonly status: number; readonly type: string; readonly body: string };
  /** Checked after caller, scope and project admission, before the handler. */
  readonly role: RouteRole;
  /** The role counts only through a browser sign-in: an API token hears the same refusal. */
  readonly roleBrowser: boolean;
  readonly roleRefusal?: RouteRefusal;
  /** The largest form body a POST here reads (else the console's default). */
  readonly bodyCap?: number;
  /** Accepts `application/json` in addition to `application/x-www-form-urlencoded` (still enforces CSRF/key/standing). */
  readonly jsonBody?: true;
  /** Cockpit B2: whether a password remembered on this session may stand in here (`allowlist`), or never. Only the
   * allowlisted acts run their check inside `withFreshness` (scope.ts); every other step-up is `never`. */
  readonly freshness: "never" | "allowlist";
  /**
   * Easy-start C1: whether a local owner's session (a laptop install's passwordless owner) may use this row, decided for
   * every row when the table loads (localMarkOf below). `allow` rows name the act they are (local-owner.ts
   * LOCAL_OWNER_ACTS); the console's admission refuses a local owner everywhere else before the handler runs.
   */
  readonly local: "allow" | "deny";
  readonly localAct: LocalOwnerAct | null;
  /** A retired page (docs/plans/plain-toolroll.md P1.4): a permanent GET redirect to where it lives now
   * (retired-routes.ts), admitted exactly as that target is, and no page handler of its own. */
  readonly retired?: true;
}

type Options = Partial<Omit<RouteDeclaration, "id" | "domain" | "method" | "pattern" | "stage" | "local" | "localAct">>;
const CONSOLE: readonly Caller[] = ["cookie", "bearer"];

const exact = (path: string): string => `^${path.replace(/[.*+?^${}()|[\]\\/]/g, m => (m === "/" ? "\\/" : `\\${m}`))}$`;
const sampleOf = (pattern: string): string => {
  // Literal patterns sample themselves; others must name a sample.
  if (!/^\^[^()[\]?*+{}|]*\$$/.test(pattern.replace(/\\[./-]/g, ""))) throw new Error(`route ${pattern} needs a sample`);
  return pattern.slice(1, -1).replace(/\\(.)/g, "$1");
};

const rows: RouteDeclaration[] = [];
function row(stage: Stage, domain: Domain, id: string, method: RouteMethod, pattern: string, options: Options = {}): void {
  const console_ = stage === "console";
  rows.push({
    id, domain, stage, method, pattern,
    callers: options.callers ?? (options.scope === "step-up" ? ["cookie"] : console_ ? CONSOLE : ["anonymous"]),
    scope: options.scope ?? (console_ ? (isWriteMethod(method) ? "act" : "read") : "none"),
    project: options.project ?? (console_ ? "session" : "none"),
    limited: options.limited ?? "deny",
    needsProject: options.needsProject ?? (console_ && method === "GET"),
    viewer: options.viewer ?? false,
    host: options.host ?? "after",
    proof: options.proof ?? (console_ ? "console" : "public"),
    sample: options.sample ?? sampleOf(pattern),
    ...(options.scopeRefusal === undefined ? {} : { scopeRefusal: options.scopeRefusal }),
    ...(options.callerRefusal === undefined ? {} : { callerRefusal: options.callerRefusal }),
    role: options.role ?? "any",
    roleBrowser: options.roleBrowser ?? false,
    ...(options.roleRefusal === undefined ? {} : { roleRefusal: options.roleRefusal }),
    ...(options.bodyCap === undefined ? {} : { bodyCap: options.bodyCap }),
    ...(options.jsonBody === true ? { jsonBody: true as const } : {}),
    freshness: options.freshness ?? "never",
    ...(options.retired === true ? { retired: true as const } : {}),
    ...localMarkOf(stage, method, id),
  });
}

// ---- easy-start C1: the local owner's marks --------------------------------------------------------------------------
// Decided here for every row, failing the table's load for an edge row nobody decided. A console POST is refused to a
// local owner unless LOCAL_POSTS names its act; a console GET is a read (`read`) unless LOCAL_GET_DENY names it.

/** The console POST rows a local owner may use, and the act each is. Everything else is refused. */
const LOCAL_POSTS: Readonly<Record<string, LocalOwnerAct>> = Object.freeze({
  "tasks.add": "file-task",
  "tasks.fast": "build-now",
  "chat.file": "file-task",
  "chat.send": "lead-send",
  "chat.attachments": "lead-send",
  "engine.chat.crew": "lead-send",
  "engine.chat.send": "lead-send",
  "engine.chat.ask-answer": "lead-send",
  "engine.chat.ask-dismiss": "lead-send",
  "engine.chat.tray-draft": "lead-send",
  "engine.chat.tray-draft-remove": "lead-send",
  "engine.chat.thread-read": "mark-seen",
  "engine.chat.take-back": "lead-send",
  "engine.chat.reorder": "lead-send",
  "engine.chat.queued-remove": "lead-send",
  "chat.queued-remove": "lead-send",
  "chat.mate-mint": "lead-send",
  "chat.mate-follow": "lead-send",
  "chat.mate-end": "lead-send",
  "chat.mate-new": "lead-send",
  "chat.mate-stop": "lead-send",
  "chat.mate-take-back": "lead-send",
  // The confirm door narrows the act to the card's own (lead-doors.ts: LOCAL_OWNER_PROPOSALS and the operation's act).
  "chat.proposal.confirm": "lead-send",
  "chat.proposal.dismiss": "lead-send",
  "task.act.steer": "lead-send",
  "task.act.follow-through": "request-revision",
  "task.act.approve": "approve-plan",
  "task.act.keep-grown": "approve-plan",
  "decision.answer": "answer-question",
  // A thread's owner answers their own agent's request (F3; refused while interactive agent threads are off).
  "agents.live.thread.answer": "answer-question",
  // Starting a thread: the laptop owner's yes to the thread's terms card, at this computer (the Flexible plan v2 §3: the
  // local owner's act is a person's proof). engine-api.ts threadStart checks this exact act inside its proof; refused while
  // interactive agent threads are off.
  "agents.live.thread.start": "start-thread",
  // Reply to one's own thread: a new turn under the terms the thread already runs on (its handler proves the act).
  "agents.live.thread.turn": "reply-thread",
  // Stopping one's own thread's agent, and ending the thread: each only narrows (the handler checks the exact act).
  "agents.live.thread.stop": "stop-thread",
  "agents.live.thread.end": "end-thread",
  // Ship with one key on a password-free laptop (the handler checks this exact act and the laptop predicate); cancelling
  // a Ship only narrows; sending back is a reply (its handler proves the reply's act).
  "agents.live.thread.ship": "ship-thread",
  "agents.live.thread.ship-cancel": "cancel-ship",
  "agents.live.thread.ship-send-back": "reply-thread",
  // Save one's own thread's work as a branch in the project (everyday 9, B1): the controlled import, no pull request,
  // task or merge; it grants nothing (the handler checks this exact act).
  "agents.live.thread.save": "save-thread",
  "task.act.reply": "answer-question",
  "task.act.stop": "stop-run",
  "task.act.cancel": "stop-run",
  "task.act.hold": "pause-run",
  "task.act.pause": "pause-run",
  "task.act.unhold": "resume-run",
  "task.act.resume-arm": "resume-run",
  "task.act.resume": "resume-run",
  "task.act.complete": "complete-task",
  "task.act.land": "land-task",
  // Local-owner slice 2: the plan button, on its own road (tasks.ts localOwnerPlan; the writer checks this exact act).
  "task.act.plan": "request-plan",
  // Local-owner slice 3: Retry, on its own road (tasks.ts localOwnerRetry; the writer checks this exact act).
  "task.act.requeue": "retry-build",
  // The Mac app's Change Models for one task, on its own road (tasks.ts localOwnerRoute; the writer checks this exact act).
  // A password session's route edit is unchanged.
  "task.act.route": "change-task-agents",
  // The Mac app's Automations screen: pause, resume and run now (check or press) of an existing trigger, each its own
  // act (flows.ts triggerAct checks it). Every other trigger act (share, renew, secret, setup, sender, scope, remove,
  // unshare, dropped) stays refused to a local owner.
  "flow.trigger.pause": "trigger-pause",
  "flow.trigger.resume": "trigger-resume",
  "flow.trigger.check": "trigger-run",
  "flow.trigger.press": "trigger-run",
  // Run checks on a result from the local owner's session (everyday 9 A6): the already-approved command only, on a solo
  // install, for work it could approve again now; the handler checks this exact act (local-checks.ts).
  "run.act.checks": "run-checks",
  "run.act.revise": "request-revision",
  "run.act.note": "request-revision",
  "run.act.comment": "request-revision",
  // Solo-workbench T4: a live terminal of one's own (terminals.ts admits a local owner only while the install is solo).
  "term.start": "take-over",
  "term.cancel-switch": "take-over",
  "term.close": "take-over",
  "term.remove": "take-over",
  "direct-chat.start": "direct-chat-start",
  "direct-chat.step": "direct-chat-send",
  "direct-chat.turbo": "direct-chat-send",
  "direct-chat.send": "direct-chat-send",
  "direct-chat.secret-choices": "direct-chat-send",
  "direct-chat.queue": "direct-chat-send",
  "direct-chat.stop": "direct-chat-stop",
  "direct-chat.model": "direct-chat-manage",
  "direct-chat.delete": "direct-chat-manage",
  "direct-chat.attach": "direct-chat-send",
  "direct-chat.apply-main": "direct-chat-manage",
  "direct-chat.repair": "direct-chat-manage",
  "direct-chat.ship-preview": "read",
  "direct-chat.ship": "direct-chat-ship",
  "direct-chat.page-ship-review": "read",
  "direct-chat.page-ship": "direct-chat-ship",
  // Reply from the Direct Chat page (everyday 9 B4): the app's own send, the same act.
  "direct-chat.page-reply": "direct-chat-send",
  "direct-chat.ship-cancel": "direct-chat-manage",
  "api.direct-chats.handoff": "direct-chat-manage",
  "engine.direct-chats.handoff": "direct-chat-manage",
  "api.direct-chats.rewind": "direct-chat-manage",
  "api.direct-chats.fork": "direct-chat-manage",
  "engine.direct-chats.rewind": "direct-chat-manage",
  "engine.direct-chats.fork": "direct-chat-manage",
  // Agent-to-agent task handoff: transfer a live task's worktree/branch to another agent.
  "api.tasks.handoff": "change-task-agents",
  "engine.tasks.handoff": "change-task-agents",
  // Universal Lead coordinator selection from the TUI / Engine API.
  "engine.lead.provider": "choose-default-agent",
  // The Agents screen (terminal workbench): an agent's own sign-in or install in a pane, looking for agents again, and
  // the installation's models on a solo install (each writer re-checks its exact act).
  "term.agent-sign-in": "agent-sign-in",
  "term.agent-install": "agent-install",
  "engine.agents-check": "check-agents",
  "settings.models-agent": "change-models",
  // Global skill library (v186): solo owner manages library cards, bundles, per-project opt-outs and local tool sync without a password.
  "settings.skills-library": "skill-library",
  // Standing Directions: global and project rules managed via HTTP / Engine API.
  "api.directions.add": "manage-directions",
  "api.directions.update": "manage-directions",
  "api.directions.remove": "manage-directions",
  "engine.directions.add": "manage-directions",
  "engine.directions.update": "manage-directions",
  "engine.directions.remove": "manage-directions",
  // Roadmap: managing items, comments, labels, dependencies, links, views, import, split, and board config; promote uses `file-task`.
  "engine.roadmap.create": "roadmap-manage",
  "engine.roadmap.update": "roadmap-manage",
  "engine.roadmap.move": "roadmap-manage",
  "engine.roadmap.labels": "roadmap-manage",
  "engine.roadmap.deps": "roadmap-manage",
  "engine.roadmap.comments": "roadmap-manage",
  "engine.roadmap.link": "roadmap-manage",
  "engine.roadmap.bulk": "roadmap-manage",
  "engine.roadmap.views": "roadmap-manage",
  "engine.roadmap.views-delete": "roadmap-manage",
  "engine.roadmap.config": "roadmap-manage",
  "engine.roadmap.import": "roadmap-manage",
  "engine.roadmap.split": "roadmap-manage",
  "engine.roadmap.filter-preview": "read",
  "engine.roadmap.promote-preview": "read",
  "engine.roadmap.promote": "file-task",
  // Shared Browser (`browser.v1`): open, human takeover/input and close. The 1Password fill is a credential act, so it is
  // not here: a password-free local owner is refused it, as every other credential act refuses one.
  "api.browser.open": "shared-browser",
  "api.browser.takeover": "shared-browser",
  "api.browser.close": "shared-browser",
  "engine.browser.open": "shared-browser",
  "engine.browser.takeover": "shared-browser",
  "engine.browser.close": "shared-browser",
  // Start the Mac-approved target only. The server never accepts settings here.
  "engine.canvas.capture": "canvas-capture",
  "task.act.archive": "archive-task",
  "task.act.restore": "archive-task",
  "task.act.move-to-roadmap": "roadmap-manage",
  "work.move-to-roadmap.preview": "read",
  "work.move-to-roadmap": "roadmap-manage",
  "projects.open": "add-project",
  "projects.github-list": "add-project",
  "projects.onboard-preview": "add-project",
  "projects.onboard-confirm": "add-project",
  // The welcome's sample project, added the way Projects adds a folder (the same admission and its re-check).
  "welcome.sample": "add-project",
  // The welcome's "Use this one" (and Settings → Lead's turn-on): the lead runs on Claude Code or Codex signed in here.
  "settings.lead-on": "choose-default-agent",
  // Choosing which open project the pages show: a view filter, never authorization.
  "projects.select": "read",
  // On or off for one project: it moves no money, permission or approval (code-map-acts.ts re-checks this exact act).
  "settings.code-map": "code-map-switch",
  // Results routing: lowering only.
  "settings.models-turn-off": "routing-turn-off",
  "settings.models-not-now": "dismiss-suggestion",
  "settings.models-suggest-off": "dismiss-suggestion",
  "settings.models-stop": "trial-stop",
  // Learning loops (D3): a person at the laptop decides lesson notes and clean-ups of project memory.
  "settings.learning-change": "reduce-learning",
  "settings.knowledge-note": "memory-review",
  "settings.knowledge-tidy": "memory-review",
  // Settings → Advanced: the person's own view switch (advanced.ts re-checks this exact act at the write).
  "settings.appearance-send": "view-preference",
  "settings.advanced": "view-preference",
  // Task sizing by a quick model call: an installation setting the laptop's owner may turn on or off (its handler proves
  // the step-up and this exact act inside its write).
  "settings.task-sizing": "task-sizing-switch",
  // Interactive agent threads (beta): an installation setting the laptop's owner may turn on or off (its handler proves
  // the step-up and this exact act inside its write).
  "settings.flexible": "flexible-switch",
  // Threads' setup from the workbench's `w` link (threads-everyday S6): each handler takes a password typed into its form
  // for saving, checking and turning terms on (scope.ts LOCAL_PASSWORD_ACTS); removing your own sign-in, lowering and
  // turning terms off only narrow.
  "settings.flexible-sign-in": "flexible-sign-in-save",
  "settings.flexible-sign-in-check": "flexible-sign-in-check",
  "settings.flexible-sign-in-clear": "flexible-sign-in-clear",
  "settings.project-flexible": "project-flexible",
  // The Mac app's Project Settings sheet: each takes a password typed into it (scope.ts LOCAL_PASSWORD_ACTS).
  "settings.project-network": "project-network",
  "settings.project-live-view": "project-live-view",
  // Fast-mode local-owner admissions (plan-v2 §Slice B #2): handlers gate on fastOwnerMay(...) and refuse in secure mode.
  "settings.project-check-access": "project-check-access",
  "settings.project-sandbox": "project-sandbox",
  "settings.project-turbo": "project-turbo",
  "settings.project-lead-plans": "project-lead-plans",
  "settings.models-apply": "change-models",
  "mode.confirm": "mode-sign",
  "mode.sign": "mode-sign",
  "mode.revoke": "mode-sign",
  "engine.agents-attest": "check-agent",
  "task.act.merge": "pr-merge",
  "release.start": "start-release",
  "agents.seen": "mark-seen",
  "agents.watch": "watch-agent",
  "harness-problems.dismiss": "mark-seen",
});
/** Console GET rows refused to a local owner (none so far: every GET is a read; adapter-inventory.test.ts proves no GET
 * writes beyond the allowlisted session touch and review nonce). */
const LOCAL_GET_DENY: ReadonlySet<string> = new Set<string>([]);
/** Every edge row, decided: allow where a local owner's cookie may reach it, deny where its adapter refuses one (or no
 * cookie is ever read there). A new edge row fails the table's load until it is listed here. */
export const EDGE_LOCAL: Readonly<Record<string, { local: "allow" | "deny"; why: string }>> = Object.freeze({
  "edge.healthz": { local: "allow", why: "public read" },
  "edge.computer-use": { local: "deny", why: "only the launch broker credential, never a browser session" },
  "edge.instance": { local: "allow", why: "public read (the CLI proves the console)" },
  "edge.telegram-hook": { local: "deny", why: "signed webhook; never a cookie" },
  "edge.flow-form": { local: "deny", why: "a flow's public form; never a cookie" },
  "edge.flow-form-send": { local: "deny", why: "a flow's public form; never a cookie" },
  "edge.flow-hook": { local: "deny", why: "signed webhook; never a cookie" },
  "edge.mcp": { local: "deny", why: "bearer only" },
  "edge.oauth-discovery": { local: "allow", why: "public read" },
  "edge.oauth-register": { local: "deny", why: "no cookie; registers a client only" },
  "edge.oauth-token": { local: "deny", why: "OAuth client only" },
  "edge.oauth-authorize": { local: "deny", why: "consent is a credential act: the adapter refuses a local owner's session" },
  "edge.oauth-consent": { local: "deny", why: "consent is a credential act: the adapter refuses a local owner's session" },
  "edge.google-callback": { local: "deny", why: "bound to state a refused settings POST starts" },
  "edge.connect-callback": { local: "deny", why: "bound to state a refused settings POST starts" },
  "edge.team-read": { local: "deny", why: "team conversations are a remote feature: authenticate refuses a local owner" },
  "edge.team-send": { local: "deny", why: "team conversations are a remote feature: authenticate refuses a local owner" },
  "edge.cli": { local: "deny", why: "bearer only" },
  "edge.terminal-connection": { local: "deny", why: "ordinary person API token only; never a local-owner cookie or credential conversion" },
  "edge.handoff-pull": { local: "deny", why: "ordinary person API token only for local code handoff export" },
  "edge.handoff-push": { local: "deny", why: "ordinary person API token only for local code handoff candidate upload" },
  "edge.presence": { local: "allow", why: "observational read of active task viewers, terminal controllers, and task owners within the caller's visible projects" },
  "edge.approval-ping": { local: "deny", why: "ordinary person API token only for remote out-of-band approval ping" },
  "edge.remote-terminals": { local: "deny", why: "ordinary person act API token only for remote terminal relay discovery" },
  "edge.remote-terminal-start": { local: "deny", why: "ordinary person act API token only to start or reuse a central live terminal on a visible task" },
  "edge.task-handoff-person": { local: "allow", why: "hand a visible task to a project-authorized teammate (CSRF/key or pinned remote act token)" },
  "edge.handoff-candidates": { local: "allow", why: "observational read of uploaded local code candidates for a visible task" },
  "edge.handoff-promote": { local: "allow", why: "queue a SHA-256 verified local code candidate for central worker checks (approver CSRF/key or remote act token)" },
  "edge.handoff-open-pr": { local: "deny", why: "opening a pull request publishes outside this computer; requires a password-authenticated approver session or remote act token" },
  "edge.connect-pair-start": { local: "deny", why: "CLI device pairing initiation; never uses a cookie" },
  "edge.connect-pair-poll": { local: "deny", why: "CLI device pairing one-time token pickup; never uses a cookie" },
  "edge.connect-pair-page": { local: "deny", why: "browser pairing confirmation requires a full password-authenticated session" },
  "edge.connect-pair-confirm": { local: "deny", why: "minting an API token is a credential step-up act; refuses local-owner sessions" },
  "edge.teams": { local: "deny", why: "signed service only" },
  "edge.browser-asset": { local: "allow", why: "public asset" },
  "edge.workspace-style": { local: "allow", why: "public asset" },
  "edge.install-asset": { local: "allow", why: "public asset" },
  "edge.desktop-health": { local: "allow", why: "public read" },
  "edge.login-page": { local: "allow", why: "before sign-in" },
  "edge.login-link": { local: "allow", why: "before sign-in: a one-time link" },
  "edge.login-link-json": { local: "allow", why: "before sign-in: the same one-time local link, redeemed by a terminal client into the same local-owner session (engine-api.ts redeemLink)" },
  "edge.sso-start": { local: "allow", why: "before sign-in" },
  "edge.sso-callback": { local: "allow", why: "before sign-in" },
  "edge.sso-finish": { local: "allow", why: "before sign-in" },
  "edge.signup": { local: "allow", why: "before sign-in" },
  "edge.login": { local: "allow", why: "before sign-in: a password typed now makes a full session" },
  "edge.login-passkey-options": { local: "allow", why: "before sign-in: a challenge that names no account" },
  "edge.login-passkey": { local: "allow", why: "before sign-in: a passkey used now makes a full session" },
  "edge.logout": { local: "allow", why: "only narrows: ends this session" },
  "edge.join": { local: "allow", why: "before sign-in: an invitation" },
  "edge.join-send": { local: "allow", why: "before sign-in: an invitation" },
  "edge.rekey-page": { local: "allow", why: "reads only: a local owner is told to run `toolroll open`" },
  "edge.rekey": { local: "allow", why: "only a password typed now re-keys a full session; a local owner is told to run `toolroll open` and gets no key" },
  "edge.password-set-page": { local: "allow", why: "reads only: the local owner's form for a first password, or \"already set — sign in\"" },
  "edge.password-set": { local: "allow", why: "the one credential act a local owner may make: its first password (Origin, CSRF and key proved by the handler; enrollOwnerPassword re-checks local mode, the owner and password_set=0 in its own transaction); a session with a password set is refused" },
  live: { local: "allow", why: "observational only; the agent watch lease is a keyed POST (agents.watch)" },
  "live.ping": { local: "allow", why: "observational only: asks this session's own open stream for a pong; writes nothing" },
});
function localMarkOf(stage: Stage, method: RouteMethod, id: string): Pick<RouteDeclaration, "local" | "localAct"> {
  if (stage === "edge") {
    const decided = Object.prototype.hasOwnProperty.call(EDGE_LOCAL, id) ? EDGE_LOCAL[id] : undefined;
    if (decided === undefined) throw new Error(`route table: edge row ${id} has no local-owner mark (EDGE_LOCAL)`);
    return { local: decided.local, localAct: decided.local === "allow" ? "read" : null };
  }
  if (!isWriteMethod(method)) return LOCAL_GET_DENY.has(id) ? { local: "deny", localAct: null } : { local: "allow", localAct: "read" };
  const act = Object.prototype.hasOwnProperty.call(LOCAL_POSTS, id) ? LOCAL_POSTS[id]! : null;
  return act === null ? { local: "deny", localAct: null } : { local: "allow", localAct: act };
}
/** The ids the local marks name, for the inventory test (a mark naming no row is stale). */
export const LOCAL_MARKED_IDS: readonly string[] = Object.freeze([...Object.keys(LOCAL_POSTS), ...LOCAL_GET_DENY, ...Object.keys(EDGE_LOCAL)]);
const edge = (domain: Domain, id: string, method: RouteMethod, path: string, options: Options = {}) => row("edge", domain, id, method, path.startsWith("^") ? path : exact(path), options);
const get = (domain: Domain, id: string, path: string, options: Options = {}) => row("console", domain, id, "GET", path.startsWith("^") ? path : exact(path), options);
const post = (domain: Domain, id: string, path: string, options: Options = {}) => row("console", domain, id, "POST", path.startsWith("^") ? path : exact(path), options);
const patch = (domain: Domain, id: string, path: string, options: Options = {}) => row("console", domain, id, "PATCH", path.startsWith("^") ? path : exact(path), options);
const put = (domain: Domain, id: string, path: string, options: Options = {}) => row("console", domain, id, "PUT", path.startsWith("^") ? path : exact(path), options);
const del = (domain: Domain, id: string, path: string, options: Options = {}) => row("console", domain, id, "DELETE", path.startsWith("^") ? path : exact(path), options);

const ID = "[0-9]{1,15}";
const FLOW = "[1-9][0-9]{0,9}";
const TASK = "[^/]+";
/** Free of a project: no opener redirect for a session with nothing open. */
const free = { needsProject: false } as const;
/** Role rows. `approver`/`operator` hold through a browser sign-in; `anyApprover`/`anyOperator` through any admitted caller. */
type RoleOptions = { role: RouteRole; roleBrowser: boolean; roleRefusal: RouteRefusal };
const approver = (message: string, back?: string): RoleOptions => ({ role: "approver", roleBrowser: true, roleRefusal: back === undefined ? { message } : { message, back } });
const operator = (message: string, back?: string): RoleOptions => ({ role: "operator", roleBrowser: true, roleRefusal: back === undefined ? { message } : { message, back } });
const anyApprover = (message: string, back?: string) => ({ ...approver(message, back), roleBrowser: false });
const anyOperator = (message: string, back?: string) => ({ ...operator(message, back), roleBrowser: false });
const SESSION_JSON = { status: 403, type: "application/json", body: JSON.stringify({ error: "session" }) } as const;
// URL encoding can triple UTF-8 bytes. Task forms admit their bounded fields (a goal and exclusions of 32,000 bytes
// each, paths and rubric) before canonical text validation; an imported flow is a file.
const LARGE_FORM = 1024 * 1024;

// ---- edge: answered before the console's sign-in ---------------------------------------------------------------
// Ordered exactly as the server checks them: health and webhooks before the Host check, the rest after it.
edge("pages", "edge.healthz", "GET,HEAD", "/healthz", { host: "before" });
// Cockpit B1: the running console proves itself to this installation's CLI (a fresh challenge, answered with the
// instance secret and the address this connection was received on). It reveals nothing and changes nothing.
edge("pages", "edge.computer-use", "POST", "/engine/computer-use/call", { callers: ["service"], proof: "adapter" });
edge("pages", "edge.instance", "GET", "/__instance");
edge("remote", "edge.telegram-hook", "POST", "/hooks/telegram", { callers: ["service"], host: "before", proof: "adapter" });
edge("remote", "edge.flow-form", "GET,HEAD", "^\\/hooks\\/form\\/[^/]+$", { project: "flow", sample: "/hooks/form/abc", host: "before", proof: "adapter" });
edge("remote", "edge.flow-form-send", "POST", "^\\/hooks\\/form\\/[^/]+$", { project: "flow", sample: "/hooks/form/abc", host: "before", proof: "adapter" });
edge("remote", "edge.flow-hook", "POST", "^\\/hooks\\/flow\\/[^/]+$", { callers: ["service"], project: "flow", sample: "/hooks/flow/abc", host: "before", proof: "adapter" });
// MCP and CLI multiplex read/act operations in POST bodies. Their minimum is read;
// the same evaluator receives the operation capability after protocol decoding.
edge("remote", "edge.mcp", "POST", "/mcp", { callers: ["bearer", "oauth", "coordinator"], scope: "read", project: "adapter", proof: "adapter" });
edge("remote", "edge.oauth-discovery", "GET,HEAD", "^\\/\\.well-known\\/(oauth-protected-resource(\\/mcp)?|oauth-authorization-server)$", { sample: "/.well-known/oauth-authorization-server" });
edge("remote", "edge.oauth-register", "POST", "/oauth/register");
edge("remote", "edge.oauth-token", "POST", "/oauth/token", { proof: "adapter", callers: ["oauth"] });
edge("remote", "edge.oauth-authorize", "GET,HEAD", "/oauth/authorize");
edge("remote", "edge.oauth-consent", "POST", "/oauth/authorize", { callers: ["cookie"], scope: "step-up", viewer: true, proof: "adapter" });
edge("settings", "edge.google-callback", "GET", "/settings/google/callback", { callers: ["service"], proof: "adapter" });
edge("settings", "edge.connect-callback", "GET", "/settings/tools/connected", { callers: ["service"], proof: "adapter" });
edge("remote", "edge.team-read", "GET", "^/api/(?:team|consultations)$", { sample: "/api/team", callers: ["cookie", "bearer"], scope: "read", project: "adapter", proof: "adapter" });
edge("remote", "edge.team-send", "POST", "^/api/(?:team|consultations/[a-f0-9-]{36}/(?:confirm|decline|answer))$", { sample: "/api/team", callers: ["cookie", "bearer"], scope: "read", project: "adapter", proof: "adapter" });
edge("remote", "edge.cli", "POST", "/api/cli", { callers: ["bearer"], scope: "read", project: "adapter", proof: "adapter" });
edge("remote", "edge.terminal-connection", "GET", "/engine/connection", { callers: ["bearer"], scope: "read", project: "adapter", proof: "adapter" });
edge("remote", "edge.handoff-pull", "GET", `^\\/api\\/handoff\\/task\\/${TASK}$`, { callers: ["bearer"], scope: "read", project: "adapter", proof: "adapter", sample: "/api/handoff/task/one" });
edge("remote", "edge.handoff-push", "POST", `^\\/api\\/handoff\\/task\\/${TASK}\\/candidate$`, { callers: ["bearer"], scope: "act", project: "adapter", proof: "adapter", sample: "/api/handoff/task/one/candidate" });
edge("remote", "edge.task-handoff-person", "POST", `^\\/api\\/handoff\\/task\\/${TASK}\\/assign-person$`, { callers: ["cookie", "bearer"], scope: "act", project: "adapter", proof: "adapter", sample: "/api/handoff/task/one/assign-person" });
edge("remote", "edge.handoff-candidates", "GET", `^\\/api\\/handoff\\/task\\/${TASK}\\/candidates$`, { callers: ["cookie", "bearer"], scope: "read", project: "adapter", proof: "adapter", sample: "/api/handoff/task/one/candidates" });
edge("remote", "edge.handoff-promote", "POST", `^\\/api\\/handoff\\/task\\/${TASK}\\/candidate\\/cand-[a-f0-9]{16}\\/promote$`, { callers: ["cookie", "bearer"], scope: "act", project: "adapter", proof: "adapter", sample: `/api/handoff/task/one/candidate/cand-${"a".repeat(16)}/promote` });
edge("remote", "edge.handoff-open-pr", "POST", `^\\/api\\/handoff\\/task\\/${TASK}\\/candidate\\/cand-[a-f0-9]{16}\\/open-pr$`, { callers: ["cookie", "bearer"], scope: "act", project: "adapter", proof: "adapter", sample: `/api/handoff/task/one/candidate/cand-${"a".repeat(16)}/open-pr` });
edge("remote", "edge.approval-ping", "POST", `^\\/api\\/handoff\\/task\\/${TASK}\\/approval-ping$`, { callers: ["bearer"], scope: "act", project: "adapter", proof: "adapter", sample: "/api/handoff/task/one/approval-ping" });
edge("remote", "edge.remote-terminals", "GET", "/api/handoff/terminals", { callers: ["bearer"], scope: "read", project: "adapter", proof: "adapter" });
edge("remote", "edge.remote-terminal-start", "POST", `^\\/api\\/handoff\\/task\\/${TASK}\\/terminal$`, { callers: ["bearer"], scope: "act", project: "adapter", proof: "adapter", sample: "/api/handoff/task/one/terminal" });
edge("remote", "edge.presence", "GET", "/api/presence", { callers: ["cookie", "bearer"], scope: "read", project: "adapter", proof: "adapter" });
edge("remote", "edge.connect-pair-start", "POST", "/api/connect/pair/start");
edge("remote", "edge.connect-pair-poll", "POST", "/api/connect/pair/poll");
edge("remote", "edge.connect-pair-page", "GET", "^\\/connect\\/pair\\/[A-Z2-9]{4}-[A-Z2-9]{4}$", { sample: "/connect/pair/ABCD-EFGH" });
edge("remote", "edge.connect-pair-confirm", "POST", "^\\/connect\\/pair\\/[A-Z2-9]{4}-[A-Z2-9]{4}$", { callers: ["cookie"], scope: "step-up", viewer: true, proof: "adapter", sample: "/connect/pair/ABCD-EFGH" });
edge("remote", "edge.teams", "POST", "/teams/messages", { callers: ["service"], proof: "adapter" });
// The bundles, the split workspace's chunks (browser-shell.ts CHUNK) and the notices.
edge("pages", "edge.browser-asset", "GET,HEAD", "^\\/assets\\/((workspace|terminal)(\\.[0-9a-f]{64})?\\.(js|css)|chunk-[a-z0-9-]{1,40}\\.[0-9a-f]{64}\\.(js|css)|THIRD_PARTY_NOTICES\\.txt)$", { sample: `/assets/workspace.${"0".repeat(64)}.js` });
edge("pages", "edge.workspace-style", "GET,HEAD", "^\\/assets\\/workspace-[0-9a-f]{64}\\.css$", { sample: `/assets/workspace-${"0".repeat(64)}.css` });
edge("pages", "edge.install-asset", "GET", "^\\/(manifest\\.webmanifest|favicon\\.ico|icon\\.svg|icon-attention\\.svg|icon-192\\.png|icon-512\\.png|apple-touch-icon\\.png|sw\\.js)$", { sample: "/sw.js" });
edge("pages", "edge.desktop-health", "GET", "/desktop/health");
edge("people", "edge.login-page", "GET", "/login");
edge("people", "edge.login-link", "GET", "^\\/login\\/once\\/[^/]+$", { sample: "/login/once/abc" });
// The engine API (solo-workbench plan A0): the same one-time local link for a terminal client, as JSON with the session's
// cookie, form token and mutation key. The handler proves everything (one time, never a browser, this computer only).
edge("people", "edge.login-link-json", "POST", "/login/once");
edge("people", "edge.sso-start", "GET", "/login/sso");
edge("people", "edge.sso-callback", "GET", "/login/sso/callback", { callers: ["service"], proof: "adapter" });
edge("people", "edge.sso-finish", "GET", "/login/sso/finish");
edge("people", "edge.signup", "POST", "/signup");
edge("people", "edge.login", "POST", "/login");
// v233: signing in with a passkey (passkey-sign-in.ts proves the page, the browser, the address and the key).
edge("people", "edge.login-passkey-options", "POST", "/login/passkey/options");
edge("people", "edge.login-passkey", "POST", "/login/passkey");
edge("people", "edge.logout", "POST", "/logout", { callers: ["anonymous", "cookie"] });
// Easy-start C2: a browser session's fresh mutation key after a restart: its own password again (the handler proves both).
edge("people", "edge.rekey-page", "GET", "/login/rekey", { callers: ["anonymous", "cookie"] });
edge("people", "edge.rekey", "POST", "/login/rekey", { callers: ["anonymous", "cookie"] });
// Easy-start C4: the local owner sets a first password (only while none is set); the answer is a fresh full session.
edge("people", "edge.password-set-page", "GET", "/password/set", { callers: ["anonymous", "cookie"] });
edge("people", "edge.password-set", "POST", "/password/set", { callers: ["anonymous", "cookie"] });
edge("people", "edge.join", "GET", "^\\/join\\/[A-Za-z0-9_-]{16,64}$", { sample: "/join/abcdefghijklmnop" });
edge("people", "edge.join-send", "POST", "^\\/join\\/[A-Za-z0-9_-]{16,64}$", { sample: "/join/abcdefghijklmnop" });

// ---- console reads ---------------------------------------------------------------------------------------------
// Coding: the workspace, a session and its reads. The handler answers any other caller in its own format (JSON for the workspace's fetches).
const CODING = { project: "coding", limited: "self", ...free } as const;
const SESSION = "[a-f0-9]{32}";
get("tasks", "code.page", "/code", CODING);
get("tasks", "code.session", `^\\/code\\/${SESSION}$`, { ...CODING, sample: `/code/${"a".repeat(32)}` });
for (const one of ["state", "changes", "ship"]) get("tasks", `code.${one}`, `^\\/code\\/${SESSION}\\/${one}$`, { ...CODING, sample: `/code/${"a".repeat(32)}/${one}` });
// Any other coding address answers "not found" after the same access check.
get("tasks", "code.other", "^\\/code\\/.*$", { ...CODING, sample: "/code/unknown" });
// Live terminals (docs/plans/live-terminal.md): an installation-wide operator's own, from a browser. The handlers prove
// the operator's generation, the terminal's owner and its project; the socket's upgrade is checked in terminals.ts.
const TERM = { ...free, callers: ["cookie"], project: "none", limited: "deny", ...operator("Terminals are for installation-wide operators.", "/") } as const;
const TERMINAL = "[a-f0-9]{32}";
get("tasks", "term.page", "/term", TERM);
get("tasks", "term.state", "/term/state", TERM);
get("tasks", "term.session", `^\\/term\\/${TERMINAL}$`, { ...TERM, sample: `/term/${"a".repeat(32)}` });
get("tasks", "term.socket", `^\\/term\\/${TERMINAL}\\/socket$`, { ...TERM, sample: `/term/${"a".repeat(32)}/socket` });
const DIRECT_CHAT = { ...free, callers: ["cookie"], project: "none", limited: "deny", ...operator("Direct chat is for local solo operators.", "/") } as const;
get("tasks", "direct-chat.list", "/engine/direct-chats", DIRECT_CHAT);
get("tasks", "direct-chat.detail", `^\\/engine\\/direct-chats\\/${TERMINAL}$`, { ...DIRECT_CHAT, sample: `/engine/direct-chats/${"a".repeat(32)}` });
// The pages (everyday-8 #6): the same chats, as a browser with no app reads them.
get("tasks", "direct-chat.page-list", "/direct-chats", DIRECT_CHAT);
get("tasks", "direct-chat.page", `^\\/direct-chats\\/${TERMINAL}$`, { ...DIRECT_CHAT, sample: `/direct-chats/${"a".repeat(32)}` });
// A Ship review or a Ship read again by a GET (a reload or Back): only back to the chat page, never their git work or yes.
get("tasks", "direct-chat.page-ship-review-again", `^\\/direct-chats\\/${TERMINAL}\\/ship-review$`, { ...DIRECT_CHAT, sample: `/direct-chats/${"a".repeat(32)}/ship-review` });
get("tasks", "direct-chat.page-ship-done", `^\\/direct-chats\\/${TERMINAL}\\/ship$`, { ...DIRECT_CHAT, sample: `/direct-chats/${"a".repeat(32)}/ship` });
get("tasks", "direct-chat.artifact", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/artifacts\\/${TERMINAL}$`, { ...DIRECT_CHAT, sample: `/engine/direct-chats/${"a".repeat(32)}/artifacts/${"b".repeat(32)}` });
get("pages", "projects.browse", "/projects/browse", free);
// The repository picker: folder names on the server's disk (the home folder, and any projects folder elsewhere), so an
// approver's read from a browser; a GET that writes nothing.
get("pages", "projects.pick", "/projects/pick", { ...free, callers: ["cookie"], project: "none", ...approver("Sign in as an approver to add projects.", "/projects") });
get("pages", "projects.github", "/projects/github", { ...free, callers: ["cookie"], callerRefusal: { status: 403, type: "text/plain; charset=utf-8", body: "listing repositories feeds a browser session's act" },
  ...anyApprover("your login can watch — adding projects is an approver's act") });
get("pages", "projects.page", "/projects", { limited: "unscoped", ...free });
// One project's reading page (/projects/<name>): reads only, like every GET (docs/plans/get-side-effects.md). It shows a
// project this account can see and never switches the session's project; its Open project button posts to
// /projects/select. The handler resolves the name among the account's visible projects; anything else is not found.
get("pages", "projects.project", "^\\/projects\\/[^/]+$", { limited: "unscoped", ...free, sample: "/projects/payments-api" });
// One project's code map (docs/plans/code-map.md §6): reads only. The handler resolves the name among the account's
// visible projects, and looks areas and files up exactly in the stored version.
get("pages", "projects.map", "^\\/projects\\/[^/]+\\/map$", { limited: "unscoped", ...free, sample: "/projects/payments-api/map" });
// A project's flaky tests list (docs/plans/learning-loops.md): reads only, found as the project's page finds its project.
// Its one action, "Make a task to fix it", posts the ordinary /tasks/add form.
get("pages", "projects.flaky", "^\\/projects\\/[^/]+\\/flaky$", { limited: "unscoped", ...free, sample: "/projects/payments-api/flaky" });
get("pages", "home", "/", { limited: "collection", ...free });
// The engine API: Work's list as data (the same query keys, grouping and Needs-you facts), admitted as Work is.
get("pages", "work.rows", "/work/rows", { limited: "collection", ...free });
// The engine API's handshake: this build and the contract's digest, for any signed-in caller (it names no project).
get("pages", "engine.hello", "/engine/hello", { limited: "unscoped", ...free });
get("pages", "engine.whats-new", "/engine/whats-new", { project: "none", limited: "unscoped", ...free });
// The engine API's agents read (A0b instant start): the console's last look at this computer's coding agents, for a
// browser or terminal session (the welcome's same facts; the background checks look, this read never starts a process).
get("pages", "engine.agents", "/engine/agents", { limited: "unscoped", callers: ["cookie"], ...free });
// The installation's model choices as data (Settings → Models' own view), for a browser or terminal session.
get("settings", "engine.models", "/engine/models", { limited: "unscoped", callers: ["cookie"], ...free });
// Declarative read-only TUI panels (~/.toolroll/panels.toml): read-only, never executes commands.
get("pages", "api.panels.list", "/api/panels", { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", ...free });
get("pages", "engine.panels.list", "/engine/panels", { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", ...free });
// Standing Directions API (Web + CLI/bearer + macOS engine mirror).
const DIR_ID = "[A-Za-z0-9_-]{1,64}";
get("settings", "api.directions.list", "/api/directions", { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", ...free });
post("settings", "api.directions.add", "/api/directions", { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, ...anyApprover("Sign in as an approver to change standing directions.", "/settings") });
patch("settings", "api.directions.update", `^\\/api\\/directions\\/${DIR_ID}$`, { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, sample: "/api/directions/dir_1", ...anyApprover("Sign in as an approver to change standing directions.", "/settings") });
del("settings", "api.directions.remove", `^\\/api\\/directions\\/${DIR_ID}$`, { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, sample: "/api/directions/dir_1", ...anyApprover("Sign in as an approver to change standing directions.", "/settings") });
get("settings", "engine.directions.list", "/engine/directions", { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", ...free });
post("settings", "engine.directions.add", "/engine/directions", { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, ...anyApprover("Sign in as an approver to change standing directions.", "/settings") });
patch("settings", "engine.directions.update", `^\\/engine\\/directions\\/${DIR_ID}$`, { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, sample: "/engine/directions/dir_1", ...anyApprover("Sign in as an approver to change standing directions.", "/settings") });
del("settings", "engine.directions.remove", `^\\/engine\\/directions\\/${DIR_ID}$`, { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, sample: "/engine/directions/dir_1", ...anyApprover("Sign in as an approver to change standing directions.", "/settings") });
// Pages (Canvas Phase 1): git-file Pages in a project's docs/pages. Reads for any signed-in reader, writes for approvers.
// A list takes ?thread=<32 hex> or ?task=<id> to list the Pages attached to one Direct Chat thread or task.
const PAGE_SLUG = "[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?";
const PAGES_READ = { callers: ["cookie", "bearer"] as Caller[], project: "none" as const, limited: "unscoped" as const, ...free };
const PAGES_ACT = { ...PAGES_READ, jsonBody: true as const, ...anyApprover("Sign in as an approver to change Pages.", "/library") };
// Quotes, backslashes and line breaks can double the 256 KiB of Markdown in JSON.
// Allow another 16 KiB for fields. The complete file still has to fit in 256 KiB.
const PAGES_SAVE = { ...PAGES_ACT, bodyCap: 2 * MAX_PAGE_BYTES + 16 * 1024 };
// The same Pages answer under Canvas (/api/canvas/pages, /engine/canvas/pages), where the Mac, iPhone and web Canvas open them.
get("pages", "api.pages.list", "/api/pages", PAGES_READ);
post("pages", "api.pages.create", "/api/pages", PAGES_SAVE);
get("pages", "api.pages.data", "/api/pages/data", PAGES_READ);
get("pages", "api.pages.roadmap-backlinks", `^\\/api\\/pages\\/roadmap\\/rm-[1-9][0-9]{0,9}$`, { ...PAGES_READ, sample: "/api/pages/roadmap/rm-1" });
get("pages", "api.pages.read", `^\\/api\\/pages\\/${PAGE_SLUG}$`, { ...PAGES_READ, sample: "/api/pages/notes" });
post("pages", "api.pages.update", `^\\/api\\/pages\\/${PAGE_SLUG}$`, { ...PAGES_SAVE, sample: "/api/pages/notes" });
get("pages", "api.pages.backlinks", `^\\/api\\/pages\\/${PAGE_SLUG}\\/backlinks$`, { ...PAGES_READ, sample: "/api/pages/notes/backlinks" });
get("pages", "api.pages.embeds", `^\\/api\\/pages\\/${PAGE_SLUG}\\/embeds$`, { ...PAGES_READ, sample: "/api/pages/notes/embeds" });
post("pages", "api.pages.link", `^\\/api\\/pages\\/${PAGE_SLUG}\\/link$`, { ...PAGES_ACT, sample: "/api/pages/notes/link" });
post("pages", "api.pages.attach", `^\\/api\\/pages\\/${PAGE_SLUG}\\/attach$`, { ...PAGES_ACT, sample: "/api/pages/notes/attach" });
get("pages", "api.canvas.pages.list", "/api/canvas/pages", PAGES_READ);
post("pages", "api.canvas.pages.create", "/api/canvas/pages", PAGES_SAVE);
get("pages", "api.canvas.pages.data", "/api/canvas/pages/data", PAGES_READ);
get("pages", "api.canvas.pages.roadmap-backlinks", `^\\/api\\/canvas\\/pages\\/roadmap\\/rm-[1-9][0-9]{0,9}$`, { ...PAGES_READ, sample: "/api/canvas/pages/roadmap/rm-1" });
get("pages", "api.canvas.pages.read", `^\\/api\\/canvas\\/pages\\/${PAGE_SLUG}$`, { ...PAGES_READ, sample: "/api/canvas/pages/notes" });
post("pages", "api.canvas.pages.update", `^\\/api\\/canvas\\/pages\\/${PAGE_SLUG}$`, { ...PAGES_SAVE, sample: "/api/canvas/pages/notes" });
get("pages", "api.canvas.pages.backlinks", `^\\/api\\/canvas\\/pages\\/${PAGE_SLUG}\\/backlinks$`, { ...PAGES_READ, sample: "/api/canvas/pages/notes/backlinks" });
get("pages", "api.canvas.pages.embeds", `^\\/api\\/canvas\\/pages\\/${PAGE_SLUG}\\/embeds$`, { ...PAGES_READ, sample: "/api/canvas/pages/notes/embeds" });
post("pages", "api.canvas.pages.link", `^\\/api\\/canvas\\/pages\\/${PAGE_SLUG}\\/link$`, { ...PAGES_ACT, sample: "/api/canvas/pages/notes/link" });
post("pages", "api.canvas.pages.attach", `^\\/api\\/canvas\\/pages\\/${PAGE_SLUG}\\/attach$`, { ...PAGES_ACT, sample: "/api/canvas/pages/notes/attach" });
get("pages", "engine.canvas.pages.list", "/engine/canvas/pages", PAGES_READ);
post("pages", "engine.canvas.pages.create", "/engine/canvas/pages", PAGES_SAVE);
get("pages", "engine.canvas.pages.data", "/engine/canvas/pages/data", PAGES_READ);
get("pages", "engine.canvas.pages.roadmap-backlinks", `^\\/engine\\/canvas\\/pages\\/roadmap\\/rm-[1-9][0-9]{0,9}$`, { ...PAGES_READ, sample: "/engine/canvas/pages/roadmap/rm-1" });
get("pages", "engine.canvas.pages.read", `^\\/engine\\/canvas\\/pages\\/${PAGE_SLUG}$`, { ...PAGES_READ, sample: "/engine/canvas/pages/notes" });
post("pages", "engine.canvas.pages.update", `^\\/engine\\/canvas\\/pages\\/${PAGE_SLUG}$`, { ...PAGES_SAVE, sample: "/engine/canvas/pages/notes" });
get("pages", "engine.canvas.pages.backlinks", `^\\/engine\\/canvas\\/pages\\/${PAGE_SLUG}\\/backlinks$`, { ...PAGES_READ, sample: "/engine/canvas/pages/notes/backlinks" });
get("pages", "engine.canvas.pages.embeds", `^\\/engine\\/canvas\\/pages\\/${PAGE_SLUG}\\/embeds$`, { ...PAGES_READ, sample: "/engine/canvas/pages/notes/embeds" });
post("pages", "engine.canvas.pages.link", `^\\/engine\\/canvas\\/pages\\/${PAGE_SLUG}\\/link$`, { ...PAGES_ACT, sample: "/engine/canvas/pages/notes/link" });
post("pages", "engine.canvas.pages.attach", `^\\/engine\\/canvas\\/pages\\/${PAGE_SLUG}\\/attach$`, { ...PAGES_ACT, sample: "/engine/canvas/pages/notes/attach" });
// Roadmap: pages and one Engine API across Web, Mac, iOS/iPadOS, TUI, and CLI (dual-caller cookie + bearer).
const RM_ID = "rm-[1-9][0-9]{0,9}";
const RM_COL = "[A-Za-z0-9_-]{1,64}";
const ROADMAP_READ = { callers: ["cookie", "bearer"] as Caller[], project: "none" as const, limited: "unscoped" as const, ...free };
const ROADMAP_ACT = { callers: ["cookie", "bearer"] as Caller[], project: "none" as const, limited: "unscoped" as const, jsonBody: true as const, ...anyApprover("Sign in as an approver to change roadmap items.", "/roadmap") };
get("tasks", "roadmap.page", "/roadmap", ROADMAP_READ);
get("tasks", "roadmap.item", `^\\/roadmap\\/${RM_ID}$`, { ...ROADMAP_READ, sample: "/roadmap/rm-1" });
get("tasks", "engine.roadmap.board", "/engine/roadmap", ROADMAP_READ);
get("tasks", "engine.roadmap.ranked", "/engine/roadmap/ranked", ROADMAP_READ);
post("tasks", "engine.roadmap.propose-reorder", "/engine/roadmap/proposals/reorder", ROADMAP_ACT);
post("tasks", "engine.roadmap.batch", "/engine/roadmap/batch", ROADMAP_ACT);
get("tasks", "engine.roadmap.column", `^\\/engine\\/roadmap\\/column\\/${RM_COL}$`, { ...ROADMAP_READ, sample: "/engine/roadmap/column/inbox" });
get("tasks", "engine.roadmap.item", `^\\/engine\\/roadmap\\/items\\/${RM_ID}$`, { ...ROADMAP_READ, sample: "/engine/roadmap/items/rm-1" });
get("tasks", "engine.roadmap.events", "/engine/roadmap/events", ROADMAP_READ);
get("tasks", "engine.roadmap.schema", "/engine/roadmap/schema", ROADMAP_READ);
get("tasks", "engine.roadmap.views-list", "/engine/roadmap/views", ROADMAP_READ);
post("tasks", "engine.roadmap.filter-preview", "/engine/roadmap/filter-preview", { ...ROADMAP_READ, jsonBody: true, viewer: true });
post("tasks", "engine.roadmap.import", "/engine/roadmap/import", ROADMAP_ACT);
post("tasks", "engine.roadmap.split", "/engine/roadmap/split", ROADMAP_ACT);
post("tasks", "engine.roadmap.create", "/engine/roadmap/items", ROADMAP_ACT);
post("tasks", "engine.roadmap.bulk", "/engine/roadmap/items/bulk", ROADMAP_ACT);
patch("tasks", "engine.roadmap.update", `^\\/engine\\/roadmap\\/items\\/${RM_ID}$`, { ...ROADMAP_ACT, sample: "/engine/roadmap/items/rm-1" });
post("tasks", "engine.roadmap.move", `^\\/engine\\/roadmap\\/items\\/${RM_ID}\\/move$`, { ...ROADMAP_ACT, sample: "/engine/roadmap/items/rm-1/move" });
post("tasks", "engine.roadmap.labels", `^\\/engine\\/roadmap\\/items\\/${RM_ID}\\/labels$`, { ...ROADMAP_ACT, sample: "/engine/roadmap/items/rm-1/labels" });
post("tasks", "engine.roadmap.deps", `^\\/engine\\/roadmap\\/items\\/${RM_ID}\\/deps$`, { ...ROADMAP_ACT, sample: "/engine/roadmap/items/rm-1/deps" });
post("tasks", "engine.roadmap.comments", `^\\/engine\\/roadmap\\/items\\/${RM_ID}\\/comments$`, { ...ROADMAP_ACT, sample: "/engine/roadmap/items/rm-1/comments" });
post("tasks", "engine.roadmap.link", `^\\/engine\\/roadmap\\/items\\/${RM_ID}\\/link$`, { ...ROADMAP_ACT, sample: "/engine/roadmap/items/rm-1/link" });
post("tasks", "engine.roadmap.promote-preview", `^\\/engine\\/roadmap\\/items\\/${RM_ID}\\/promote-preview$`, { ...ROADMAP_ACT, sample: "/engine/roadmap/items/rm-1/promote-preview" });
post("tasks", "engine.roadmap.promote", `^\\/engine\\/roadmap\\/items\\/${RM_ID}\\/promote$`, { ...ROADMAP_ACT, sample: "/engine/roadmap/items/rm-1/promote" });
put("tasks", "engine.roadmap.views", "/engine/roadmap/views", ROADMAP_ACT);
del("tasks", "engine.roadmap.views-delete", `^\\/engine\\/roadmap\\/views\\/${RM_COL}$`, { ...ROADMAP_ACT, sample: "/engine/roadmap/views/view_1" });
patch("tasks", "engine.roadmap.config", "/engine/roadmap/config", ROADMAP_ACT);
// Swipe to decide deck: read-only projection over Needs-you + Roadmap Inbox, admitted as Work is (project-scoped).
get("tasks", "engine.decide.deck", "/engine/decide/deck", { limited: "collection", ...free });
// Agent-to-agent task handoff API (Web + CLI/bearer + TUI engine mirror).
get("tasks", "api.tasks.handoff-preview", `^\\/api\\/tasks\\/${TASK}\\/handoff-preview$`, { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", sample: "/api/tasks/one/handoff-preview", ...free });
get("tasks", "engine.tasks.handoff-preview", `^\\/engine\\/tasks\\/${TASK}\\/handoff-preview$`, { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", sample: "/engine/tasks/one/handoff-preview", ...free });
get("tasks", "api.tasks.overview", `^\\/api\\/tasks\\/${TASK}\\/overview$`, { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", sample: "/api/tasks/one/overview", ...free });
get("tasks", "engine.tasks.overview", `^\\/engine\\/tasks\\/${TASK}\\/overview$`, { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", sample: "/engine/tasks/one/overview", ...free });
post("tasks", "api.tasks.handoff", `^\\/api\\/tasks\\/${TASK}\\/handoff$`, { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, sample: "/api/tasks/one/handoff", ...anyApprover("Sign in as an approver to hand off a task.", "/tasks") });
post("tasks", "engine.tasks.handoff", `^\\/engine\\/tasks\\/${TASK}\\/handoff$`, { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, sample: "/engine/tasks/one/handoff", ...anyApprover("Sign in as an approver to hand off a task.", "/tasks") });
// Universal Lead coordinator selection via JSON (TUI / CLI / Engine).
post("settings", "engine.lead.provider", "/engine/lead/provider", { callers: ["cookie", "bearer"], project: "none", limited: "deny", jsonBody: true, ...anyApprover("Sign in as an approver to switch Lead's coordinator provider.", "/settings/lead") });
// Canvas checks the selected project and caller again on each launch.
const LIBRARY = { callers: ["cookie"], project: "none", limited: "unscoped", ...free } as const;
get("pages", "library.page", "/library", LIBRARY);
get("pages", "canvas.alias", "/canvas", LIBRARY);
get("pages", "canvas.item", "^/canvas/[a-zA-Z0-9_-]{1,100}$", { ...LIBRARY, sample: "/canvas/one" });
get("pages", "engine.library.items", "/engine/library/items", LIBRARY);
get("pages", "engine.library.search", "/engine/library/search", LIBRARY);
for (const [name, suffix] of [["item", ""], ["image", "/image"], ["download", "/download"]] as const) {
  get("pages", `engine.library.${name}`, `^/engine/library/items/[a-zA-Z0-9_-]{1,100}${suffix}$`,
    { ...LIBRARY, project: "library-item", sample: `/engine/library/items/one${suffix}` });
}

const CANVAS = { callers: ["cookie"], project: "none", limited: "unscoped", ...free, ...anyApprover("Sign in as an approver to capture screens.", "/settings/project") } as const;
get("pages", "engine.canvas.status", "/engine/canvas/status", CANVAS);
post("pages", "engine.canvas.capture", "/engine/canvas/capture", { ...CANVAS, project: "form", jsonBody: true });

// Shared Browser (`browser.v1`) HTTP + Engine API (approver-only, instance-wide, zero-leak 1Password broker). A person's
// own signed-in session only: its frames are the human view (a takeover can show a revealed password), and takeover and
// fill act as the person, so no token ever reaches them. A password-free local owner is refused the fill (LOCAL_POSTS).
const SHARED_BROWSER = { callers: ["cookie"], project: "none", limited: "deny", ...free, ...anyApprover("Sign in as an approver to use the shared browser.", "/agents") } as const;
get("pages", "api.browser.state", "/api/browser/state", SHARED_BROWSER);
get("pages", "api.browser.frame", "/api/browser/frame", SHARED_BROWSER);
post("pages", "api.browser.open", "/api/browser/open", { ...SHARED_BROWSER, jsonBody: true });
post("pages", "api.browser.takeover", "/api/browser/takeover", { ...SHARED_BROWSER, jsonBody: true });
get("pages", "api.browser.credentials", "/api/browser/credentials", SHARED_BROWSER);
post("pages", "api.browser.fill", "/api/browser/fill", { ...SHARED_BROWSER, jsonBody: true });
post("pages", "api.browser.close", "/api/browser/close", { ...SHARED_BROWSER, jsonBody: true });
get("pages", "engine.browser.state", "/engine/browser/state", SHARED_BROWSER);
get("pages", "engine.browser.frame", "/engine/browser/frame", SHARED_BROWSER);
post("pages", "engine.browser.open", "/engine/browser/open", { ...SHARED_BROWSER, jsonBody: true });
post("pages", "engine.browser.takeover", "/engine/browser/takeover", { ...SHARED_BROWSER, jsonBody: true });
get("pages", "engine.browser.credentials", "/engine/browser/credentials", SHARED_BROWSER);
post("pages", "engine.browser.fill", "/engine/browser/fill", { ...SHARED_BROWSER, jsonBody: true });
post("pages", "engine.browser.close", "/engine/browser/close", { ...SHARED_BROWSER, jsonBody: true });
// The engine API's Lead chat read: the person's central Lead conversation as structured data (no HTML), admitted as /chat is.
// The engine API's Automations read: the flows the web /flows list shows, as data, admitted as /flows is.
get("flows", "engine.workflows", "^/engine/workflows(?:/edit|/presets|/skill-step)?$", { sample: "/engine/workflows", limited: "collection", callers: ["cookie"], ...free });
post("flows", "engine.workflow", "/engine/workflows", { limited: "collection", callers: ["cookie"], ...approver("Sign in to start a workflow.") });
get("flows", "engine.automations", "/engine/automations", { limited: "resource", ...free });
// The engine API's Projects read: the projects the person can see (as /projects lists them) and, for an approver from a
// browser or this computer's session, the repositories the picker's own look finds that they could add. Writes nothing.
get("pages", "engine.projects", "/engine/projects", { limited: "unscoped", ...free });
get("pages", "engine.chat", "/engine/chat", { project: "conversation", limited: "conversation", callers: ["cookie", "bearer"], ...free });
// The Needs-you tray (chat-v2.md V2-B1): the deck read as a tray plus the lead's own asks, admitted as the deck is.
get("chat", "engine.chat.tray", "/engine/chat/tray", { limited: "collection", ...free });
// One thread's timeline window (chat-v2.md V2-A2): admitted per thread by the store's own records (chat-thread.ts).
get("chat", "engine.chat.thread", "^\\/engine\\/chat\\/thread\\/[A-Za-z0-9%._:-]{1,4200}$", { project: "none", limited: "unscoped", ...free, sample: "/engine/chat/thread/lead%3A1" });
// Look for this computer's agents again (the bounded status checks; no model call), for a browser or terminal session.
post("pages", "engine.agents-check", "/engine/agents/check", { limited: "unscoped", callers: ["cookie"], ...free });
// Check agent (plan-v2 §Slice B #2 & #8): request ACP conformance check and optional subscription/metered billing from console.
post("pages", "engine.agents-attest", "/engine/agents/attest", { limited: "unscoped", callers: ["cookie"], scope: "step-up", ...operator("An instance operator runs Check agent.", "/agents") });
// Toolroll's own update (docs/update-experience.md section A): one status and the acts every surface uses. An instance
// operator's only; starting and rolling back re-prove the password in the handler (update-actions.ts does the act).
const UPDATE_ROUTE = { callers: ["cookie", "bearer"] as Caller[], project: "none", limited: "deny", ...free, ...anyOperator("An instance operator updates Toolroll.", "/settings/updates") } as const;
get("settings", "engine.update", "/engine/update", UPDATE_ROUTE);
post("settings", "engine.update.start", "/engine/update", { ...UPDATE_ROUTE, jsonBody: true });
post("settings", "engine.update.cancel", "/engine/update/cancel", { ...UPDATE_ROUTE, jsonBody: true });
post("settings", "engine.update.rollback", "/engine/update/rollback", { ...UPDATE_ROUTE, jsonBody: true });
post("settings", "engine.update.check", "/engine/update/check", { ...UPDATE_ROUTE, jsonBody: true });
get("pages", "engine.commands", "/engine/commands", { limited: "collection", ...free });
get("pages", "search", "/search", { limited: "collection", ...free });
// Retired pages (docs/plans/plain-toolroll.md P1.4): permanent redirects to Home and Tasks, admitted as their target is.
const RETIRED = { limited: "collection", ...free, retired: true } as const;
get("tasks", "inbox", "/inbox", RETIRED);
get("tasks", "work", "/work", RETIRED);
// Archive: the third place, distinct from Work and Roadmap, listing put-away tasks with search and Restore.
get("tasks", "archive.page", "/archive", { limited: "collection", ...free });
// Archive old tasks (task-tidy.md): the preview reads only, at /tasks/archive; archiving is an approver's step-up in a
// browser session, and keeps its POST /work/put-away exactly.
get("tasks", "work.put-away", "/work/put-away", { ...RETIRED, callers: ["cookie"], ...approver("Only an approver can archive tasks.", "/tasks") });
get("tasks", "tasks.archive", "/tasks/archive", { limited: "collection", ...free, callers: ["cookie"], ...approver("Only an approver can archive tasks.", "/tasks") });
post("tasks", "work.put-away.apply", "/work/put-away", { scope: "step-up", limited: "collection", ...approver("Only an approver can archive tasks.", "/tasks") });
// Move to Roadmap (v220): a person's act from a browser session (never a bearer/agent token), with digest-bound bulk preview.
post("tasks", "work.move-to-roadmap.preview", "/work/move-to-roadmap/preview", { limited: "collection", callers: ["cookie"], jsonBody: true, ...approver("Only an approver can move tasks to the Roadmap.", "/") });
post("tasks", "work.move-to-roadmap", "/work/move-to-roadmap", { limited: "collection", callers: ["cookie"], jsonBody: true, ...approver("Only an approver can move tasks to the Roadmap.", "/") });
get("tasks", "next", "/next", RETIRED);
get("pages", "morning", "/morning", { limited: "collection", ...free }); // a redirect to / now
get("pages", "workbench", "/workbench", RETIRED);
get("tasks", "board", "/board", RETIRED);
// A result named here leads to its task page (TASK_VIEW_REDIRECTS, retired-routes.ts); a stale or unseen one is refused here; the bare list is retired to Tasks' Ready view.
get("tasks", "review", "/review", { limited: "collection", ...free });
// A push's task link (P1.4): /n/<the task's stored number>, resolved to its page under the viewer's own access.
get("tasks", "n.task", "^\\/n\\/[1-9][0-9]{0,14}$", { limited: "unscoped", ...free, project: "none", sample: "/n/1" });
get("settings", "spend", "/spend", { ...free, ...anyOperator("An instance operator sees spend.", "/") });
get("settings", "settings.spend", "/settings/spend", { ...free, ...anyOperator("An instance operator sets spending limits.", "/settings") });
get("pages", "ledger", "/ledger", { limited: "unscoped", ...free });
get("pages", "activity", "/activity", { limited: "collection", ...free }); // a redirect to / now (Home has the summary)
get("tasks", "done", "/done", RETIRED);
get("settings", "mode", "/mode");
get("people", "people.page", "/people", { limited: "unscoped", ...free });
get("pages", "system", "/system", free);
// Settings → Computers' "Connect a builder" now (settings plan F2): a permanent redirect keeping its task, admitted as
// the Computers area is.
get("pages", "start-builder", "/start-builder", { limited: "unscoped", ...free, retired: true });
get("tasks", "tasks", "/tasks", RETIRED);
get("tasks", "queue", "/queue", RETIRED);
get("pages", "peek", "/peek", free);
get("pages", "agents", "/agents", { limited: "unscoped", ...free });
// The Agents view's Live grid (docs/plans/agents-view.md §3): read-only, every request filtered to what the viewer may see.
// Browser sessions and admitted `terminal-remote` bearer tokens (the handler proves project scope and standing before & after).
get("pages", "agents.live", "/agents/live", { limited: "unscoped", callers: ["cookie", "bearer"], ...free });
get("pages", "agents.live.read", `^\\/agents\\/live\\/${ID}$`, { limited: "unscoped", callers: ["cookie"], ...free, sample: "/agents/live/1" });
// The engine API's LiveSession (solo-workbench plan A0): one session's window, admitted as the Live grid's reads (and terminal-remote API tokens).
// A run now; a Flexible thread on the same road, refused while interactive agent threads are off.
get("pages", "agents.live.run", `^\\/agents\\/live\\/run\\/${ID}$`, { limited: "unscoped", callers: ["cookie", "bearer"], ...free, sample: "/agents/live/run/1" });
// Live worktree diff while active, or sealed post-run diff once finished: same admission as `/agents/live/run/<id>`.
get("pages", "agents.live.run.diff", `^\\/agents\\/live\\/run\\/${ID}\\/diff$`, { limited: "unscoped", callers: ["cookie", "bearer"], ...free, sample: "/agents/live/run/1/diff" });
get("pages", "agents.live.thread", "^\\/agents\\/live\\/thread\\/[0-9a-f]{32}$", { limited: "unscoped", callers: ["cookie"], ...free, sample: `/agents/live/thread/${"a".repeat(32)}` });
// What a thread changed since it started (its committed work, read in a quarantine), its owner's only: a read.
get("pages", "agents.live.thread.diff", "^\\/agents\\/live\\/thread\\/[0-9a-f]{32}\\/diff$", { limited: "unscoped", callers: ["cookie"], ...free, sample: `/agents/live/thread/${"a".repeat(32)}/diff` });
// Flexible threads (F3), all refused while interactive agent threads are off: the person's own threads as the work list shows them,
// one answer to a thread agent's request (the thread's owner, the card digest they were shown), and a new thread.
get("pages", "agents.live.threads", "/agents/live/threads", { limited: "unscoped", callers: ["cookie"], ...free });
post("pages", "agents.live.thread.answer", "^\\/agents\\/live\\/thread\\/[0-9a-f]{32}\\/answer$", { limited: "unscoped", callers: ["cookie"], project: "none", sample: `/agents/live/thread/${"a".repeat(32)}/answer` });
post("pages", "agents.live.thread.start", "/agents/live/thread", { limited: "unscoped", callers: ["cookie"], project: "none", ...approver("An approver starts threads.") });
post("pages", "agents.live.thread.turn", "^\\/agents\\/live\\/thread\\/[0-9a-f]{32}\\/turn$", { limited: "unscoped", callers: ["cookie"], project: "none", ...approver("An approver replies to their own threads."), sample: `/agents/live/thread/${"a".repeat(32)}/turn` });
post("pages", "agents.live.thread.stop", "^\\/agents\\/live\\/thread\\/[0-9a-f]{32}\\/stop$", { limited: "unscoped", callers: ["cookie"], project: "none", sample: `/agents/live/thread/${"a".repeat(32)}/stop` });
post("pages", "agents.live.thread.end", "^\\/agents\\/live\\/thread\\/[0-9a-f]{32}\\/end$", { limited: "unscoped", callers: ["cookie"], project: "none", sample: `/agents/live/thread/${"a".repeat(32)}/end` });
post("pages", "agents.live.thread.ship", "^\\/agents\\/live\\/thread\\/[0-9a-f]{32}\\/ship$", { limited: "unscoped", callers: ["cookie"], project: "none", ...approver("An approver ships their own thread's work."), sample: `/agents/live/thread/${"a".repeat(32)}/ship` });
post("pages", "agents.live.thread.ship-cancel", "^\\/agents\\/live\\/thread\\/[0-9a-f]{32}\\/ship\\/cancel$", { limited: "unscoped", callers: ["cookie"], project: "none", sample: `/agents/live/thread/${"a".repeat(32)}/ship/cancel` });
post("pages", "agents.live.thread.ship-send-back", "^\\/agents\\/live\\/thread\\/[0-9a-f]{32}\\/ship\\/send-back$", { limited: "unscoped", callers: ["cookie"], project: "none", ...approver("An approver sends back their own thread's Ship."), sample: `/agents/live/thread/${"a".repeat(32)}/ship/send-back` });
post("pages", "agents.live.thread.save", "^\\/agents\\/live\\/thread\\/[0-9a-f]{32}\\/save$", { limited: "unscoped", callers: ["cookie"], project: "none", ...approver("An approver saves their own thread's work as a branch."), sample: `/agents/live/thread/${"a".repeat(32)}/save` });
// Terminals' address in the Agents area: a 302 to /term, admitted exactly as /term is (an operator's browser session).
get("pages", "agents.terminals", "/agents/terminals", TERM);
// Fleet is Settings → Computers now (settings plan F2) and System is part of Agents: GET aliases to
// /settings/computers?section=builders and /agents#models.
get("pages", "fleet", "/fleet", free);
get("tasks", "tasks.new", "/tasks/new", { limited: "collection", ...free });
// The first run's own page (Wave E): five guided steps, reads only; it leads Home once the first run is over.
get("tasks", "welcome", "/welcome", { limited: "collection", ...free });
// Try a sample project (first-run.ts, sample-project.ts): made in the project folder, then added the way Projects adds a folder.
post("tasks", "welcome.sample", "/welcome/sample", { callers: ["cookie"], project: "none", ...approver("An approver adds projects.", "/welcome") });
get("tasks", "task.page", `^\\/t\\/${TASK}$`, { project: "task", limited: "resource", ...free, sample: "/t/one" });
get("tasks", "task.evidence", `^\\/t\\/${TASK}\\/evidence$`, { project: "task", limited: "resource", ...free, sample: "/t/one/evidence" });
// The engine API: a task's step cards and its result's diff file by file, admitted as the task page is.
get("tasks", "task.steps", `^\\/t\\/${TASK}\\/steps$`, { project: "task", limited: "resource", ...free, sample: "/t/one/steps" });
get("tasks", "task.conversation", `^\\/t\\/${TASK}\\/conversation$`, { project: "task", limited: "resource", ...free, sample: "/t/one/conversation" });
get("tasks", "task.diff", `^\\/t\\/${TASK}\\/diff$`, { project: "task", limited: "resource", ...free, sample: "/t/one/diff" });
get("tasks", "task.result", `^\\/t\\/${TASK}\\/result$`, { project: "task", limited: "resource", ...free, sample: "/t/one/result" });
// The approval waiting on a task, as its page's approval form carries it (a nonce minted as the page mints one): a
// browser or terminal session only; the yes is the page's own POST /t/<task>/approve.
get("tasks", "task.approval", `^\\/t\\/${TASK}\\/approval$`, { project: "task", limited: "resource", callers: ["cookie"], ...free, sample: "/t/one/approval" });
// One-tap release approval (trusted-release-reports.md A6/A7): the sheet, and the push's opaque locator, which only
// redirects to it once the plane's own state says the task ref is a release in the person's projects.
get("tasks", "task.release", `^\\/t\\/${TASK}\\/release$`, { project: "task", limited: "resource", ...free, sample: "/t/one/release" });
// Land's address read again (a reload or Back after the POST): only back to the task page's landing card, which reads
// the saved outcome; never Land or git.
get("tasks", "task.land-again", `^\\/t\\/${TASK}\\/land$`, { project: "task", limited: "resource", ...free, sample: "/t/one/land" });
get("tasks", "release.locate", `^\\/approve\\/${ID}$`, { project: "task-ref", limited: "resource", ...free, sample: "/approve/1" });
get("pages", "ledger.export", "/ledger/export", { limited: "unscoped", ...free });
get("tasks", "runs", "/runs", { limited: "collection", ...free }); // a redirect to /agents now
get("pages", "menu", "/menu", { limited: "collection", ...free });
get("tasks", "run.page", `^\\/r\\/${ID}$`, { project: "run", limited: "resource", ...free, sample: "/r/1" });
get("tasks", "run.evidence", `^\\/r\\/${ID}\\/evidence\\/${ID}$`, { project: "run", limited: "resource", ...free, sample: "/r/1/evidence/2" });
get("pages", "caps", "/caps");
get("flows", "flows.new", "/flows/new", { limited: "resource", ...free });
get("flows", "flows.gallery", "^\\/flows\\/new\\/[a-z-]{1,40}$", { limited: "resource", ...free, sample: "/flows/new/triage" });
get("flows", "flows.page", "/flows", { limited: "resource", ...free });
get("flows", "kits", "/kits");
get("flows", "kit.page", "^\\/kits\\/[a-z-]{1,40}$", { sample: "/kits/support" });
get("flows", "subagents", "/settings/lead/subagents", free);
// D5: subagents were teammates; old links to them land on the same pages under Settings → Lead.
get("flows", "subagents.legacy", "^\\/teammates(\\/[1-9][0-9]{0,9}(\\/soul\\.md)?)?$", { ...free, sample: "/teammates/1" });
get("flows", "subagent.page", `^\\/settings\\/lead\\/subagents\\/[1-9][0-9]{0,9}$`, { ...free, sample: "/settings/lead/subagents/1" });
get("flows", "subagent.soul-file", `^\\/settings\\/lead\\/subagents\\/[1-9][0-9]{0,9}\\/soul\\.md$`, { ...free, sample: "/settings/lead/subagents/1/soul.md" });
get("flows", "flow.insights", `^\\/flows\\/${FLOW}\\/insights$`, { project: "flow", limited: "resource", ...free, sample: "/flows/1/insights" });
get("flows", "flow.run", `^\\/flows\\/${FLOW}\\/runs\\/${FLOW}\\/${FLOW}$`, { project: "flow", limited: "resource", ...free, sample: "/flows/1/runs/2/3" });
get("flows", "flow.export", `^\\/flows\\/${FLOW}\\/export$`, { project: "flow", limited: "resource", ...free, sample: "/flows/1/export" });
get("flows", "flow.page", `^\\/flows\\/${FLOW}$`, { project: "flow", limited: "resource", ...free, sample: "/flows/1" });
get("flows", "recipes", "/recipes", { limited: "collection", ...free });
for (const one of ["run", "start", "new", "edit", "from-task", "preview", "export"]) get("flows", `recipes.${one}`, `/recipes/${one}`, { limited: "collection" });
// Any other recipe screen answers the recipe area's own refusal.
get("flows", "recipes.other", "^\\/recipes\\/.*$", { sample: "/recipes/unknown" });
// v115: routines became scheduled flows; old links to them land on the flows page.
get("tasks", "routines", "/routines", { limited: "collection" });
// One live stream per page: every room it shows (server/live.ts). Each room admits its own callers; a token reads only the team room.
edge("live", "live", "GET", "/live", { callers: ["cookie", "bearer"], scope: "read", project: "adapter", proof: "adapter" });
// A page's probe of its own stream (fluid pages 1b): a pong on the connection this browser session opened, then 204. Bound
// to that connection and that session; never extends the session (the live domain is noTouch in serve.ts).
edge("live", "live.ping", "GET", "/live/ping", { callers: ["cookie"], scope: "read", project: "adapter", proof: "adapter" });
get("chat", "chat.mate-status", "/chat/mate/status", { ...free, role: "approver", roleBrowser: true, roleRefusal: SESSION_JSON });
get("chat", "chat.demo-live", "/chat/demo/live", free);
get("chat", "chat.page", "/chat", { project: "conversation", limited: "conversation", ...free });
get("chat", "chat.legacy-cost", `^\\/chat\\/ack\\/${ID}$`, { project: "conversation", limited: "conversation", ...free, retired: true, sample: "/chat/ack/1" });
get("tasks", "routine.page", `^\\/routines\\/${ID}$`, { limited: "resource", sample: "/routines/1" });
get("settings", "control", "/control", anyApprover("Project setup requires an approver."));
get("settings", "control.connection", "/control/connection", anyApprover("Project setup requires an approver."));
get("chat", "chat.action", `^\\/chat\\/action\\/${ID}$`, { project: "proposal", limited: "proposal", ...free, sample: "/chat/action/1", ...approver("Sign in to review this action.", "/projects") });
const SETTINGS_PAGE_ROLES: Record<string, RoleOptions> = {
  integrations: approver("An installation approver sees integrations.", "/settings"),
  monitoring: operator("An instance operator sets up monitoring.", "/settings"),
  updates: operator("An instance operator updates Toolroll.", "/settings"),
  retention: operator("An instance operator sets retention.", "/settings"),
  storage: operator("An instance operator looks after storage.", "/settings"),
  backups: operator("An instance operator looks after backups.", "/settings"),
  data: operator("An instance operator exports data.", "/settings"),
  "sign-in": operator("An instance operator sets up sign-in.", "/settings"),
  lead: approver("An approver sets up the lead.", "/settings"),
  teams: approver("An installation approver can connect Teams.", "/settings"),
  discord: approver("An installation approver can connect Discord.", "/settings"),
  slack: approver("An installation approver can connect Slack.", "/settings"),
  "slack/manifest": approver("An installation approver can connect Slack.", "/settings"),
};
// Settings → Models' role menus in full, fetched by the page when they are opened: the page's own reader, a browser session.
get("settings", "settings.models-menus", "/settings/models/menus", { callers: ["cookie"], ...free });
for (const one of ["models", "tools", "project", "approval", "policy", "sessions", "integrations", "monitoring", "updates", "retention", "storage", "pull-requests", "checks", "backups", "data", "sign-in", "lead", "teams", "discord", "slack", "slack/manifest"]) {
  get(one === "sessions" ? "people" : "settings", `settings.${one}`, `/settings/${one}`, { ...free, ...SETTINGS_PAGE_ROLES[one] });
}
get("settings", "settings.skills", "/settings/skills", { limited: "unscoped", ...free });
get("settings", "settings.flows", "/settings/flows", { limited: "collection", ...free });
get("settings", "settings.knowledge", "/settings/knowledge", { limited: "unscoped", ...free });
get("settings", "settings.learning", "/settings/learning", { limited: "unscoped", ...free });
get("settings", "settings.telegram", "/settings/telegram", { limited: "self", ...free, ...approver("An approver can pair their own phone.", "/settings") });
// A person's own sign-in passkeys, whoever they are: a viewer and a project-limited account too, in a browser only.
get("people", "settings.passkeys", "/settings/passkeys", { ...free, limited: "self", callers: ["cookie"] });
get("settings", "settings.phone", "/settings/phone", { limited: "self", ...free, ...approver("An approver can pair their own phone.", "/settings") });
// The pairing in progress, as JSON for the page's own poller: the same person, session and policy as the page.
get("settings", "settings.phone-pairing", "^\\/settings\\/phone\\/pairings\\/[A-Za-z0-9_-]{1,128}$", { limited: "self", ...free, sample: "/settings/phone/pairings/pair_0123456789abcdef", ...approver("An approver can pair their own phone.", "/settings") });
get("settings", "settings.whats-new", "/whats-new", { callers: ["cookie"], project: "none", limited: "unscoped", ...free });
get("settings", "settings.page", "/settings", { limited: "unscoped", ...free });
// The Settings groups (docs/plans/settings-revamp.md §3): one read-only page each, drawn by the overview's handler.
// Anyone signed in may open one; the page shows only the sections this person can use, and every form's own route
// keeps its own role and proof.
for (const one of ["general", "agents", "computers", "alerts", "projects", "access", "system"]) get("settings", `settings.group-${one}`, `/settings/${one}`, { limited: "unscoped", ...free });
// Settings → Advanced is General's Advanced section now (settings plan F0): a permanent redirect, admitted as General is.
get("settings", "settings.group-advanced", "/settings/advanced", { limited: "unscoped", ...free, retired: true });
// Change documents (settings plan v2 §2.2): one per section whose act needs a proof or a page script, generated from the
// section table and carrying that section's own route policy. The handler admits the section again and shows the form
// only to a person who may make the change; the POST it sends to keeps its own row, role and proof.
for (const one of CHANGE_DOCUMENTS) {
  const { local: _local, ...policy } = one.section.policy;
  get("settings", `settings.change.${one.id}`, `/settings/change/${one.id}`, { ...policy });
}
get("pages", "health", "/health", { ...free, ...anyOperator("An instance operator reads server health.", "/") });
get("pages", "metrics", "/metrics", { ...free, ...anyOperator("An instance operator reads metrics.", "/") });
get("chat", "push.key", "/push/key");
get("tasks", "decision.page", `^\\/d\\/${ID}$`, { project: "decision", limited: "resource", ...free, sample: "/d/1" });
get("chat", "lead.status", "/lead/status", free);
get("chat", "chat.task-status", "/chat/task-status", free);
get("tasks", "decision.evidence", `^\\/d\\/${ID}\\/evidence\\/${ID}$`, { project: "decision", limited: "resource", ...free, sample: "/d/1/evidence/2" });

// ---- console actions -------------------------------------------------------------------------------------------
// The scripted demo: the handler answers a non-browser caller "no page here".
post("chat", "chat.demo.ask", "/chat/demo/ask");
for (const one of ["approve", "change", "revise", "complete"]) post("chat", `chat.demo.${one}`, `^\\/chat\\/demo\\/[0-9]{1,9}\\/${one}$`, { sample: `/chat/demo/1/${one}` });
post("settings", "provider.resume", "^\\/providers\\/[a-z]+\\/resume$", { sample: "/providers/codex/resume" });
post("settings", "settings.updates-dismiss", "/settings/updates/dismiss");
post("settings", "settings.updates-checks", "/settings/updates/checks");
// Cockpit B2: Forget ends this session's remembered password now.
// Forget is about the caller's own session only: anyone signed in with a browser may use it (a viewer, a project-limited person).
post("settings", "session.forget-password", "/session/forget-password", { ...free, limited: "self", viewer: true, callers: ["cookie"] });
// Native clients may save their own look with a bound act token. Swipe preferences stay browser-only.
post("settings", "settings.appearance-send", "/settings/appearance", { ...free, limited: "self", viewer: true, callers: ["cookie", "bearer"] });
// Settings → Advanced: "Show advanced features" is the caller's own view (it hides or shows entry points, never grants),
// so a viewer, a project-limited person and the local owner may each set their own. Browser sign-in only; the account
// comes from the session, and advanced.ts proves that session (or the local owner's act) again inside the write.
post("settings", "settings.advanced", "/settings/advanced", { ...free, limited: "self", viewer: true, callers: ["cookie"] });
const CODING_ACT = { scope: "step-up", project: "coding", limited: "self" } as const;
post("tasks", "code.start", "/code/start", CODING_ACT);
post("tasks", "term.start", "/term/start", { ...TERM, scope: "step-up" });
post("tasks", "term.cancel-switch", "/term/cancel-switch", TERM);
// An agent's own sign-in or install in a pane (the Agents screen): the same admission as a terminal, no project.
for (const one of ["sign-in", "install"]) post("tasks", `term.agent-${one}`, `/term/agent/${one}`, { ...TERM, scope: "step-up" });
for (const one of ["close", "remove"]) post("tasks", `term.${one}`, `^\\/term\\/${TERMINAL}\\/${one}$`, { ...TERM, sample: `/term/${"a".repeat(32)}/${one}` });
post("tasks", "direct-chat.start", "/engine/direct-chats", { ...DIRECT_CHAT, scope: "step-up" });
get("tasks", "direct-chat.steps", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/steps$`, { ...DIRECT_CHAT, sample: `/engine/direct-chats/${"a".repeat(32)}/steps` });
post("tasks", "direct-chat.step", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/steps\\/[1-9][0-9]{0,14}$`, { ...DIRECT_CHAT, jsonBody: true, sample: `/engine/direct-chats/${"a".repeat(32)}/steps/1` });
post("tasks", "direct-chat.turbo", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/turbo$`, { ...DIRECT_CHAT, jsonBody: true, scope: "step-up", sample: `/engine/direct-chats/${"a".repeat(32)}/turbo` });
post("tasks", "direct-chat.send", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/messages$`, { ...DIRECT_CHAT, scope: "step-up", sample: `/engine/direct-chats/${"a".repeat(32)}/messages` });
post("tasks", "direct-chat.secret-choices", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/secret-choices$`, { ...DIRECT_CHAT, scope: "step-up", sample: `/engine/direct-chats/${"a".repeat(32)}/secret-choices` });
post("tasks", "direct-chat.queue", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/queue$`, { ...DIRECT_CHAT, scope: "step-up", sample: `/engine/direct-chats/${"a".repeat(32)}/queue` });
post("tasks", "direct-chat.stop", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/stop$`, { ...DIRECT_CHAT, sample: `/engine/direct-chats/${"a".repeat(32)}/stop` });
post("tasks", "direct-chat.model", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/model$`, { ...DIRECT_CHAT, sample: `/engine/direct-chats/${"a".repeat(32)}/model` });
post("tasks", "direct-chat.delete", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/delete$`, { ...DIRECT_CHAT, sample: `/engine/direct-chats/${"a".repeat(32)}/delete` });
post("tasks", "direct-chat.attach", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/attachments$`, { ...DIRECT_CHAT, bodyCap: 16 * 1024 * 1024, sample: `/engine/direct-chats/${"a".repeat(32)}/attachments` });
post("tasks", "direct-chat.apply-main", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/apply-main-edits$`, { ...DIRECT_CHAT, sample: `/engine/direct-chats/${"a".repeat(32)}/apply-main-edits` });
post("tasks", "direct-chat.repair", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/repair$`, { ...DIRECT_CHAT, sample: `/engine/direct-chats/${"a".repeat(32)}/repair` });
// Reading a chat clone's git diff for Ship preview runs git in an agent-writable workspace, so it is a POST (never a GET).
post("tasks", "direct-chat.ship-preview", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/ship-preview$`, { ...DIRECT_CHAT, sample: `/engine/direct-chats/${"a".repeat(32)}/ship-preview` });
post("tasks", "direct-chat.ship", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/ship$`, { ...DIRECT_CHAT, scope: "step-up", sample: `/engine/direct-chats/${"a".repeat(32)}/ship` });
// Ship from the page: its terms read in the chat's clone (a POST, never a GET), then the yes, as the API's ship is.
post("tasks", "direct-chat.page-ship-review", `^\\/direct-chats\\/${TERMINAL}\\/ship-review$`, { ...DIRECT_CHAT, sample: `/direct-chats/${"a".repeat(32)}/ship-review` });
post("tasks", "direct-chat.page-ship", `^\\/direct-chats\\/${TERMINAL}\\/ship$`, { ...DIRECT_CHAT, scope: "step-up", sample: `/direct-chats/${"a".repeat(32)}/ship` });
post("tasks", "direct-chat.page-reply", `^\\/direct-chats\\/${TERMINAL}\\/reply$`, { ...DIRECT_CHAT, scope: "step-up", sample: `/direct-chats/${"a".repeat(32)}/reply` });
post("tasks", "direct-chat.ship-cancel", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/ship-cancel$`, { ...DIRECT_CHAT, sample: `/engine/direct-chats/${"a".repeat(32)}/ship-cancel` });
post("tasks", "api.direct-chats.handoff", `^\\/api\\/direct-chats\\/${TERMINAL}\\/handoff$`, { ...DIRECT_CHAT, jsonBody: true, sample: `/api/direct-chats/${"a".repeat(32)}/handoff` });
post("tasks", "engine.direct-chats.handoff", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/handoff$`, { ...DIRECT_CHAT, jsonBody: true, sample: `/engine/direct-chats/${"a".repeat(32)}/handoff` });
post("tasks", "api.direct-chats.rewind", `^\\/api\\/direct-chats\\/${TERMINAL}\\/rewind$`, { ...DIRECT_CHAT, jsonBody: true, sample: `/api/direct-chats/${"a".repeat(32)}/rewind` });
post("tasks", "api.direct-chats.fork", `^\\/api\\/direct-chats\\/${TERMINAL}\\/fork$`, { ...DIRECT_CHAT, jsonBody: true, sample: `/api/direct-chats/${"a".repeat(32)}/fork` });
post("tasks", "engine.direct-chats.rewind", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/rewind$`, { ...DIRECT_CHAT, jsonBody: true, sample: `/engine/direct-chats/${"a".repeat(32)}/rewind` });
post("tasks", "engine.direct-chats.fork", `^\\/engine\\/direct-chats\\/${TERMINAL}\\/fork$`, { ...DIRECT_CHAT, jsonBody: true, sample: `/engine/direct-chats/${"a".repeat(32)}/fork` });
for (const one of ["send", "stop", "resume", "recover", "continue", "ship", "answer"]) post("tasks", `code.${one}-send`, `^\\/code\\/${SESSION}\\/${one}$`, { ...CODING_ACT, sample: `/code/${"a".repeat(32)}/${one}` });
// Reading a coding checkout runs git in a folder an agent writes, so it is a POST with the form token, never a page
// visit (docs/plans/get-side-effects.md): the session's changes, and the review-for-shipping preview.
post("tasks", "code.changes-read", `^\\/code\\/${SESSION}\\/changes$`, { project: "coding", limited: "self", callers: ["cookie"], sample: `/code/${"a".repeat(32)}/changes` });
post("tasks", "code.ship-preview", `^\\/code\\/${SESSION}\\/ship\\/preview$`, { project: "coding", limited: "self", callers: ["cookie"], sample: `/code/${"a".repeat(32)}/ship/preview` });
// Any other coding action answers "not found" after the same access check.
post("tasks", "code.act-other", "^\\/code(\\/.*)?$", { ...CODING_ACT, sample: "/code/unknown" });
post("settings", "settings.skills-revise", "/settings/skills/revise", { project: "form", limited: "unscoped", ...approver("Sign in to revise a test.", "/settings/skills") });
post("settings", "settings.skills-import", "/settings/skills/import", { project: "form", limited: "unscoped", bodyCap: 2 * 1024 * 1024, ...approver("Sign in as an approver to manage skills.", "/settings/skills") });
post("settings", "settings.skills-change", "/settings/skills/change", { project: "form", limited: "unscoped", ...approver("Sign in as an approver to manage skills.", "/settings/skills") });
post("settings", "settings.skills-library", "/settings/skills/library", { project: "none", limited: "unscoped", bodyCap: 2 * 1024 * 1024, ...approver("Sign in as an approver to manage the skill library.", "/settings/skills") });
for (const one of ["setup", "sample", "github"]) post("flows", `kit.${one}`, `^\\/kits\\/[a-z-]{1,40}\\/${one}$`, { project: "form", sample: `/kits/support/${one}`, ...approver("Sign in as an approver to set kits up.", "/kits") });
const SUBAGENTS = anyApprover("Sign in as an approver to look after subagents.", "/settings/lead/subagents");
post("flows", "subagent.new", "/settings/lead/subagents/new", { project: "form", ...SUBAGENTS });
for (const one of ["soul", "state", "note", "settings", "summary", "tools", "memory", "routines", "week"]) post("flows", `subagent.${one}`, `^\\/settings\\/lead\\/subagents\\/[1-9][0-9]{0,9}\\/${one}$`, { sample: `/settings/lead/subagents/1/${one}`, ...SUBAGENTS });
post("flows", "subagent.answer", "^\\/settings\\/lead\\/subagents\\/questions\\/[1-9][0-9]{0,9}\\/answer$", { sample: "/settings/lead/subagents/questions/1/answer" });
post("flows", "flows.gallery-create", "^\\/flows\\/new\\/[a-z-]{1,40}$", { project: "form", limited: "resource", sample: "/flows/new/triage" });
// Flow editing answers JSON: a caller without approver standing hears it in the editor's own format.
const CREATE_FLOWS = approver("Sign in as an approver to create flows.", "/flows");
const EDIT_FLOWS: RoleOptions = { role: "approver", roleBrowser: true, roleRefusal: { status: 403, type: "application/json; charset=utf-8", body: JSON.stringify({ ok: false, said: "Sign in as an approver to change flows." }) } };
post("flows", "flows.create", "/flows/new", { project: "form", limited: "resource", ...CREATE_FLOWS });
post("flows", "flows.example", "/flows/example", { project: "form", ...CREATE_FLOWS });
post("flows", "flows.import", "/flows/import", { project: "form", limited: "resource", bodyCap: LARGE_FORM, ...CREATE_FLOWS });
for (const one of ["save", "cards", "archive", "scripts"]) post("flows", `flow.${one}`, `^\\/flows\\/${FLOW}\\/${one}$`, { project: "flow", limited: "resource", sample: `/flows/1/${one}`, ...EDIT_FLOWS });
for (const one of ["linear-key", "hooks-address", "secrets"]) post("flows", `flow.${one}`, `^\\/flows\\/${FLOW}\\/${one}$`, { scope: "step-up", project: "flow", sample: `/flows/1/${one}`, ...EDIT_FLOWS });
// "Runs on its own": signing raises authority (the owner's password, a step-up); revoking is one click for any approver.
post("flows", "flow.unattended", `^\\/flows\\/${FLOW}\\/unattended$`, { scope: "step-up", project: "flow", sample: "/flows/1/unattended", ...EDIT_FLOWS });
post("flows", "flow.unattended-off", `^\\/flows\\/${FLOW}\\/unattended-off$`, { project: "flow", sample: "/flows/1/unattended-off", ...EDIT_FLOWS });
// Browser use in a flow's script zones (flow-browser.ts): allowing it widens the sandbox, so a person's own step-up from
// their browser, carrying the approval digest they read; turning it off lowers authority, one click. Browser only: a
// lead's or remote run's token never reaches either (the CLI says the same).
post("flows", "flow.browser", `^\\/flows\\/${FLOW}\\/browser$`, { scope: "step-up", project: "flow", sample: "/flows/1/browser", ...EDIT_FLOWS });
post("flows", "flow.browser-off", `^\\/flows\\/${FLOW}\\/browser-off$`, { callers: ["cookie"], project: "flow", limited: "resource", sample: "/flows/1/browser-off", ...EDIT_FLOWS });
post("flows", "flow.triggers", `^\\/flows\\/${FLOW}\\/triggers$`, { project: "flow", limited: "resource", sample: "/flows/1/triggers", ...EDIT_FLOWS });
for (const one of ["move", "decide", "cancel", "comment", "assign", "watch"]) post("flows", `flow.card.${one}`, `^\\/flows\\/${FLOW}\\/cards\\/${FLOW}\\/${one}$`, { project: "flow", limited: "resource", sample: `/flows/1/cards/2/${one}`, ...EDIT_FLOWS });
post("flows", "flow.card.choose", `^\\/flows\\/${FLOW}\\/cards\\/${FLOW}\\/choose$`, { project: "flow", sample: "/flows/1/cards/2/choose", ...EDIT_FLOWS });
post("flows", "flow.trigger.pause", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/pause$`, { project: "flow", limited: "resource", sample: "/flows/1/triggers/2/pause" , ...EDIT_FLOWS });
post("flows", "flow.trigger.resume", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/resume$`, { project: "flow", limited: "resource", sample: "/flows/1/triggers/2/resume" , ...EDIT_FLOWS });
post("flows", "flow.trigger.remove", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/remove$`, { project: "flow", limited: "resource", sample: "/flows/1/triggers/2/remove" , ...EDIT_FLOWS });
post("flows", "flow.trigger.check", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/check$`, { project: "flow", limited: "resource", sample: "/flows/1/triggers/2/check" , ...EDIT_FLOWS });
post("flows", "flow.trigger.press", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/press$`, { project: "flow", limited: "resource", sample: "/flows/1/triggers/2/press" , ...EDIT_FLOWS });
post("flows", "flow.trigger.renew", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/renew$`, { project: "flow", limited: "resource", sample: "/flows/1/triggers/2/renew" , ...EDIT_FLOWS });
post("flows", "flow.trigger.secret", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/secret$`, { scope: "step-up", project: "flow", limited: "resource", sample: "/flows/1/triggers/2/secret" , ...EDIT_FLOWS });
// v126: a signed webhook's set-up (a new address, and a secret made here shown once) and who signs it: behind the password.
post("flows", "flow.trigger.setup", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/setup$`, { scope: "step-up", project: "flow", limited: "resource", sample: "/flows/1/triggers/2/setup" , ...EDIT_FLOWS });
// v126: clear a webhook's turned-away count once it has been seen.
post("flows", "flow.trigger.dropped", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/dropped$`, { project: "flow", limited: "resource", sample: "/flows/1/triggers/2/dropped" , ...EDIT_FLOWS });
// v126: which project a Sentry or Vercel webhook takes deliveries from: behind the password, as its secret is.
post("flows", "flow.trigger.scope", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/scope$`, { scope: "step-up", project: "flow", limited: "resource", sample: "/flows/1/triggers/2/scope" , ...EDIT_FLOWS });
post("flows", "flow.trigger.sender", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/sender$`, { scope: "step-up", project: "flow", limited: "resource", sample: "/flows/1/triggers/2/sender" , ...EDIT_FLOWS });
post("flows", "flow.trigger.share", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/share$`, { project: "flow", limited: "resource", sample: "/flows/1/triggers/2/share" , ...EDIT_FLOWS });
post("flows", "flow.trigger.unshare", `^\\/flows\\/${FLOW}\\/triggers\\/${FLOW}\\/unshare$`, { project: "flow", limited: "resource", sample: "/flows/1/triggers/2/unshare" , ...EDIT_FLOWS });
post("settings", "spend.budget", "/spend/budget", { scope: "step-up", ...operator("An instance operator sets budgets.", "/spend") });
// Two different OpenRouter keys saved (openrouter-key.ts): a person picks which one Toolroll keeps.
post("settings", "settings.openrouter-key-keep", "/settings/openrouter-key/keep", { scope: "step-up", ...operator("An instance operator chooses the OpenRouter key.", "/settings/lead") });
post("settings", "settings.project-concurrency", "/settings/project/concurrency");
post("settings", "settings.project-live-view", "/settings/project/live-view", { scope: "step-up", callers: ["cookie"] });
post("settings", "settings.project-network", "/settings/project/network", { scope: "step-up", callers: ["cookie"] });
post("settings", "settings.project-fallback", "/settings/project/fallback", { scope: "step-up", callers: ["cookie"] });
post("settings", "settings.project-writes", "/settings/project/writes", { scope: "step-up", callers: ["cookie"] });
post("settings", "settings.project-check-access", "/settings/project/check-access", { scope: "step-up", callers: ["cookie"] });
post("settings", "settings.project-sandbox", "/settings/project/sandbox", { scope: "step-up", callers: ["cookie"] });
post("settings", "settings.project-turbo", "/settings/project/turbo", { project: "form", callers: ["cookie"], ...approver("An approver for this project changes Turbo mode.", "/settings/project") });
post("settings", "settings.project-lead-plans", "/settings/project/lead-plans", { project: "form", callers: ["cookie"], ...approver("An approver for this project changes whether the lead approves build plans.", "/settings/project") });
// Flexible projects (flexible.ts, slice F1): an approver of the project, from a browser. Turning it on takes a typed
// password over exactly the terms shown (the handler proves it as a credential act); lowering and turning off are one
// click. While interactive agent threads are off (flexible-available.ts) the handler refuses every post.
post("settings", "settings.project-flexible", "/settings/project/flexible", { project: "form", callers: ["cookie"], ...approver("An approver for this project changes how its work starts.", "/settings/project") });
post("settings", "settings.project-delete", "/settings/project/delete", { scope: "step-up", ...operator("An instance operator deletes projects.", "/settings/project") });
// Lead sweeps (docs/plans/lead-fan-out.md): the table, and cancelling what isn't ready. The handler shows a sweep only in
// a project the reader can see, and acts only for an approver.
get("tasks", "sweep.page", "^\\/sweeps\\/[1-9][0-9]{0,9}$", { ...free, limited: "unscoped", sample: "/sweeps/1" });
post("tasks", "sweep.cancel-rest", "^\\/sweeps\\/[1-9][0-9]{0,9}\\/cancel-rest$", { limited: "unscoped", sample: "/sweeps/1/cancel-rest", ...approver("An approver cancels a sweep's work.", "/chat") });
// Passwordless (docs/plans/passwordless.md): an operator's installation setting. Turning it on takes a typed password
// (the handler proves it as a credential act); turning it off is one click, so the row itself is not a step-up.
get("settings", "settings.passwordless", "/settings/passwordless", { ...free, ...operator("An instance operator sets Passwordless.", "/settings") });
post("settings", "settings.passwordless-send", "/settings/passwordless", { callers: ["cookie"], ...operator("An instance operator sets Passwordless.", "/settings") });
// Easy-start C5: turning local mode off: an instance operator's step-up from a full session (a local owner is refused).
post("settings", "settings.local-mode-off", "/settings/local-mode/off", { callers: ["cookie"], scope: "step-up", ...operator("An instance operator turns off local mode.", "/settings/general?section=local-mode") });
// Solo or team (install-mode.ts): "It's just me", an instance operator's credential act from a full session (a local owner
// is refused); the handler proves the password and re-reads every fact in one transaction.
// Task sizing by a quick model call (task-sizing.ts): an instance operator's step-up from a browser (a solo session stands
// in; a team needs the password), or the laptop owner's own act.
post("settings", "settings.task-sizing", "/settings/task-sizing", { scope: "step-up", limited: "deny", ...operator("An instance operator chooses how tasks are sized.", "/settings/general?section=task-sizing") });
// Interactive agent threads (beta; flexible-available.ts): an instance operator's step-up from a browser sign-in only
// (a solo session stands in; a team needs the password; never a token), or the laptop owner's own act.
post("settings", "settings.flexible", "/settings/flexible", { callers: ["cookie"], scope: "step-up", limited: "deny", ...operator("An instance operator turns interactive agent threads on or off.", "/settings/general?section=flexible") });
// Your own Claude sign-in for threads (flexible-sign-in.ts), from a browser sign-in only (never a token): saving is a
// credential act for yourself only, checking it again a step-up; removing is that person's step-up, or an instance
// operator's for someone else (the handler checks which). A project-limited approver keeps their own.
post("settings", "settings.flexible-sign-in", "/settings/flexible-sign-in", { callers: ["cookie"], scope: "step-up", limited: "self", ...approver("An approver saves their own Claude sign-in for threads.", "/settings/general?section=flexible-sign-in") });
post("settings", "settings.flexible-sign-in-check", "/settings/flexible-sign-in-check", { callers: ["cookie"], scope: "step-up", limited: "self", ...approver("An approver checks their own Claude sign-in for threads.", "/settings/general?section=flexible-sign-in") });
post("settings", "settings.flexible-sign-in-clear", "/settings/flexible-sign-in-clear", { callers: ["cookie"], scope: "step-up", limited: "self" });
post("settings", "settings.just-me", "/settings/install-mode/solo", { callers: ["cookie"], scope: "step-up", ...operator("An instance operator says it's just them.", "/settings/general?section=install-mode") });
// Fast or Secure owner mode (plan-v2 §Slice B #1): switching to Secure is one tap; switching Secure → Fast proves a
// typed password or live passkey inside the write transaction.
post("settings", "settings.owner-mode", "/settings/owner-mode", { callers: ["cookie"], scope: "step-up", ...operator("An instance operator switches Fast or Secure mode.", "/settings/general?section=owner-mode") });
post("settings", "settings.fast-approvals", "/settings/fast-approvals", { callers: ["cookie"], scope: "step-up", ...operator("Only an owner changes Fast.", "/settings/approval") });
// Release approval (docs/plans/auto-approve-green.md): an approver of the project, from a browser. Approving releases
// automatically takes a typed password (the handler proves it as a credential act); asking again is one click.
post("settings", "settings.release-approval-send", "/settings/release-approval", { callers: ["cookie"], ...approver("An approver sets how releases are approved.", "/settings/approval") });
// Finish green results automatically (auto-finish.ts): an approver of the project, from a browser. On takes a typed
// password (the handler proves it as a credential act); off is one click.
post("settings", "settings.computer-stop", "/settings/computer-use/stop", { callers: ["cookie"], project: "none", bodyCap: 2048, ...approver("Sign in as an approver to stop computer use.") });
post("settings", "settings.computer-pair", "/settings/computer-use/pair", { callers: ["cookie"], project: "none", bodyCap: 2048, ...approver("Sign in as an approver to pair this Mac.") });
post("settings", "settings.computer-use", "/settings/computer-use/apps", { callers: ["cookie"], scope: "step-up", ...operator("Only an operator can change computer use.", "/settings/approval") });
post("settings", "settings.auto-finish-send", "/settings/auto-finish", { callers: ["cookie"], ...approver("An approver sets whether green results finish automatically.", "/settings/approval") });
post("pages", "ledger.checkpoint", "/ledger/checkpoint", operator("An instance operator makes ledger checkpoints.", "/ledger"));
post("settings", "settings.storage-deep-check", "/settings/storage/deep-check", {
  scope: "step-up", ...operator("An instance operator checks app folders.", "/settings"),
});
const SETTINGS_ACT_ROLES: Record<string, RoleOptions> = {
  policy: operator("An instance operator sets the policy.", "/settings/policy"),
  approval: operator("An instance operator sets approval rules.", "/settings/approval"),
  "request-limits": operator("An instance operator sets request limits.", "/settings/sessions"),
  "sign-in": operator("An instance operator sets up sign-in.", "/settings"),
  updates: operator("An instance operator updates Toolroll.", "/settings"),
  "updates/seen": operator("An instance operator updates Toolroll.", "/settings"),
  "updates/rollback": operator("An instance operator updates Toolroll.", "/settings"),
  "updates/cancel": operator("An instance operator updates Toolroll.", "/settings"),
  "updates/check": operator("An instance operator updates Toolroll.", "/settings"),
  retention: operator("An instance operator sets retention.", "/settings"),
  storage: operator("An instance operator looks after storage.", "/settings"),
  "storage/clean": operator("An instance operator looks after storage.", "/settings"),
  "storage/discard": operator("An instance operator looks after storage.", "/settings"),
  "storage/check": operator("An instance operator looks after storage.", "/settings"),
  "backups/now": operator("An instance operator looks after backups.", "/settings"),
  backups: operator("An instance operator looks after backups.", "/settings"),
  data: operator("An instance operator exports data.", "/settings"),
  "integrations/test": approver("An installation approver tests integrations.", "/settings"),
  monitoring: operator("An instance operator sets up monitoring.", "/settings"),
  "tools/connect": approver("Sign in as an approver to connect tools.", "/settings/tools"),
  "tools/change": approver("Sign in as an approver to manage tools.", "/settings/tools"),
};
for (const one of ["policy", "approval", "request-limits", "sessions", "sign-in", "updates", "updates/seen", "updates/rollback", "updates/cancel", "updates/check", "retention", "storage", "storage/clean", "storage/discard", "storage/check", "pull-requests", "pull-requests/check", "checks", "backups/now", "backups", "data", "integrations/test", "monitoring", "tools/connect", "tools/change"]) {
  post(one === "sessions" ? "people" : "settings", `settings.${one.replaceAll("/", "-")}-send`, `/settings/${one}`, { ...(["policy", "approval", "request-limits", "sessions", "sign-in", "updates", "updates/seen", "updates/rollback", "updates/cancel", "retention", "storage", "storage/clean", "storage/discard", "pull-requests", "checks", "backups", "data", "monitoring", "tools/connect", "tools/change"].includes(one) ? { scope: "step-up" as const } : {}), ...SETTINGS_ACT_ROLES[one] });
}
post("settings", "settings.flows-on", "/settings/flows/on", { limited: "collection", ...approver("An approver switches starter flows on.", "/settings/flows") });
post("settings", "settings.integrations-youiyoux", "/settings/integrations/youiyoux", { limited: "collection", ...approver("An approver turns youiyoux requests on or off.", "/settings/integrations") });
const MODELS = approver("Sign in as an approver to change models.", "/settings/models");
for (const one of ["check", "watch", "update"]) post("settings", `settings.models-${one}`, `/settings/models/${one}`, MODELS);
// Changing which model a role uses: an instance operator's browser step-up (the handler proves the password, or the
// Passwordless session; model-choices.ts re-proves the session and standing inside its one transaction).
for (const one of ["agent", "apply"]) post("settings", `settings.models-${one}`, `/settings/models/${one}`, { scope: "step-up", ...operator("An instance operator changes models.", "/settings/models") });
// Earned rules (results routing): accepting, keeping a paused rule and switching suggestions on are an instance
// operator's browser step-up; turning a rule off, Not now and switching suggestions off only take authority away (a
// signed-in operator, or the local owner in exactly that act: route-store.ts proveRuleDoor re-checks it in the write).
for (const one of ["accept", "keep", "suggest-on", "try"]) post("settings", `settings.models-${one}`, `/settings/models/${one}`, { scope: "step-up", ...operator("An instance operator changes which models run.", "/settings/models") });
for (const one of ["turn-off", "not-now", "suggest-off", "stop"]) post("settings", `settings.models-${one}`, `/settings/models/${one}`, operator("An instance operator changes which models run.", "/settings/models"));
// Any other models action answers the models area's own refusal.
post("settings", "settings.code-map", "/settings/project/code-map", { project: "form", ...approver("An approver turns the code map on or off.", "/settings/project") });
post("settings", "settings.models-act", "^\\/settings\\/models\\/.*$", { sample: "/settings/models/unknown", ...MODELS });
post("settings", "settings.knowledge-refresh", "/settings/knowledge/refresh", { project: "form", limited: "unscoped", ...approver("Sign in as an approver to refresh project context.", "/settings/knowledge") });
post("settings", "settings.knowledge-proposal", "/settings/knowledge/proposal", { project: "form", ...approver("Sign in as an approver to decide memory proposals.", "/settings/knowledge") });
post("settings", "settings.knowledge-note", "/settings/knowledge/note", { project: "form", ...approver("Sign in as an approver to decide lesson notes.", "/settings/knowledge") });
post("settings", "settings.knowledge-tidy", "/settings/knowledge/tidy", { project: "form", ...approver("Sign in as an approver to clean up project memory.", "/settings/knowledge") });
post("settings", "settings.knowledge-decision", "/settings/knowledge/decision", { project: "form", ...approver("Sign in as an approver to change project decisions.", "/settings/knowledge") });
post("settings", "settings.knowledge-change", "/settings/knowledge/change", { project: "form", limited: "unscoped", ...approver("Sign in as an approver to change project knowledge.", "/settings/knowledge") });
post("settings", "settings.learning-change", "/settings/learning/change", { project: "form", limited: "unscoped" });
// A page shows the last check; these ask again (docs/plans/get-side-effects.md).
post("settings", "control.models-refresh", "/control/models-refresh", anyApprover("Project setup requires an approver."));
post("settings", "settings.connection-check", "/settings/connection/check", anyApprover("An approver checks a sign-in.", "/settings"));
for (const one of ["setup-preview", "setup-approve", "instructions-preview", "instructions-approve"]) post("settings", `control.${one}`, `/control/${one}`, one.endsWith("approve") ? { scope: "step-up" as const } : {});
for (const [service, name] of [["slack", "Slack"], ["teams", "Teams"], ["discord", "Discord"]] as const) {
  for (const one of ["connect", "pair", "unpair", "disconnect", "alerts"]) post("settings", `settings.${service}-${one}`, `/settings/${service}/${one}`, { scope: "step-up", ...approver(`An installation approver can connect ${name}.`, "/settings") });
}
post("settings", "settings.telegram-retry", "/settings/telegram/retry", { limited: "self", scope: "step-up", ...approver("An approver can retry their own replies.", "/settings") });
for (const one of ["confirm", "save", "off"]) post("settings", `settings.chat-approval-${one}`, `/settings/chat-approval/${one}`, { limited: "self", callers: ["cookie"], ...(one === "save" ? { scope: "step-up" as const } : {}), ...approver("An approver turns on approving from their own chat.", "/settings") });
post("settings", "settings.telegram-pair", "/settings/telegram/pair", { limited: "self", scope: "step-up", ...approver("An approver can pair their own phone.", "/settings") });
post("settings", "settings.telegram-unpair", "/settings/telegram/unpair", { limited: "self", scope: "step-up", ...approver("An approver can pair their own phone.", "/settings") });
for (const one of ["options", "remove"]) post("people", `settings.passkeys-${one}`, `/settings/passkeys/${one}`, { ...free, limited: "self", viewer: true, scope: "step-up" });
// The password was typed for the challenge this answers (options), which is spent here.
post("people", "settings.passkeys-add", "/settings/passkeys/add", { ...free, limited: "self", viewer: true, callers: ["cookie"] });
post("people", "settings.passkeys-rename", "/settings/passkeys/rename", { ...free, limited: "self", viewer: true, callers: ["cookie"] });
post("settings", "settings.phone-access", "/settings/phone/access", { limited: "deny", scope: "step-up", ...operator("An instance operator turns phone access on or off.", "/settings/phone") });
post("settings", "settings.phone-pair", "/settings/phone/pair", { limited: "self", scope: "step-up", ...approver("An approver can pair their own phone.", "/settings") });
post("settings", "settings.phone-confirm", "/settings/phone/confirm", { limited: "self", ...approver("An approver can pair their own phone.", "/settings") });
post("settings", "settings.phone-cancel", "/settings/phone/cancel", { limited: "self", ...approver("An approver can pair their own phone.", "/settings") });
post("settings", "settings.phone-lock", "/settings/phone/lock", { limited: "self", ...approver("End an unlocked phone session.", "/settings") });
post("settings", "settings.phone-rename", "/settings/phone/rename", { limited: "self", ...approver("An approver can rename their own phone.", "/settings") });
post("settings", "settings.phone-terminal", "/settings/phone/terminals", { limited: "deny", scope: "step-up", ...operator("An instance operator sets terminal access for their phone on this Mac.", "/settings/phone") });
post("settings", "settings.phone-approvals", "/settings/phone/approvals", { limited: "self", scope: "step-up", ...approver("An approver can set how often their own phone asks for its passkey.", "/settings") });
post("settings", "settings.phone-remove", "/settings/phone/remove", { limited: "self", scope: "step-up", ...approver("An approver can remove their own phone.", "/settings") });
post("settings", "settings.phone-passkey-enable", "/settings/phone/passkey/enable", { limited: "self", scope: "step-up", ...approver("An approver can enable passkey approvals for their own iPhone.", "/settings") });
post("settings", "settings.phone-passkey-revoke", "/settings/phone/passkey/revoke", { limited: "self", scope: "step-up", ...approver("An approver can revoke their own passkey.", "/settings") });
// The passkey prompt is one workspace-wide setting (every approver's phone), so it is an instance operator's, as phone access is.
post("settings", "settings.phone-passkey-window", "/settings/phone/passkey/window", { limited: "deny", scope: "step-up", ...operator("An instance operator sets the passkey prompt.", "/settings/phone") });
for (const one of ["messaging", "permission-default", "quality-default", "notifications", "notifications/mute", "telegram-digest", "provider-key-clear", "email-test", "email-read-test", "google/disconnect"]) {
  post("settings", `settings.${one.replaceAll("/", "-")}-send`, `/settings/${one}`);
}
// Saving a credential (an AI provider key, the Telegram bot token, the mail account, a Google account): a credential act
// from a browser (the handler proves a password typed now, or a one-use provider re-check; never a session or a token).
for (const one of ["provider-key", "telegram-token", "email", "google"]) {
  post("settings", `settings.${one}-send`, `/settings/${one}`, { callers: ["cookie"], scope: "step-up" });
}
post("settings", "settings.1password-send", "/settings/1password", { callers: ["cookie"], scope: "step-up", ...operator("An instance operator sets up 1Password.", "/settings/integrations") });
post("pages", "projects.github-list", "/projects/github", { callers: ["cookie"], ...anyApprover("your login can watch — adding projects is an approver's act") });
post("pages", "projects.select", "/projects/select", { project: "form-path", limited: "unscoped", viewer: true });
post("pages", "projects.map-refresh", "^\\/projects\\/[^/]+\\/map\\/refresh$", { project: "form", sample: "/projects/payments-api/map/refresh", ...approver("An approver asks for a check of main.", "/projects") });
post("pages", "projects.remove", "/projects/remove", { project: "form", ...operator("An instance operator removes projects.", "/settings/project") });
post("pages", "projects.retry-access", "/projects/retry-access", { project: "form", callers: ["cookie"], ...operator("An instance operator manages unreadable projects.", "/projects") });
post("pages", "harness-problems.dismiss", "^\\/harness-problems\\/([1-9][0-9]*)\\/dismiss$", { sample: "/harness-problems/1/dismiss", project: "none", callers: ["cookie"], ...approver("An approver can dismiss a harness problem.", "/") });
// The opener resolves and authorizes the path itself (off the console's thread: the ceiling, the account's projects, or
// for a repository outside every projects folder the password typed now), so admission names no project: a folder the
// picker already resolved must still reach that ceremony instead of being turned away as outside the ceiling.
post("pages", "projects.open", "/projects/open", { project: "none" });
post("tasks", "tasks.add", "/tasks/add", { project: "form", limited: "collection", bodyCap: LARGE_FORM });
// Build (fast-start.ts): a person's own browser session only. No token, chat, agent or webhook reaches it.
post("tasks", "tasks.fast", "/tasks/fast", { callers: ["cookie"], project: "none", limited: "collection", ...approver("An approver starts builds.", "/tasks/new") });
post("tasks", "queue.move", "/queue/move");
post("tasks", "queue.note", "/queue/note");
post("pages", "fleet.register", "/fleet/runner/register", { scope: "step-up" });
post("settings", "mode.confirm", "/mode/confirm", { scope: "step-up" });
post("settings", "mode.sign", "/mode/sign", { scope: "step-up" });
post("settings", "mode.revoke", "/mode/revoke");
post("people", "people.projects", "/people/projects", { scope: "step-up", ...operator("An instance operator manages project access.", "/people") });
post("people", "people.invite", "/people/invite", { scope: "step-up" });
post("people", "people.invite-revoke", "/people/invite-revoke", { scope: "step-up" });
post("people", "people.revoke", "/people/revoke", { scope: "step-up" });
post("pages", "fleet.retire", "/fleet/runner/retire", { scope: "step-up" });
// Answering a parked decision needs act access and irreversible-choice confirmation, not password step-up.
post("tasks", "decision.answer", `^\\/d\\/${ID}\\/answer$`, { project: "decision", limited: "resource", scope: "act", sample: "/d/1/answer" });
// A held automatic release goes on: a person, with their password typed now (release-auto.ts allowAutoPublish).
post("tasks", "task.release.go-on", `^\\/t\\/${TASK}\\/release\\/go-on$`, { project: "task", limited: "resource", scope: "step-up", sample: "/t/one/release/go-on", ...approver("An approver lets a release go on.", "/tasks") });
// Console release approval passkey challenge & iPhone push handoff (Codex slice B finding 8).
post("tasks", "task.release.passkey-challenge", `^\\/t\\/${TASK}\\/release\\/passkey\\/challenge$`, { project: "task", limited: "resource", callers: ["cookie"], sample: "/t/one/release/passkey/challenge", ...approver("An approver starts a release passkey check.", "/tasks") });
post("tasks", "task.release.push-phone", `^\\/t\\/${TASK}\\/release\\/push-phone$`, { project: "task", limited: "resource", callers: ["cookie"], sample: "/t/one/release/push-phone", ...approver("An approver sends a release approval to their iPhone.", "/tasks") });
// Plan-v2 §Slice B #4: Start release from console (no terminal needed; release approval still takes a live passkey).
post("tasks", "release.start", "/release/start", { limited: "collection", callers: ["cookie"], ...approver("Only an approver can start a release.", "/work") });
post("tasks", "task.act.keep-grown", `^\\/t\\/${TASK}\\/keep-grown$`, { project: "task", limited: "resource", sample: "/t/one/keep-grown", callers: ["cookie"], ...approver("An approver keeps a change.", "/tasks") });
// Findings, a failed check's repair, before-and-after evidence: a person's acts from a browser, none of them an approval.
post("tasks", "task.act.follow-through", `^\\/t\\/${TASK}\\/follow-through$`, { project: "task", limited: "resource", sample: "/t/one/follow-through", callers: ["cookie"], ...approver("An approver acts on a finding.", "/tasks") });
post("tasks", "task.act.hold", `^\\/t\\/${TASK}\\/hold$`, { project: "task", limited: "resource", sample: "/t/one/hold" });
post("tasks", "task.act.place", `^\\/t\\/${TASK}\\/place$`, { project: "task", sample: "/t/one/place", callers: ["cookie"], ...operator("Only an operator can assign an unplaced task.") });
post("tasks", "task.act.unhold", `^\\/t\\/${TASK}\\/unhold$`, { project: "task", limited: "resource", sample: "/t/one/unhold" });
post("tasks", "task.act.requeue", `^\\/t\\/${TASK}\\/requeue$`, { project: "task", limited: "resource", sample: "/t/one/requeue" });
post("tasks", "task.act.cancel", `^\\/t\\/${TASK}\\/cancel$`, { project: "task", limited: "resource", sample: "/t/one/cancel" });
post("tasks", "task.act.scope", `^\\/t\\/${TASK}\\/scope$`, { project: "task", limited: "resource", sample: "/t/one/scope", bodyCap: LARGE_FORM });
post("tasks", "task.act.approve", `^\\/t\\/${TASK}\\/approve$`, { scope: "step-up", project: "task", limited: "resource", sample: "/t/one/approve", freshness: "allowlist" });
post("tasks", "task.act.plan", `^\\/t\\/${TASK}\\/plan$`, { project: "task", limited: "resource", sample: "/t/one/plan" });
post("tasks", "task.act.plan-edit", `^\\/t\\/${TASK}\\/plan-edit$`, { project: "task", limited: "resource", sample: "/t/one/plan-edit" });
post("tasks", "task.act.next", `^\\/t\\/${TASK}\\/next$`, { project: "task", limited: "resource", sample: "/t/one/next" });
post("tasks", "task.act.reopen", `^\\/t\\/${TASK}\\/reopen$`, { scope: "step-up", project: "task", limited: "resource", sample: "/t/one/reopen" });
post("tasks", "task.act.steer", `^\\/t\\/${TASK}\\/steer$`, { project: "task", limited: "resource", sample: "/t/one/steer" });
post("tasks", "task.act.reply", `^\\/t\\/${TASK}\\/reply$`, { project: "task", limited: "resource", sample: "/t/one/reply" });
post("tasks", "task.act.accept-proof", `^\\/t\\/${TASK}\\/accept-proof$`, { project: "task", limited: "resource", sample: "/t/one/accept-proof" });
post("tasks", "task.act.accept-revision", `^\\/t\\/${TASK}\\/accept-revision$`, { scope: "step-up", project: "task", limited: "resource", sample: "/t/one/accept-revision" });
post("tasks", "task.act.reject-revision", `^\\/t\\/${TASK}\\/reject-revision$`, { scope: "step-up", project: "task", limited: "resource", sample: "/t/one/reject-revision" });
post("tasks", "task.act.route", `^\\/t\\/${TASK}\\/route$`, { project: "task", limited: "resource", sample: "/t/one/route" });
post("tasks", "task.act.retry-review", `^\\/t\\/${TASK}\\/retry-review$`, { project: "task", limited: "resource", sample: "/t/one/retry-review" });
post("tasks", "task.act.complete", `^\\/t\\/${TASK}\\/complete$`, { project: "task", limited: "resource", sample: "/t/one/complete", ...approver("Only an approver can mark a result complete.") });
post("tasks", "task.act.merge", `^\\/t\\/${TASK}\\/merge$`, { project: "task", limited: "resource", sample: "/t/one/merge", ...approver("Only an approver can merge.") });
// Land on main (everyday-8 #1, local-landing.ts): a person's act from a browser, the same authority as Accept.
post("tasks", "task.act.land", `^\\/t\\/${TASK}\\/land$`, { project: "task", limited: "resource", sample: "/t/one/land", ...approver("Only an approver can land work.") });
// Check again: Toolroll looks at this computer's processes for a finished build once more (stop-proof.ts). Nobody
// vouches that a build stopped, so no password: it only asks for the look the worker makes on its own anyway.
post("tasks", "task.act.recheck-stopped", `^\\/t\\/${TASK}\\/recheck-stopped$`, { project: "task", limited: "resource", sample: "/t/one/recheck-stopped", ...approver("Only an approver can have Toolroll check a build again.") });
post("tasks", "task.act.stop-carrying", `^\\/t\\/${TASK}\\/stop-carrying$`, { project: "task", limited: "resource", sample: "/t/one/stop-carrying", ...approver("Only an approver can stop carrying a release.") });
post("tasks", "task.act.stop", `^\\/t\\/${TASK}\\/stop$`, { project: "task", limited: "resource", sample: "/t/one/stop" });
// Putting one task away, bringing it back, and moving it to the Roadmap: a person's act, so only a browser session.
post("tasks", "task.act.archive", `^\\/t\\/${TASK}\\/archive$`, { project: "task", limited: "resource", sample: "/t/one/archive", callers: ["cookie"], ...approver("Only an approver can put a task away.") });
post("tasks", "task.act.restore", `^\\/t\\/${TASK}\\/restore$`, { project: "task", limited: "resource", sample: "/t/one/restore", callers: ["cookie"], ...approver("Only an approver can restore a task.") });
post("tasks", "task.act.move-to-roadmap", `^\\/t\\/${TASK}\\/move-to-roadmap$`, { project: "task", limited: "resource", sample: "/t/one/move-to-roadmap", callers: ["cookie"], jsonBody: true, ...approver("Only an approver can move a task to the Roadmap.") });
post("tasks", "task.act.pause", `^\\/t\\/${TASK}\\/pause$`, { project: "task", limited: "resource", sample: "/t/one/pause" });
post("tasks", "task.act.resume-arm", `^\\/t\\/${TASK}\\/resume-arm$`, { project: "task", limited: "resource", sample: "/t/one/resume-arm" });
post("tasks", "task.act.resume", `^\\/t\\/${TASK}\\/resume$`, { scope: "step-up", project: "task", limited: "resource", sample: "/t/one/resume" });
for (const one of ["block", "unblock", "repair-dependency", "follow-up"]) post("tasks", `task.act.${one}`, `^\\/t\\/${TASK}\\/${one}$`, { project: "task", sample: `/t/one/${one}` });
// Onboarding names a GitHub repository, not a local project. Its root-index/nonce ceremony proves the future destination.
post("pages", "projects.onboard-preview", "/projects/onboard-preview", { project: "none" });
post("pages", "projects.onboard-confirm", "/projects/onboard-confirm", { scope: "step-up", project: "none" });
post("chat", "push.subscribe", "/push/subscribe", { scope: "step-up" });
post("chat", "push.remove", "/push/remove");
// Ask this computer's agent CLIs again (docs/plans/get-side-effects.md): Chat's first run and Settings → Lead's Check
// now. GET /lead/status only reads the last answer.
post("chat", "lead.check", "/lead/check", { callers: ["cookie"] });
post("chat", "onboarding.phone-dismiss", "/onboarding/phone/dismiss", approver("An approver puts this away.", "/chat"));
const LEAD_WORDS: Record<string, string> = { identity: "An approver names their lead.", about: "An approver edits what their lead knows about them.", "promise/cancel": "An approver manages the lead's promises.", on: "An approver turns the lead on." };
for (const one of ["identity", "about", "promise/cancel", "on"]) post("settings", `settings.lead-${one.replaceAll("/", "-")}`, `/settings/lead/${one}`, approver(LEAD_WORDS[one]!, "/settings/lead"));
// Quick answers is installation-wide: which model answers everyone's plain questions (responsive-chat.md §8).
post("settings", "settings.lead-quick", "/settings/lead/quick", { callers: ["cookie"], ...operator("An instance operator chooses how the lead answers.", "/settings/lead") });
post("chat", "chat.config", "/chat/config", { scope: "step-up" });
for (const one of ["mint", "follow", "end", "stop", "new"]) post("chat", `chat.mate-${one}`, `/chat/mate/${one}`, { callers: ["cookie"], ...(one === "mint" ? { scope: "step-up" as const } : {}) });
post("chat", "chat.mate-take-back", "/chat/mate/take-back", { callers: ["cookie"], jsonBody: true });
// Remove a message still waiting in the person's lead queue (docs/plans/lead-message-queue.md): their own, while it waits.
post("chat", "chat.queued-remove", "^\\/chat\\/queued\\/[1-9][0-9]{0,14}\\/remove$", { callers: ["cookie"], sample: "/chat/queued/1/remove" });
// Confirming a proposal may approve a scope (scope_approve): that one act takes the same standard-approval freshness as
// /t/:id/approve (chat-actions.ts scopes it); every other operation it confirms still needs a password typed now.
for (const one of ["confirm", "dismiss"]) post("chat", `chat.proposal.${one}`, `^\\/chat\\/proposal\\/${ID}\\/${one}$`, { project: "proposal", limited: "proposal", sample: `/chat/proposal/1/${one}`, ...(one === "confirm" ? { freshness: "allowlist" as const } : {}) });
for (const one of ["confirm", "dismiss"]) post("chat", `coordinator.proposal.${one}`, `^\\/proposals\\/${ID}\\/${one}$`, { sample: `/proposals/1/${one}` });
post("chat", "chat.send", "/chat", { scope: "step-up", project: "conversation", freshness: "allowlist", bodyCap: 16 * 1024 * 1024 });
post("chat", "chat.attachments", "/chat/attachments", { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", bodyCap: 16 * 1024 * 1024, jsonBody: true, ...anyApprover("Sign in as an approver to attach files in Lead chat.", "/chat") });
post("chat", "engine.chat.crew", "/engine/chat/crew", { callers: ["cookie"], ...free, project: "none", limited: "unscoped", jsonBody: true, ...anyApprover("Sign in to view crew chat.", "/chat") });
post("chat", "engine.chat.send", "/engine/chat/send", { callers: ["cookie", "bearer"], project: "conversation", bodyCap: 16 * 1024 * 1024, jsonBody: true, ...anyApprover("Sign in as an approver to message the Lead.", "/chat") });
post("chat", "engine.chat.take-back", "/engine/chat/take-back", { callers: ["cookie", "bearer"], project: "conversation", jsonBody: true, ...anyApprover("Sign in as an approver to message the Lead.", "/chat") });
// The lead's question answered or dismissed from the tray: the asked person's own message through the send door,
// admitted exactly as /engine/chat/send is (its conversation binding; a project-limited person is refused).
for (const one of ["answer", "dismiss"]) post("chat", `engine.chat.ask-${one}`, `^\\/engine\\/chat\\/ask\\/${ID}\\/${one}$`, { callers: ["cookie", "bearer"], project: "conversation", jsonBody: true, sample: `/engine/chat/ask/1/${one}`, ...anyApprover("Sign in as an approver to answer the Lead.", "/chat") });
// Where this person has read to in a thread: their own mark, a watch-only account's included.
post("chat", "engine.chat.thread-read", "^\\/engine\\/chat\\/thread\\/[A-Za-z0-9%._:-]{1,4200}\\/read$", { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, viewer: true, sample: "/engine/chat/thread/lead%3A1/read" });
// "Save & next": a question's answer kept for later, never an approval's; no flush route exists.
post("chat", "engine.chat.tray-draft", "/engine/chat/tray/draft", { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, ...anyApprover("Sign in as an approver to save an answer.", "/chat") });
post("chat", "engine.chat.tray-draft-remove", "/engine/chat/tray/draft/remove", { callers: ["cookie", "bearer"], project: "none", limited: "unscoped", jsonBody: true, ...anyApprover("Sign in as an approver to save an answer.", "/chat") });
post("chat", "engine.chat.reorder", "/engine/chat/reorder", { callers: ["cookie", "bearer"], project: "conversation", jsonBody: true, ...anyApprover("Sign in as an approver to message the Lead.", "/chat") });
post("chat", "engine.chat.queued-remove", "/engine/chat/queued-remove", { callers: ["cookie", "bearer"], jsonBody: true, ...anyApprover("Sign in as an approver to message the Lead.", "/chat") });
post("chat", "chat.file", "^\\/chat\\/file\\/[0-9a-f]{32}$", { scope: "step-up", sample: `/chat/file/${"a".repeat(32)}` });
for (const one of ["prepare", "preview", "import", "save"]) post("flows", `recipes.${one}-send`, `/recipes/${one}`, { limited: "collection" });
post("flows", "recipes.launch-send", "/recipes/launch", { limited: "collection" });
// Send back and build (intent=revise on /comment) approves through the ordinary approve(): a password remembered on this
// session may stand in there, as on the task's own Approve (everyday 9 A6); only that act reads it (withFreshness).
for (const one of ["note", "comment", "revise", "draft-repair", "checks", "add-tests"]) post("tasks", `run.act.${one}`, `^\\/r\\/${ID}\\/${one}$`, { project: "run", limited: "resource", sample: `/r/1/${one}`, ...(one === "comment" ? { freshness: "allowlist" as const } : {}) });
// Cockpit E: reveal a running attempt's proved checkout in Finder (nothing is launched in it).
post("tasks", "run.act.reveal", `^\\/r\\/${ID}\\/reveal$`, { project: "run", limited: "resource", callers: ["cookie"], sample: "/r/1/reveal", ...approver("Only an approver can show an agent's files.") });
post("tasks", "session.editor-links", "/session/editor-links", { viewer: true });
// Easy-start C1 (N1): reads never write. The shell says a finished result was opened (it leaves the person's unread
// Done), and holds or releases the short lease that quiets chat pings while an agent's page is open — keyed POSTs, never
// a page load or the live stream. A watch-only account keeps its own seen marks and watches too.
post("tasks", "agents.seen", "/agents/seen", { callers: ["cookie"], project: "none", limited: "unscoped", viewer: true });
post("tasks", "agents.watch", "/agents/watch", { callers: ["cookie"], project: "none", limited: "unscoped", viewer: true });
post("tasks", "incident.resolve", `^\\/i\\/${ID}\\/resolve$`, { project: "incident", sample: "/i/1/resolve" });

/** The sole route table, in match order. */
export const ROUTES: readonly RouteDeclaration[] = Object.freeze(rows.map(one => Object.freeze(one)));

const compiled = ROUTES.map(route => ({ route, test: new RegExp(route.pattern) }));

const methodMatches = (declared: RouteMethod, method: string): boolean =>
  declared === method || (declared === "GET,HEAD" && (method === "GET" || method === "HEAD"));

/** The first row that declares this method and path, or null: an undeclared request never reaches a handler. */
export function matchRoute(method: string, pathname: string, stage?: Stage): RouteDeclaration | null {
  for (const { route, test } of compiled) {
    if (stage !== undefined && route.stage !== stage) continue;
    if (methodMatches(route.method, method) && test.test(pathname)) return route;
  }
  return null;
}

/** Refuses a malformed table at startup: duplicate ids, duplicate method+pattern rows, or a row shadowed by an earlier one for its own sample. */
export function assertRouteTable(routes: readonly RouteDeclaration[] = ROUTES): void {
  const ids = new Set<string>(), keys = new Set<string>();
  for (const route of routes) {
    if (ids.has(route.id)) throw new Error(`route table: duplicate id ${route.id}`);
    ids.add(route.id);
    const key = `${route.stage} ${route.method} ${route.pattern}`;
    if (keys.has(key)) throw new Error(`route table: duplicate route ${key}`);
    keys.add(key);
    if (route.scope === "step-up" && (route.callers.length !== 1 || route.callers[0] !== "cookie")) throw new Error(`route table: ${route.id} step-up must be cookie-only`);
    if (route.stage === "console" && (route.proof !== "console" || route.host !== "after")) throw new Error(`route table: ${route.id} cannot bypass console admission`);
    if (route.callers.length === 0) throw new Error(`route table: ${route.id} admits no caller`);
    if ((route.role === "any") !== (route.roleRefusal === undefined)) throw new Error(`route table: ${route.id} role and its refusal go together`);
    if (route.role !== "any" && route.stage !== "console") throw new Error(`route table: ${route.id} edge routes prove roles in their protocol`);
    if (route.retired === true && (route.method !== "GET" || route.stage !== "console")) throw new Error(`route table: ${route.id} a retired page is a console GET`);
    const test = new RegExp(route.pattern);
    if (!test.test(route.sample)) throw new Error(`route table: ${route.id} does not match its sample ${route.sample}`);
    const method = route.method === "GET,HEAD" ? "GET" : route.method;
    const winner = routes.find(one => one.stage === route.stage && methodMatches(one.method, method) && new RegExp(one.pattern).test(route.sample));
    if (winner !== route) throw new Error(`route table: ${route.id} is shadowed by ${winner?.id} for ${route.sample}`);
  }
}
assertRouteTable();
