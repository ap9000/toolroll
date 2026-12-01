/**
 * Pure non-HTML settings view models, constants, and projections extracted from
 * `src/server/render-{settings,projects,people}.ts` and the settings `*-ui.ts` modules.
 */
import { homedir } from "node:os";
import type { FlexibleSettingsView } from "./agent-thread/guards.js";
import type { NetworkRequestTerms } from "./agent-network-request.js";
import type { LedgerEntry } from "./action-ledger.js";
import type { ApprovalRules } from "./approval-policy.js";
import type { BrowserLimitTile, BrowserLimits, BrowserPhoneCard, BrowserUpdates, BrowserUsageChip } from "./browser-workspace.js";
import type { CheckAccess } from "./check-access.js";
import type { CheckLevel } from "./check-levels.js";
import { SETTINGS_GROUPS, type ApprovalFacts } from "./design/kit.js";
import { flagsOf, groupHref, groupTitle, money, needsByGroup, settingsNeeds, type NeedsFacts, type NeedsItem } from "./settings-shared.js";
import type { ProjectNetwork } from "./egress.js";
import type { FallbackSetting } from "./fallback.js";
import { describeCapability, type Gap } from "./gaps.js";
import type { InstallMethod } from "./install-method.js";
import type { ModelOption, RuntimeState, SeenModel, WatchState } from "./model-catalog.js";
import type { MonitoringSettings } from "./monitoring-settings.js";
import { START_BUILDER_HREF } from "./needs-you.js";
import type { OidcSettings } from "./oidc.js";
import type { SavedPolicy } from "./policy.js";
import type { ProjectHoldings } from "./project-delete.js";
import type { ProjectSandbox } from "./project-sandbox.js";
import type { FoundTool, ProjectTool, ToolSpec } from "./project-tools.js";
import { projectName } from "./project.js";
import { windowLabel } from "./provider-limits.js";
import type { Publishing, PublishingPlan } from "./pull-request-flow.js";
import type { QualityMode } from "./quality.js";
import { latestVersionNow } from "./releases.js";
import type { RetentionCount, RetentionKind, RetentionPeriods } from "./retention.js";
import type { SavingsReport } from "./route-savings.js";
import { isAlive as runnerAlive } from "./runner.js";
import type { UnattendedPermissionMode } from "./scope.js";
import { HUB_ANCHORS } from "./settings-anchors.js";
import type { SpendReport } from "./spend-report.js";
import { usd, type BudgetState } from "./spend.js";
import type {
  BackupRun,
  BackupSettings,
  Capability,
  LiveBackupState,
  MonitoringStatus,
  ResultScreenshots,
  Store,
  VerifyCommand,
} from "./store.js";
import { taskLinkOf } from "./task-link.js";
import type { ProjectPeek } from "./task-projection.js";
import type { TokenSource } from "./telegram.js";
import type { RuntimeUpdateJournal } from "./toolroll-update.js";
import type { WritesMode } from "./writes-mode.js";

export { HUB_ANCHORS };

// ---- Backups ------------------------------------------------------------------------------------------------------

/** The schedules on offer and the most copies kept. */
export const BACKUP_EVERY_HOURS = [1, 6, 12, 24] as const;
/** The continuous copy's choices, in minutes (0: off is its own choice). */
export const LIVE_EVERY = [1, 5, 15, 30] as const;
export const MAX_KEEP = 100;

export type BackupView = {
  settings: BackupSettings;
  folder: string;
  defaultFolder: string;
  runs: BackupRun[];
  csrf: string;
  now: Date;
  /** The continuous copy (live-backup.ts): its settings, latest verified copy and folder. */
  live?: {
    state: LiveBackupState;
    folder: string;
    defaultFolder: string;
    /** The newest copy in the folder (quick-checked ones aren't the recorded latest, which only fully checked ones are). */
    newest?: { madeAt: string; check: "integrity" | "quick" } | null;
  };
};

// ---- Limits -------------------------------------------------------------------------------------------------------

const PROVIDER_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };
/** Plan names worth showing; anything else (an internal billing name) is left off. */
const PLAN_NAMES: Record<string, string> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  max: "Max",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

