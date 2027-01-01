/**
 * The settings proof inventory (docs/plans/settings-revamp.md §4): for every settings action, the proof its handler
 * already asks for, as data. Only rendering code reads it (settings-kit.ts draws the step-up dialog from it); no
 * handler does, and nothing here changes what a handler proves. `src/settings-kit.test.ts` pins every row against the
 * form contracts (console-api.ts), the route table, and — for one row of each kind — the handler itself over HTTP.
 *
 * Proof kinds, as the handlers implement them (scope.ts, server/guards.ts):
 * - `none`: the session and the form token (CSRF) only.
 * - `step-up`: `authenticateApprover` — a password typed now; an empty field stands in under Passwordless (the
 *   person's own live browser session) and for a one-use identity-provider re-check.
 * - `credential`: `authenticateCredential` — a password typed now, or a one-use identity-provider re-check. Passwordless
 *   never covers it.
 * - `typed-password`: the handler checks the typed password itself (`authenticateAccount`, or an empty field refused
 *   before the check). Neither Passwordless nor an identity-provider re-check stands in.
 * - `typed-now-operator`: a password typed now by an instance operator (widening check access); not even a re-check.
 */
import type { ConsoleFormName } from "./contracts/console-api.js";
import type { FastOwnerAct } from "./owner-mode.js";

type ProofKind = "none" | "step-up" | "credential" | "typed-password" | "typed-now-operator";
/** Who the route table admits (route-table.ts `role`); `handler` notes a narrower check the handler makes itself. */
type ProofRole = "any" | "approver" | "operator";

export type ProofRow = {
  /** Stable id the kit is called with. */
  readonly id: string;
  /** What the person is doing, in words. */
  readonly action: string;
  /** The exact POST paths. */
  readonly routes: readonly string[];
  /** The form contract its handler reads through. */
  readonly form: ConsoleFormName;
  /** The proof field's name, or null when none is read. */
  readonly field: "password" | "token" | null;
  readonly proof: ProofKind;
  /** Only some submissions need the proof (the rest are `none`), in words. */
  readonly when?: string;
  /** Rows that share a route are variants of one handler, each with its own exact proof. A variant with `select`
   * applies exactly when the form carries that hidden value (the kit refuses a form whose hidden terms pick another
   * variant); a variant with `explicit` is named by the caller (a choice the server decides, like widening). */
  readonly select?: { readonly field: string; readonly value: string };
  readonly explicit?: true;
  /** Under Passwordless, does an empty proof field pass? (`accepted` only for step-up.) */
  readonly passwordless: "accepted" | "refused" | "n/a";
  /** Does a one-use identity-provider re-check (empty field after "Confirm with …") pass? */
  readonly sso: "accepted" | "refused" | "n/a";
  readonly role: ProofRole;
  /** A narrower standing the handler checks itself, in words. */
  readonly handlerRole?: string;
  /** Fields that hold a secret that is not the person's proof (never echoed, password managers kept out). */
  readonly secrets: readonly string[];
  /** Fields whose name reads like a credential but hold something else (an id, a bot token…). */
  readonly notProof?: readonly string[];
  /** Every term the handler requires besides the proof: hidden fields carried back unchanged (nonce, digest,
   * fingerprint, the shown project, what a preview showed) and the fields that pick the target (repo, act). */
  readonly terms: readonly string[];
  /** Anything else the handler requires, in words. */
  readonly note?: string;
  /** `once`: the answer shows a new secret one time (a worker's token, an invite link), on its own sensitive document
   * with no script of any kind; it is never shown again (settings plan v2 §3, the 1x column). */
  readonly reveal?: "once";
  /** Fast-mode act that covers this form when `fastOwnerMay(fastAct, principal)` holds (absent for excluded proof-gated acts). */
  readonly fastAct?: FastOwnerAct;
};

const ACCEPT = { passwordless: "accepted", sso: "accepted" } as const;
const CREDENTIAL = { passwordless: "refused", sso: "accepted" } as const;
const TYPED = { passwordless: "refused", sso: "refused" } as const;
const NONE = { passwordless: "n/a", sso: "n/a" } as const;

