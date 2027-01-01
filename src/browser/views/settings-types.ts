import type { GrantOption } from "../../terminal-grants.js";
import type { BrowserUpdates } from "../../browser-workspace.js";
import type { LeadCacheSummary } from "../../lead-cache.js";
import type { SavingsReport, SavingsRow } from "../../route-savings.js";
import type {
  ApprovalRulesView,
  LimitRowView,
  LeadFormFacts,
  ModePageView,
  ModelsView,
  PeopleView,
  ProjectSettingsView,
  ReleaseApprovalView,
  AutoFinishView,
  SettingsFacts,
  SettingsGroup,
  SpendView,
  ToolsView,
} from "../../settings-data.js";

/** Shared project picker item. */
export type SettingsProjectChoice = {
  repo: string;
  name: string;
};

/** Declarative form field inside Settings views. */
export type SettingsFieldSpec =
  | {
      kind: "input";
      id?: string;
      name: string;
      label: string;
      hint?: string | null;
      type?: "text" | "number" | "email" | "url";
      value?: string;
      placeholder?: string;
      required?: boolean;
      pattern?: string;
      spellCheck?: boolean;
      autoComplete?: string;
      ariaLabel?: string;
      min?: number;
      max?: number;
      step?: string;
      layout?: "wide" | "inline";
      /** Clear this input to blank when another field changes from `from` to `to`, unless the person typed in it in this form. */
      clearOn?: {
        field: string;
        from: readonly string[];
        to: readonly string[];
      };
    }
  | {
      kind: "textarea";
      suggestions?: readonly string[];
      id?: string;
      name: string;
      label: string;
      hint?: string | null;
      value?: string;
      placeholder?: string;
      rows?: number;
      required?: boolean;
      mono?: boolean;
      layout?: "wide" | "inline";
    }
  | {
      kind: "select";
      id?: string;
      name: string;
      label: string;
      hint?: string | null;
      current: string;
      items: ReadonlyArray<readonly [string, string]>;
      layout?: "wide" | "inline";
    }
  | {
      kind: "switch";
      id?: string;
      name: string;
      label: string;
      hint?: string | null;
      switchLabel?: string;
      on: boolean;
      value?: string;
      layout?: "wide" | "inline";
    }
  | {
      kind: "radios";
      name: string;
      legend: string;
      hint?: string | null;
      current: string;
      items: ReadonlyArray<{ value: string; label: string; text?: string }>;
      layout?: "wide" | "inline";
    }
  | {
      kind: "checkboxes";
      name: string;
      label: string;
      hint?: string | null;
      items: ReadonlyArray<{ value: string; label: string; checked?: boolean; sub?: string }>;
      layout?: "wide" | "inline";
    }
  | {
      kind: "secret";
      id?: string;
      name: string;
      label: string;
      hint?: string | null;
      required?: boolean;
      placeholder?: string;
      layout?: "wide" | "inline";
    }
  | {
      /** One choice made by pressing it: a row of submit buttons sharing a name (the pressed one is the current value). */
      kind: "segment";
      name: string;
      label: string;
      hint?: string | null;
      current: string;
      items: ReadonlyArray<readonly [string, string]>;
    }
  | {
      kind: "color";
      name: string;
      label: string;
      hint?: string | null;
      value: string;
      ariaLabel: string;
    }
  | {
      /** How a destination is doing, in one line, beside its field (Settings → Monitoring). */
      kind: "status";
      sink: string;
      state: "starting" | "failing" | "ok";
      text: string;
    }
  | {
      /** A row that only says something (a heading over the rows below it). */
      kind: "row";
      label: string;
      hint?: string | null;
      layout?: "wide" | "inline";
    }
  | {
      /** Fields folded under a disclosure, inside the same form. */
      kind: "disclose";
      label: string;
      fields: readonly SettingsFieldSpec[];
    }
  | {
      kind: "note";
      text: string;
      code?: string;
    }
  | {
      kind: "facts";
      rows: ReadonlyArray<{ label: string; value: string; mono?: boolean }>;
    };

