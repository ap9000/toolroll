/**
 * The console's form bodies and JSON API (docs/plans/zod-revamp.md, item 13): one schema for every URL-encoded body a
 * console route reads, and one for each `?format=json` response.
 *
 * A form is read exactly as before. Each field is what `URLSearchParams` holds for it — every value in the order
 * sent, so `get()` is the first and `getAll()` the list — and every field may be left out, because each handler
 * already supplies its own default, trimming, clipping, number conversion and refusal after reading. Unknown fields
 * are ignored (browsers send `csrf`, buttons send their own names, and older pages send fields no longer read). What a
 * handler may read is the schema's field list: `readForm` hands it a view typed by that list, so reading a field the
 * contract doesn't name fails the typecheck instead of drifting. Nothing a person or script sent before is refused
 * now; the CSRF, nonce, digest, password and duplicate-field checks stay in the handlers, in their order.
 *
 * The JSON responses are checked as they are sent (unversioned, unknown keys allowed, their bytes unchanged — an
 * evidence pack carries sealed ledger entries); a response that disagrees is logged and sent anyway.
 *
 * Not here: Telegram's pushed updates (item 11), flow webhooks and public flow forms (item 15).
 */

import { z } from "zod";
import { parseContract, type ContractIssue } from "./contract.js";

/** One form field: every value sent for it, in order. Text only — a URL-encoded body has nothing else. */
const formField = z.array(z.string());

/** A form contract: the route it serves, the fields its handler reads, and the schema those make. */
export type FormContract<K extends string> = {
  readonly route: string;
  readonly fields: readonly string[];
  /** Field-name prefixes read with a computed suffix (`question:<id>`, `param.<id>`). */
  readonly prefixes: readonly string[];
  /** The handler reads names it computes from saved data (a template's questions); any name is typed as readable. */
  readonly dynamic: boolean;
  readonly schema: z.ZodType<Readonly<Record<string, readonly string[]>>>;
  /** Phantom: the names a handler may read. */
  readonly names?: K;
};

type Names<F extends readonly string[], P extends readonly string[], D extends boolean> = D extends true ? string : F[number] | `${P[number]}${string}`;

/** A form's contract: a loose object of optional text fields (unknown fields ignored, as the handlers always did). */
function formContract<const F extends readonly string[], const P extends readonly string[] = readonly [], const D extends boolean = false>(
  route: string,
  fields: F,
  more: { prefixes?: P; dynamic?: D } = {},
): FormContract<Names<F, P, D>> {
  const schema = z.looseObject(Object.fromEntries(fields.map(field => [field, formField.optional()]))).catchall(formField);
  return { route, fields, prefixes: more.prefixes ?? [], dynamic: more.dynamic ?? false, schema: schema as unknown as FormContract<string>["schema"] };
}

/**
 * A body as its schema sees it: each field name once, in first-sent order, with all its values in sent order. Built
 * with `Object.fromEntries`, so a field named `__proto__` is an ordinary field.
 */
export function formFields(body: URLSearchParams): Record<string, string[]> {
  const fields = new Map<string, string[]>();
  for (const [name, value] of body) {
    const values = fields.get(name);
    if (values === undefined) fields.set(name, [value]);
    else values.push(value);
  }
  return Object.fromEntries(fields);
}

/** What a handler reads a form through: `URLSearchParams`' own reads, limited to the names its contract declares. */
export type FormView<K extends string> = {
  get(name: K): string | null;
  getAll(name: K): string[];
  has(name: K): boolean;
  /** Every name sent, for the handlers' "one value for each field" checks. */
  keys(): ReturnType<URLSearchParams["keys"]>;
  /** The body as sent, for re-showing a form with what was typed and for helpers that take the whole form. */
  readonly sent: URLSearchParams;
};

/** Where a disagreement is reported. The default writes one line to stderr, including under Vitest. */
export type ContractReport = (what: string, issues: readonly ContractIssue[]) => void;

const toStderr: ContractReport = (what, issues) => {
  process.stderr.write(`${what}: disagrees with its contract — ${issues.map(one => one.line).join("; ")}\n`);
};

/**
 * Read a form through its contract. It never refuses: every value is text and every field optional, so a body that
 * somehow disagrees is reported and read as it was sent (the handler's own checks decide, as before).
 */
export function readForm<K extends string>(body: URLSearchParams, contract: FormContract<K>, report: ContractReport = toStderr): FormView<K> {
  const parsed = parseContract(contract.schema, formFields(body));
  if (!parsed.ok) report(`form ${contract.route}`, parsed.issues);
  return {
    get: name => body.get(name),
    getAll: name => body.getAll(name),
    has: name => body.has(name),
    keys: () => body.keys(),
    sent: body,
  };
}

// ---- every console form ------------------------------------------------------------------------------------------
//
// One per route (or per verb, where one route takes several bodies). A family whose sub-routes share one dispatch —
// `/code/*`, `/flows/*`, the subagent pages, Slack/Teams/Discord — has one contract naming every field its handlers
// read. Every body also passes through `mutationGuardForm` (the shared CSRF and duplicate check, unchanged) and
// `ledgerTargetForm` (the project a request is recorded against).