/** "in 25 min", "in 2 h 10 min", or a day and hour ("Fri 11 PM") beyond a day. */
export function resetWords(resetsAt: string, now: Date): string {
  const minutes = Math.max(1, Math.round((Date.parse(resetsAt) - now.getTime()) / 60_000));
  if (minutes < 60) return `in ${minutes} min`;
  if (minutes < 24 * 60) return `in ${Math.floor(minutes / 60)} h${minutes % 60 === 0 ? "" : ` ${minutes % 60} min`}`;
  return new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "numeric" }).format(new Date(resetsAt)).replace(",", "");
}

const ago = (iso: string, now: Date) => {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60_000));
  return minutes < 60 ? `${minutes}m ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
};

const toneOf = (percent: number, reached: boolean): BrowserLimitTile["tone"] =>
  reached || percent >= 100 ? "danger" : percent >= 80 ? "warning" : "neutral";

export function limitsView(
  windows: readonly {
    provider: string;
    window: string;
    usedPercent: number;
    windowMinutes: number | null;
    resetsAt: string | null;
    reached: boolean;
    plan: string | null;
    observedAt: string;
  }[],
  budgets: readonly BudgetState[],
  names: { project: (repo: string) => string; subagent: (id: number) => string },
  now: Date,
): BrowserLimits | null {
  const tiles: BrowserLimitTile[] = [];
  for (const one of windows) {
    // A window that has turned over since the reading starts again from nothing.
    const turned = one.resetsAt !== null && Date.parse(one.resetsAt) <= now.getTime();
    const percent = turned ? 0 : one.usedPercent;
    const reached = !turned && one.reached;
    const stale = now.getTime() - Date.parse(one.observedAt) > 30 * 60_000;
    const provider = PROVIDER_NAMES[one.provider] ?? one.provider;
    const plan = one.plan === null ? "" : Object.hasOwn(PLAN_NAMES, one.plan.toLowerCase()) ? ` ${PLAN_NAMES[one.plan.toLowerCase()]}` : "";
    tiles.push({
      key: `${one.provider}:${one.window}`,
      name: `${provider}${plan}`,
      window: windowLabel(one.window, one.windowMinutes),
      value: String(Math.round(percent)),
      unit: "%",
      percent,
      tone: toneOf(percent, reached),
      marks: [],
      href: null,
      detail: turned
        ? "New window"
        : `${reached ? "Used up · resets" : "Resets"} ${one.resetsAt === null ? "later" : resetWords(one.resetsAt, now)}${stale ? ` · read ${ago(one.observedAt, now)}` : ""}`,
      title: `${provider} said this ${ago(one.observedAt, now)}`,
    });
  }
  for (const budget of budgets) {
    const over = budget.spentMicrousd >= budget.limitMicrousd;
    const name =
      budget.scope === "installation"
        ? "Everything"
        : budget.scope === "project"
          ? names.project(budget.key)
          : budget.scope === "subagent"
            ? names.subagent(Number(budget.key))
            : budget.key;
    tiles.push({
      key: `budget:${budget.id}`,
      name,
      window: "Budget",
      value: usd(budget.spentMicrousd),
      unit: `of ${usd(budget.limitMicrousd)}`,
      percent: budget.percent,
      tone: over ? (budget.hardStop ? "danger" : "warning") : budget.percent >= 80 ? "warning" : "neutral",
      marks: [50, 80],
      href: "/spend",
      detail: over && budget.hardStop ? "Used up · API work waits" : budget.hardStop ? "Stops API work at 100%" : "Alerts only",
      title: `This month's spend billed to API keys${budget.unpriced > 0 ? `; ${budget.unpriced} without a price` : ""}`,
    });
  }
  return tiles.length === 0 ? null : { tiles };
}

/** One short reset: "3h", "25 min", or "Fri 11 PM". */
const shortReset = (resetsAt: string, now: Date) => {
  const minutes = Math.max(1, Math.round((Date.parse(resetsAt) - now.getTime()) / 60_000));
  return minutes < 60 ? `${minutes} min` : minutes < 24 * 60 ? `${Math.round(minutes / 60)}h` : resetWords(resetsAt, now);
};