/** Declarative POST form inside Settings views (uses PostForm + optional StepUpField via PROOF_INVENTORY). */
export type SettingsFormSpec = {
  id?: string;
  /** Row id in PROOF_INVENTORY (when set, renders .k-sform + StepUpField). */
  proof?: string;
  action: string;
  hidden?: Readonly<Record<string, string>>;
  gate?: boolean;
  native?: boolean;
  download?: boolean;
  proofWhen?: readonly [string, string];
  save?: {
    label: string;
    variant?: "primary" | "tinted" | "danger" | "ghost";
    sm?: boolean;
  } | null;
  confirm?: string;
  said?: string | null;
  problem?: string | null;
  note?: string | null;
  fields: readonly SettingsFieldSpec[];
  /** Optional raw inline actions rendered alongside save button. */
  extraButtons?:
    | ReadonlyArray<{
        label: string;
        formaction: string;
        variant?: "primary" | "tinted" | "ghost" | "danger";
        sm?: boolean;
      }>
    | undefined;
};

/** Declarative block item rendered inside SettingsSectionBlockView. */
export type SettingsBlockItem =
  | { type: "note"; text: string; code?: string; suffix?: string }
  | { type: "notice"; text: string }
  | { type: "info"; text: string }
  | {
      type: "paragraph";
      text: string;
      parts?: ReadonlyArray<{ text: string; bold?: boolean }>;
      mono?: boolean;
    }
  | { type: "links"; links: ReadonlyArray<{ label: string; href: string; sub?: string }> }
  | { type: "facts"; rows: ReadonlyArray<{ label: string; value: string; mono?: boolean }> }
  | {
      type: "records";
      emptyText?: string;
      records: ReadonlyArray<{
        title: string;
        mono?: boolean;
        sub?: string;
        when?: string;
        badge?: string;
        badgeTone?: "ok" | "bad" | "neutral" | "needs";
        backupState?: "ok" | "failed";
        form?: SettingsFormSpec;
        links?: ReadonlyArray<{
          label: string;
          href: string;
          variant?: "primary" | "tinted" | "ghost" | "danger";
        }>;
      }>;
    }
  | { type: "form"; form: SettingsFormSpec }
  | { type: "disclose"; label: string; open?: boolean; items: readonly SettingsBlockItem[] }
  | {
      type: "actions";
      actions: ReadonlyArray<{
        label: string;
        href?: string;
        variant?: "primary" | "tinted" | "ghost" | "danger";
        sm?: boolean;
        form?: SettingsFormSpec;
      }>;
    }
  | { type: "bullets"; title?: string; items: readonly string[] }
  | { type: "code"; title?: string; code: string }
  /** One line to copy (an address to register), in a labelled row. */
  | { type: "code-line"; label: string; hint?: string; code: string };

/** Declarative section block used for General, Computers, and simple subpages. */
export type SettingsSectionBlock = {
  gallery?: import("../../appearance.js").Gallery;
  id: string;
  title: string;
  state?: string;
  lead?: string;
  /** What sits beside the heading (a switch's one button), in a span with this id when given. */
  right?: { id?: string; items: readonly SettingsBlockItem[] };
  items: readonly SettingsBlockItem[];
};

type ControlSetupData = {
  repo: string;
  repoName: string;
  projects: readonly SettingsProjectChoice[];
  provider: string;
  providers: ReadonlyArray<readonly [string, string]>;
  connectionState?: string;
  connectionDetail?: string;
  model: string;
  command: string;
  seconds: string;
  mode: string;
  modeWords: string;
  instructionsInstalled: boolean;
  instructionsNote: string | null;
  runners: ReadonlyArray<{ name: string; status: string; lastSeen: string | null }>;
};

type ControlConnectionData = {
  repo: string | null;
  providers: ReadonlyArray<{ id: string; name: string; status: string; detail: string }>;
  runners: ReadonlyArray<{ name: string; state: string; detail: string }>;
  summary: string;
};

