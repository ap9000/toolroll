/**
 * Typed BrowserView additions for Phase 3B Cut #1a (Flows, Recipes, Subagents,
 * Pages, Tasks, Chat, Sweeps, Welcome, and Cut #3 /code/* + /direct-chats*).
 * Merged into `BrowserView` in `src/browser-workspace.ts` by M3B-3-wire.
 */
import type { BrowserActionCard, BrowserCoordinatorProposal, BrowserResultView } from "../../browser-workspace.js";
import type { EvidencePack } from "../../evidence-pack.js";

export type FlowsListRow = {
  id: number;
  href: string;
  name: string;
  projectName: string | null;
  chip: { label: string; tone: "" | "ask" | "running" | "failed" | "finished"; dot: boolean };
  desc: string;
  nextWords: string | null;
  wait: boolean;
  action: { label: string; href: string } | null;
};

export type BrowserFlowsListView = {
  kind: "flows-list";
  canCreate: boolean;
  scope: string | null;
  projects: { path: string; name: string }[];
  problem: string | null;
  groups: { key: "needs" | "running" | "on" | "paused"; label: string; rows: FlowsListRow[] }[];
  totalFlows: number;
  maxFileBytes: number;
};

export type BrowserFlowImportView = {
  kind: "flow-import";
  fileName: string;
  repo: string;
  projectName: string;
  document: string;
  previewed: string;
  problem: string | null;
  parameters: { id: string; about: string; optional: boolean; value: string }[];
  plan: {
    about: string | null;
    steps: string[];
    triggers: string[];
    scripts: { text: string; body: string | null }[];
    kept: string[];
    notes: string[];
  } | null;
};

export type BrowserNewFlowView = {
  kind: "new-flow";
  repo: string | null;
  projects: { path: string; name: string }[];
  canUse: boolean;
  group: string;
  ask: { value: string; error: string | null };
  said: string | null;
  problem: string | null;
  templateGroups: {
    id: string;
    label: string;
    rows: {
      id: string;
      name: string;
      promise: string;
      href: string | null;
      steps: { name: string; highlight: boolean }[];
      tools: { id: string; label: string; state: import("../../tool-connection.js").ConnectionState | "open" | "taken" | null }[];
      needsWords: string;
    }[];
  }[];
  kits: { id: string; name: string; promise: string; line: string; href: string | null; actionLabel: string }[];
  recipes: { project: string | null; revision: number };
  starters: {
    repo: string;
    projectName: string;
    canSwitch: boolean;
    suggested: string | null;
    rows: {
      id: string;
      name: string;
      summary: string;
      onFlowId: number | null;
      blocked: string | null;
      does: string[];
      never: string;
    }[];
  } | null;
  blankHref: string | null;
};

export type BrowserGalleryUseView = {
  kind: "gallery-use";
  template: {
    id: string;
    name: string;
    promise: string;
    asks: { key: string; label: string; hint?: string; value: string; options?: { value: string; label: string }[] }[];
  };
  projects: { path: string; name: string }[];
  repo: string;
  name: string;
  steps: { name: string; highlight: boolean }[];
  needsWords: string;
  tools: { id: string; label: string; state: import("../../tool-connection.js").ConnectionState | "open" | "taken" | null; zones: string[] }[];
  sendResult: { show: boolean; key: string; title: string; checked: boolean };
  preview: {
    digest: string;
    does: string[];
    never: string;
    startsFrom: string[];
    steps: string[];
    anyone: boolean;
  } | null;
  problem: string | null;
  said: string | null;
  canAct: boolean;
};

export type BrowserKitView = {
  kind: "kit";
  kit: { id: string; name: string; promise: string; flowName: string; agentDesc: string; toolsWords: string | null };
  repo: string;
  projectName: string;
  backHref: string;
  installed: boolean;
  canSetUp: boolean;
  said: string | null;
  problem: string | null;
  steps: { id: string; said: string; done: boolean; href: string | null; action: string | null }[];
};