export function usageChipOf(windows: Parameters<typeof limitsView>[0], now: Date): BrowserUsageChip | null {
  const expired = (one: (typeof windows)[number]) => one.resetsAt !== null && Date.parse(one.resetsAt) <= now.getTime();
  const rank = (one: (typeof windows)[number]) => (expired(one) ? -1_000 : 0) + one.usedPercent + (one.reached && !expired(one) ? 1_000 : 0);
  const top = [...windows].sort((a, b) => rank(b) - rank(a))[0];
  if (top === undefined) return null;
  const old = expired(top);
  const stale = old || now.getTime() - Date.parse(top.observedAt) > 30 * 60_000;
  const reset = old ? "window reset" : top.resetsAt === null || top.windowMinutes === null ? "resets: unknown" : `resets ${shortReset(top.resetsAt, now)}`;
  const text = `${PROVIDER_NAMES[top.provider] ?? top.provider} ${windowLabel(top.window, top.windowMinutes)} · ${Math.round(top.usedPercent)}% · ${reset}${stale ? ` · as of ${ago(top.observedAt, now)}` : ""}`;
  return { text, tone: old ? "neutral" : toneOf(top.usedPercent, top.reached), stale, href: "/", title: `What the providers last reported: ${text}` };
}

export function spendLineOf(
  items: readonly { at: string; microusd: number | null }[],
  windows: readonly { usedPercent: number; resetsAt: string | null; reached: boolean }[],
  now: Date,
): { todayUsd: number; planPercent: number | null } {
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const micro = items.reduce((sum, one) => {
    const at = Date.parse(one.at);
    return Number.isFinite(at) && at >= dayStart && at <= now.getTime() ? sum + (one.microusd ?? 0) : sum;
  }, 0);
  const current = windows.filter(one => one.resetsAt === null || Date.parse(one.resetsAt) > now.getTime());
  const top = current.reduce<number | null>((max, one) => Math.max(max ?? 0, one.reached ? 100 : one.usedPercent), null);
  return { todayUsd: Math.round(micro / 10_000) / 100, planPercent: top === null ? null : Math.round(Math.min(100, Math.max(0, top))) };
}

// ---- Settings groups / overview / mode / people -------------------------------------------------------------------

export type SettingsGroup = "hub" | "agents" | "alerts" | "approval" | "projects" | "access" | "system";
export const GROUP_PATHS: Readonly<Record<string, SettingsGroup>> = {
  "/settings": "hub",
  "/settings/agents": "agents",
  "/settings/alerts": "alerts",
  "/settings/projects": "projects",
  "/settings/access": "access",
  "/settings/system": "system",
};

type Tone = "ok" | "warn" | "off" | "neutral";
export type ProviderFacts = {
  provider: string;
  name: string;
  tone: Tone;
  words: string;
  connection: { words: string; facts: string } | null;
  usage: string;
  envName: string;
  subscriptionCapable: boolean;
  mode: "subscription" | "api-key";
  set: boolean;
};
export type WorkerFacts = {
  name: string;
  tone: "ok" | "warn" | "off";
  state: string;
  capacity: number;
  busy: number;
  running: { taskId: string; title: string; href: string; project: string | null }[];
};
export type EmailFacts = {
  set: boolean;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  from: string;
  imapHost: string;
  imapPort: number;
  google: { connected: string | null; clientId: string; redirect: string | null };
};