type ControlSetupPreviewData = {
  repo: string;
  inputs: { provider: string; model: string; command: string; seconds: string };
  fingerprint: string;
  nonce: string;
  models: {
    label: string;
    rows: ReadonlyArray<{ role: string; model: string }>;
  } | null;
};

type ControlInstructionsPreviewData = {
  repo: string;
  skillPath: string;
  content: string;
  fingerprint: string;
  nonce: string;
};

export type ProviderKeyRow = {
  provider: string;
  name: string;
  mode: "subscription" | "api-key";
  subscriptionCapable: boolean;
  statusTone: "ok" | "bad" | "neutral";
  statusWords: string;
  detail: string;
  keyStored: boolean;
  envName: string;
};

export type OpenRouterModelsData = {
  configured: boolean;
  pinnedModel: string | null;
  models: ReadonlyArray<{ id: string; label: string; context: string; price: string }>;
  note: string | null;
};

export type NetworkRequestData = {
  repo: string;
  canChange: boolean;
  pending: ReadonlyArray<{
    id: string;
    repo: string;
    requester: string;
    why: string;
    digest: string;
    words: readonly string[];
    termsJson: string;
  }>;
  hosts: readonly string[];
  mode: string;
  loopback: string;
};

export type UpdateJournalData = {
  id: string;
  kind: string;
  phase: string;
  targetVersion: string;
  startedAt: string;
  steps: ReadonlyArray<{ name: string; state: string; detail: string | null }>;
  error: string | null;
  detail?: string | null;
  when?: string;
  cancellable?: boolean;
  expectedRestartSeconds?: number;
  carryingOver?: number;
};

export type KnowledgeViewData = {
  repo: string;
  repoName: string;
  identity: string;
  revision: number;
  instructions: string;
  entries: ReadonlyArray<{
    id: string;
    title: string;
    path: string;
    content: string;
    updatedAt: string;
  }>;
  proposals: ReadonlyArray<{
    id: number;
    kind: "decision" | "lesson-note";
    title: string;
    claim: string;
    why: string;
    askedAt: string;
  }>;
  decisions: ReadonlyArray<{
    id: number;
    claim: string;
    why: string;
    source: string;
    at: string;
    retiredAt: string | null;
  }>;
  tidy: {
    proposals: ReadonlyArray<{
      id: number;
      kind: string;
      summary: string;
      choices?: ReadonlyArray<{ value: string; label: string }>;
      claim?: string;
      why?: string;
    }>;
    restorable: ReadonlyArray<{
      id: string;
      action: "restore" | "unmerge" | "readopt" | "reference";
      label: string;
      detail: string;
      revision?: number;
    }>;
  };
  indexStatus: string;
  indexDetail: string | null;
  versionsCount: number;
  stale?: { instructions: string; referencesCount: number } | null;
  searchQuery?: string;
  searchMode?: "search" | "impact";
  searchResult?: {
    engine: string;
    mode: string;
    excerpts: ReadonlyArray<{ file: string; line: number; symbol: string | null; reason: string; text: string }>;
    relationships: ReadonlyArray<{ from: string; to: string; kind: string }>;
    status: string;
    head: string | null;
    warnings: readonly string[];
  } | null;
};

type KnowledgeHistoryData = {
  repo: string;
  repoName: string;
  selected?: { revision: number; instructions: string } | null;
  versions: ReadonlyArray<{
    revision: number;
    at: string;
    actor: string;
    summary: string;
  }>;
};

export type LearningViewData = {
  repo: string;
  repoName: string;
  identity: string;
  revision: number;
  paused: boolean;
  /** Lessons from reviews (review-lessons.ts). `seen`: once, and given to no agent. */
  learned: ReadonlyArray<{
    id: number;
    version: number;
    sha: string;
    rule: string;
    state: "active" | "waiting" | "seen" | "off";
    cases: ReadonlyArray<{ family: string; title: string; href: string; state: "counts" | "outside" | "wrong" | "dropped" }>;
  }>;
  lessons: ReadonlyArray<{
    id: number;
    version: number;
    sha: string;
    kind?: "project" | "system";
    title: string;
    rule: string;
    state: "pending" | "active" | "disabled";
    evidence: string;
  }>;
};