export type BrowserSubagentsListView = {
  kind: "subagents";
  mates: { id: number; handle: string; label: string; projectName: string; state: "active" | "paused"; today: number; openQuestions: number }[];
  projects: { path: string; name: string }[];
  canCreate: boolean;
  adding: boolean;
  templates: { id: string; label: string; about: string }[];
  said: string | null;
  problem: string | null;
};

export type BrowserSubagentDetailView = {
  kind: "subagent";
  mate: {
    id: number;
    handle: string;
    name: string;
    label: string;
    repo: string;
    projectName: string;
    state: "active" | "paused";
    manager: string;
    version: number;
    soul: string;
    model: string;
    dailyTurns: number;
    codexBackupModel: string | null;
  };
  canManage: boolean;
  approvers: string[];
  models: string[];
  todaySummary: string;
  localZone: string;
  latestVersion: { savedBy: string; savedAt: string } | null;
  questions: {
    id: number;
    createdAt: string;
    askedOf: string;
    mine: boolean;
    isSuggestion: boolean;
    card: { flowId: number; cardId: number; title: string } | null;
    question: string;
    options: { id: string; label: string }[];
  }[];
  week: {
    summary: string;
    overrides: { said: string; href: string | null; at: string }[];
    undoable: { call: number; words: string; at: string; href: string | null; undo: string }[];
  };
  zones: { flowId: number; flowName: string; kind: "decides" | "handles"; title: string }[];
  tools: {
    toolsPageHref: string;
    grants: {
      tool: string;
      gone: boolean;
      hasUndo: boolean;
      actions: {
        name: string;
        about: string;
        use: "free" | "limit" | "ask" | "never";
        words: string;
        numbers: string[];
        limitField: string | null;
        limitOver: string;
        readOnly: boolean;
        undo: string;
      }[];
    }[];
    ungranted: { name: string; about: string }[];
  };
  desk: {
    deskFlowId: number | null;
    routines: { id: number; scheduleWords: string; text: string; state: string; nextAt: string | null; lastAt: string | null; lastOutcome: string | null }[];
  };
  memory: {
    maxChars: number;
    query: string | null;
    olderCount: number;
    items: { id: number; source: string; text: string; createdBy: string; updatedAt: string; card: { flowId: number; id: number; title: string } | null }[];
  };
  events: { kind: string; said: string; at: string; cardHref: string | null }[];
  said: string | null;
  problem: string | null;
  soulDraft: string | null;
  backupDraft: string | null;
};

export type BrowserRecipeRunView = {
  kind: "recipe-run";
  recipe: {
    id: string;
    revision: number;
    name: string;
    description: string;
    goal: string;
    outOfScope: string | null;
    touches: string[];
    acceptanceStatements: string[];
    schedule: string | null;
  };
  repo: string;
  projectRevision: number;
  saved: boolean;
  problem: string | null;
  inputs: { key: string; label: string; value: string }[];
};

export type BrowserRecipeEditorView = {
  kind: "recipe-editor";
  creator: boolean;
  repo: string;
  projectName: string;
  projectRevision: number;
  problem: string | null;
  source: string;
  sourceRevision: number;
  preview: string | null;
  sourceFormat: string;
  initial: {
    name: string;
    description: string;
    goal: string;
    not: string;
    touches: string;
    deliverable: "branch" | "report";
    planning: "auto" | "required" | "skip";
    cadence: "once" | "repeat";
    repeat: "daily" | "weekly" | "custom";
    time: string;
    weekday: string;
    interval: string;
    intervalUnit: "minutes" | "hours" | "days";
    timezone: string;
    ceiling: string;
    criteria: { id: string; statement: string; evidence: string[]; how: string }[];
    questions: { key: string; label: string; defaultValue: string }[];
  };
  maxTextChars: number;
  maxCriteria: number;
  maxQuestions: number;
};

export type BrowserRecipePreviewView = {
  kind: "recipe-preview";
  mode: "recipe" | "workflow";
  token: string;
  repo: string;
  projectRevision: number;
  document: {
    name: string;
    description: string;
    goal: string;
    outOfScope: string | null;
    touches: string[];
    acceptance: { statement: string; evidence: string[]; how: string | null }[];
    deliverable: "branch" | "report";
    planning: "auto" | "required" | "skip";
    schedule: string | null;
    costCeilingUsd: number | null;
  };
  inputs: { key: string; label: string; defaultValue: string | null }[];
  saved: { id: string; revision: number } | null;
  targetHref: string | null;
  steps: { title: string; detail: string }[];
  readiness: { title: string; detail: string; href?: string }[];
  scheduleWords: string;
  auto: boolean;
};