export const CONSOLE_FORMS = {
  // Before sign-in.
  signup: formContract("POST /signup", ["code", "name", "password"]),
  login: formContract("POST /login", ["name", "token", "return"]),
  loginPasskeyOptions: formContract("POST /login/passkey/options", []),
  loginPasskey: formContract("POST /login/passkey", ["credentialId", "clientDataJSON", "authenticatorData", "signature", "userHandle", "return"]),
  join: formContract("POST /join/<invite>", ["name", "password"]),
  rekey: formContract("POST /login/rekey", ["token", "return"]),
  passwordSet: formContract("POST /password/set", ["csrf", "password", "again", "next", "return", "toolroll-key"]),

  // Shared by every signed-in POST.
  mutationGuard: formContract("POST (every signed-in form)", ["csrf", "token", "digest", "nonce", "confirm", "toolroll-key"]),
  ledgerTarget: formContract("POST (the action ledger's project)", ["repo"]),
  projectCeiling: formContract("POST (project ceiling)", ["repo"]),

  demo: formContract("POST /chat/demo/ask, /chat/demo/<id>/approve|change|revise|complete", ["message", "note"]),
  updatesDismiss: formContract("POST /settings/updates/dismiss", ["version", "quiet", "return"]),
  forgetPassword: formContract("POST /session/forget-password", ["return"]),
  runReveal: formContract("POST /r/<run>/reveal", ["return"]),
  updatesChecks: formContract("POST /settings/updates/checks", ["check"]),
  code: formContract("POST /code, /code/start, /code/<session>/<act>, /code/<anything else>", ["repo", "password", "title", "model", "prompt", "requestId", "base", "candidate", "goal", "acceptance", "visual", "decision", "answers"], { prefixes: ["question:"] }),
  sweep: formContract("POST /sweeps/<sweep>/cancel-rest", ["confirm", "snapshot"]),
  passwordless: formContract("POST /settings/passwordless", ["action", "password"]),
  localModeOff: formContract("POST /settings/local-mode/off", ["password"]),
  justMe: formContract("POST /settings/install-mode/solo", ["password"]),
  ownerMode: formContract("POST /settings/owner-mode", ["mode", "password", "passkey"]),
  agentsAttest: formContract("POST /engine/agents/attest", ["provider", "model", "runner", "repo", "billing", "password"]),
  taskSizing: formContract("POST /settings/task-sizing", ["password", "enabled", "sizer"]),
  flexibleSwitch: formContract("POST /settings/flexible", ["password", "enabled"]),
  // Your own Claude sign-in for threads (flexible-sign-in.ts): saved (the token from `claude setup-token`, a credential
  // act), checked again, or removed (yours; an instance operator may remove someone else's, never read or set it).
  flexibleSignIn: formContract("POST /settings/flexible-sign-in", ["token", "password"]),
  flexibleSignInCheck: formContract("POST /settings/flexible-sign-in-check", ["password"]),
  flexibleSignInClear: formContract("POST /settings/flexible-sign-in-clear", ["person", "password"]),
  fastApprovals: formContract("POST /settings/fast-approvals", ["on", "digest", "password", "quiet"]),
  releaseApproval: formContract("POST /settings/release-approval", ["repo", "action", "password"]),
  // Finish green results automatically (auto-finish.ts): an approver's project switch; on takes a typed password.
  computerUse: formContract("POST /settings/computer-use/apps", ["repo", "app", "action", "password"]),
  // The Mac's own pairing (local, signed) and a person's Stop for one viewing launch.
  computerPair: formContract("POST /settings/computer-use/pair", ["csrf", "previous", "sessionId", "build", "spki", "signature"]),
  computerStop: formContract("POST /settings/computer-use/stop", ["launchId"]),
  autoFinish: formContract("POST /settings/auto-finish", ["repo", "on", "password"]),
  // Flexible projects (flexible.ts, slice F1): turn on (the shown terms' digest and a password), lower (max), turn off.
  projectFlexible: formContract("POST /settings/project/flexible", ["repo", "action", "max", "digest", "password"]),
  // A thread's owner answers its agent's request: the request, the card digest they were shown (`card`), and the choice
  // (a permission's accept or decline, or one question part and its answer's words). A new thread: its project, first
  // message, model and the Flexible terms digest the person was shown (`terms`). Both refused while Flexible is off.
  threadAnswer: formContract("POST /agents/live/thread/<id>/answer", ["request", "card", "decision", "question", "answer"]),
  threadStart: formContract("POST /agents/live/thread", ["repo", "message", "model", "terms", "password", "agent"]),
  // Reply: the thread's next message, named by the client's own key (the same key never takes a second turn).
  threadTurn: formContract("POST /agents/live/thread/<id>/turn", ["message", "key", "password"]),
  // Ship: without `terms` its exact terms; with the terms' key and digest, the laptop road's press.
  threadShip: formContract("POST /agents/live/thread/<id>/ship", ["terms", "digest"]),
  // Send back: the armed Ship ends and its note is the thread's next reply (named by the client's key).
  threadSendBack: formContract("POST /agents/live/thread/<id>/ship/send-back", ["feedback", "key", "password"]),
  // Stop a thread's agent, End the thread, cancel its armed Ship: the thread's owner, by the address alone (no fields).
  // Save as branch (everyday 9 B1): the thread's owner, by the address alone (no fields).
  threadSave: formContract("POST /agents/live/thread/<id>/save", []),
  threadClose: formContract("POST /agents/live/thread/<id>/stop, /agents/live/thread/<id>/end, /agents/live/thread/<id>/ship/cancel", []),
  // T4: a take-over names its task and build (task, run) instead of a project (repo).
  // One session, two views: opening a Direct Chat as a terminal names `thread` (and optionally `wait`).
  term: formContract("POST /term/start, /term/cancel-switch, /term/<terminal>/close, /term/<terminal>/remove", ["repo", "program", "password", "task", "run", "thread", "wait"]),
  // The Agents screen: an agent's own sign-in, or its install with the exact command the person confirmed.
  termAgent: formContract("POST /term/agent/sign-in, /term/agent/install", ["agent", "password", "confirm"]),
  agentsCheck: formContract("POST /engine/agents/check", []),
  skillsRevise: formContract("POST /settings/skills/revise", ["run", "repo", "feedback", "nonce"]),
  skillsChange: formContract("POST /settings/skills/import, /settings/skills/change", ["repo", "identity", "revision", "method", "content", "files", "url", "action", "sha", "sample", "nonce", "restore"]),
  skillsLibrary: formContract("POST /settings/skills/library", ["action", "repo", "url", "skill", "sha", "bundle", "pin", "held", "tool", "enabled", "autoUpdate", "optedOut", "method", "content", "files", "revision"]),
  kit: formContract("POST /kits/<kit>/<act>", ["repo", "password"]),
  subagents: formContract("POST /settings/lead/subagents/new, /settings/lead/subagents/<id>/<part>, /settings/lead/subagents/questions/<id>/answer", ["choice", "text", "repo", "template", "name", "soul", "op", "id", "schedule", "tool", "state", "note", "model", "dailyTurns", "manager", "password", "backupPresent", "codexBackupModel"], { prefixes: ["use.", "undo.", "field.", "over."] }),
  galleryUse: formContract("POST /flows/new/<template>", ["repo", "send-result", "name", "intent", "previewed", "password"], { dynamic: true }),
  workflow: formContract("POST /engine/workflows", ["workflow", "digest", "nonce", "step", "act", "project", "id", "revision", "edit", "flow", "card", "action"]),
  flows: formContract("POST /flows/new, /flows/example, /flows/import, /flows/<id>/<act>, /flows/<id>/cards/<card>/<act>, /flows/<id>/triggers/<trigger>/<act>", ["repo", "document", "url", "confirm", "previewed", "template", "name", "answers", "password", "secret", "sender", "project", "team", "trigger", "approve", "remove", "about", "body", "timeoutMinutes", "language", "file", "address", "key", "definition", "owner", "revision", "value", "title", "description", "stage", "decision", "note", "draft", "step", "choice", "entry", "label", "watching", "days", "budget", "runs", "include", "schedules", "digest", "version"], { prefixes: ["param."] }),
  spendBudget: formContract("POST /spend/budget", ["password", "target", "action", "usd", "stop"]),
  openRouterKeyKeep: formContract("POST /settings/openrouter-key/keep", ["password", "keep"]),
  projectConcurrency: formContract("POST /settings/project/concurrency", ["repo", "concurrency"]),
  projectLiveView: formContract("POST /settings/project/live-view", ["repo", "act", "password", "nonce"]),
  projectNetwork: formContract("POST /settings/project/network", ["repo", "mode", "local", "hosts", "request", "digest", "password"]),
  projectFallback: formContract("POST /settings/project/fallback", ["repo", "agents", "paid", "password"]),
  projectWrites: formContract("POST /settings/project/writes", ["repo", "writes", "password"]),
  projectCheckAccess: formContract("POST /settings/project/check-access", ["repo", "level", "confirm-open", "password"]),
  projectSandbox: formContract("POST /settings/project/sandbox", ["repo", "read-deny", "mach", "password"]),
  projectTurbo: formContract("POST /settings/project/turbo", ["repo", "action", "version", "scope", "password"]),
  projectLeadPlans: formContract("POST /settings/project/lead-plans", ["repo", "action", "password"]),
  projectDelete: formContract("POST /settings/project/delete", ["repo", "name", "step", "password"]),
  policy: formContract("POST /settings/policy", ["password", "provider", "models", "tools", "ceiling"]),
  approval: formContract("POST /settings/approval", ["repo", "password", "protect", "paths", "not_requester"]),
  passkeyOptions: formContract("POST /settings/passkeys/options", ["password"]),
  passkeyAdd: formContract("POST /settings/passkeys/add", ["credentialId", "clientDataJSON", "attestationObject", "label"]),
  passkeyRename: formContract("POST /settings/passkeys/rename", ["credential", "label"]),
  passkeyRemove: formContract("POST /settings/passkeys/remove", ["credential", "password"]),
  sessions: formContract("POST /settings/sessions", ["everyone", "action", "session", "token", "name", "access", "days", "password"]),
  requestLimits: formContract("POST /settings/request-limits", ["target", "action", "read-per-minute", "act-per-minute", "per-minute", "per-day", "password"]),
  signIn: formContract("POST /settings/sign-in", ["action", "password", "issuer", "client-id", "client-secret", "label", "scopes", "groups-claim", "passwords"], { prefixes: ["group-", "role-", "projects-"] }),
  updates: formContract("POST /settings/updates, /settings/updates/seen, /settings/updates/cancel, /settings/updates/rollback", ["password", "version", "when", "attemptId"]),
  retention: formContract("POST /settings/retention", ["password", "evidence", "checkouts", "chat", "notifications"]),
  appFolders: formContract("POST /settings/storage/deep-check", ["password"]),
  storage: formContract("POST /settings/storage, /settings/storage/clean, /settings/storage/discard", ["password", "cleanup", "idle", "low_disk_gb", "preview", "path"]),
  pullRequests: formContract("POST /settings/pull-requests", ["repo", "act", "password", "github", "base", "method", "when-green"]),
  checks: formContract("POST /settings/checks", ["repo", "password", "act", "on", "level", "command", "timeout", "command_id", "kind", "binary", "base_args", "target_globs", "max_files", "setup_policy"]),
  backups: formContract("POST /settings/backups", ["password", "every", "keep", "folder", "live_every", "live_folder"]),
  data: formContract("POST /settings/data", ["password"]),
  flowsOn: formContract("POST /settings/flows/on", ["repo", "starter"]),
  integrationsTest: formContract("POST /settings/integrations/test", ["key"]),
  integrationsYouiyoux: formContract("POST /settings/integrations/youiyoux", ["repo", "on"]),
  monitoring: formContract("POST /settings/monitoring", ["password", "webhook", "folder", "traces", "header-name", "header-value", "rotate"]),
  toolsConnect: formContract("POST /settings/tools/connect", ["repo", "also", "service", "template", "kit", "shown", "password", "access"]),
  toolsChange: formContract("POST /settings/tools/change", ["repo", "shown", "action", "name", "password", "catalog", "transport", "target", "secrets", "import", "secret", "value"]),
  appearance: formContract("POST /settings/appearance", ["palette", "accent", "interface", "migrate", "quiet", "return", "scheme", "swipeDecide", "theme"]),
  models: formContract("POST /settings/models/check, /settings/models/watch, /settings/models/update", ["enabled", "tool"]),
  // The one Models editor (docs/plans/spend-dashboard.md slice 3): every role at a scope in one save, or a previewed
  // switch; the digest is what the page showed, and the change digest what the preview showed.
  modelsChange: formContract("POST /settings/models/agent, /settings/models/apply", ["password", "new-task", "scope", "digest", "lead", "lead-effort", "change", "switch", "to", "reroute",
    "plan", "plan-strong", "build-light", "build", "build-strong", "repair", "repair-strong", "review", "review-strong",
    "plan-effort", "plan-strong-effort", "build-light-effort", "build-effort", "build-strong-effort", "repair-effort", "repair-strong-effort", "review-effort", "review-strong-effort"]),
  // Settings → Models → Suggested (results routing): the project, a suggestion's id or a rule's number, and the step-up
  // password for accepting, keeping and switching suggestions on.
  modelsRules: formContract("POST /settings/models/accept, /settings/models/keep, /settings/models/suggest-on, /settings/models/turn-off, /settings/models/not-now, /settings/models/suggest-off, /settings/models/try, /settings/models/stop",
    ["password", "scope", "id", "rule"]),
  knowledgeRefresh: formContract("POST /settings/knowledge/refresh", ["repo"]),
  knowledgeProposal: formContract("POST /settings/knowledge/proposal", ["repo", "decision", "proposal"]),
  knowledgeNote: formContract("POST /settings/knowledge/note", ["repo", "decision", "proposal", "claim"]),
  knowledgeTidy: formContract("POST /settings/knowledge/tidy", ["repo", "action", "proposal", "choice", "claim", "why", "target", "revision"]),
  knowledgeDecision: formContract("POST /settings/knowledge/decision", ["repo", "action", "claim", "why", "decision", "reason"]),
  knowledgeChange: formContract("POST /settings/knowledge/change", ["repo", "action", "identity", "revision", "instructions", "title", "content", "path", "id", "restore"]),
  learningChange: formContract("POST /settings/learning/change", ["repo", "action", "identity", "revision", "lesson", "version", "sha", "family"]),
  projectSetup: formContract("POST /control/setup-preview, /control/setup-approve, /control/instructions-preview, /control/instructions-approve", ["repo", "nonce", "fingerprint", "token", "provider", "model", "command", "seconds"]),
  slack: formContract("POST /settings/slack/connect|pair|unpair|disconnect|alerts", ["password", "app-token", "bot-token"]),
  chatApproval: formContract("POST /settings/chat-approval/confirm, /settings/chat-approval/save, /settings/chat-approval/off", ["scope", "full-access", "cap-usd", "nonce", "digest", "token"]),
  telegramPair: formContract("POST /settings/telegram/pair, /settings/telegram/unpair", ["password"]),
  phoneAccess: formContract("POST /settings/phone/access", ["password", "act", "hosted"]),
  phonePair: formContract("POST /settings/phone/pair", ["password"]),
  phonePairing: formContract("POST /settings/phone/confirm, /settings/phone/cancel", ["pairing", "setup", "macProject"]),
  phoneRemove: formContract("POST /settings/phone/remove", ["password", "device"]),
  phoneTerminal: formContract("POST /settings/phone/terminals", ["password", "device", "deviceName", "account", "project", "principal", "revision", "before", "previousRelay", "level", "relay", "exceptions"]),
  phoneApprovals: formContract("POST /settings/phone/approvals", ["password", "device", "minutes"]),
  phonePasskeyEnable: formContract("POST /settings/phone/passkey/enable", ["password"]),
  phonePasskeyRevoke: formContract("POST /settings/phone/passkey/revoke", ["password", "credential"]),
  phonePasskeyWindow: formContract("POST /settings/phone/passkey/window", ["password", "window"]),
  phoneLock: formContract("POST /settings/phone/lock", ["device", "session"]),
  phoneRename: formContract("POST /settings/phone/rename", ["device", "name"]),
  teams: formContract("POST /settings/teams/connect|pair|unpair|disconnect|alerts", ["password", "app-id", "tenant", "secret"]),
  discord: formContract("POST /settings/discord/connect|pair|unpair|disconnect|alerts", ["password", "bot-token"]),
  messaging: formContract("POST /settings/messaging", ["primary"]),
  permissionDefault: formContract("POST /settings/permission-default", ["permission-mode", "password"]),
  qualityDefault: formContract("POST /settings/quality-default", ["quality-mode"]),
  notifications: formContract("POST /settings/notifications", ["mode", "digest", "screenshots"]),
  notificationsMute: formContract("POST /settings/notifications/mute", ["repo", "pings"]),
  telegramDigest: formContract("POST /settings/telegram-digest", ["every"]),
  // Check again sits in the provider-key form and the setup card; Refresh models in the setup form.
  pullRequestsCheck: formContract("POST /settings/pull-requests/check", ["repo"]),
  connectionCheck: formContract("POST /settings/connection/check", ["provider", "auth-mode", "value", "return"]),
  modelsRefresh: formContract("POST /control/models-refresh", ["repo", "nonce", "fingerprint", "token", "provider", "model", "command", "seconds", "task"]),
  providerKey: formContract("POST /settings/provider-key, /settings/provider-key-clear", ["provider", "auth-mode", "value", "password"]),
  onePassword: formContract("POST /settings/1password", ["token", "remove", "password"]),
  telegramToken: formContract("POST /settings/telegram-token", ["token", "password"]),
  // `password` is the mail server's; `token` is the person's own Toolroll password (the credential proof).
  email: formContract("POST /settings/email, /settings/email-test, /settings/email-read-test", ["host", "port", "secure", "user", "from", "password", "imapHost", "imapPort", "token"]),
  google: formContract("POST /settings/google, /settings/google/disconnect", ["clientId", "clientSecret", "password"]),
  projectsSelect: formContract("POST /projects/select", ["path", "return"]),
  projectsRemove: formContract("POST /projects/remove", ["repo"]),
  projectsRetryAccess: formContract("POST /projects/retry-access", ["repo", "action"]),
  harnessProblemDismiss: formContract("POST /harness-problems/<id>/dismiss", ["return"]),
  projectsOpen: formContract("POST /projects/open", ["path", "return", "via", "password"]),
  codeMap: formContract("POST /settings/project/code-map", ["repo", "on"]),
  codeMapRefresh: formContract("POST /projects/<project>/map/refresh", []),
  tasksFast: formContract("POST /tasks/fast", ["preview", "digest"]),
  keepGrown: formContract("POST /t/<id>/keep-grown", []),
  followThrough: formContract("POST /t/<id>/follow-through", ["act", "note", "file", "line", "finding", "round", "run", "head", "scope_digest", "pointer", "capture", "label"]),
  releaseGoOn: formContract("POST /t/<id>/release/go-on", ["password"]),
  tasksAdd: formContract("POST /tasks/add", ["filing-key", "projectRevision", "plain", "from", "from-head", "from-read", "id", "title", "repo", "goal", "not", "touches", "scout", "permission-mode", "quality-mode", "after", "acceptance", "planning-policy", "plan-first", "preset", "planning", "communication"]),
  queue: formContract("POST /queue/move, /queue/note", ["runner", "note", "from", "projectRevision", "respond", "task", "column", "before", "queueRevision"]),
  runnerRegister: formContract("POST /fleet/runner/register", ["token", "name", "capacity", "nonce"]),
  mode: formContract("POST /mode/confirm, /mode/sign", ["name", "days", "auto-approve", "plan-auto", "chat-approve", "publication", "expiry", "nonce", "digest", "token", "review-auto", "review-retry-auto", "repair-auto"]),
  peopleProjects: formContract("POST /people/projects", ["token", "name", "access", "projects"]),
  peopleInvite: formContract("POST /people/invite", ["token", "role", "access", "projects"]),
  peopleInviteRevoke: formContract("POST /people/invite-revoke", ["token", "id"]),
  peopleRevoke: formContract("POST /people/revoke", ["token", "name"]),
  runnerRetire: formContract("POST /fleet/runner/retire", ["token", "name"]),
  decisionAnswer: formContract("POST /d/<id>/answer", ["return", "choice", "confirm", "note"]),
  recheckStopped: formContract("POST /t/<task>/recheck-stopped", ["run", "return"]),
  merge: formContract("POST /t/<task>/merge", ["run", "token", "anyway", "step"]),
  onboard: formContract("POST /projects/onboard-preview, /projects/onboard-confirm", ["repo", "root", "token", "nonce", "big-ok", "create-private"]),
  pushSubscribe: formContract("POST /push/subscribe", ["token", "endpoint", "p256dh", "auth"]),
  pushRemove: formContract("POST /push/remove", ["id"]),
  phoneDismiss: formContract("POST /onboarding/phone/dismiss", ["quiet"]),
  leadIdentity: formContract("POST /settings/lead/identity", ["name", "persona"]),
  leadAbout: formContract("POST /settings/lead/about", ["about"]),
  leadPromiseCancel: formContract("POST /settings/lead/promise/cancel", ["promise"]),
  leadQuick: formContract("POST /settings/lead/quick", ["enabled"]),
  advancedView: formContract("POST /settings/advanced", ["advanced"]),
  leadCheck: formContract("POST /lead/check", ["return"]),
  leadOn: formContract("POST /settings/lead/on", ["agent", "return"]),
  welcomeSample: formContract("POST /welcome/sample", []),
  chatConfig: formContract("POST /chat/config", ["return", "token", "off", "forget-key", "provider", "model", "effort", "weekly-usd", "daily-turns", "key"]),
  leadMint: formContract("POST /chat/mate/mint", ["return", "ceiling-usd", "token", "follow"]),
  leadFollow: formContract("POST /chat/mate/follow", ["enabled", "return"]),
  leadEnd: formContract("POST /chat/mate/end", ["return"]),
  leadNew: formContract("POST /chat/mate/new", ["return", "project", "task"]),
  leadStop: formContract("POST /chat/mate/stop", ["return", "turn"]),
  // The engine API's take-back is the same act, read the same way (a JSON body becomes these fields).
  crewChat: formContract("POST /engine/chat/crew", ["method", "params"]),
  leadReorder: formContract("POST /engine/chat/reorder", ["expected", "order", "task", "project"]),
  engineLeadQueuedRemove: formContract("POST /engine/chat/queued-remove", ["message"]),
  leadTakeBack: formContract("POST /chat/mate/take-back, /engine/chat/take-back", ["messageId", "task", "project", "return"]),
  leadQueuedRemove: formContract("POST /chat/queued/<message>/remove", ["return"]),
  // Standing Directions (a form or a JSON body; the shared mutation guard runs either way). Update and remove are
  // PATCH and DELETE rows, outside this POST inventory.
  directionsAdd: formContract("POST /api/directions, /engine/directions", ["text", "scope", "enabled", "source"]),
  // Pages (Canvas Phase 1): JSON bodies naming the project, the page and a rationale.
  pagesCreate: formContract("POST /api/pages, /api/canvas/pages, /engine/canvas/pages", ["repo", "slug", "title", "genre", "status", "body", "links", "threadIds", "taskIds", "chosenOption", "rationale"]),
  pagesUpdate: formContract("POST /api/pages/<slug>, /api/canvas/pages/<slug>, /engine/canvas/pages/<slug>", ["repo", "title", "genre", "status", "body", "links", "threadIds", "taskIds", "chosenOption", "expectedDigest", "rationale"]),
  pagesLink: formContract("POST /api/pages/<slug>/link, /api/canvas/pages/<slug>/link, /engine/canvas/pages/<slug>/link", ["repo", "target", "rationale"]),
  pagesAttach: formContract("POST /api/pages/<slug>/attach, /api/canvas/pages/<slug>/attach, /engine/canvas/pages/<slug>/attach", ["repo", "threadId", "taskId", "detach", "expectedDigest", "rationale"]),
  canvasCapture: formContract("POST /engine/canvas/capture", ["repo", "digest", "fullResolution"]),
  // The Shared Browser (browser.v1): an approver's, instance-wide. A takeover may carry one human input; a fill names a
  // 1Password item and field, never a secret.
  browserOpen: formContract("POST /api/browser/open, /engine/browser/open", ["profile", "url", "takeover"]),
  browserTakeover: formContract("POST /api/browser/takeover, /engine/browser/takeover", ["session", "profile", "active", "reason", "kind", "x", "y", "deltaY", "text", "secure", "key", "url"]),
  browserFill: formContract("POST /api/browser/fill, /engine/browser/fill", ["session", "profile", "itemId", "field"]),
  browserClose: formContract("POST /api/browser/close, /engine/browser/close", ["all", "session", "profile"]),
  // Easy-start C1 (N1): what a page load used to write, now a keyed POST from the shell.
  agentSeen: formContract("POST /agents/seen", ["run"]),
  // Agent-to-agent hand-offs (a JSON body becomes these fields): a task's live worktree, or a Direct Chat, moves to
  // another coding agent. `agent` and `provider` are the older names for the target.
  taskHandoff: formContract("POST /api/tasks/<task>/handoff, /engine/tasks/<task>/handoff", ["toAgent", "agent", "toModel", "model", "note"]),
  directChatHandoff: formContract("POST /api/direct-chats/<id>/handoff, /engine/direct-chats/<id>/handoff", ["toAgent", "provider", "toModel", "model", "effort", "note"]),
  // Direct Chat rewind and fork: the turn to go back to, and for rewind what to restore (conversation, files, both).
  directChatRewind: formContract("POST /api/direct-chats/<id>/rewind, /engine/direct-chats/<id>/rewind", ["turnId", "turn", "mode"]),
  directChatFork: formContract("POST /api/direct-chats/<id>/fork, /engine/direct-chats/<id>/fork", ["turnId", "turn"]),
  // Switching the Lead's coordinator from the terminal UI or the engine API (`agent` is the older name).
  leadProvider: formContract("POST /engine/lead/provider", ["provider", "agent", "model"]),
  agentWatch: formContract("POST /agents/watch", ["run", "view", "op"]),
  leadProposal: formContract("POST /chat/proposal/<id>/confirm|dismiss", ["return", "nonce", "confirm", "token"]),
  coordinatorProposal: formContract("POST /proposals/<id>/confirm|dismiss", ["return", "confirm"]),
  // The engine API's send is the same message, read the same way (a JSON body becomes these fields).
  chat: formContract("POST /chat, /engine/chat/send", ["task", "project", "result", "mode", "request", "request-session", "message", "images", "attachmentIds", "attachments", "instant", "token", "planning", "communication", "crew"]),
  // Chat v2: a lead's open question answered or dismissed in its thread, and a question's saved answer in the tray
  // (a JSON body becomes these fields; approvals are never saved).
  chatAsk: formContract("POST /engine/chat/ask/<id>/answer|dismiss", ["option", "text"]),
  chatTrayDraft: formContract("POST /engine/chat/tray/draft, /engine/chat/tray/draft/remove", ["need", "payload"]),
  chatThreadRead: formContract("POST /engine/chat/thread/<key>/read", ["key", "at"]),
  chatAttachment: formContract("POST /chat/attachments", ["filename", "mime", "dataBase64"]),
  chatFile: formContract("POST /chat/file/<id>", ["token"]),
  // A recipe's own answers and editor fields are read by recipes.ts from the whole form (`sent`; item 17).
  recipes: formContract("POST /recipes/prepare, /recipes/preview, /recipes/import, /recipes/launch, /recipes/save", ["repo", "projectRevision", "recipe", "recipeRevision", "document", "purpose", "source", "sourceRevision", "preview", "next"]),
  runNote: formContract("POST /r/<run>/note", ["note"]),
  // `approve`: Send back and build, the local owner's yes to the revision in the same act (everyday-8 #7).
  diffComment: formContract("POST /r/<run>/comment", ["return", "tab", "intent", "batch", "source", "context", "note", "path", "line", "request", "image", "comment", "approve"]),
  editorLinks: formContract("POST /session/editor-links", ["on", "return"]),
  revise: formContract("POST /r/<run>/revise", ["return", "batch", "source", "approve"]),
  followUp: formContract("POST /r/<run>/checks|add-tests", ["return", "level"]),
  resolveIncident: formContract("POST /i/<id>/resolve", ["return"]),
  taskArchive: formContract("POST /t/<task>/archive", ["reason", "return", "version"]),
  taskRestore: formContract("POST /t/<task>/restore", ["return"]),
  taskMoveToRoadmap: formContract("POST /t/<task>/move-to-roadmap", ["itemId", "reason", "digest", "return"]),
  workMoveToRoadmapPreview: formContract("POST /work/move-to-roadmap/preview", ["taskIds", "itemId", "reason", "digest"]),
  workMoveToRoadmap: formContract("POST /work/move-to-roadmap", ["taskIds", "itemId", "reason", "digest"]),
  tasksPutAway: formContract("POST /work/put-away", ["digest", "days", "task", "password"]),

  // A task's verbs (/t/<task>/<verb>), one body each.
  taskSteer: formContract("POST /t/<task>/steer", ["note", "return", "run", "key", "after", "request"]),
  resumeTasks: formContract("POST /providers/<provider>/resume", ["task", "shown"]),
  taskReply: formContract("POST /t/<task>/reply", ["question", "answer", "shown"]),
  taskHold: formContract("POST /t/<task>/hold", ["reason"]),
  taskUnhold: formContract("POST /t/<task>/unhold", ["hold", "shown"]),
  taskBlock: formContract("POST /t/<task>/block|unblock", ["on"]),
  taskRepairDependency: formContract("POST /t/<task>/repair-dependency", ["blocker", "operation", "replacement", "shown"]),
  taskNext: formContract("POST /t/<task>/next", ["undo"]),
  taskReopen: formContract("POST /t/<task>/reopen", ["token"]),
  // Local-owner slice 3: the build and approved plan the page read (`run`, `digest`), read only for the laptop's local owner.
  taskRequeue: formContract("POST /t/<task>/requeue", ["context", "note", "return", "run", "digest", "shown", "step"]),
  // Local-owner slice 2: the planning source the page read (planner-source.ts), read only for the laptop's local owner.
  // `note`: optional guidance from the decision card ("Plan it differently") to restart planning on an unapproved draft;
  // `digest`: the approval-form digest of the draft that card showed, refused when the current draft differs.
  taskPlan: formContract("POST /t/<task>/plan", ["source", "incident", "note", "digest"]),
  taskFollowUp: formContract("POST /t/<task>/follow-up", ["index"]),
  taskPlanEdit: formContract("POST /t/<task>/plan-edit", ["saw-plan", "plan-document"]),
  taskRevision: formContract("POST /t/<task>/accept-revision|reject-revision", ["revision-id", "token"]),
  taskCancel: formContract("POST /t/<task>/cancel", ["reason", "state", "run"]),
  taskPlace: formContract("POST /t/<task>/place", ["shown", "project"]),
  taskRoute: formContract("POST /t/<task>/route", ["shown", "size", "risky", "phase", "clear-phase", "agent", "provider", "model", "sawDigest", "when", "return"]),
  taskScope: formContract("POST /t/<task>/scope", ["sawDigest", "permission-mode", "quality-mode", "budget-usd", "budget-microusd", "requirement", "requirement-new", "requirement-how", "requirement-new-how", "goal-brief", "goal", "not", "touches", "acceptance"]),
  taskApprove: formContract("POST /t/<task>/approve", ["return", "digest", "token", "nonce", "rebuild", "sheet", "passkey", "note"]),
  releasePasskeyChallenge: formContract("POST /t/<task>/release/passkey/challenge", ["digest"]),
  releasePushPhone: formContract("POST /t/<task>/release/push-phone", ["digest"]),
  releaseStart: formContract("POST /release/start", ["repo", "version", "branch", "full"]),
  taskAcceptProof: formContract("POST /t/<task>/accept-proof", ["run", "note", "return"]),
  taskComplete: formContract("POST /t/<task>/complete", ["receipt", "run", "accept", "note", "publish", "return"]),
  // Land on main (everyday-8 #1): the key the page showed (absent: show what lands), another branch, or an undo.
  taskLand: formContract("POST /t/<task>/land", ["key", "into", "undo", "when-clean", "resolve", "intent", "intent-commit", "intent-old"]),
  taskStop: formContract("POST /t/<task>/stop", ["run", "return", "step"]),
  taskRetryReview: formContract("POST /t/<task>/retry-review", ["run", "return"]),
  // Pause, or Pause and steer when a note rides along, or Resume (mode=resume): the exact run shown, and the page's own
  // request id.
  taskPause: formContract("POST /t/<task>/pause", ["run", "request", "note", "mode", "return", "key"]),
  taskResume: formContract("POST /t/<task>/resume|resume-arm", ["run", "token", "nonce", "return"]),
  directChatStart: formContract("POST /engine/direct-chats", ["project", "prompt", "provider", "model", "effort", "request", "askSecrets", "sendAnyway"]),
  directChatStep: formContract("POST /engine/direct-chats/<id>/steps/<step>", ["decision", "digest"]),
  directChatTurbo: formContract("POST /engine/direct-chats/<id>/turbo", ["action"]),
  directChatSend: formContract("POST /engine/direct-chats/<id>/messages", ["prompt", "request", "queueIfRunning", "expectedPredecessor", "askSecrets", "sendAnyway", "turn", "secretCard", "secretName", "secretValue", "secretRef", "destination", "replace", "githubRepo"]),
  directChatSecretChoices: formContract("POST /engine/direct-chats/<id>/secret-choices", ["turn", "secretCard", "secretRef"]),
  // `act`: move (order: every waiting id, comma-separated), edit (id, text), remove (id) or dismiss. now, standard and resume are named, and refused until they work.
  directChatQueue: formContract("POST /engine/direct-chats/<id>/queue", ["act", "revision", "id", "text", "order", "standard", "askSecrets", "sendAnyway"]),
  directChatModel: formContract("POST /engine/direct-chats/<id>/model", ["provider", "model", "effort"]),
  directChatDelete: formContract("POST /engine/direct-chats/<id>/delete", ["discard", "keepBranch"]),
  directChatAttach: formContract("POST /engine/direct-chats/<id>/attachments", ["filename", "mimeType", "dataBase64"]),
  directChatShipPreview: formContract("POST /engine/direct-chats/<id>/ship-preview", ["mode", "title", "goal"]),
  directChatShip: formContract("POST /engine/direct-chats/<id>/ship", ["mode", "title", "goal", "termsDigest", "password"]),
  directChatShipCancel: formContract("POST /engine/direct-chats/<id>/ship-cancel", ["shipId"]),
  // The Direct Chat pages' Ship (everyday-8 #6): its review, then the yes with the terms digest the review showed.
  directChatPageShipReview: formContract("POST /direct-chats/<id>/ship-review", []),
  directChatPageShip: formContract("POST /direct-chats/<id>/ship", ["mode", "termsDigest", "title", "goal", "password"]),
  // The Direct Chat page's Reply (everyday 9 B4): the next message and the page's own request key.
  directChatPageReply: formContract("POST /direct-chats/<id>/reply", ["prompt", "request"]),
} as const;