export type ChatAppViewData = {
  app: "telegram" | "teams" | "discord" | "slack";
  title: string;
  lead: string;
  connected: boolean;
  statusLine: string;
  credentialsSummary: string | null;
  setupForm: SettingsFormSpec | null;
  setupInstructions: readonly string[];
  disconnectForm: SettingsFormSpec | null;
  manifestHref: string | null;
  webhookUrl: string | null;
  webhookInstructions: readonly string[];
  paired: ReadonlyArray<{ label: string; when: string }>;
  pairForm: SettingsFormSpec | null;
  unpairForm: SettingsFormSpec | null;
  alertsForm: SettingsFormSpec | null;
  isPrimary: boolean;
  retryForm: { action: string; pendingCount: number; details?: readonly string[] } | null;
  notes: readonly string[];
};

/** A saved skill as the Skills page shows it (server/settings.ts skillCardOf). */
export type SkillCardData = {
  name: string;
  sha: string;
  description: string;
  requirements: string | null;
  warnings: readonly string[];
  source: string;
  /** Its files and size, in words ("2 files · 3 KB"). */
  size: string;
  skillMd: string;
  files: readonly string[];
};

/** One version of a project's skill, with the one status new tasks in the project get from it. */
export type ProjectSkillCard = SkillCardData & { enabled: boolean; replaced: boolean; status: { word: string; tone: "" | "done" }; /** The test form's one-time request id. */ nonce: string };

/** A project's own skills (project-skills.ts skillsView), or why they can't be read. */
export type ProjectSkillsData =
  | { problem: string }
  | {
      problem: null;
      repo: string;
      identity: string;
      revision: number;
      canManage: boolean;
      /** The version the address names (?skill=), opened for review. */
      focus: string;
      /** The report agent a test uses, in words. */
      agent: string;
      draft: Readonly<Record<string, string>>;
      /** How many skills reach new tasks in this project. */
      active: number;
      groups: ReadonlyArray<{ name: string; query: string; primary: ProjectSkillCard; older: readonly ProjectSkillCard[] }>;
      history: ReadonlyArray<{ revision: number; actor: string; at: string; current: boolean; enabled: string }>;
    };

export type SkillLibraryViewData = {
  revision: number;
  repo: string | null;
  repoName: string | null;
  projectOptedOutAll: boolean;
  skills: ReadonlyArray<{
    name: string;
    sha: string;
    description: string;
    source: string;
    enabled: boolean;
    projectOptedOut: boolean;
    content: string;
  }>;
  bundles: ReadonlyArray<{
    id: string;
    repoLabel: string;
    version: string | null;
    description: string | null;
    sourceKind: "github" | "local";
    ignoredParts: readonly string[];
    url: string;
    pinnedCommit: string;
    previousCommit: string | null;
    autoUpdate: boolean;
    skillCount: number;
    heldUpdate: { commit: string; reasons: readonly string[] } | null;
  }>;
  localSync: ReadonlyArray<{
    tool: string;
    label: string;
    enabled: boolean;
    targetDir: string;
    lastSynced: string | null;
  }>;
};

type PhonePairingStatusData = {
  pairSessionId: string;
  status: string;
  confirmCode: string | null;
  deviceName: string | null;
  leftMs: number;
  setsUpApprovals: boolean;
};

export type PhoneTerminalGrant = GrantOption & {
  device: string; deviceName: string; account: string;
};