export type BrowserLedgerView = {
  kind: "ledger";
  projects: { path: string; name: string }[];
  filters: { project: string; actor: string; source: string; outcome: string; task: string; before: string | null };
  csvHref: string;
  newestHref: string | null;
  nextHref: string | null;
  chain: {
    ok: boolean;
    entries: number;
    through: number | null;
    head: string;
    problemWhat: string | null;
    checkedAt: string | null;
    latest: { through: number; hash: string; at: string } | null;
    canCheckpoint: boolean;
    exportStart: string;
    exportEnd: string;
  };
  rows: {
    id: number;
    at: string;
    actor: string;
    actorHref: string;
    action: string;
    detail: string | null;
    place: string;
    subject: { label: string; href: string; mono: boolean } | null;
    outcome: string;
    source: string;
  }[];
};

export type BrowserMenuView = {
  kind: "menu";
  sections: { label: string; rows: { label: string; href: string; hint: string }[] }[];
};

export type BrowserNotFoundView = {
  kind: "not-found";
  path: string;
  title: string;
  text?: string;
};

/** A refused request (server/refuse.ts), inside the workspace: why, and the one way on (Back, or the act it offers). */
export type BrowserRefusalView = {
  kind: "refusal";
  message: string;
  backHref: string;
  act: { label: string; href: string } | null;
  /** A 404: the not-found page's words instead. */
  notFound: { path: string; title: string; text: string } | null;
};

export type BrowserNoticePageView = {
  kind: "notice-page";
  heading: string;
  body: string;
  backLabel: string;
  backHref: string;
};

export type BrowserProjectDetailView = {
  kind: "project-detail";
  name: string;
  path: string;
  shortPath: string;
  selfHref: string;
  open: boolean;
  openedWords: string;
  peek: { waiting: number; running: number; queued: number; doneRecently: number } | null;
  tasks: { href: string; title: string; reason: string; needs: boolean; age: string | null }[];
  moreTasks: number;
  setup: {
    checks: { href: string; level: string } | null;
    pullRequests: { href: string; on: boolean } | null;
    knowledgeHref: string;
    codeMapHref: string | null;
    flakyHref: string | null;
    settingsHref: string | null;
  };
  activity:
    | null
    | { unavailable: true }
    | {
        unavailable: false;
        scope: string;
        limitNote: string | null;
        metrics: { label: string; value: string; detail: string; rows: { href: string; title: string; desc: string; elapsed: string | null }[] }[];
      };
};

export type BrowserProjectBrowseView = {
  kind: "project-browse";
  here: string;
  root: string;
  rootShort: string;
  parentHref: string | null;
  roots: { path: string; name: string; href: string }[];
  entries: { name: string; path: string; git: boolean; registered: boolean; href: string }[];
};

export type BrowserProjectGithubView = {
  kind: "project-github";
  state: "unlisted" | "gh-missing" | "gh-auth" | "error" | "list";
  errorMessage?: string;
  localUnanswered: boolean;
  cloneReady: boolean;
  repos: {
    nameWithOwner: string;
    description: string;
    isPrivate: boolean;
    updatedAge: string | null;
    localPath: string | null;
    localShort: string | null;
    localName: string | null;
    isOpen: boolean;
    isRegistered: boolean;
    selfHref: string | null;
  }[];
};

export type BrowserProjectPickView = {
  kind: "project-pick";
  at: { shown: string; crumbs: { label: string; href: string | null }[]; upHref: string | null } | null;
  lookProblem: string | null;
  problem: string | null;
  said: string | null;
  shortcuts: { label: string; href: string }[];
  entries: { name: string; git: boolean; registered: boolean; href: string }[];
  chosen: {
    name: string;
    path: string;
    shortPath: string;
    state: "open" | "inside" | "outside" | "blocked";
    refusal: string | null;
  } | null;
};