export type ConsoleFormName = keyof typeof CONSOLE_FORMS;

/** The console POSTs whose handlers read no field (sign-out not even the shared guard): their contract is the empty form. */
export const BODILESS_POSTS = [
  "POST /settings/models/<unknown action>",
  "POST /r/<run>/draft-repair",
  "POST /ledger/checkpoint",
  "POST /settings/backups/now",
  "POST /mode/revoke",
  "POST /settings/telegram/retry",
  "POST /logout",
  "POST /t/<task>/stop-carrying",
  // Check now and its kin (docs/plans/get-side-effects.md): the form token only, no fields read.
  "POST /settings/updates/check",
  "POST /settings/storage/check",
  "POST /projects/github",
  "POST /code/<session>/ship/preview",
  "POST /engine/direct-chats/<id>/stop",
  "POST /engine/direct-chats/<id>/apply-main-edits",
  "POST /engine/direct-chats/<id>/repair",
] as const;

/** The field names a console form's handler may read. */
export type FormFieldOf<N extends ConsoleFormName> = (typeof CONSOLE_FORMS)[N] extends FormContract<infer K> ? K : never;

// ---- the JSON API ------------------------------------------------------------------------------------------------

const ledgerEntrySchema = z.looseObject({
  id: z.number(), at: z.string(), actor: z.string(), repo: z.string().nullable(), taskId: z.string().nullable(), runId: z.number().nullable(),
  action: z.string(), outcome: z.string(), source: z.string(), detail: z.string().nullable(),
});