export type PhoneViewData = {
  thisMac: string;
  ThisMac: string;
  on: boolean;
  operator: boolean;
  passworded: boolean;
  notOnStoreUrl: string;
  accessProblems: readonly string[];
  hostedApprovalStaleText: string | null;
  directSummary: {
    title: string;
    failed?: { what: string; error: string; portCommand: string | null; hostedWorks: boolean };
    addresses?: ReadonlyArray<{ label: string; address: string }>;
    noAddressText?: string;
    tailscaleNotFound?: boolean;
    firewallText: string;
  } | null;
  hostedSummary: {
    offText: string | null;
    host: string;
    runBy: string;
    statusWords: string;
    superseded: boolean;
  } | null;
  hostedHost: string | null;
  hostedEnabled: boolean;
  pair: {
    live: PhonePairingStatusData | null;
    outcome: { tone: "info" | "notice"; text: string } | null;
    lastStepWait: boolean;
    reachable: boolean;
    whyNotReachable: string | null;
  } | null;
  devices: {
    unlocked?: readonly { name: string; device: string; account: string; unlocked: number; end: number; minutes: number; session: string }[];
    showSection: boolean;
    current: ReadonlyArray<{
      terminalGrants?: readonly PhoneTerminalGrant[];
      deviceId: string;
      name: string;
      sub: string;
      state: string;
      minutes: number;
      minuteChoices: ReadonlyArray<readonly [string, string]>;
    }>;
    retired: ReadonlyArray<{
      deviceId: string;
      name: string;
      sub: string;
    }>;
  };
  passkeys: {
    showSection: boolean;
    enrollmentOpen: boolean;
    lastStepSaid: boolean;
    stateText: string;
    canEnable: boolean;
    enableLabel: string;
    active: ReadonlyArray<{
      credentialId: string;
      label: string;
      sub: string;
    }>;
    promptText: string;
    windowMinutes: number;
    windowChoices: ReadonlyArray<readonly [string, string]>;
  };
};

/** Settings → Passkeys: `offered` says whether one can be added here, or what stops it (the account, or the address). */
export type PasskeysViewData = {
  offered: "yes" | "account" | "address";
  host: string | null;
  suggested: string;
  keys: ReadonlyArray<{ id: string; label: string; host: string; added: string; used: string | null }>;
};

export type SessionsViewData = {
  hasPassword: boolean;
  everyone: boolean;
  canSeeEveryone: boolean;
  daysChoices: readonly number[];
  /** This person's own other signed-in browsers (Sign out everywhere else). */
  others: number;
  sessions: ReadonlyArray<{
    idHash: string;
    /** The record's data-session: the hash's first 12 characters. */
    idShort: string;
    account: string;
    here: boolean;
    device: string;
    sub: string;
    when: string;
  }>;
  /** Live tokens only (a revoked or expired one is gone from the list). */
  tokens: ReadonlyArray<{
    id: string;
    account: string;
    name: string;
    sub: string;
    when: string;
  }>;
  requestLimits?: {
    everyone: { readPerMinute: number | null; actPerMinute: number | null; perDay: number | null };
    defaults: { read: number; act: number; day: number };
    maxPerMinute: number;
    maxPerDay: number;
    liveTokens: ReadonlyArray<{ id: string; label: string }>;
  } | null;
};

export type PeopleAuditData = {
  name: string;
  tokens: ReadonlyArray<{
    id: string;
    name: string;
    access: string;
    expires: string;
    revoked: string | null;
  }>;
  events: ReadonlyArray<{
    at: string;
    action: string;
    detail: string;
    project: string | null;
    outcome: string;
  }>;
  tokenFilter: string | null;
  nextCursor: string | null;
  backHref: string;
};

export type CapsViewData = {
  repo: string;
  noProject: boolean;
  recorded: ReadonlyArray<{
    key: string;
    detail: string;
  }>;
  missing: ReadonlyArray<{
    key: string;
    state: string;
    sub: string;
    verify: string;
    instructions: string;
  }>;
};

export type LeadCompareViewData = {
  id: string;
  createdAt: string;
  mode: "scripted" | "real";
  k: number;
  taskCount: number;
  arms: ReadonlyArray<{
    arm: string;
    label: string;
    passed: number;
    runs: number;
    checksSummary: string;
    findingsSummary: string;
    costSummary: string;
    medianTime: string;
  }>;
  tasks: ReadonlyArray<{
    taskId: string;
    outcomes: string;
  }>;
};