export type BrowserProjectOutsideAddView = {
  kind: "project-outside-add";
  name: string;
  path: string;
  shortPath: string;
};

export type BrowserCodeMapView = {
  kind: "code-map";
  name: string;
  repo: string;
  base: string;
  backHref: string;
  selfHref: string;
  versionId: number | null;
  remoteUrl: string | null;
  meta: string;
  canRefresh: boolean;
  said: string | null;
  problem: string | null;
  statusWarn: { tone: "notice" | "info"; text: string } | null;
  emptyState: { title: string; text: string } | null;
  provenance: {
    label: string;
    remote: string;
    filesSummary: string;
    unreadable: string | null;
    withheld: string | null;
    notFollowed: string | null;
    leftOut: string | null;
    warnings: string[];
    proxy: string | null;
    enforced: string | null;
  } | null;
  subview:
    | null
    | {
        kind: "overview";
        areas: { id: string; name: string; files: number; languages: string[]; tests: number; uses: { id: string; name: string }[]; usedBy: { id: string; name: string }[] }[];
        report: { enough: boolean; rows: { label: string; map: string; holdout: string }[] } | null;
      }
    | { kind: "search"; query: string; hits: { path: string; name: string | null; line: number | null }[] }
    | {
        kind: "area";
        id: string;
        name: string;
        filesCount: number;
        testsCount: number;
        entryPoints: string[];
        external: string[];
        uses: { id: string; count: number }[];
        usedBy: { id: string; count: number }[];
        files: { path: string; lang: string; bytes: number; test: string | null; symbolsCount: number; symbolsSample: string[] }[];
        moreFiles: number;
      }
    | { kind: "area-missing" }
    | {
        kind: "file";
        path: string;
        area: string;
        lang: string;
        test: string | null;
        githubUrl: string | null;
        commitShort: string;
        state: string;
        symbols: { name: string; kind: string; line: number }[];
        imports: { path: string; line: number }[];
        importedBy: { path: string; line: number }[];
      }
    | { kind: "file-missing" };
};

export type BrowserFlakyTestsView = {
  kind: "flaky-tests";
  name: string;
  repo: string;
  backHref: string;
  selfHref: string;
  mode:
    | {
        kind: "list";
        days: number;
        complete: boolean;
        coverageWords: string;
        notPaired: number;
        rows: { key: string; name: string; href: string; status: string; desc: string; age: string; fixTitle: string; fixGoal: string }[];
      }
    | {
        kind: "row";
        name: string;
        status: string;
        fixTitle: string;
        fixGoal: string;
        facts: [string, string][];
        history: { kindWords: string; desc: string; age: string }[];
      };
};

export type BrowserArchiveTasksView = {
  kind: "archive-tasks";
  days: number;
  digest: string;
  problem: string | null;
  releasesSkipped: string | null;
  groups: {
    rule: string;
    label: string;
    items: { taskId: string; title: string; reason: string; repoName: string | null; versionsCount: number }[];
  }[];
};

export type BrowserNewTaskView = {
  kind: "new-task";
  projects: { value: string; label: string }[];
  chosenProject: string;
  typedProject: boolean;
  projectRevision: number | null;
  problem: string | null;
  fromTemplate: boolean;
  solo: boolean;
  planOn: boolean;
  text: string;
  fromLink: string;
  quality: string;
  after: string;
  candidates: { id: string; title: string }[];
  goal: string;
  acceptance: string;
  not: string;
  touches: string;
  scout: boolean;
  taskId: string;
  permissionMode: "auto" | "bypassPermissions";
  optionsUsed: boolean;
  suggestions: { label: string; draft: string; href: string }[];
};

export type BrowserFastStartView = {
  kind: "fast-start";
  title: string;
  repo: string;
  preview: string;
  digest: string;
  terms: [string, string][];
};

export type BrowserImportTaskView = {
  kind: "import-task";
  name: string;
  repo: string;
  url: string;
  title: string;
  body: string;
  head: string | null;
};