/** `GET /ledger?format=json`: the chain's state, a page of entries (newest first) and the cursor for the next. */
const ledgerPageSchema = z.looseObject({
  chain: z.looseObject({ ok: z.boolean(), entries: z.number(), through: z.number().nullable(), head: z.string(), problem: z.looseObject({ id: z.number().nullable(), what: z.string() }).nullable() }),
  entries: z.array(ledgerEntrySchema),
  nextBefore: z.number().nullable(),
});

/** `GET /t/<task>/evidence?format=json`: a task's evidence pack, as `evidence-pack.ts` builds and digests it. */
const evidencePackSchema = z.looseObject({
  format: z.string(),
  generatedAt: z.string(),
  generatedBy: z.string(),
  task: z.looseObject({ id: z.string(), title: z.string(), state: z.string(), repo: z.string().nullable(), project: z.string().nullable(), filedAt: z.string() }),
  rules: z.looseObject({ now: z.string(), changes: z.array(z.looseObject({ id: z.number(), at: z.string(), by: z.string(), change: z.string().nullable() })) }).nullable(),
  versions: z.array(z.looseObject({ id: z.string(), title: z.string(), state: z.string(), filedAt: z.string(), scope: z.looseObject({ digest: z.string() }).nullable(), runs: z.array(z.looseObject({ id: z.number() })) })),
  result: z.looseObject({ runId: z.number() }).nullable(),
  totals: z.looseObject({ runs: z.number(), costUsd: z.number(), tokensIn: z.number(), tokensOut: z.number() }),
  ledger: z.looseObject({
    entries: z.array(ledgerEntrySchema),
    truncated: z.boolean(),
    chain: z.looseObject({ ok: z.boolean(), entries: z.number(), through: z.number().nullable(), head: z.string(), problem: z.string().nullable(), checkedAt: z.string().nullable() }),
    checkpoint: z.looseObject({ through: z.number(), hash: z.string(), at: z.string() }).nullable(),
    recipe: z.string(),
  }),
  digest: z.string(),
});