/** /mode/sign re-derives the digest from the posted terms, so every one rides back. */
const MODE_TERMS = ["nonce", "digest", "expiry", "name", "days", "publication", "auto-approve", "plan-auto", "chat-approve", "repair-auto"] as const;

const CHAT_APPS = [["slack", "Slack", "slack", ["app-token", "bot-token"]], ["teams", "Teams", "teams", ["secret"]], ["discord", "Discord", "discord", ["bot-token"]]] as const;

export const PROOF_INVENTORY: readonly ProofRow[] = [
  // CSRF only.
  { id: "skills-library", action: "Manage plug-ins", routes: ["/settings/skills/library"], form: "skillsLibrary", field: null, proof: "none", ...NONE, role: "approver", secrets: [], terms: ["action", "bundle", "pin", "held"], note: "applying a held update requires the exact installed pin and held commit shown" },
  { id: "quality-default", action: "Set the default quality for new tasks", routes: ["/settings/quality-default"], form: "qualityDefault", field: null, proof: "none", ...NONE, role: "any", secrets: [], terms: [] },
  { id: "notifications", action: "Choose what reaches you", routes: ["/settings/notifications"], form: "notifications", field: null, proof: "none", ...NONE, role: "any", secrets: [], terms: [] },
  { id: "notifications-mute", action: "Mute a project", routes: ["/settings/notifications/mute"], form: "notificationsMute", field: null, proof: "none", ...NONE, role: "any", secrets: [], terms: [] },
  { id: "messaging", action: "Choose the chat app that receives alerts", routes: ["/settings/messaging"], form: "messaging", field: null, proof: "none", ...NONE, role: "any", secrets: [], terms: [] },
  { id: "telegram-digest", action: "Set the Telegram digest", routes: ["/settings/telegram-digest"], form: "telegramDigest", field: null, proof: "none", ...NONE, role: "any", secrets: [], terms: [] },
  { id: "provider-key-clear", action: "Clear an AI provider key", routes: ["/settings/provider-key-clear"], form: "providerKey", field: null, proof: "none", ...NONE, role: "any", secrets: [], terms: [] },
  { id: "email-test", action: "Test email", routes: ["/settings/email-test", "/settings/email-read-test"], form: "email", field: null, proof: "none", ...NONE, role: "any", secrets: [], terms: [] },
  { id: "google-disconnect", action: "Disconnect Google", routes: ["/settings/google/disconnect"], form: "google", field: null, proof: "none", ...NONE, role: "any", secrets: [], terms: [] },
  { id: "appearance", action: "Change the theme or accent", routes: ["/settings/appearance"], form: "appearance", field: null, proof: "none", ...NONE, role: "any", secrets: [], terms: ["quiet"], note: "Remote saves require quiet=1." },
  { id: "chat-approval-confirm", action: "Review approving from chat", routes: ["/settings/chat-approval/confirm", "/settings/chat-approval/off"], form: "chatApproval", field: null, proof: "none", ...NONE, role: "approver", secrets: [], terms: [] },
  { id: "models-rules-off", action: "Turn an earned rule off, stop a trial, say Not now, or turn suggestions off", routes: ["/settings/models/turn-off", "/settings/models/not-now", "/settings/models/suggest-off", "/settings/models/stop"], form: "modelsRules", field: null, proof: "none", ...NONE, role: "operator", secrets: [], terms: [] },
  ...CHAT_APPS.map(([app, name, form]): ProofRow => ({ id: `${app}-alerts`, action: `Send alerts to ${name}`, routes: [`/settings/${app}/alerts`], form, field: null, proof: "none", ...NONE, role: "approver", secrets: [], terms: [] })),

  // Step-up: a password typed now, the Passwordless session, or a one-use re-check.
  { id: "permission-default", action: "Start new tasks with Full access", routes: ["/settings/permission-default"], form: "permissionDefault", field: "password", proof: "credential", when: "only when widening to Full access", ...CREDENTIAL, role: "any", secrets: [], terms: [] },
  { id: "spend-budget", action: "Set a monthly limit", routes: ["/spend/budget"], form: "spendBudget", field: "password", proof: "step-up", ...ACCEPT, role: "operator", secrets: [], terms: [] },
  { id: "openrouter-key-keep", action: "Choose which OpenRouter key to keep", routes: ["/settings/openrouter-key/keep"], form: "openRouterKeyKeep", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", secrets: [], terms: [] },
  { id: "models-agent", action: "Change which model does each job", routes: ["/settings/models/agent"], form: "modelsChange", field: "password", proof: "step-up", ...ACCEPT, fastAct: "models", role: "operator", secrets: [], terms: ["scope", "digest"] },
  { id: "models-rules", action: "Accept a suggested model, try a cheaper one, keep a paused rule, or turn suggestions on", routes: ["/settings/models/accept", "/settings/models/keep", "/settings/models/suggest-on", "/settings/models/try"], form: "modelsRules", field: "password", proof: "step-up", ...ACCEPT, fastAct: "models", role: "operator", secrets: [], terms: ["scope", "id", "rule"], note: "the rule door re-proves the session and its generation in the write" },
  { id: "models-apply", action: "Switch models or re-route waiting tasks", routes: ["/settings/models/apply"], form: "modelsChange", field: "password", proof: "step-up", ...ACCEPT, fastAct: "models", role: "operator", secrets: [], terms: ["scope", "digest", "change"], note: "plus the previewed switch and to" },
  ...([
    ["policy", "Change the policy", "policy", "operator"],
    ["approval", "Change approval rules", "approval", "operator"],
    ["request-limits", "Change request limits", "requestLimits", "operator"],
    ["retention", "Change retention", "retention", "operator"],
    ["backups", "Change backups", "backups", "operator"],
    ["data", "Download everything", "data", "operator"],
  ] as const).map(([path, action, form, role]): ProofRow => ({ id: path, action, routes: [`/settings/${path}`], form, field: "password", ...(path === "backups" || path === "data" ? { proof: "step-up", ...ACCEPT } as const : { proof: "credential", ...CREDENTIAL } as const), role, secrets: [], terms: path === "approval" ? ["repo"] : [] })),
  { id: "pull-requests", action: "Change pull-request settings, or turn them off", routes: ["/settings/pull-requests"], form: "pullRequests", field: "password", proof: "step-up", ...ACCEPT, role: "any", handlerRole: "an approver of the project", secrets: [], terms: ["repo", "act"] },
  { id: "pull-requests-on", action: "Turn pull requests on", routes: ["/settings/pull-requests"], select: { field: "act", value: "on" }, form: "pullRequests", field: "password", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "an approver of the project", secrets: [], terms: ["repo", "act", "github", "base"], note: "`github` and `base` are what the page showed; the handler checks again and refuses a difference" },
  { id: "checks", action: "Change checks", routes: ["/settings/checks"], form: "checks", field: "password", proof: "step-up", ...ACCEPT, role: "any", handlerRole: "an approver of the project", secrets: [], terms: ["repo", "act"] },
  { id: "monitoring", action: "Change monitoring", routes: ["/settings/monitoring"], form: "monitoring", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", secrets: ["header-value"], terms: [] },
  { id: "updates", action: "Update Toolroll", routes: ["/settings/updates", "/settings/updates/seen", "/settings/updates/cancel", "/settings/updates/rollback"], form: "updates", field: "password", proof: "step-up", ...ACCEPT, role: "operator", secrets: [], terms: [] },
  { id: "app-folders", action: "Deep check app folders", routes: ["/settings/storage/deep-check"], form: "appFolders", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", secrets: [], terms: [] },
  { id: "storage-cleanup", action: "Choose when checkouts are removed", routes: ["/settings/storage"], form: "storage", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", secrets: [], terms: [] },
  { id: "storage-clean", action: "Clean up checkouts", routes: ["/settings/storage/clean"], form: "storage", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", secrets: [], terms: ["preview"], note: "`preview` is the digest of what the page showed; a changed list is refused" },
  { id: "tasks-put-away", action: "Put away old tasks", routes: ["/work/put-away"], form: "tasksPutAway", field: "password", proof: "credential", ...CREDENTIAL, role: "approver", secrets: [], terms: ["digest", "days", "task"], note: "`digest` is the preview the page showed; a changed list, or a ticked task outside it, is refused" },
  { id: "storage-discard", action: "Discard a checkout", routes: ["/settings/storage/discard"], form: "storage", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", secrets: [], terms: ["path"] },
  { id: "project-live-view", action: "Show agents' commands and output", routes: ["/settings/project/live-view"], form: "projectLiveView", field: "password", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "the sole owner for all projects, an approver for one project, or an operator to turn the default off", when: "only to show commands, including when returning to an enabled default", secrets: [], terms: ["repo", "act", "nonce"] },
  { id: "project-delete", action: "Delete a project", routes: ["/settings/project/delete"], form: "projectDelete", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", secrets: [], terms: ["repo", "step"], note: "the project's name typed too" },
  { id: "tools-connect", action: "Connect a tool", routes: ["/settings/tools/connect"], form: "toolsConnect", field: "password", proof: "credential", ...CREDENTIAL, role: "approver", secrets: [], terms: ["repo", "shown"], note: "`shown` is the project the page showed (a post from another project is refused), not a digest" },
  { id: "tools-change", action: "Change a project's tools", routes: ["/settings/tools/change"], form: "toolsChange", field: "password", proof: "credential", when: "only to add a tool (catalog, custom, import) or set a secret", ...CREDENTIAL, role: "approver", secrets: ["value"], terms: ["repo", "shown", "action"] },
  ...CHAT_APPS.map(([app, name, form]): ProofRow => ({ id: `${app}-close`, action: `Unpair or disconnect ${name}`, routes: [`/settings/${app}/unpair`, `/settings/${app}/disconnect`], form, field: "password", proof: "credential", ...CREDENTIAL, role: "approver", secrets: [], terms: [] })),
  { id: "telegram-unpair", action: "Unpair your phone from Telegram", routes: ["/settings/telegram/unpair"], form: "telegramPair", field: "password", proof: "credential", ...CREDENTIAL, role: "approver", secrets: [], terms: [] },
  { id: "people-close", action: "Cancel an invite or remove a person", routes: ["/people/invite-revoke", "/people/revoke"], form: "peopleRevoke", field: "token", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "an approver", secrets: [], terms: [] },
  { id: "project-setup", action: "Approve project setup", routes: ["/control/setup-approve"], form: "projectSetup", field: "token", proof: "step-up", ...ACCEPT, role: "any", handlerRole: "an approver of the project; models for a new installation need an instance operator", secrets: [], terms: ["repo", "nonce", "fingerprint", "provider", "model", "command", "seconds"], note: "the nonce is spent before the password is checked: after a refusal, review again; the reviewed inputs are previewed again and must match the fingerprint" },
  { id: "project-instructions", action: "Add the agent instructions", routes: ["/control/instructions-approve"], form: "projectSetup", field: "token", proof: "step-up", ...ACCEPT, role: "any", handlerRole: "an approver of the project", secrets: [], terms: ["repo", "nonce", "fingerprint"], note: "the nonce is spent before the password is checked" },
  { id: "runner-retire", action: "Retire a computer that builds", routes: ["/fleet/runner/retire"], form: "runnerRetire", field: "token", proof: "step-up", ...ACCEPT, role: "any", handlerRole: "an approver, from a browser", secrets: [], terms: ["name"] },
  { id: "local-mode-off", action: "Turn off local mode", routes: ["/settings/local-mode/off"], form: "localModeOff", field: "password", proof: "step-up", ...ACCEPT, role: "operator", handlerRole: "a full session (never the local owner)", secrets: [], terms: [] },
  { id: "mode-sign", action: "Sign an operating mode", routes: ["/mode/sign"], form: "mode", field: "token", proof: "step-up", ...ACCEPT, fastAct: "mode-sign", role: "any", handlerRole: "an approver of the project", secrets: [], terms: MODE_TERMS },
  { id: "mode-sign-chat-approve", action: "Sign an operating mode that lets your chat app approve", routes: ["/mode/sign"], select: { field: "chat-approve", value: "1" }, form: "mode", field: "token", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "an approver of the project", secrets: [], terms: MODE_TERMS },
  { id: "mode-sign-repair", action: "Sign an operating mode that repairs failed checks by itself", routes: ["/mode/sign"], select: { field: "repair-auto", value: "1" }, form: "mode", field: "token", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "an approver of the project", secrets: [], terms: MODE_TERMS },

  // Credential acts: a password typed now or a one-use re-check; never Passwordless.
  { id: "install-solo", action: "Say it's just you", routes: ["/settings/install-mode/solo"], form: "justMe", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", handlerRole: "a full session (never the local owner)", secrets: [], terms: [] },
  { id: "owner-mode-fast", action: "Switch to Fast mode", routes: ["/settings/owner-mode"], form: "ownerMode", field: "password", proof: "credential", when: "only when switching to Fast mode (switching to Secure needs nothing)", ...CREDENTIAL, role: "operator", handlerRole: "a full session (never the local owner)", secrets: [], terms: ["mode"] },
  { id: "flexible-switch", action: "Turn interactive agent threads off", routes: ["/settings/flexible"], form: "flexibleSwitch", field: "password", proof: "step-up", ...ACCEPT, role: "operator", secrets: [], terms: ["enabled"] },
  // On relays the person's Claude sign-in to agents: a credential act, solo included.
  { id: "flexible-switch-on", action: "Turn interactive agent threads on", routes: ["/settings/flexible"], select: { field: "enabled", value: "on" }, form: "flexibleSwitch", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", handlerRole: "a full session (never the local owner)", secrets: [], terms: ["enabled"] },
  // Your own Claude sign-in for threads: saving it is a credential act (its token is a secret, never the proof); checking
  // it again and removing it are the ordinary step-up (an instance operator may remove anyone's, never read or set one).
  { id: "flexible-sign-in", action: "Save your Claude sign-in for threads", routes: ["/settings/flexible-sign-in"], form: "flexibleSignIn", field: "password", proof: "credential", ...CREDENTIAL, role: "approver", handlerRole: "a full session, for themselves only", secrets: ["token"], notProof: ["token"], terms: [] },
  { id: "flexible-sign-in-check", action: "Check your Claude sign-in for threads again", routes: ["/settings/flexible-sign-in-check"], form: "flexibleSignInCheck", field: "password", proof: "step-up", ...ACCEPT, role: "approver", secrets: [], terms: [] },
  { id: "flexible-sign-in-clear", action: "Remove a Claude sign-in for threads", routes: ["/settings/flexible-sign-in-clear"], form: "flexibleSignInClear", field: "password", proof: "step-up", ...ACCEPT, role: "any", handlerRole: "that person, or an instance operator", secrets: [], terms: ["person"] },
  { id: "task-sizing", action: "Turn task sizing by a quick model call on or off", routes: ["/settings/task-sizing"], form: "taskSizing", field: "password", proof: "step-up", ...ACCEPT, role: "operator", secrets: [], terms: ["enabled", "sizer"] },
  // Solo or team (Codex round 2): saving a credential is a credential act, solo or not.
  { id: "provider-key", action: "Save an AI provider key", routes: ["/settings/provider-key"], form: "providerKey", field: "password", proof: "credential", ...CREDENTIAL, role: "any", secrets: ["value"], terms: [] },
  { id: "telegram-token", action: "Save the Telegram bot token", routes: ["/settings/telegram-token"], form: "telegramToken", field: "password", proof: "credential", ...CREDENTIAL, role: "any", secrets: ["token"], notProof: ["token"], terms: [] },
  { id: "onepassword", action: "Change the 1Password service account", routes: ["/settings/1password"], form: "onePassword", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", secrets: ["token"], notProof: ["token"], terms: ["remove"] },
  { id: "email", action: "Set up email", routes: ["/settings/email"], form: "email", field: "token", proof: "credential", ...CREDENTIAL, role: "any", secrets: ["password"], notProof: ["password"], terms: [] },
  { id: "google", action: "Connect Google", routes: ["/settings/google"], form: "google", field: "password", proof: "credential", ...CREDENTIAL, role: "any", secrets: ["clientSecret"], terms: [] },
  { id: "passwordless-on", action: "Turn Passwordless on", routes: ["/settings/passwordless"], form: "passwordless", field: "password", proof: "credential", when: "only to turn it on (off needs nothing)", ...CREDENTIAL, role: "operator", secrets: [], terms: [] },
  { id: "sign-in", action: "Change sign-in (SSO)", routes: ["/settings/sign-in"], form: "signIn", field: "password", proof: "credential", when: "every action except Test", ...CREDENTIAL, role: "operator", secrets: ["client-secret"], terms: [] },
  { id: "project-flexible", action: "Turn on Flexible", routes: ["/settings/project/flexible"], form: "projectFlexible", field: "password", proof: "credential", when: "only to turn it on (lowering and turning off need nothing)", ...CREDENTIAL, role: "approver", handlerRole: "an approver of the project", secrets: [], terms: ["repo", "action", "digest"], note: "`digest` is the terms the page showed; the handler rebuilds them and refuses a difference" },
  { id: "fast-approvals", action: "Change Fast approvals", routes: ["/settings/fast-approvals"], form: "fastApprovals", field: "password", proof: "credential", ...CREDENTIAL, role: "operator", secrets: [], terms: ["digest"] },
  { id: "release-approval", action: "Approve releases automatically", routes: ["/settings/release-approval"], form: "releaseApproval", field: "password", proof: "credential", when: "only to approve automatically (Ask me needs nothing)", ...CREDENTIAL, role: "approver", handlerRole: "an approver of the project", secrets: [], terms: ["repo"] },
  { id: "computer-use", action: "Allow computer use", routes: ["/settings/computer-use/apps"], form: "computerUse", field: "password", proof: "credential", when: "only to add an app or enable a project", ...CREDENTIAL, role: "operator", secrets: [], terms: ["repo", "app", "action"] },
  { id: "auto-finish", action: "Finish green results automatically", routes: ["/settings/auto-finish"], form: "autoFinish", field: "password", proof: "credential", when: "only to turn it on (off needs nothing)", ...CREDENTIAL, role: "approver", handlerRole: "an approver of the project", secrets: [], terms: ["repo"] },
  { id: "project-network", action: "Change what builds may reach", routes: ["/settings/project/network"], form: "projectNetwork", field: "password", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "an approver of the project", secrets: [], terms: ["repo", "request", "digest"], note: "with `request`, an agent's request: `digest` is the terms the page showed; the handler rebuilds them from the setting now and refuses a difference" },
  { id: "project-fallback", action: "Change a project's fallback agents", routes: ["/settings/project/fallback"], form: "projectFallback", field: "password", proof: "credential", ...CREDENTIAL, fastAct: "project-fallback", role: "any", handlerRole: "an approver of the project", secrets: [], terms: [], note: "in Fast mode the owner's session covers the agents, clearing them and turning paid fallback off; turning paid fallback on uses project-fallback-paid" },
  { id: "project-fallback-paid", action: "Turn on paid fallback agents", routes: ["/settings/project/fallback"], explicit: true, form: "projectFallback", field: "password", proof: "credential", when: "only to turn paid fallback on", ...CREDENTIAL, role: "any", handlerRole: "an approver of the project", secrets: [], terms: [], note: "the server decides from the stored grant whether a save turns paid fallback on; in Fast mode a form that can turn it on asks for this proof" },
  { id: "project-writes", action: "Change where builds may write", routes: ["/settings/project/writes"], form: "projectWrites", field: "password", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "an approver of the project", secrets: [], terms: ["repo"] },
  { id: "project-sandbox", action: "Change a project's sandbox", routes: ["/settings/project/sandbox"], form: "projectSandbox", field: "password", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "an approver of the project", secrets: [], terms: ["repo"] },
  { id: "project-turbo", action: "Change Turbo mode", routes: ["/settings/project/turbo"], form: "projectTurbo", field: "password", proof: "credential", when: "to turn on or off or add a scope", ...CREDENTIAL, role: "approver", handlerRole: "an approver of the project", secrets: [], terms: ["repo", "version", "action", "scope"] },
  { id: "project-lead-plans", action: "Let the lead approve build plans", routes: ["/settings/project/lead-plans"], form: "projectLeadPlans", field: "password", proof: "credential", when: "only to turn it on (turning off needs nothing)", ...CREDENTIAL, role: "approver", handlerRole: "an approver of the project", secrets: [], terms: ["repo"] },
  { id: "project-check-access", action: "Narrow how far checks reach", routes: ["/settings/project/check-access"], form: "projectCheckAccess", field: "password", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "an approver of the project", secrets: [], terms: ["repo"], note: "for a form that can only narrow; one that offers a wider level uses project-check-access-widen" },
  { id: "project-check-access-widen", action: "Widen how far checks reach", routes: ["/settings/project/check-access"], explicit: true, form: "projectCheckAccess", field: "password", proof: "typed-now-operator", ...TYPED, role: "any", handlerRole: "an instance operator", secrets: [], terms: ["repo"], note: "the server decides whether a choice widens; a form offering any wider level asks for this proof" },
  ...CHAT_APPS.map(([app, name, form, secrets]): ProofRow => ({ id: `${app}-open`, action: `Connect or pair ${name}`, routes: [`/settings/${app}/connect`, `/settings/${app}/pair`], form, field: "password", proof: "credential", ...CREDENTIAL, role: "approver", secrets, terms: [] })),
  { id: "sessions-token", action: "Make or revoke an API token", routes: ["/settings/sessions"], form: "sessions", field: "password", proof: "credential", when: "to make or revoke a token", ...CREDENTIAL, role: "any", secrets: [], notProof: ["token"], terms: [], reveal: "once", note: "`token` here names an API token to revoke" },
  { id: "passkey-options", action: "Add a sign-in passkey", routes: ["/settings/passkeys/options"], form: "passkeyOptions", field: "password", proof: "typed-password", ...TYPED, role: "any", secrets: [], terms: [] },
  { id: "passkey-remove", action: "Remove a sign-in passkey", routes: ["/settings/passkeys/remove"], form: "passkeyRemove", field: "password", proof: "typed-password", ...TYPED, role: "any", secrets: [], terms: ["credential"] },
  { id: "people-invite", action: "Invite someone", routes: ["/people/invite"], form: "peopleInvite", field: "token", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "an approver", secrets: [], terms: [], reveal: "once" },
  // Builders (settings plan v2 §3, Computers): registering a computer mints its worker credential, shown once.
  { id: "runner-register", action: "Register a computer that builds", routes: ["/fleet/runner/register"], form: "runnerRegister", field: "token", proof: "credential", ...CREDENTIAL, role: "any", handlerRole: "an approver, from a browser", secrets: [], terms: ["nonce"], reveal: "once", note: "`token` is the person's own password; `nonce` is the register document's one-use form token (spent before the password is checked: after a refusal, register again from the document); the worker's new token is shown once on the answer and only its hash is kept" },
  { id: "people-projects", action: "Change a person's projects", routes: ["/people/projects"], form: "peopleProjects", field: "token", proof: "credential", ...CREDENTIAL, role: "operator", secrets: [], terms: ["name"] },

  // A typed password, checked by the handler itself.
  { id: "phone-access", action: "Turn phone access on or off", routes: ["/settings/phone/access"], form: "phoneAccess", field: "password", proof: "typed-password", ...TYPED, role: "operator", secrets: [], terms: ["act"], note: "turning access on (or connecting from anywhere) stays proof-gated in every mode; turning it off uses phone-access-off" },
  { id: "phone-access-off", action: "Turn phone access off", routes: ["/settings/phone/access"], explicit: true, form: "phoneAccess", field: "password", proof: "typed-password", ...TYPED, role: "operator", secrets: [], terms: ["act"] },
  { id: "phone-terminal", action: "Change terminal access on a paired phone", routes: ["/settings/phone/terminals"], form: "phoneTerminal", field: "password", proof: "typed-password", ...TYPED, role: "operator", secrets: [], terms: ["device", "deviceName", "account", "project", "principal", "revision", "before", "previousRelay", "level", "relay", "exceptions"] },
  { id: "phone-approvals", action: "Change how often a paired phone asks for its passkey", routes: ["/settings/phone/approvals"], form: "phoneApprovals", field: "password", proof: "typed-password", ...TYPED, role: "approver", secrets: [], terms: ["device", "minutes"] },
  { id: "phone-remove", action: "Remove a paired phone", routes: ["/settings/phone/remove"], form: "phoneRemove", field: "password", proof: "typed-password", ...TYPED, role: "approver", secrets: [], terms: ["device"] },
  { id: "phone-pair", action: "Pair an iPhone with Toolroll", routes: ["/settings/phone/pair"], form: "phonePair", field: "password", proof: "typed-password", ...TYPED, role: "approver", secrets: [], terms: [] },
  { id: "phone-passkey-enable", action: "Enable passkey approvals on iPhone", routes: ["/settings/phone/passkey/enable"], form: "phonePasskeyEnable", field: "password", proof: "typed-password", ...TYPED, role: "approver", secrets: [], terms: [] },
  { id: "phone-passkey-revoke", action: "Revoke a phone passkey", routes: ["/settings/phone/passkey/revoke"], form: "phonePasskeyRevoke", field: "password", proof: "typed-password", ...TYPED, role: "approver", secrets: [], terms: ["credential"] },
  { id: "phone-passkey-window", action: "Change the passkey prompt for phone approvals", routes: ["/settings/phone/passkey/window"], form: "phonePasskeyWindow", field: "password", proof: "typed-password", ...TYPED, role: "operator", secrets: [], terms: ["window"] },
  { id: "telegram-pair", action: "Pair your phone with Telegram", routes: ["/settings/telegram/pair"], form: "telegramPair", field: "password", proof: "typed-password", ...TYPED, role: "approver", secrets: [], terms: [] },
  { id: "chat-approval-save", action: "Turn on approving from chat", routes: ["/settings/chat-approval/save"], form: "chatApproval", field: "token", proof: "typed-password", ...TYPED, role: "approver", secrets: [], terms: ["nonce", "digest", "scope", "full-access", "cap-usd"] },
  { id: "push-subscribe", action: "Get alerts on this device", routes: ["/push/subscribe"], form: "pushSubscribe", field: "token", proof: "typed-password", ...TYPED, role: "any", handlerRole: "an approver", secrets: [], terms: ["endpoint", "p256dh", "auth"] },
  { id: "lead-config", action: "Set up the lead's model and its own key", routes: ["/chat/config"], form: "chatConfig", field: "token", proof: "typed-password", ...TYPED, role: "any", handlerRole: "an approver", secrets: ["key"], terms: [] },
];

const BY_ID = new Map(PROOF_INVENTORY.map(row => [row.id, row]));

/** One row by id; throws on an unknown id (a rendering bug, never a request's input). */
export function proofRow(id: string): ProofRow {
  const row = BY_ID.get(id);
  if (row === undefined) throw new Error(`no proof inventory row ${id}`);
  return row;
}