export type BrowserRunView = {
  kind: "run";
  runId: number;
  title: string;
  taskId: string;
  taskHref: string;
  startedAt: string | null;
  running: boolean;
  peekable: boolean;
  provider: string;
  facts: { label: string; value: string; mono?: boolean; href?: string }[];
  handoff: { conclusion: string; changes: string[]; verification: string[]; followUps: string[] } | null;
  terminalDiff: {
    files: { path: string; added: number | null; removed: number | null; editorHref: string | null }[];
    /** Absent until the diff opens, null when there's no patch. */
    patchText?: string | null;
    truncated: boolean;
    problem: string | null;
    downloadHref: string;
  } | null;
  proofBundle: { summary: string; checks: { label: string; value: string }[] } | null;
  comments: { id: number; createdAt: string; author: string; path: string | null; line: number | null; editorHref: string | null; note: string }[];
  canComment: boolean;
  noted: boolean;
  revisionSeal: { batch: string; source: string; request: string } | null;
  editorToggle: { on: boolean } | null;
  ciRepairPr: number | null;
  selectedResult: NonNullable<BrowserResultView["selected"]> | null;
  artifacts: { id: number; kindWords: string; bytesStored: number; bytesOriginal: number; truncated: boolean }[];
  notes: { id: number; createdAt: string; author: string; note: string }[];
  canNote: boolean;
  reasonDetail?: string | null;
};

export type BrowserDecisionView = {
  kind: "decision";
  id: number;
  taskId: string;
  taskTitle: string;
  projectName: string | null;
  runWords: string | null;
  runId: number | null;
  createdAt: string;
  deadline: string | null;
  state: string;
  supersededReason: string | null;
  question: string;
  recap: string;
  answeredBy: string | null;
  answeredAt: string | null;
  note: string | null;
  choice: string | null;
  recommendation: string;
  options: { id: string; label: string; consequence: string; reversible: boolean }[];
  overdue: boolean;
  returnTo: string | null;
  refusal: string | null;
  draft: { choice: string | null; note: string | null } | null;
  artifacts: { id: number; kindWords: string; bytesStored: number; truncated: boolean }[];
};

export type BrowserEvidenceView = {
  kind: "evidence";
  pack: EvidencePack;
};

export type BrowserReleaseSheetView = {
  kind: "release-sheet";
  taskId: string;
  repo?: string;
  packageVersion: string;
  projectName: string;
  pr: number;
  approvedSha: string;
  branch: string;
  checkKind: string;
  accessWarning: string | null;
  carries: boolean;
  ciWords: string;
  stopped: { step: string } | null;
  approved: { by: string } | null;
  refusal: string | null;
  local: { message: string; action: string; href: string } | null;
  nonce: string;
  digest: string;
  passwordless: boolean;
  remembered: boolean;
  rememberedUntil: string | null;
  hasPasskey?: boolean;
  hasPhone?: boolean;
  problem: string | null;
  held: string | null;
  changes: { commits: { sha: string; subject: string }[] | null; baseline: string | null; baselineUnreadable: boolean; why?: string };
  terms: { key: string; label: string; value: string }[];
};

export type BrowserTaskResumeView = {
  kind: "task-resume";
  taskId: string;
  taskTitle: string;
  run: number;
  committed: boolean;
  nonceValue: string;
  returnTo: "task" | "chat";
  blocked: string | null;
};

export type BrowserQueueOrderView = {
  kind: "queue-order";
  projectRevision: number;
  queueRevision: number;
  workers: { name: string; retired: boolean; note: string | null; capacity: number; building: number }[];
  tasks: {
    id: string;
    title: string;
    repo: string | null;
    assignedRunner: string | null;
    taken: boolean;
    dispatch: { code: string; headline: string; summary: string } | null;
  }[];
  allWorkersBusy: boolean;
};

export type BrowserTaskLandView = {
  kind: "task-land";
  title: string;
  action: string;
  cancelHref: string;
  lines: string[];
  submitLabel: string;
  key: string;
  into: string;
  undo: boolean;
  whenClean?: boolean;
  dirtyFiles?: string[];
  openPrHref?: string;
  unresolved?: {
    intentId: number;
    branch: string;
    commit: string;
    old: string;
  };
};