/** `GET /flows/<id>?format=json`: the flow page's view (the same one the workspace renders). */
export const flowViewSchema = z.looseObject({
  kind: z.literal("flow"),
  flow: z.looseObject({ id: z.number(), name: z.string(), project: z.string(), revision: z.number(), href: z.string(), owner: z.string() }),
  chatHref: z.string(),
  triggers: z.array(z.looseObject({})),
  triggerSetup: z.looseObject({}),
  startTrigger: z.number().nullable(),
  me: z.string(),
  sortReady: z.boolean(),
  emailReady: z.boolean(),
  requestSecrets: z.array(z.string()),
  tools: z.array(z.looseObject({ name: z.string() })),
  scripts: z.array(z.looseObject({ name: z.string() })),
  start: z.string(),
  stages: z.array(z.looseObject({ id: z.string(), kind: z.string() })),
  cards: z.array(z.looseObject({ id: z.number() })),
  selectedCard: z.number().nullable(),
  live: z.string().nullable(),
  canEdit: z.boolean(),
  unattended: z.looseObject({ active: z.looseObject({ until: z.string(), signedBy: z.string() }).nullable(), canSign: z.boolean(), problem: z.string().nullable(), scheduled: z.boolean() }),
  approvers: z.array(z.string()),
  kinds: z.array(z.looseObject({ kind: z.string(), label: z.string() })),
  colors: z.array(z.string()),
});