export type SettingsFacts = {
  name: string;
  approver: boolean;
  operator: boolean;
  browser: boolean;
  installation: boolean;
  said: string | null;
  problem: string | null;
  theme: "system" | "light" | "dark";
  accent: string;
  version: string | null;
  permission: { mode: UnattendedPermissionMode; canManage: boolean; changed: string | null } | null;
  quality: { mode: QualityMode; canManage: boolean; changed: string | null } | null;
  providers: ProviderFacts[] | null;
  workers: WorkerFacts[] | null;
  updates: BrowserUpdates | null;
  firstResult: string | null;
  chat: { mode: "quiet" | "all"; digestAt: string | null; screenshots?: ResultScreenshots; projects?: { repo: string; name: string; muted: boolean }[] } | null;
  messaging: { channel: string | null; implicit: boolean; configured: string[]; legacyWarning?: string } | null;
  push: { available: boolean; devices: { id: number; words: string; state: "ok" | "failing" | "expired"; removable: boolean }[] } | null;
  digest: { every: string; held: string | null } | null;
  telegram: { state: string; current: string; delivery: string | null; failing: boolean };
  email: EmailFacts | null;
  phone: BrowserPhoneCard | null;
  projects: { repo: string; name: string }[];
  people: { approvers: string[]; viewers: string[]; invites: number } | null;
  passwordless: boolean | null;
  sso: string | null;
  access: { sessions: number; tokens: number };
  backup: { failed: boolean; words: string } | null;
  local?: { owner: boolean; passwordSet: boolean; canTurnOff: boolean } | null;
  advanced?: { on: boolean; canChange: boolean; modeActive?: boolean };
  projectsFolder?: ProjectsFolderFacts | null;
};

export type ProjectsFolderFacts = {
  folders: readonly { path: string; shown: string }[];
};

export { flagsOf, groupHref, groupTitle, needsByGroup, settingsNeeds, type NeedsFacts, type NeedsItem };

export type ModePageView = {
  project: string;
  name: string;
  maxDays: number;
  approver: boolean;
  hasMergeGrant: boolean;
  said: string | null;
  problem: string | null;
  live: { name: string; signedBy: string; until: string; words: string[] } | null;
};

export type PersonView = {
  name: string;
  you: boolean;
  approver: boolean;
  projects: readonly string[] | null;
  projectNames: string;
  revoked: string | null;
  seen: string;
  joined: string;
  activity: string;
  acts: string[];
  threadSignIn: boolean;
};

export type PeopleView = {
  operator: boolean;
  you: string;
  said: string | null;
  problem: string | null;
  people: PersonView[];
  invites: { id: number; role: "approver" | "viewer"; projects: string; from: string; expires: string; attempts: number }[];
  projects: { repo: string; name: string }[];
  openProject: string | null;
  filers: { name: string; words: string }[];
};

// ---- Spend --------------------------------------------------------------------------------------------------------

export const NOT_COUNTED: readonly string[] = [
  "Sizing a new task (Claude or OpenRouter)",
  "Memory checks that read finished chat sessions",
  "Coding sessions in Code",
  "A flow draft that failed",
  "A Sort step that failed before saving its answer",
];

export type LimitRowView = { target: string; label: string; budget: BudgetState | null; spentMicrousd: number };
export type LimitEdit = { target: string; usd?: string | null; stop?: boolean | null; fieldError?: string | null; problem?: string | null };

export type SpendView = {
  month: string;
  previous: string;
  next: string | null;
  report: SpendReport;
  budgets: BudgetState[] | null;
  unlimited?: LimitRowView[];
  targets?: { value: string; label: string; group: "People" | "Subagents" }[];
  windows: BrowserLimits | null;
  subagentNames: Map<number, string>;
  edit?: LimitEdit | null;
  facts?: ApprovalFacts;
  current?: string;
  savings?: SavingsReport | { error: string } | null;
};

export { money };
export const limitNeedsYou = (budget: BudgetState): boolean => budget.hardStop && budget.percent >= 90;

// ---- Approval rules -----------------------------------------------------------------------------------------------

export type ApprovalRulesView = {
  repo: string;
  name: string;
  rules: ApprovalRules & { updatedBy: string | null; updatedAt: string | null };
  canChange: boolean;
  approvers: number;
};

export type ReleaseApprovalView = {
  repo: string;
  auto: boolean;
  setBy: string | null;
  at: string | null;
  canChange: boolean;
};

// ---- Models -------------------------------------------------------------------------------------------------------

export type RoleView = {
  key: string;
  label: string;
  current: string;
  words: string;
  unset: string;
  groups: { label: string; provider: string; options: ModelOption[] }[];
  tier: boolean;
};

export type DiffView = { role: string; before: string; after: string; notes: string[] };