export type LeadViewData = {
  facts: LeadFormFacts;
  current: {
    effort?: string | null;
    effortUnavailable?: boolean;
    provider: string;
    model: string;
    weeklyCeilingMicrousd: number;
    dailyTurns: number;
  } | null;
  signedIn: string | null;
  command: string;
  words: string | null;
  subscription: boolean;
  models: readonly string[];
  modelLabels: ReadonlyArray<readonly [string, string]>;
  keyWords: string;
  subagents: ReadonlyArray<{
    id: number;
    name: string;
    role: string;
    model: string;
    status: string;
  }>;
  subagentMode: boolean;
  promises?: ReadonlyArray<{ id: number; what: string; when: string; until?: string }>;
  /** The lead's name and persona for this person (lead-identity.ts). */
  identity?: { name: string; persona: string };
  /** Two different OpenRouter keys are saved; a person picks which to keep (openrouter-key.ts). */
  openrouterConflict?: boolean;
  /** Which form the last save was (?saved=1 identity, about, quick): its section says Saved. */
  saved?: string | null;
  /** What the lead knows about this person, one line each (lead-about.ts). */
  about?: readonly string[];
  /** Quick answers: on, the faster model's name, and whether this person may change it (an instance operator). */
  quick?: { on: boolean; model: string; canChange: boolean };
  /** Latest saved head-to-head Lead vs single-model comparison eval (rm-87, read-only). */
  compareEval?: LeadCompareViewData | null;
};

/** A suggestion or rule on Spend, with its words drawn by the server (route-savings.ts). */
export type SpendSavingsRow = SavingsRow & {
  sides: { configured: { median: string; parts: string[] }; cheaper: { median: string; parts: string[] } };
  notEnough: string;
  pricesLine: string;
};

export type SpendViewData = Omit<SpendView, "subagentNames" | "savings"> & {
  subagentNames: ReadonlyArray<readonly [number, string]>;
  repo: string | null;
  /** Every limit's row, in the page's order: the one that needs you first, the other saved ones, then those with none. */
  limitRows: LimitRowView[];
  savings?: (Omit<SavingsReport, "rows"> & { rows: SpendSavingsRow[] }) | { error: string } | null;
  /** 7-day Lead prompt-cache hit rate per path/provider/model, cold later steps, and baseline drop alerts. */
  leadCache?: LeadCacheSummary | null;
};

