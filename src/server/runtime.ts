import { type ProjectIdentities } from "../project-identity.js";
import type { FreshFacts } from '../scope.js';
import type { createPersonalQueueRuntime } from '../lead-queue-runtime.js';
import type { FlowRooms } from '../flow-live.js';
import type { IntegrationMonitor } from '../integrations.js';
import type { OidcSettings } from '../oidc.js';
import type { OpenRouterModels } from '../openrouter-models.js';
import type { ProjectCeiling } from '../project.js';
import type { TaskRooms } from '../task-live.js';
/** Captured server state and shared guards. Getters preserve live state across requests. */
import { type IncomingMessage,type ServerResponse } from "node:http";
import { type AssignmentSnapshot } from '../assignment.js';
import { type BrowserPhoneCard,type BrowserResultView,type BrowserTaskTab,type BrowserUpdates } from '../browser-workspace.js';
import { CodingWorkspace } from '../agent-thread/coding-compat.js';
import { type FormFieldOf,type FormView } from "../contracts/console-api.js";
import type { DemoLead } from "../demo.js";
import { type FirstRunStep,type FirstTaskSuggestion } from "../first-run.js";
import { type GoogleVisit } from "../google-mail.js";
import { type ConnectVisit } from "../mcp-connect.js";
import { type CatalogSeams } from "../model-catalog.js";
import { type FailureExplanation } from '../needs-you.js';
import { type OidcClaims,type OidcProvider,type OidcVisit } from "../oidc.js";
import { type Principal } from "../operate-remote.js";
import { type VerifiedApprover } from "../principal.js";
import type { LeadFollowStart } from "../lead-follow.js";
import { type ProjectSettingsView, type ToolsView } from "../settings-data.js";
import { type ProviderConnection } from "../provider-connection.js";
import { type ProviderId } from "../provider.js";
import {
authenticateApprover as checkApproverPassword,
type Scope
} from "../scope.js";
import { SourceBudget } from "../sign-in-guard.js";
import type { CoordinatorProposal,DirectChatProviderId,LeadMessage,LeadProposal,LeadTurn,PlanRevision,TaskFamily,TaskRef } from "../store.js";
import {
type Decision,
type LeadAsk,type LeadThreadScope,
type Run,
type Store,
type Task,
type TaskState
} from "../store.js";
import type { TeamChatProviderResolver } from '../team-chat-authorization.js';
import type { TeamResponse } from '../team-contract.js';
import { createTeamRuntime } from '../team-runtime.js';
import { type ReviewFacts } from "../workspace-projection.js";
import { WorktreePool } from "../worktree.js";
import { type Chrome,type Screen } from "./screen.js";
import { type ServeOptions } from "./http.js";
import { type ChatEnablement,type LiveTurn,type ReplacedThread,type TaskChatFocus } from "./chat-projection.js";
import { type ProjectPeek, type PlanContractView, type PlanRevisionLedgerView, type RevisionDocView, type RevisionView, type RouteView } from "../task-projection.js";
import { type ResultDetail } from "../result-projection.js";

import { type FastOwnerPrincipal } from "../owner-mode.js";
import { type FastOwnerTransport } from "../public-access.js";
import { PersistentSessions,type Session,type SsoIntent,type Who } from "./session.js";