export type ModelsView = {
  runtimes: RuntimeState[];
  watch: WatchState;
  roles: RoleView[];
  chat: { words: string } | null;
  fresh: SeenModel[];
  csrf: string;
  canManage: boolean;
  said: string | null;
  problem: string | null;
  scope: { value: string; label: string; options: { value: string; label: string }[]; digest: string };
  inUse: string | null;
  presets: { name: string; label: string; words: string; inUse: boolean; recommended: boolean }[];
  newer: { from: string; to: string; name: string; roles: string }[];
  preview: { title: string; rows: DiffView[]; hidden: Record<string, string> } | null;
  unresolved: string | null;
  sizing: { small: string; routine: string; large: string; risky: string; classifier: string };
  routing: string;
  recent: { taskId: string; runId: number; role: string; chosen: string; ranOn: string }[];
  waiting: { taskId: string; title: string }[];
  facts?: ApprovalFacts;
  suggested?: SuggestedView;
};

export type SuggestedView = {
  repo: string | null;
  offers: { id: string; repo: string; project: string; title: string; words: string }[];
  review: { id: string; repo: string; title: string; evidence: string[]; prices: string; terms: string[]; save: string } | { stale: true; repo: string } | null;
  rules: { id: number; repo: string; project: string; title: string; words: string; state: "active" | "paused" | "ended" }[];
  suggest: { on: boolean } | null;
  trialOffers?: { id: string; repo: string; project: string; title: string; words: string; save: string }[];
  trials?: { id: number; repo: string; project: string; title: string; words: string; live: boolean }[];
};

// ---- Tools --------------------------------------------------------------------------------------------------------

export type ToolsView = {
  repo: string;
  project: string;
  connections: { id: string; label: string; about: string; state: "connected" | "open" | "taken"; local?: true; research?: string }[];
  kit: string | null;
  wanted: string | null;
  tools: { tool: ProjectTool; secretsSet: string[] }[];
  catalog: (ToolSpec & { label: string })[];
  found: FoundTool[];
  storage?: { words: string; filesOnly: boolean; problem?: string };
  others?: { repo: string; project: string; open: string[] }[];
};

// ---- Project settings ---------------------------------------------------------------------------------------------

export type ProjectSettingsView = {
  remoteUrl?: string | null;
  codeMap?: { on: boolean; enrollUntil: string | null; canEndHoldout: boolean; href: string };
  repo: string;
  name: string;
  holdings: ProjectHoldings;
  running: string[];
  canDelete: boolean;
  builds?: { setting: number; capacity: number | null; building: number; canChange: boolean };
  access?: { tools: { name: string; loads: boolean; words: string }[] } | { problem: string };
  liveView?: { commands: boolean; canChange: boolean; nonce?: string };
  network?: { setting: ProjectNetwork; canChange: boolean; requests?: NetworkRequestTerms[] };
  fallback?: { setting: FallbackSetting | null; canChange: boolean };
  writes?: { setting: WritesMode; canChange: boolean };
  sandbox?: { setting: ProjectSandbox; canChange: boolean };
  checkAccess?: {
    setting: CheckAccess;
    changed: { by: string; at: string } | null;
    canNarrow: boolean;
    canWiden: boolean;
    unconfinedHere?: boolean;
    signInsUnavailable?: string | null;
  };
  flexible?: FlexibleSettingsView | undefined;
};

// ---- Updates ------------------------------------------------------------------------------------------------------

export type UpdatesView = {
  current: string;
  latest: { version: string } | { problem: string } | { off: true } | { pending: true };
  method: InstallMethod;
  journal: RuntimeUpdateJournal | null;
  running: boolean;
  whatsNew: { version: string; notes: string[] } | null;
  rollbackTo: string | null;
  csrf: string;
  drift?: string | null;
};

// ---- Knowledge / Checks / Monitoring / Policy / Pull requests / Retention / Credentials / SSO ----------------------

export const MEMORY_INTRO =
  "What the lead and crew read before they work. Every change keeps its history. Last included is counted in runs.";

export type CheckSettingsView = {
  repo: string;
  name: string;
  csrf: string;
  canChange: boolean;
  level: CheckLevel;
  full: VerifyCommand | null;
  quick: VerifyCommand | null;
  suggestion: string | null;
  review?: { on: boolean; source: "project" | "hands-off" | "default" };
  batch?: { on: boolean };
  fast?: { on: boolean };
  said: string | null;
  problem: string | null;
  needsPassword?: boolean;
};