export type BrowserTaskHistoryProblemView = {
  kind: "task-history-problem";
  archive?: { href: string; version: string };
  title: string;
  state: string;
  problem: string;
  result: { selected: NonNullable<BrowserResultView["selected"]>; current: boolean } | null;
};

export type BrowserDemoExchange = {
  id: number;
  asked: string;
  reply: string;
  plan: {
    project: string;
    title: string;
    goal: string;
    boundaries: string[];
    checks: string[];
    conclusion: string;
  };
  note: string | null;
  state: string;
  stage: string;
  progress: string | null;
};

export type BrowserDemoResultView = {
  diff: string | null;
  checkLog: string | null;
  checks: { status: string; detail: string };
  screenshot: { href: string; caption: string } | null;
  additions: number;
  deletions: number;
  files: number;
  taskHref: string;
};

export type BrowserDemoChatView = {
  kind: "demo-chat";
  exchanges: BrowserDemoExchange[];
  results: Record<number, BrowserDemoResultView | null>;
  version: number;
  problem: string | null;
  startCommand: string;
};

export type BrowserChatFallbackView = {
  kind: "chat-fallback";
  heading: string;
  projectsCount: number;
  problem: string | null;
  startCommand: string;
  disabledState: null | { code: string; why: string; canManage: boolean; firstRunShown: boolean };
  canManage: boolean;
  subscription: boolean;
  provider: string;
  model: string;
  turnsToday: number;
  dailyTurns: number;
  weeklySpentWords: string;
  weeklyCeilingWords: string;
  pending: { id: number; details: string } | null;
  mint: null | { subscription: boolean; providerLabel: string; weeklyCeilingWords: string; returnTo: string; follow: boolean };
  coordinatorProposals: BrowserCoordinatorProposal[];
  lastTurn: { staticError: string | null; reply: string | null; proposalsDiscarded: boolean } | null;
  candidates: { key: string; title: string; kind: string; goal: string; outOfScope: string | null; touches: string[]; doneWhen: string[]; repoName: string }[];
  recentTurns: { id: number; state: string; failureReason: string | null; tokensIn: number | null; tokensOut: number | null; costWords: string }[];
};

export type BrowserActionReviewView = {
  kind: "action-review";
} & (
  | { mode: "outcome"; title: string; said: string; destination: string; linkLabel: string }
  | { mode: "team-proposal"; backHref: string; card: BrowserActionCard }
  | {
      mode: "confirm";
      proposalId: number;
      title: string;
      evidenceRunId: number | null;
      terms: string[];
      nonce: string;
      label: string;
      passwordMode: "none" | "local-refusal" | "required" | "remembered";
      localRefusal?: { message: string; action: string; href: string };
      freshSince?: string | null;
    }
);

export type BrowserSweepView = {
  kind: "sweep";
  id: number;
  title: string;
  line: string;
  maxParallel: number;
  said: string | null;
  rows: {
    ordinal: number;
    task: string;
    label: string;
    stateLabel: string;
    verdict: { verdict: string; why: string } | null;
    resultTaskId: string | null;
  }[];
  cancel: { openCount: number; runningCount: number; labels: string[]; snapshot: string } | null;
};

export type BrowserWelcomeView = {
  deferredLook?: boolean;
  gallery?: import("../../appearance.js").Gallery;
  kind: "welcome";
  left: number;
  lead: "agent" | "project" | "task" | null;
  inventory: "full" | "summary" | "none";
  canAdd: boolean;
  startBuilderHref: string;
  agent: {
    done: boolean;
    checking: boolean;
    buildsWith: string | null;
    firstTask: string | null;
    noAgentYet: string;
    agents: { id: string; name: string; state: string; command: string | null; inUse: boolean; canUse: boolean }[];
    others: { id: string; name: string; state: string; signIn: string | null; next: string | null; inUse?: boolean }[];
  };
  project: {
    done: boolean;
    notTakingWork: boolean;
    totalCount: number;
    listed: { name: string; path: string }[];
    moreCount: number;
    samplePath: string | null;
    problemWords: string | null;
  };
  task: {
    done: boolean;
    open: boolean;
    waitsForAgent: boolean;
    starters: { label: string; href: string }[];
  };
};