/** `GET /settings/phone/pairings/<id>`: the session's own pairing in progress (contract §7 PairingView; no secrets). */
const phonePairingViewSchema = z.looseObject({
  pairSessionId: z.string(),
  status: z.enum(["awaiting_scan", "awaiting_ready", "awaiting_confirm", "confirming", "finishing", "paired", "cancelled", "expired", "contested", "failed"]),
  expiresAtMs: z.number(),
  confirmCode: z.string().nullable(),
  deviceName: z.string().nullable(),
  deviceId: z.string().nullable(),
  error: z.string().nullable(),
});

export const CONSOLE_RESPONSES = {
  ledgerPage: { route: "GET /ledger?format=json", schema: ledgerPageSchema },
  evidencePack: { route: "GET /t/<task>/evidence?format=json", schema: evidencePackSchema },
  flowView: { route: "GET /flows/<id>?format=json", schema: flowViewSchema },
  phonePairingView: { route: "GET /settings/phone/pairings/<id>", schema: phonePairingViewSchema },
} as const;

export type ConsoleResponseName = keyof typeof CONSOLE_RESPONSES;

/** Check a JSON response just before it is sent; a disagreement is reported, and the payload is returned unchanged. */
export function checkResponse<T>(name: ConsoleResponseName, payload: T, report: ContractReport = toStderr): T {
  const { route, schema } = CONSOLE_RESPONSES[name];
  const parsed = parseContract(schema as z.ZodType, payload);
  if (!parsed.ok) report(route, parsed.issues);
  return payload;
}