export type MonitoringView = {
  settings: MonitoringSettings;
  status: MonitoringStatus[];
  head: number;
  origin: string | null;
};

export type PolicyView = {
  policy: SavedPolicy;
  history: LedgerEntry[];
  canChange: boolean;
  toolNames: string[];
};

export type PullRequestSettingsView = {
  repo: string;
  name: string;
  csrf: string;
  canChange: boolean;
  publishing: Publishing;
  check: { ok: true; plan: PublishingPlan } | { ok: false; message: string } | "unchecked" | null;
  said: string | null;
  problem: string | null;
};

export type RetentionView = {
  periods: RetentionPeriods;
  chosen: readonly RetentionKind[];
  next: RetentionCount[];
  lastSweep: string | null;
  csrf: string;
};

/** "Chrome on macOS", from a user agent, for a person to recognise a session. */
export function deviceWords(agent: string | null): string {
  if (agent === null || agent === "") return "Unknown device";
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /Firefox\//.test(agent)
      ? "Firefox"
      : /Chrome\//.test(agent)
        ? "Chrome"
        : /Safari\//.test(agent)
          ? "Safari"
          : /curl|node|undici|python|Go-http/i.test(agent)
            ? "A script"
            : "A browser";
  const system = /iPhone|iPad/.test(agent)
    ? "iPhone or iPad"
    : /Android/.test(agent)
      ? "Android"
      : /Mac OS X|Macintosh/.test(agent)
        ? "macOS"
        : /Windows/.test(agent)
          ? "Windows"
          : /Linux/.test(agent)
            ? "Linux"
            : null;
  return system === null ? browser : `${browser} on ${system}`;
}

export type SsoSettingsView = {
  settings: OidcSettings | null;
  redirect: string | null;
  projects: { path: string; name: string }[];
  linked: boolean;
};