export interface ServerRuntime {
  workSnapshots: import("../work-snapshots.js").WorkSnapshots | null;
  workReader: import("../read-executor.js").ReadExecutor | null;
  workRevision: Required<import("../workspace-revision.js").WorkspaceRevision>;
  localRouteAllowed: (who: Extract<Who, { via: "cookie" }>, route: import("./route-table.js").RouteDeclaration) => boolean;
  terminalAvailable: boolean;
  sidebarProjects: () => { path: string; name: string }[];
  codingActorAllowed: (actor: { name: string; generation: number; }) => boolean;
  coding: CodingWorkspace | null;
  codingProjectAllowed: (repo: string) => boolean;
  store: Store;
  sendScreen: (response: ServerResponse, status: number, s: Screen) => void;
  chromeFor: (project: string | null, active: Chrome["active"], listPane?: unknown, scope?: Chrome["scope"]) => Chrome;
  visible: (repo: string | null) => boolean;
  managedRepos: () => string[];
  codingProblem: string | undefined;
  unscopedMode: boolean;
  admissionList: () => string[] | null;
  routeViewOf: (taskId: string, ref: TaskRef | null, scope: Scope | null, now: Date, who: Who) => RouteView | null;
  workAccess: () => { principal: "operator"; repos: string[] | null; includeUnplaced: boolean; viewer: string | null; };
  evidenceRoot: string;
  firstRunStepsNow: (now: Date, deferHistory?: boolean) => FirstRunStep[] | null;
  restricted: () => boolean;
  revisionDocOf: (row: PlanRevision) => RevisionDocView | null;
  familyOf: (taskId: string) => TaskFamily | null;
  failureOf: (runs: readonly Run[], assignment: AssignmentSnapshot | null, readLog?: boolean) => FailureExplanation;
  dockedConversation: (who: Who, focusTask: TaskChatFocus | null, chatProject: string | null, now: Date, back: string, resultRunId?: number | null) => import("../browser-workspace.js").BrowserConversation | null;
  planViewOf: (taskRef: number) => { document: string; sha256: string; run: number; } | null;
  mintApprovalNonce: (name: string, taskId: string, digest: string) => string;
  /** The nonce still held for this person, task and digest, else a new one (the approval card's read). */
  heldApprovalNonce: (name: string, taskId: string, digest: string) => string;
  planContractViewOf: (taskRef: number, scope: Scope | null) => PlanContractView | null;
  familiesInView: (project: string | null, options?: Parameters<Store["taskFamiliesAdmitted"]>[2]) => TaskFamily[];
  runIsTaskResult: (run: Pick<Run, "role" | "finishedAt">) => boolean;
  explainAttempt: (run: Run, receipt: AssignmentSnapshot["receipt"] | null, readLog?: boolean) => FailureExplanation;
  taskChatFocus: (taskId: string | null, now: Date, who?: Who, options?: { mintNonce?: boolean; }) => TaskChatFocus | null;
  familyTasksInView: (project: string | null, state?: TaskState, limit?: number) => (Task & { repo: string | null; })[];
  clock: () => Date;
  taskRooms: TaskRooms;
  identify: (request: IncomingMessage, touch?: boolean, limited?: boolean, refusedToken?: { principal?: Principal; elsewhere?: boolean; }, recordTokenUse?: boolean) => Who | null;
  liveCeiling: () => { repos: string[]; roots: readonly string[]; canon?: (path: string) => string | null };
  /** Repositories this console added from outside every projects folder (pages.ts projectsOpen, a password typed now):
   * `admit` puts one, proved and admitted by its caller, in the live ceiling now. */
  outsideAdmissions: { admit: (repo: string) => void };
  /** Project identities without reading folders on the console's thread (project-identity.ts). */
  identities: ProjectIdentities;
  taskScreen: (response: ServerResponse, who: Who, taskId: string, problem: string | null, status: number, scopeDraft?: URLSearchParams, cancelDraft?: string, editPlan?: boolean, page?: TaskPageExtras) => void;
  runVisible: (run: Run) => boolean;
  runIsLive: (run: Pick<Run, "outcome" | "leaseId" | "taskRef">) => boolean;
  options: ServeOptions;
  reviewFactsFor: (runId: number) => ReviewFacts | null;
  resultDetailOf: (run: Run, who: Who, now: Date) => ResultDetail;
  taskRepoOf: (taskRef: number) => string | null;
  ceiling: ProjectCeiling;
  taskViewData: ReturnType<typeof import("./task-views.js").createTaskViews>["taskViewData"];
  consoleProjects: () => string[];
  /** Whether an unavailable deferred project belongs to this `up` console and this account (never widens `liveCeiling`). */
  deferredProjectVisible: (repo: string) => boolean;
  /** Whether a stored unreadable-project block is within this console's project (or `up` deferred) scope. */
  blockedProjectVisible: (repo: string) => boolean;
  flowRooms: FlowRooms;
  providerHome: string;
  toolHome: string | undefined;
  leadPrincipal: (who: Who, access?: "read" | "act") => VerifiedApprover | null;
  chatScopeOf: (focusTask: TaskChatFocus | null, chatProject: string | null) => LeadThreadScope;
  liveTurns: Map<number, LiveTurn>;
  /** A lead reply started on a thread: pages with that conversation open follow it (server/live.ts). */
  liveTurnStarted: (thread: number) => void;
  leadConversationRows: (who: Who, principal: VerifiedApprover, focusTask: TaskChatFocus | null, now: Date, chatProject?: string | null, past?: import("../store.js").LeadThread | null, timeline?: boolean) => { messages: LeadMessage[]; proposals: LeadProposal[]; decisions: Map<number, Decision>; coordinatorProposals: CoordinatorProposal[]; pending: LeadTurn | null; recent: LeadTurn[]; ask: LeadAsk | null; staleAsk: number | null; asks: Map<number, LeadAsk>; queue: Map<number, import("../lead-queue.js").LeadQueueRow>; previous: ReplacedThread | null; failure: string | null; thread: number | null; threadKey: string | null; readMark: { key: string; at: string } | null; older: string | null; extras: import("../browser-workspace.js").BrowserThreadExtra[]; };
  demoLeadHere: () => DemoLead | null;
  teamBrowserReply: (reply: TeamResponse, actor: { name: string; generation: number; }) => TeamResponse;
  team: ReturnType<typeof createTeamRuntime>;
  /** The personal lead queue (lead-queue-runtime.ts): a message sent while the person's lead is busy waits here. */
  personalQueue: ReturnType<typeof createPersonalQueueRuntime>;
  teamChatProvider: TeamChatProviderResolver;
  pullRequestTargetOf: (runId: number) => string | null;
  chatEnablement: (project?: string | null, personal?: () => boolean) => ChatEnablement;
  startLeadConversation: (who: Who, principal: VerifiedApprover, enabled: Extract<ChatEnablement, { ok: true; }>, ceilingUsd: number, follow: LeadFollowStart, now: Date, scope?: LeadThreadScope, request?: string) => number | null;
  projectFamilyPeek: (repo: string, now: Date) => ProjectPeek;
  needsYouBadge: (project: string | null) => { count: number; saturated: boolean; };
  liveRefreshSeconds: () => number;
  /** One work index page for an already-admitted reader, read at most once per workspace revision (console-chrome.ts). */
  sharedIndexPage: (access: import("../work-summary.js").WorkSummaryAccess, options: import("../work-index.js").WorkIndexOptions) => import("../work-index.js").WorkIndexPage;
  chatKeyFor: (provider: DirectChatProviderId) => { key: string; source: "environment" | "stored"; } | null;
  chatCatalog: () => Promise<import("../converse.js").CatalogModel[] | null>;
  /** The catalog as last fetched: what a page shows. A page never fetches. */
  chatCatalogKnown: () => import("../converse.js").CatalogModel[] | null;
  leadRecheckedAt: number;
  checkLocalAgents: (fresh?: boolean) => Promise<void>;
  /** The sign-in check under way, if one is, waited for at most `maxMs` (the first task's filing). */
  localAgentsSettled: (maxMs: number) => Promise<void>;
  localSignIn: { at: number; signedIn: boolean; states: Record<"claude" | "codex", ProviderConnection["state"] | "unverified">; } | null;
  /** Every supported agent on this computer, as the last detection saw them (agent-detect.ts); null until it answers. */
  localAgents: import("../agent-detect.js").AgentDetection | null;
  localReadiness: import("../first-run-detect.js").AgentReadiness[] | null;
  /** The first-run agent step's answer (remote-aware, serve.ts agentSignedIn): null until the first check is in. */
  agentStepDone: () => boolean | null;
  agentSignInCommand: () => string;
  connectionCheck: (provider: ProviderId, fresh?: boolean) => Promise<ProviderConnection>;
  /** What the last sign-in check said: what a page shows. A page never checks (docs/plans/get-side-effects.md). */
  connectionKnown: (provider: ProviderId) => ProviderConnection | null;
  /** The last answer of each other check a page shows; a page only reads it. */
  lastChecks: import("./last-checks.js").LastChecks;
  checkRelease: () => Promise<{ version: string } | { problem: string }>;
  modelCatalog: ((key: string | null, refresh?: boolean) => Promise<OpenRouterModels>) & { known: (key: string | null) => OpenRouterModels | null };
  modelSeams: CatalogSeams;
  toolsViewOf: (repo: string, codex: unknown[] | null, kit?: string | null, wanted?: string | null) => ToolsView;
  codexServers: (repo: string) => Promise<unknown[] | null>;
  projectViewOf: (repo: string, who: Who) => ProjectSettingsView;
  sessions: PersistentSessions;
  integrations: IntegrationMonitor;
  consoleOrigin: (host: string | undefined) => string | null;
  storagePool: (databaseFile: string) => WorktreePool;
  ssoSettings: () => OidcSettings | null;
  leadWords: () => string | null;
  settingsUpdates: (actor: string, csrf: string) => BrowserUpdates | null;
  phoneSetup: (who: Who) => BrowserPhoneCard | undefined;
  authenticateApprover: (who: Who, token: string, repo?: string | null) => ReturnType<typeof checkApproverPassword>;
  /** A credential act (passwordless.md's closed list): a password typed now, never a session or a remembered one. */
  authenticateCredential: (who: Who, token: string, repo?: string | null) => ReturnType<typeof checkApproverPassword>;
  projectOf: (who: Who, request: IncomingMessage) => string | null | undefined;
  bustBadge: () => void;
  revisionDestination: (child: string, back: string) => string;
  deletedRepos: Set<string>;
  lookupSession: (candidate: string, touch?: boolean) => Session | null;
  authorizeMutation: (request: IncomingMessage, who: Who, body: FormView<FormFieldOf<"mutationGuard">>, options?: { allowJson?: boolean }) => { status: number; message: string; reconnect?: import("./mutation-key.js").Reconnect } | null;
  leadSaid: Map<string, { turn: number | null; message: string; }>;
  armTaskResume: (response: ServerResponse, who: Who, taskId: string, named: string, returnTo: "chat" | "task", now: Date) => void;
  chatFetcher: { (input: RequestInfo | URL, init?: RequestInit): Promise<Response>; (input: string | URL | Request, init?: RequestInit): Promise<Response>; };
  consumeApprovalNonce: (nonce: string, name: string, taskId: string, digest: string) => boolean;
  recordSignIn: (actor: string, action: string, outcome: string, detail?: string | null) => void;
  ssoProvider: { issuer: string; provider: OidcProvider; at: number; } | null;
  /** The identity provider as last discovered; a page never discovers it. */
  providerKnown: (issuer: string) => import("../oidc.js").OidcProvider | null;
  providerFor: (issuer: string) => Promise<{ ok: true; provider: OidcProvider; } | { ok: false; said: string; }>;
  connectVisits: Map<string, ConnectVisit>;
  defaultProject: string | null;
  googleVisits: Map<string, GoogleVisit>;
  setupAttemptsLeft: number;
  ssoOffer: () => { label: string; operatorsOnly: boolean; } | null;
  signInLinks: Map<string, import("./session.js").SignInLink>;
  /** v147: this console start's key epoch (easy-start C2). */
  keyEpoch: string;
  /** Easy-start C2: the browser mutation key (server/mutation-key.ts): the one check, issuing and delivering a key. */
  browserKeys: import("./mutation-key.js").BrowserKeys;
  linkKey: (code: string) => string;
  fromThisComputer: (request: IncomingMessage) => boolean;
  fastTransportOf: (request: IncomingMessage) => FastOwnerTransport;
  fastPrincipalOf: (who: Who | null | undefined, request: IncomingMessage) => FastOwnerPrincipal | null;
  /** Cockpit B2: the request's live password-freshness facts (null off a browser session). */
  freshFactsOf: (request: IncomingMessage, who: Who | null) => FreshFacts | null;
  passwordAllowed: (name: string) => boolean;
  arrival: (request: IncomingMessage) => { agent: string | null; address: string; };
  cookieSecure: "" | "; Secure";
  ssoVisits: Map<string, { visit: OidcVisit; provider: OidcProvider; redirect: string; intent: SsoIntent; returnTo: string; expires: number; startedAt: number; session: { hash: string; generation: number } | null; }>;
  ssoHandoffs: Map<string, { claims: OidcClaims; issuer: string; intent: SsoIntent; returnTo: string; expires: number; checkedAt: number | null; session: { hash: string; generation: number } | null; }>;
  joinSourceOf: (request: IncomingMessage) => string;
  signInBudget: SourceBudget;
  signInActor: (name: string | null) => string;
  minutesWords: (ms: number) => string;
  joinGlobal: { tokens: number; refilledAt: number; };
  joinBySource: Map<string, { tokens: number; refilledAt: number; }>;
  catalogCache: { at: number; models: import("../converse.js").CatalogModel[]; credential?: string } | null;
  CHAT_CANDIDATE_TTL_MS: number;
  CHAT_CANDIDATES_PER_APPROVER: 9;
  peekSay: (message: string, final?: boolean) => import("../html.js").Html;
  peekCache: Map<string, { fragment: import("../html.js").Html; bytes: number; at: number; }>;
  PEEK_CACHE_TTL_MS: 10000;
  peekCacheBytes: number;
  peekInFlight: Map<string, Promise<import("../html.js").Html>>;
  PEEK_GLOBAL_INFLIGHT: 4;
  peekBySession: Map<string, number>;
  PEEK_SESSION_INFLIGHT: 2;
  peekName: (path: string) => import("../html.js").Html;
  PEEK_FRAGMENT_BYTES: number;
  peekEvict: () => void;
  allowedHost: (host: string | undefined) => boolean;
  revisionViewOf: (ref: ReturnType<Store["lookupRef"]>) => RevisionView | null;
  revisionLedgerOf: (taskRef: number) => PlanRevisionLedgerView;
  firstTasks: Map<string, { until: number; found: FirstTaskSuggestion[] | null; reading: boolean; }>;
}

export type TaskPageExtras = {
  loaded?: import("./result-page.js").ResultFamily;
  tab?: BrowserTaskTab;
  result?: { selected: NonNullable<BrowserResultView["selected"]>; current: boolean } | null;
  admissible?: ReadonlySet<number>;
  recordPack?: import("../evidence-pack.js").EvidencePack | null;
  decide?: boolean;
};