export type BrowserCodeThreadView = {
  kind: "code-thread";
  owner: string;
  available: boolean;
  error: string | null;
  project: string | null;
  projects: { path: string; name: string }[];
  sessions: { id: string; title: string; repo: string; projectName: string; status: string; statusLabel: string }[];
  selected: null | {
    id: string;
    title: string;
    repo: string;
    projectName: string;
    model: string | null;
    branch: string;
    worktree: string;
    nativeThreadId: string | null;
    initialPrompt: string | null;
    status: string;
    statusLabel: string;
    revision: number;
    turnId: string | null;
    deliveryReviewRequired: boolean;
    items: { id: string; type: string; status?: string; text: string }[];
    requests: {
      id: string;
      kind: string;
      title: string;
      detail: string;
      questions: { id: string; question: string; options: { label: string; description: string }[] }[];
    }[];
  };
  deprecatedNotice: string;
  requestId: string;
};

export type BrowserCodeShippingView = {
  kind: "code-shipping";
} & (
  | { mode: "confirm"; sessionId: string; title: string }
  | {
      mode: "form";
      sessionId: string;
      title: string;
      base: string;
      candidate: string;
      changedPaths: string[];
      goal: string;
      acceptance: string;
      visual: boolean;
      error: string | null;
    }
);

export type BrowserCodeNoticeView = {
  kind: "code-notice";
  heading: string;
  message: string;
  backLabel: string;
  backHref: string;
};

/** One agent a Direct Chat picker offers, from the agent inventory (server/direct-chat.ts directChatAgentsOf). */
export type BrowserDirectChatAgent = { id: string; label: string; ready: boolean; mark: string | null; reason: string | null; fix: string | null };

export type BrowserDirectChatModelItem = {
  /** An agent id, kept as the server sent it. */
  provider: string;
  id: string;
  label: string;
  efforts: string[];
  defaultEffort: string | null;
};

type BrowserSessionViewPendingPrompt = {
  kind: "permission" | "question" | "trust" | "menu";
  answerIn: "terminal" | "either";
  message: string;
  toolUseId?: string | undefined;
};

export type BrowserSessionViewState = {
  views: ("chat" | "terminal")[];
  driver: "chat" | "terminal";
  open: boolean;
  terminalId: string | null;
  terminalUnavailableReason: string | null;
  switchingToTerminal?: boolean | undefined;
  switchingReason?: string | null | undefined;
  pendingPrompt?: BrowserSessionViewPendingPrompt | null | undefined;
};

export type BrowserDirectChatsListView = {
  kind: "direct-chats-list";
  problem: string | null;
  /** A reply the chat's plain form couldn't send, given back to edit. */
  unsent?: { thread: string; text: string; request: string; sendAnyway: string };
  projects?: { path: string; name: string }[];
  models?: BrowserDirectChatModelItem[];
  agents?: BrowserDirectChatAgent[];
  requestId?: string;
  /** `providerLabel`: the server's name for the chat's agent (a Gemini chat is Gemini whichever way it runs). */
  threads: { id: string; title: string; project: string; provider: string; providerLabel?: string; running: boolean; statusLabel: string | null; changedFilesCount: number; sessionView?: BrowserSessionViewState | null }[];
};

export type BrowserDirectChatArtifact = {
  id: string;
  kind: "output" | "attachment";
  filename: string;
  mimeType: string;
  byteSize: number;
  url: string;
  sourcePath: string | null;
  createdAt: string;
};

export type BrowserDirectChatTool = {
  id: string;
  ordinal: number;
  name: string;
  detail: string;
  status: "running" | "done" | "error";
  updatedAt: string;
};

export type BrowserDirectChatTimelineEntry =
  | { kind: "text"; text: string }
  | { kind: "tool"; id: string };