export function loopbackAddress(address: string): boolean {
  let host: string;
  try {
    host = new URL(address).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "localhost" || host.endsWith(".localhost") || /^127(\.\d{1,3}){3}$/.test(host) || host === "[::1]" || host === "::1" || host === "0.0.0.0";
}

// ---- Render-settings pure helpers ---------------------------------------------------------------------------------

export type LeadFormFacts = {
  keyFacts: { provider: string; state: "environment" | "stored" | "none"; tail: string | null }[];
  openrouterModels: string[] | null;
  liveModels?: { value: string; label: string }[];
  csrf: string;
  returnTo: string;
};

export function telegramTrouble(store: Store, bot: TokenSource | null): boolean {
  return bot !== null && (store.telegramPush(bot.botId)?.problem ?? null) !== null;
}

export function telegramDeliveryWords(store: Store, bot: TokenSource | null): string | null {
  if (bot === null) return null;
  const state = store.telegramPush(bot.botId);
  if (state?.url) {
    return `Telegram pushes new messages to ${state.url}${state.problem === null ? "." : `, but ${state.problem.charAt(0).toLowerCase()}${state.problem.slice(1)}.`}`;
  }
  return `Toolroll asks Telegram for new messages every few seconds${state?.problem ? ` (${state.problem})` : ""}.`;
}

export function notificationProjects(store: Store, account: string): { repo: string; name: string; muted: boolean }[] {
  const muted = new Set(store.mutedProjects(account));
  return store
    .listProjects()
    .filter(one => store.accountCanAccess(account, one.path))
    .map(one => ({ repo: one.path, name: one.name, muted: muted.has(one.path) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function settingsWorkers(store: Store, now: Date): WorkerFacts[] {
  const claims = store.liveClaims(null, now);
  return store
    .listRunners()
    .filter(one => one.retiredAt === null)
    .map(one => {
      const age = now.getTime() - new Date(one.heartbeatAt).getTime();
      const alive = runnerAlive(one, now);
      return {
        name: one.name,
        tone: alive ? ("ok" as const) : age < 60 * 60_000 ? ("warn" as const) : ("off" as const),
        state: alive ? "Connected" : age < 60 * 60_000 ? `Quiet for ${Math.max(1, Math.round(age / 60_000))} min` : "Not connected",
        capacity: one.capacity,
        busy: store.liveClaimCount(one.name, now),
        running: claims
          .filter(claim => claim.runner === one.name)
          .map(claim => ({
            taskId: claim.taskId,
            title: store.getTask(claim.taskId)?.title ?? claim.taskId,
            href: taskLinkOf({ task: claim.taskId }),
            project: claim.repo === null ? null : projectName(claim.repo),
          })),
      };
    });
}

export let latestSeen: { at: number; value: { version: string } | { problem: string } } | null = null;
export async function latestReleaseFor(latest: (() => Promise<{ version: string }>) | undefined): Promise<{ version: string } | { problem: string }> {
  if (latest === undefined && latestSeen !== null && Date.now() - latestSeen.at < ("problem" in latestSeen.value ? 60_000 : 900_000)) return latestSeen.value;
  let value: { version: string } | { problem: string };
  try {
    value = { version: (await (latest ?? latestVersionNow)()).version };
  } catch (error) {
    value = { problem: (error as Error).message };
  }
  if (latest === undefined) latestSeen = { at: Date.now(), value };
  return value;
}

// ---- Render-projects pure helpers ---------------------------------------------------------------------------------

export function shortPathOf(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export function projectHref(name: string, path: string, ambiguous: boolean, page = ""): string {
  return `/projects/${encodeURIComponent(name)}${page === "" ? "" : `/${page}`}${ambiguous ? `?path=${encodeURIComponent(path)}` : ""}`;
}

export function peekWords(peek: ProjectPeek | null): string | null {
  if (peek === null) return null;
  const words = [peek.running > 0 ? `${peek.running} running` : "", peek.queued > 0 ? `${peek.queued} queued` : ""].filter(Boolean);
  return words.length === 0 ? (peek.waiting > 0 ? "" : "Nothing waiting") : words.join(" · ");
}

export type ProblemAt = "link" | "clone" | "open" | "path" | "said" | null;

export type AddLocalFacts = {
  outside: boolean;
  pick: boolean;
  pathProblem: string | null;
  pathValue: string;
};

export type ProjectPageTask = { href: string; title: string; reason: string; needs: boolean; since: string | null };

export const unknownProject = (name: string): { title: string; text: string } => ({
  title: `There is no project called ${name} here.`,
  text: "It may have been removed, or the link is for another Toolroll.",
});

export function waitingWords(count: number): string {
  return `${count} waiting on you`;
}

// ---- Render-people pure types & constants -------------------------------------------------------------------------

export type InviteTerms = { role: "approver" | "viewer"; mintedBy: string; expiresAt: string; projects: readonly string[] | null };
export type JoinProblem = { field: "name" | "password"; text: string };
export type PasswordSetProblem = { field: "password" | "again" | null; text: string };
export type SignupProblem = { field: "code" | "name" | "password" | null; text: string };

export const SIGNUP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SIGNUP_PASSWORD_MIN = 8;

export function capsViewData(
  caps: Capability[] | null,
  gaps: Gap[],
  repo: string,
  now?: Date,
): {
  repo: string;
  noProject: boolean;
  recorded: ReadonlyArray<{ key: string; detail: string }>;
  missing: ReadonlyArray<{
    key: string;
    state: string;
    sub: string;
    verify: string;
    instructions: string;
  }>;
} {
  if (caps === null) {
    return { repo, noProject: true, recorded: [], missing: [] };
  }
  const at = now ?? new Date();
  return {
    repo,
    noProject: false,
    recorded: caps.map((capability) => ({
      key: `${capability.kind}:${capability.name}`,
      detail: describeCapability(capability, at),
    })),
    missing: gaps.map((gap) => ({
      key: gap.key,
      state: gap.state,
      sub:
        gap.unblocks.length > 0
          ? `Filling it starts ${gap.unblocks.length} task${gap.unblocks.length === 1 ? "" : "s"}: ${gap.unblocks.join(", ")}`
          : gap.alsoBlocks.length > 0
            ? `Part of what holds ${gap.alsoBlocks.join(", ")}`
            : "Nothing queued needs it yet",
      verify: gap.verify,
      instructions: gap.instructions,
    })),
  };
}