/** Union of all Settings, Phone, Sessions, People, and Caps BrowserView payloads. */
export type SettingsBrowserView = { nav?: import("../../settings-shared.js").SettingsNav } & (
  | {
      kind: "settings-home";
      group: SettingsGroup;
      facts: SettingsFacts;
    }
  | {
      kind: "settings-area";
      group: SettingsGroup | "general" | "computers";
      title: string;
      lead?: string;
      back?: string;
      said: string | null;
      problem: string | null;
      jump: ReadonlyArray<{ id: string; title: string; state?: string }>;
      askedSection: string | null;
      sections: readonly SettingsSectionBlock[];
      extraNotice?: string | null;
    }
  | {
      kind: "settings-spend";
      view: SpendViewData;
      projects: readonly SettingsProjectChoice[];
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-mode";
      view: ModePageView;
    }
  | {
      kind: "settings-mode-confirm";
      modeName: string;
      projectName: string;
      words: readonly string[];
      proof: "mode-sign" | "mode-sign-chat-approve" | "mode-sign-repair";
      hiddenFields: Readonly<Record<string, string>>;
    }
  | {
      kind: "settings-control";
      sub: "setup" | "connection" | "setup-preview" | "instructions-preview";
      setup?: ControlSetupData;
      connection?: ControlConnectionData;
      setupPreview?: ControlSetupPreviewData;
      instructionsPreview?: ControlInstructionsPreviewData;
    }
  | {
      kind: "settings-models";
      view: ModelsView;
      projects: readonly SettingsProjectChoice[];
      repo: string;
      providerKeys: readonly ProviderKeyRow[];
      openrouter: OpenRouterModelsData | null;
      advancedOn: boolean;
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-tools";
      view: ToolsView;
      projects: readonly SettingsProjectChoice[];
      canManage?: boolean;
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-project";
      mode?: "main" | "delete-confirm";
      deleteProblem?: string | null;
      view: ProjectSettingsView;
      projects: readonly SettingsProjectChoice[];
      networkRequest: NetworkRequestData | null;
      canRemove: boolean;
      advancedOn?: boolean;
      sandboxEngineWords?: string;
      fallbackLines?: readonly string[];
      flexibleSummary?: { termsLines: readonly string[]; lapseWords: string | null } | null;
      missingSignInHosts?: readonly string[];
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-project-picker";
      title: string;
      lead: string;
      action: string;
      projects: readonly SettingsProjectChoice[];
    }
  | {
      kind: "settings-approval";
      computer?: { problem: string | null; apps: { id: string; name: string; allowed: boolean }[]; enabled: boolean; open: boolean } | null;
      facts: Pick<SettingsFacts, "permission" | "quality" | "said" | "problem">;
      projects: readonly SettingsProjectChoice[];
      chosen: string;
      rules: ApprovalRulesView;
      release: ReleaseApprovalView | null;
      fast?: import("../../fast-approvals.js").FastApprovalView | null | undefined;
      autoFinish?: AutoFinishView | null;
      mode: string;
      advanced?: { on: boolean; modeActive: boolean; policy?: string | null } | undefined;
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-updates";
      view: Omit<BrowserUpdates, "latest"> & {
        latest: { version: string } | { problem: string } | { off: true } | { pending: true };
        method: string;
        journal: UpdateJournalData | null;
        running: boolean;
        whatsNew: { version: string; notes: string[] } | null;
        rollbackTo: string | null;
        rollbackAttemptId?: string | null;
        drift: { installed: string; running: string; message?: string } | null;
        active: boolean;
        waiting?: { words: string; short: string } | null;
        expectedRestartSeconds?: number;
        carryingOver?: number;
      };
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-knowledge";
      mode: "main" | "history" | "result";
      projects: readonly SettingsProjectChoice[];
      view?: KnowledgeViewData;
      history?: KnowledgeHistoryData;
      draft?: Readonly<Record<string, string>> | null;
      errorMessage?: string | null;
      result?: { title: string; text: string; backHref: string; backLabel: string };
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-learning";
      view: LearningViewData | null;
      projects: readonly SettingsProjectChoice[];
      errorMessage?: string | null;
      reloadHref?: string;
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-lead";
      data: LeadViewData;
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-chat-app";
      data: ChatAppViewData;
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-chat-approval";
      where: string;
      limitsWords: string;
      scope: string;
      fullAccess: string;
      capUsd: string;
      nonce: string;
      digest: string;
    }
  | {
      kind: "settings-skills";
      canManageLibrary?: boolean;
      mode: "main" | "revise" | "error";
      repo: string | null;
      projectName: string | null;
      projects: readonly SettingsProjectChoice[];
      library?: SkillLibraryViewData;
      /** This project's own skills, under the global library (null: no project). */
      projectSkills?: ProjectSkillsData | null;
      revise?: {
        name: string;
        sha: string;
        content: string;
        note: string | null;
        backHref: string;
      };
      errorText?: string | null;
      bundleUrl?: string;
      pasteDraft?: string;
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-phone";
      data: PhoneViewData;
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-passkeys";
      data: PasskeysViewData;
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "settings-sessions";
      data: SessionsViewData;
      said: string | null;
      problem: string | null;
    }
  | {
      kind: "people";
      mode: "list" | "own-access" | "person-audit";
      list?: PeopleView;
      ownAccess?: { name: string; approver: boolean; projects: readonly string[]; activity: string };
      audit?: PeopleAuditData;
    }
  | {
      kind: "caps";
      data: CapsViewData;
    });