export type BrowserDirectChatDetailView = {
  usage?: import("../../agent-thread/providers.js").DirectChatUsage | null;
  kind: "direct-chat-detail";
  guardrails?: import("../../contracts/engine-api.js").DirectChatDetail["guardrails"];
  id: string;
  title: string;
  project: string;
  provider?: string;
  /** The picker entry the chat sits under (server: agent-thread/gemini-chat.ts directChatPickerProvider). */
  pickerProvider?: string;
  providerLabel: string;
  modelId: string;
  effort?: string | null;
  models?: BrowserDirectChatModelItem[];
  agents?: BrowserDirectChatAgent[];
  attachments?: BrowserDirectChatArtifact[];
  slashCommands?: import("../../agent-thread/slash-commands.js").DirectChatSlashCommand[];
  queuedSwitch?: { provider: string; pickerProvider?: string; providerLabel: string; modelId: string; effort: string | null; held?: string | null } | null;
  queuedFollowUp?: { requestId?: string; prompt: string; queuedAt: string; held?: string | null; removeAction?: string | null } | null;
  sessionView?: BrowserSessionViewState | null;
  /** The request ids this chat already has, however they arrived. */
  arrived?: string[];
  running: boolean;
  isLegacy: boolean;
  turns: {
    id: string;
    status?: "running" | "completed" | "stopped" | "failed" | "interrupted";
    statusLabel: string;
    requestId?: string | null;
    userPrompt: string;
    secretCard?: import("../../contracts/engine-api.js").DirectChatDetail["turns"][number]["secretCard"];
    /** What its agent searched the web for, one line each. */
    searches?: readonly string[];
    tools?: readonly BrowserDirectChatTool[];
    timeline?: readonly BrowserDirectChatTimelineEntry[];
    artifacts?: readonly BrowserDirectChatArtifact[];
    liveActivity?: string | null;
    createdAt?: string;
    finishedAt?: string | null;
    assistantText: string;
    errorText: string | null;
    failedPatch?: string;
    provider?: string;
    providerLabel?: string;
    switchedFromProvider?: string | null;
    switchedFromLabel?: string | null;
  }[];
  diff: { unread: boolean; changedFiles: string[]; diffText: string; truncated: boolean };
  ships: {
    mode: "ship" | "keep-branch";
    branch: string;
    state: string;
    taskId: string | null;
    mergeCommand: string | null;
    unsafeFolderNote: string | null;
  }[];
  reviewAgain: boolean;
  requestId: string;
};

export type BrowserDirectChatShipView = {
  kind: "direct-chat-ship";
  threadId: string;
  title: string;
  mode: "ship" | "keep-branch";
  branch: string;
  changedFiles: string[];
  checkCommand: string | null;
  mergeSummary: string;
  autoMergeReason: string | null;
  termsDigest: string;
  goal: string;
  localOwner: boolean;
};

export type ExtraBrowserView =
  | BrowserFlowsListView
  | BrowserFlowImportView
  | BrowserNewFlowView
  | BrowserGalleryUseView
  | { kind: "kit-gallery"; theme: "auto" | "light" | "dark" }
  | BrowserKitView
  | BrowserSubagentsListView
  | BrowserSubagentDetailView
  | BrowserRecipeRunView
  | BrowserRecipeEditorView
  | BrowserRecipePreviewView
  | BrowserLedgerView
  | BrowserMenuView
  | BrowserNotFoundView
  | BrowserNoticePageView
  | BrowserRefusalView
  | BrowserProjectDetailView
  | BrowserProjectBrowseView
  | BrowserProjectGithubView
  | BrowserProjectPickView
  | BrowserProjectOutsideAddView
  | BrowserCodeMapView
  | BrowserFlakyTestsView
  | BrowserArchiveTasksView
  | BrowserNewTaskView
  | BrowserFastStartView
  | BrowserImportTaskView
  | BrowserRunView
  | BrowserDecisionView
  | BrowserEvidenceView
  | BrowserReleaseSheetView
  | BrowserTaskResumeView
  | BrowserQueueOrderView
  | BrowserTaskLandView
  | BrowserTaskHistoryProblemView
  | BrowserDemoChatView
  | BrowserChatFallbackView
  | BrowserActionReviewView
  | BrowserSweepView
  | BrowserWelcomeView
  | BrowserCodeThreadView
  | BrowserCodeShippingView
  | BrowserCodeNoticeView
  | BrowserDirectChatsListView
  | BrowserDirectChatDetailView
  | BrowserDirectChatShipView;
