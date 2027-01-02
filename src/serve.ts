import { SaveChanged } from "./asked-first.js";
import { visibleProposal } from "./chat-task-actions.js";
import { projectReplyPages } from "./lead-pages.js";
import { crewLines } from "./crew/change.js";
import { CHAT_PAGE_MESSAGES, replyTaskStatus, replyTurns, taskHeadlines } from "./lead-reply-status.js";
import { secretFolder } from "./tool-secret-store.js";
import { pendingNetworkRequests } from "./agent-network-request.js";
import { admitRemoteTerminalRequest, isRemoteTerminalRequest, REMOTE_TUI_READ_ROUTES, sendTerminalConnectionRefusal } from "./terminal-connection.js";
import { fallbackSettingOf } from "./fallback.js";
import { acceptedIdentities, recoverLearning } from "./project-learning.js";
import { consoleFolderGate, syncProjectIdentities, type ProjectIdentities } from "./project-identity.js";
import { inFolderScope, type FolderGate } from "./folder-gate.js";
import { firstTasksOffThread, recoverLearningOffThread } from "./learning-look.js";
import { loadOrCreateVapidKeys } from "./push.js";
import { checkoutPlan } from "./checkout-cleanup.js";
import { latestReleaseFor, usageChipOf, type ProjectSettingsView, type ToolsView } from "./settings-data.js";
import { LastChecks } from "./server/last-checks.js";
import { adoptLeadOpenRouterKey, openRouterCredentialKey, readOpenRouterKey } from "./openrouter-key.js";
import { closeExpiredUnattendedGrants } from "./flow-unattended.js";
import { isKeyedProvider } from "./acp-agents.js";
import { PROVIDER_IDS } from "./provider.js";
import { taskMovedSince } from "./chat-ask.js";
import { linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { signInsUnavailableWords } from "./check-access.js";
import { commandDefaultOn, LIVE_VIEW_CONSENT, savedCommands, liveViewConsentDigest, stopSharedCommands } from "./live-detail.js";
import { html, htmlString, textHtml, type Html } from "./html.js";
import type { RunActivity } from "./activity-line.js";
import { browserAssetPath, browserAssetsAvailable, browserStylePaths, browserWorkspaceDocument, WORKSPACE_STYLE } from './browser-shell.js';
import { lazyPartsOf } from './browser-lazy-parts.js';
import { drawView, drawWorkspace, viewerOf } from './workspace-ssr.js';
import { presenceSeedOf } from './multiplayer-presence.js';
import { accessKey, countsKey, indexKey, projectSummaryOf, RevisionCache, summaryKey } from './console-chrome.js';
/** How often the background checks look at what is due (docs/plans/get-side-effects.md), and how often this
 * computer's agent sign-ins are asked again. */
const BACKGROUND_CHECKS_MS = 30_000;
const LOCAL_AGENTS_EVERY_MS = 2 * 60_000;
/** The two agents this computer's sign-in check asks (serve.ts checkLocalAgents). */
const LOCAL_AGENTS = ["claude", "codex"] as const;
type LocalAgent = typeof LOCAL_AGENTS[number];
const SIGNED_IN_STATES: ReadonlySet<string> = new Set(["connected", "key-works", "key-present"]);
/** How long a sign-in seen here outlasts checks that couldn't conclude (heldSignIn). */
const SIGNED_IN_HOLD_MS = 10 * 60_000;
import { boundProjectSummary,browserCrewFromIndex,browserCrewOf,BROWSER_CREW_LIMIT,browserNavigationOf,browserProjectsOf,needsYouLabelOf,type BrowserChatLink,type BrowserPhoneCard,type BrowserProjectState,type BrowserStepUp,type BrowserUpdates,type BrowserWorkspace } from './browser-workspace.js';
import { SETTINGS_GROUPS } from "./design/kit.js";
import { PAGE_WORK_HEADER,PAGE_WORK_VERSION } from './page-work-contract.js';
import { sharedActionPayload } from './chat-actions.js';
import { CodingWorkspace, prepareCodingContext } from './agent-thread/coding-compat.js';
import { codingSessionPermissions, codingSkillsManifest } from './agent-thread/fence.js';
import { createCodexCodingProvider } from './agent-thread/providers.js';
import { CONSOLE_FORMS,readForm,type FormFieldOf,type FormView } from "./contracts/console-api.js";
import type { DemoLead } from "./demo.js";
import { createFlowRooms,flowFingerprint } from "./flow-live.js";
import { type GoogleVisit } from "./google-mail.js";
import { displayLeadMessages } from "./lead-display.js";
import { carryLeadFollow,type LeadFollowStart,recordLeadFollowFailure,runLeadFollowPass,startLeadFollowWake } from './lead-follow.js';
import { leadNameOf } from "./lead-identity.js";
import { createLiveBus,followWorkspace } from "./live-bus.js";
import { computerTimers, startMaintenance } from './maintenance.js';
import { writerFree, WRITER_WAIT_MS } from "./loop-yield.js";
import { checkoutPlanOffLoop } from './checkout-plan-off-loop.js';
import { asReadOnlyRequest } from './read-only-request.js';
import { connectionsOf,localConnectOf,oneClickOf,type ConnectVisit } from "./mcp-connect.js";
import { MOBILE_VIEWPORT_SCRIPT } from "./mobile-viewport.js";
import { projectAuthority } from "./project-access.js";
import { quietOwnToolAlerts } from "./harness-problems.js";
import { discoverTools,projectToolsOf,savedProjectMcp,secretsSetFor,TOOL_CATALOG,toolSecretStorage,toolStanding } from "./project-tools.js";
import { lookProjectMcp } from "./folder-look.js";
import { toolRefusal } from "./policy.js";
import { isEdgeAddress,refuseEdge } from "./server/edge-refusal.js";
import { announcePasswordBearer, isPasswordBearer, PASSWORD_BEARER_REFUSED, passwordBearerAccepted } from "./password-bearer.js";
import { createSharedGuards } from "./server/guards.js";
import { createDirectionHandlers } from "./server/directions.js";
import { createRoadmapHandlers } from "./server/roadmap.js";
import { canvasPagesHandlers } from "./server/canvas-pages.js";
import { PAGE_TOO_LARGE } from "./contracts/canvas-page.js";
import { createDecideHandlers } from "./server/decide.js";
import { createChatThreadHandlers, readMarkOf, threadWindowExtras } from "./server/chat-thread.js";
import { createPanelHandlers } from "./server/panels.js";
import { createHandoffHandlers } from "./server/handoff.js";
import { createTaskOverviewHandlers } from "./server/task-overview.js";
import { createSharedBrowserHandlers, createSharedBrowserLeadRunner } from "./server/shared-browser.js";
import { BrowserControlManager } from "./browser-control.js";
import { CredentialBroker } from "./credential-broker.js";
import { createHandlerRegistry } from "./server/handler-registry.js";
import { type RemoteHookContext } from "./server/remote-hooks.js";
import { createRemoteHandlers,type RemoteRuntime } from "./server/remote.js";
import { evaluateRoutePolicy,holdsRole,routePrincipalOf,withEdgePolicy } from "./server/route-policy.js";
import { matchRoute,ROUTES } from "./server/route-table.js";
import { createTaskViews } from "./server/task-views.js";
import { runActivityOf } from "./task-activity.js";
import { createTaskRooms, decodeTaskParts, encodeTaskParts, liveTaskNowWave, taskFingerprintParts } from "./task-live.js";
import type { LiveDelta } from "./live-delta.js";
import type { TeamChatProviderResolver } from './team-chat-authorization.js';
import type { TeamResponse } from './team-contract.js';
import { createTeamRuntime } from './team-runtime.js';
import { createPersonalQueueRuntime } from './lead-queue-runtime.js';
import type { LeadQueueRow } from './lead-queue.js';
import { workCountsByProject, workIndexPage, type WorkIndexOptions, type WorkIndexPage } from "./work-index.js";
import { askedPages, outsideWorkReads, pageReaderOf, pageReadsOf, prefetchedPage, providePages, readerOf, resultReaderOf, withWorkReads } from "./work-reads.js";
import { WorkSnapshots, type SnapshotJob, type SnapshotPage } from "./work-snapshots.js";
import { createEngineHandlers } from "./server/engine-api.js";
import { isPatchedNodeSqlite, nodeCandidates, nodeSqliteWarning } from "./engine-sqlite-floor.js";
import { enterRehearsal, inRehearsal } from "./rehearsal.js";
import type { WorkSummaryAccess } from "./work-summary.js";
import { onlyChatReceipts, prepareWorkspaceRevision, WorkspaceValidatorCache } from "./workspace-revision.js";
/**
 * The web console (§7, grown per the console review): the whole built-in
 * queue, visible and operable from a phone. `toolroll serve` — node:http,
 * no dependencies, no JavaScript in the page. TLS is a proxy's job and the
 * docs say so; what is not delegated is everything else:
 *
 * **Authentication is required on every bind, localhost included.** The
 * credential is the approver's — the same name-and-token that approves a
 * scope and answers in the CLI — because `answered_by` must be an identity
 * somebody proved, not a string a request asserted. A browser logs in once
 * (POST /login) and carries an HttpOnly SameSite=Strict session cookie; an
 * API caller sends `Authorization: Bearer <name>:<token>` per request. The
 * token never travels in a URL, where it would land in history and logs.
 *
 * **Every request proves its Host** against the names this server was told
 * it answers as. Cookie-authenticated mutations additionally pass one
 * centralized gate — `authorizeMutation` — that proves content type, an
 * allowed Origin, and the per-session CSRF nonce, and refuses duplicated
 * security fields; a mutation route cannot forget a check it never wrote.
 * Bearer mutations carry no cookie for a hostile page to ride, so they skip CSRF.
 * Step-up ceremonies still require a cookie session; repeating a bearer password cannot approve.
 *
 * **Approval is step-up.** A session alone never approves a scope: the
 * approval form restates the goal, the exclusions, and the touches — the
 * three fields the digest binds — and requires the approver token typed
 * again, plus (for browsers) a single-use nonce minted when the form was
 * rendered, bound server-side to who saw which digest of which task. A
 * stolen cookie can read; it cannot agree to work.
 *
 * **GET never mutates.** Overdue-ness is derived at render time from the
 * deadline on the row; the durable expiry sweep belongs to the CLI's
 * surfaces and the loop, not to a crawler hitting a page.
 *
 * **Everything rendered is escaped at the sink**, and every identifier in an
 * href is URL-encoded first — HTML escaping does not make `a/b?x=1` a valid
 * path segment. The CSP is belt to those suspenders.
 *
 * **Evidence goes through one verified reader** (`readVerifiedArtifact`) and
 * membership is enforced by the lookup — a decision serves only its linked
 * artifacts, a run only its own rows, and when this server was scoped to a
 * repo, only runs whose task belongs to that repo (or to no repo yet).
 */

import { createHash,randomBytes } from "node:crypto";
import { keepSlowRequest, Timeline } from "./latency-timeline.js";
import { readFileSync } from "node:fs";
import { createServer,type IncomingMessage,type Server,type ServerResponse } from "node:http";
import { homedir,hostname } from "node:os";
import { sameMachineHost } from "./machine-identity.js";
import { dirname,join } from "node:path";
import { defaults, savedAppearance } from "./appearance.js";
import { pinnedAccent } from "./accent-colors.js";
import {
CHAT_KEY_ENV,
credentialKeyOf,
fetchOpenRouterCatalog,
isSubscriptionChatProvider,
priceForConfig,
subscriptionCredentialKey
} from "./converse.js";
import { hasForbiddenControls } from "./decision.js";
import { UPDATE_PAUSED,updateAdmissionPaused } from "./update-gate.js";
import { scanForSecrets } from "./evidence.js";
import { run as execRun } from "./exec.js";
import { findFirstTasks,firstRunSteps,signInCommandFor,type FirstRunStep,type FirstTaskSuggestion } from "./first-run.js";
import { installMethod } from "./install-method.js";
import { createIntegrationMonitor } from "./integrations.js";
import { logEvent } from "./log.js";
import { LEAD_MESSAGE_MAX_CHARS, leadFailureText, runLeadTurn } from "./lead.js";
import { livePin, reconcileStaleChatPricePin, type CatalogSeams } from "./model-catalog.js";
import { modeTermsFromJson } from "./modes.js";
import { envValue } from "./names.js";
import { discoverOidc,type OidcClaims,type OidcProvider,type OidcVisit } from "./oidc.js";
import { openRouterModelsCache } from "./openrouter-models.js";
import { REMOTE_MESSAGES,type Principal } from "./operate-remote.js";
import { verifyApproverStanding,type VerifiedApprover } from "./principal.js";
import { PROJECT_CONCURRENCY_DEFAULT,projectConcurrency } from "./project-concurrency.js";
import { projectHoldings,projectRunning } from "./project-delete.js";
import {
projectName,
resolveCeiling,
rowVisible
} from "./project.js";
import { authPauseOf, noteSignInProbe, signInNotices } from "./provider-auth.js";
import { createConnectionChecker,type ProviderConnection } from "./provider-connection.js";
import { detectAgents,type AgentDetection } from "./agent-detect.js";
import { acpCheckedHere, acpCheckEvidenceHere, acpModelsHere, firstTaskRouted } from "./welcome-facts.js";
import { detectedFillPicks, fillFirstDetected, firstRunAgentDecision, pathFactsFromDetection, readinessSnapshot, type AgentReadiness } from "./first-run-detect.js";
import { givenRepos } from "./status-probe.js";
import { startAgentPty } from "./agent-pty.js";
import { loadPtySpawn } from "./live-terminal.js";
import { StatusExecutor } from "./status-executor.js";
import { ALL_CREDENTIAL_ENV,type ProviderId } from "./provider.js";
import { fastTransportOf as classifyFastTransport, hstsFor, LOOPBACK_PEERS, plainHttpRefusal, requestFromThisComputer, tailnetInterfaceAddresses, transportOf, type FastOwnerTransport } from "./public-access.js";
import { attachReadExecutor,defaultReadWorkers,ReadExecutor } from "./read-executor.js";
import { readyMerges } from "./ready-merges.js";
import { cachedRelease,isNewer,runnerVersions,updateChecksOff,type Release } from "./releases.js";
import { limitWords,FLUSH_MS as REQUEST_BUDGET_FLUSH_MS,RequestBudget,SOURCE_BUDGET_DEFAULTS,SourceAdmission,type Admission } from "./request-budget.js";
import {
REQUEST_TOKEN,
RESULT_REVIEW_SCRIPT
} from "./result-review.js";
import { buildReviewOf } from "./review-switch.js";
import { reviewAgentName } from "./agentconfig.js";
import { isAlive as runnerAlive } from "./runner.js";
import {
FRESH_WINDOW_MS,
freshFacts,
ssoNowAvailable,
type FreshFacts
} from "./scope.js";
import { instrumentRequest } from "./server-telemetry.js";
import { createChatHandlers } from './server/chat.js';
import { askInputs, snapshotStands } from "./server/work-visit.js";
import { otherAsks } from "./server/work-read.js";
import { createLiveHandlers, rereadBrowser } from './server/live.js';
import { createTerminalHandlers, terminalHostFor } from './server/terminals.js';
import { createDirectChatHandlers } from './server/direct-chat.js';
import { declareSoloOnUpgrade, sessionStandsIn } from './install-mode.js';
import { migrateFastModeNetworks } from './route-change.js';
import { createSweepHandlers } from './server/sweeps.js';
import { sweepSkillBundleUpdates } from './skill-library.js';
import { createFlowsHandlers } from './server/flows.js';
import type { HandlerContext } from './server/handler-context.js';
import { createPagesHandlers } from './server/pages.js';
import { createPhoneSettingsHandlers } from './server/settings-phone.js';
import { createPhoneAccess, workspaceLabelOf } from './companion/access.js';
import { createCompanionReads } from './companion/reads.js';
import { CanvasCaptureManager } from './canvas-capture.js';
import { libraryHandlers, libraryProject } from "./server/library.js";
import { indexLibrary, indexLibraryOffThread, stopLibraryIndexing } from "./library/indexer.js";
import { canvasHandlers } from './server/canvas.js';
import { canvasServerFence } from './invoke.js';
import { withCompanionCanvas } from './companion/canvas.js';
import { leadConfigFor } from './project-lead.js';
import { createCompanionAgents } from './companion/agents.js';
import { createAgentSignIn } from './companion/agent-sign-in.js';
import { createCompanionActions } from './companion/actions.js';
import { createCompanionChat } from './companion/chat.js';
import { chatAttachmentsRootFor } from './companion/attachments.js';
import { createCompanionDirectChat } from './companion/direct-chat.js';
import { settleInterruptedDirectCards } from './direct-chat-card.js';
import { createCompanionWork } from './companion/work.js';
import { createCompanionRoadmap } from './companion/roadmap.js';
import { createCompanionBrowser } from './companion/browser.js';
import { createCompanionPush, getOrCreateStoreApnsCoordinator } from './companion/push.js';
import { terminalAccess } from './companion/terminal-access.js';
import { createCompanionUpdate } from './companion/update.js';
import { markLocalActivity } from './presence-hold.js';
import { createPeopleHandlers } from './server/people-tokens.js';
import { createPasskeySignInHandlers } from './server/passkey-sign-in.js';
import type { RouteDeclaration } from './server/route-table.js';
import type { ServerRuntime } from './server/runtime.js';
import { createSettingsHandlers } from './server/settings.js';
import { readPurpose, requestContext } from "./server/request-context.js";
import { inPlaceRoute, prefetchRoute } from "./server/in-place.js";
import { settingsNavFor } from "./settings-shared.js";
import { advancedShownFor } from "./advanced.js";
import { FAST_ONLY_LOCAL_ACTS,LOCAL_OWNER_ELSEWHERE,asLocalOwner,localModeOn,localOwnerRefusal,localOwnerStandsNow,type LocalPrincipal } from "./local-owner.js";
import { FAST_OWNER_ACTS, fastOwnerMay, fastOwnerTransportAllowed, fastPrincipalOf as buildFastPrincipal, ownerMode, ownerModeSetting, type FastOwnerPrincipal } from "./owner-mode.js";
import { defaultAgentOf,fillDefaultRouting,fillRoutingOnSignIn } from "./model-choices.js";
import { viewScreen,type Chrome,type Crumb,type Screen } from "./server/screen.js";
import type { BrowserRefusalView } from "./browser/views/extra-types.js";
import { bareDocument,focusDocument,pinnedSwipeDecide,pinnedTheme } from "./server/bare-document.js";
import { DEMO_BANNER,DEMO_BANNER_SHORT } from "./server/chrome-helpers.js";
import { refuse } from "./server/refuse.js";
import { authoredSensitive,ONE_TIME_SECRET,SENSITIVE_INPUT } from "./server/sensitivity.js";
import { BODY_CAP,BodyTooLarge,PAGE_DRAIN,form,loginHref,passwordSetNext,refusalNext,matchTaskPath,page,projectChatHref,redactedPath,redirect,respond,safeReturn,SHUTDOWN_WAIT_MS,taskChatHref,type ServeOptions } from "./server/http.js";
import { type Compression } from "./server/compress.js";
import { validatorMatches, weakValidator } from "./server/validators.js";
import { decisionsFor,LEAD_BY_DEFAULT_FACT,leadBrowserMessages,leadChatVersion,NOT_STARTED_SESSION,TASK_COMPOSER_MODES,teamProposalCardData,type ChatEnablement,type LiveTurn,type ReplacedThread,type TaskChatFocus } from "./server/chat-projection.js";
import { type ProjectPeek } from "./task-projection.js";
import { serverErrorPage,wrongHostPage } from "./server/bare-auth-pages.js";
import { NO_PROJECT,NO_TOUCH_FRAGMENTS,NONCE_CAP,NONCE_TTL_MS,PersistentSessions,SESSION_ABSOLUTE_MS,SESSION_IDLE_MS,sessionWithinLifetime,SIGN_IN_LINK_MS,SIGN_IN_LINK_PATH,type ApprovalNonce,type DecisionServer,type SignInLink,type SsoIntent,type Who } from "./server/session.js";
import { createTasksHandlers } from './server/tasks.js';
import { createWelcomeHandlers } from './server/welcome.js';
import { createBrowserKeys, KEY_FILL_SCRIPT, pagePathOf } from './server/mutation-key.js';
import { DEFAULT_GUARD_POLICY,passwordGuardOf,provenPasswordAccount,SourceBudget,withPasswordSource } from "./sign-in-guard.js";
import { sourceKey } from "./source-key.js";
import { readSsoSettings } from "./sso-settings.js";
import type { ChatConfig,CoordinatorProposal,DirectChatProviderId,LeadMessage,LeadProposal,LeadThread,LeadTurn,SubscriptionChatProviderId } from "./store.js";
import {
LEAD_THREAD,
backgroundWrites,
briefly,
isDatabaseBusy,
latestLeadTurnOfThread,
liftOldSubscriptionTurnDefault,
localOwnerBinding,
projectRowKnown,
resolveChatDailyTurns,
type Decision,
type LeadAsk,type LeadThreadScope
} from "./store.js";
import { waitingUpdate } from "./toolroll-update.js";
import { PACKAGE_VERSION } from "./version.js";
import { loadConsoleUrl } from "./webhooks.js";
import {
reviewFactsOf,
type ReviewFacts
} from "./workspace-projection.js";
import { WorktreePool } from "./worktree.js";
import { detachedWork, withRequestAuthor } from "./remote-run.js";
export function createDecisionServer(options: ServeOptions): DecisionServer {
  // A rehearsal (release-from-main.md, part C) is entered before anything is made: the handlers below read it, and no
  // signal leaves this process until the server closes (rehearsal.ts). A construction that throws leaves it at once.
  const leaveRehearsal = options.rehearsal === true ? enterRehearsal() : null;
  try { return buildDecisionServer(options, leaveRehearsal); }
  catch (error) { leaveRehearsal?.(); throw error; }
}

function buildDecisionServer(options: ServeOptions, leaveRehearsal: (() => void) | null): DecisionServer {
  // Identities come from what the console's start resolved off its thread (startConsole); a path that didn't answer
  // stays unresolved, kept restrictive. Without them (embedders, tests) the old synchronous reads apply.
  const identities = options.identities ?? syncProjectIdentities();
  const { projectFamilyPeek, familiesInView, familyTasksInView, revisionDestination, runIsLive, runIsTaskResult, revisionViewOf, taskViewData, routeViewOf, taskChatFocus, pullRequestTargetOf, failureOf, explainAttempt, taskScreen, armTaskResume, planViewOf, planContractViewOf, revisionDocOf, revisionLedgerOf, resultDetailOf } = createTaskViews({
    // Within a request, its pure reads answered once (work-reads.ts readerOf): a task page reads the same rows, refs and
    // families for each version, attempt and finding (the Result tab ran ~1,700 statements).
    get store() { return readerOf(store); },
    get projectCounts() { return projectCounts; },
    get admissionList() { return admissionList; },
    get visible() { return visible; },
    get familyOf() { return familyOf; },
    get clock() { return clock; },
    get reviewFactsFor() { return reviewFactsFor; },
    get evidenceRoot() { return evidenceRoot; },
    get workAccess() { return workAccess; },
    get mintApprovalNonce() { return mintApprovalNonce; },
    get restricted() { return restricted; },
    get options() { return options; },
    get sendScreen() { return sendScreen; },
    get chromeFor() { return chromeFor; },
    get unscopedMode() { return unscopedMode; },
    get dockedConversation() { return dockedConversation; },
    get liveRefreshSeconds() { return liveRefreshSeconds; },
  });

  const { authenticateApprover, authenticateCredential, authorizeMutation, projectOf, projectRequestAllowed, identify, lookupSession, restricted, visible, visibleNow, admissionList, codingActorAllowed, codingProjectAllowed, workAccess, familyOf, taskRepoOf, runVisible } = createSharedGuards({
    get store() { return resultReaderOf(store); },
    get liveCeiling() { return liveCeiling; },
    identities,
    get codingProjects() { return codingProjects; },
    get unscopedMode() { return unscopedMode; },
    get managedRepos() { return managedRepos; },
    get ceiling() { return ceiling; },
    get allowedHost() { return allowedHost; },
    get defaultProject() { return defaultProject(); },
    get actionTarget() { return actionTarget; },
    get team() { return team; },
    get joinSourceOf() { return joinSourceOf; },
    get clock() { return clock; },
    get signInBudget() { return signInBudget; },
    get passwordAllowed() { return passwordAllowed; },
    get sessions() { return sessions; },
    get browserKeys() { return browserKeys; },
    libraryProject: (who, request, id) => libraryProject(handlerRuntime, who, request, id),
    get deferredProjectVisible() { return deferredProjectVisible; },
  });

  const { store, evidenceRoot } = options;
  // An upgraded laptop install whose whole history is one person becomes solo, once, recorded (install-mode.ts).
  declareSoloOnUpgrade(store, new Date());
  if (options.rehearsal !== true && !store.isDemo()) migrateFastModeNetworks(store, "system", new Date());
  let coding = options.codingWorkspace ?? null;
  let codingProblem: string | undefined;
  if (coding === null && options.localRunner !== undefined && !store.isDemo()) {
    const database = store.handle.prepare('PRAGMA database_list').all().find(row => row['name'] === 'main')?.['file'];
    if (typeof database === 'string' && database !== '') {
      try { coding = new CodingWorkspace({ database: `${database}.coding.sqlite`, worktreeRoot: join(dirname(database), 'coding-worktrees'), permissions: codingSessionPermissions(store, join(dirname(database), 'coding-worktrees'), evidenceRoot ?? null), provider: createCodexCodingProvider, skillsManifest: codingSkillsManifest, admissionPaused: () => updateAdmissionPaused(store.raw()), authorize: (actor, repo) => codingActorAllowed(actor) && codingProjectAllowed(repo), context: input => prepareCodingContext(store, { ...input, root: join(dirname(database), 'coding-context') }) }); }
      catch (error) { codingProblem = error instanceof Error ? error.message : 'The coding workspace could not open.'; }
    }
  }
  // Live terminals (docs/plans/live-terminal.md): on a machine that runs agents, when this install has a pty library.
  const terminals = terminalHostFor(store, options);
  const serverClock = options.clock ?? (() => new Date(Date.now()));
  const clock = () => {
    const reads = pageReadsOf(store);
    return reads === null ? serverClock() : new Date(reads.value("page-now", () => serverClock().getTime()));
  };
  if (!options.rehearsal && savedCommands(store, null) !== null) store.transact(() => stopSharedCommands(store, clock()));
  quietOwnToolAlerts(store);
  // Heavy reads (the work index behind `task list`) run on read-only worker connections, off the request loop.
  const readFile = store.isDemo() ? null : store.databaseFile();
  const readWorkers = options.readWorkers === 0 && process.env["VITEST"] !== undefined ? 0
    : options.readWorkers && options.readWorkers > 0 ? options.readWorkers : defaultReadWorkers();
  const reads = readFile === null || readWorkers < 1 ? null : new ReadExecutor(readFile, readWorkers);
  const detachReads = reads === null ? () => {} : attachReadExecutor(store, reads);
  // Warm the readers off the request path so the first Work visit after a start doesn't pay for them.
  if (reads !== null && process.env["VITEST"] === undefined) setImmediate(() => reads.warm(clock()));
  /** Task checkouts, for Settings → Storage: the pool's own root, or the folder beside the database. */
  const storagePool = (databaseFile: string) => new WorktreePool(store, { root: options.poolRoot ?? join(dirname(databaseFile), "worktrees") });
  const install = installMethod(options.installBin);
  /** What the last daily check found (the cache only, never the network), or nothing while checks are off. */
  const updateFacts = (): { release: Release | null; newer: boolean; on: boolean; byEnv: boolean } | null => {
    if (options.configDir === undefined) return null;
    const switched = updateChecksOff(process.env, options.configDir);
    const release = switched.off ? null : cachedRelease(options.configDir);
    return { release, newer: release !== null && isNewer(release.version, PACKAGE_VERSION), on: !switched.off, byEnv: switched.byEnv };
  };
  /** Settings → Updates, for everyone who can open Settings; only an operator may flip the switch. */
  const settingsUpdates = (actor: string, csrf: string): BrowserUpdates | null => {
    const facts = updateFacts();
    if (facts === null) return null;
    const known = new Map(runnerVersions(options.configDir!).map(one => [one.runner, one.version]));
    return {
      current: PACKAGE_VERSION,
      latest: facts.release === null ? null : { version: facts.release.version, newer: facts.newer, security: facts.release.security, notes: facts.release.notes, url: facts.release.url },
      updateCommand: install.updateCommand,
      check: { on: facts.on, byEnv: facts.byEnv, canManage: csrf !== "" && store.isInstanceOperator(actor) },
      workers: store.listRunners().filter(one => one.retiredAt === null).map(one => {
        const version = known.get(one.name) ?? null;
        return { name: one.name, version, older: version !== null && isNewer(PACKAGE_VERSION, version) };
      }),
    };
  };
  const cursor = prepareWorkspaceRevision(store);
  const workspaceRevision = { ...cursor, expiresAt(now: Date) {
    const page = pageReadsOf(store);
    return page ? page.value("workspace-expiry:" + now.getTime(), () => cursor.expiresAt(now)) : cursor.expiresAt(now);
  }, current() {
    const page = pageReadsOf(store);
    return page ? page.value("workspace-revision", cursor.current) : cursor.current();
  } };
  // The sidebar, the Tasks count and the crew: read at most once per workspace revision per reader's exact access
  // (console-chrome.ts), and filled from a read worker before a page renders when one is attached.
  const chromeReads = new RevisionCache(workspaceRevision, clock);
  // One page visit's chrome and work index pages, read together on a read worker, kept by revision (work-snapshots.ts).
  const snapshots = reads === null ? null : new WorkSnapshots(
    workspaceRevision,
    clock,
    job => reads.snapshot(job),
    { readBackground: (job, signal) => reads.snapshotBackground(job, signal), onlyReceipts: (from, to) => onlyChatReceipts(store.handle, from, to) },
  );
  /** The work index pages each address asked for last time, by address and reader (work-snapshots.ts reads them ahead). */
  const learnedPages = new Map<string, SnapshotPage[]>();
  const workspaceIncarnation = randomBytes(16).toString('hex');
  const workspaceValidators = new WorkspaceValidatorCache();
  const providerHome = options.connectionHome ?? homedir();
  // Unpatched Node SQLite warning (engine-sqlite-floor.ts): checked once at console startup, never executing any
  // candidate Node, and surfaced to instance operators as a dismissible banner.
  const serverNodeSqlite = options.nodeSqlite !== undefined ? options.nodeSqlite : (process.versions.sqlite ?? null);
  const nodeSqliteNotice = (() => {
    if (store.isDemo() || isPatchedNodeSqlite(serverNodeSqlite)) return null;
    const found = (options.nodeCandidates ?? (() => nodeCandidates(providerHome)))();
    const message = nodeSqliteWarning(
      { path: process.execPath, version: process.versions.node, sqlite: serverNodeSqlite ?? "" },
      found,
    );
    if (message === null) return null;
    const sqlite = (serverNodeSqlite ?? "").trim() || "unknown";
    return { sqlite, key: `${process.versions.node}:${sqlite}`, message };
  })();
  // Sign-in status commands only from a trusted install outside every project and worktree, bounded, with their own
  // environment (status-probe.ts); tests pass their own probe.
  // A check's deadline never reads the one time a page holds (`clock` above).
  const schedule = options.schedule ?? computerTimers;
  const status = new StatusExecutor(store, givenRepos(options), serverClock, providerHome, schedule);
  // A display answer (including a retained sign-in) never lifts a pause or chooses models.
  const observed = new WeakMap<ProviderConnection, number>();
  let observation = 0;
  const checkConnection = createConnectionChecker({ home: providerHome, clock,
    ...(options.connectionProbe ? { probe: options.connectionProbe } : { subscription: status.check.bind(status), context: () => status.context() }),
    onChecked(provider, value) {
      observed.set(value, ++observation);
      try { if (authPauseOf(store, provider)) store.transact(() => noteSignInProbe(store, provider, value.state, clock())); } catch { /* the pause keeps its own state */ }
    },
  });
  // Whether this computer can fence agents: asked once as the console starts (a sandbox running /usr/bin/true), so
  // Settings → Project never starts a process (docs/plans/get-side-effects.md).
  const fenceHere = options.fenceAvailable === undefined ? macosFenceAvailable() || linuxFenceAvailable() : false;
  // Phone notifications' signing pair, made once as the console starts so /push/key only reads it.
  if (options.telegramTokenFile !== undefined) { try { loadOrCreateVapidKeys(dirname(options.telegramTokenFile)); } catch { /* /push/key says push is not set up */ } }
  // The last answer of every other check a page shows (docs/plans/get-side-effects.md).
  const lastChecks = new LastChecks();
  /** The newest release, asked of npm (Settings → Updates shows the last answer). */
  const checkRelease = () => lastChecks.run("release", () => latestReleaseFor(options.updates?.latest));
  // What each sign-in check said last: what a page shows (docs/plans/get-side-effects.md). A page never checks.
  const knownConnections = new Map<ProviderId, ProviderConnection>();
  const connectionKnown = (provider: ProviderId): ProviderConnection | null => knownConnections.get(provider) ?? null;
  const connectionCheck = async (provider: ProviderId, fresh?: boolean): Promise<ProviderConnection> => {
    const value = await checkConnection(provider, fresh);
    knownConnections.set(provider, value);
    return value;
  };
  // Settings → Integrations: checked in the background with a short cache, as the first-run suggestions are.
  const integrations = createIntegrationMonitor(() => ({
    store,
    dir: options.configDir ?? null,
    telegramTokenFile: options.telegramTokenFile ?? null,
    env: process.env,
    repos: managedRepos(),
    gh: options.firstTaskRunner ?? execRun,
    checkConnection: connectionCheck,
    toolHome,
    clock,
    ...options.integrationIo,
  }));
  const modelCatalog = openRouterModelsCache(options.modelCatalogFetcher);
  const modelSeams: CatalogSeams = {
    home: providerHome,
    ...(options.modelCatalogFetcher === undefined ? {} : { fetcher: options.modelCatalogFetcher }),
    ...(options.modelRunner === undefined ? {} : { runner: options.modelRunner }),
    ...(options.modelPath === undefined ? {} : { path: options.modelPath }),
  };
  const sessions = new PersistentSessions(store);
  // Sessions from before a restart that ran out, or whose account changed since, go now.
  store.sweepWebSessions(Date.now(), SESSION_IDLE_MS, SESSION_ABSOLUTE_MS);
  /** Where a new session signs in from: the browser (its user agent, short) and the address. */
  const arrival = (request: IncomingMessage) => ({ agent: (request.headers["user-agent"] ?? "").slice(0, 300) || null, address: forwardedSourceOf(request).replace(/^fwd:/, "") });
  /** Wrong setup codes left before the first-account road closes. */
  let setupAttemptsLeft = 5;
  // The /join road's limiter (D6; Codex people round 1, finding 4):
  // PER-SOURCE buckets so one stranger cannot drain sign-up capacity for
  // everyone, under a global ceiling that bounds total KDF work. Spent
  // only by WELL-FORMED submissions — malformed requests are refused by
  // the shape guards for free. The per-invite attempt counter remains the
  // durable meter; these buckets only price the trying.
  const joinBySource = new Map<string, { tokens: number; refilledAt: number }>();
  /** The per-source key (round 2, finding 4): the direct peer — except
   * behind the documented same-host TLS proxy, where every client would
   * share the proxy's one bucket. A LOOPBACK peer is that proxy, and only
   * then is the forwarded chain believed, taking the LAST hop (the one
   * the trusted proxy itself appended; earlier entries are client-typed). */
  function forwardedSourceOf(request: IncomingMessage): string {
    const peer = request.socket.remoteAddress ?? "unknown";
    const loopback = LOOPBACK_PEERS.has(peer);
    if (!loopback) return peer;
    const forwarded = request.headers["x-forwarded-for"];
    const chain = Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "";
    const lastHop = chain.split(",").pop()?.trim() ?? "";
    return lastHop === "" ? peer : `fwd:${lastHop.slice(0, 64)}`;
  }
  /** That source as every per-source budget counts it: a native IPv6 caller by its /64 (source-key.ts). */
  function joinSourceOf(request: IncomingMessage): string { return sourceKey(forwardedSourceOf(request)); }
  const signInBudget = new SourceBudget();
  // A re-check or a link is the session that started it: its kept hash and credential generation ride the visit and the
  // hand-off, and finish refuses any other session (a sign-out and a new sign-in in between never inherit it).
  const ssoVisits = new Map<string, { visit: OidcVisit; provider: OidcProvider; redirect: string; intent: SsoIntent; returnTo: string; expires: number; startedAt: number; session: { hash: string; generation: number } | null }>();
  const ssoHandoffs = new Map<string, { claims: OidcClaims; issuer: string; intent: SsoIntent; returnTo: string; expires: number; checkedAt: number | null; session: { hash: string; generation: number } | null }>();
  let ssoProvider: { issuer: string; provider: OidcProvider; at: number } | null = null;
  const ssoSettings = () => readSsoSettings(options.configDir);
  const ssoOffer = () => { const settings = ssoSettings(); return settings === null ? null : { label: settings.label, operatorsOnly: settings.passwords === "operators" }; };
  /** A step-up within this long of the provider checking someone needs no password. */
  // The one-time sign-in link `up` opens in the browser: single use, ten minutes, from this computer only. Only a hash
  // of the code is kept, in memory; the code itself is never written to a log or the ledger.
  const signInLinks = new Map<string, SignInLink>();
  const linkKey = (code: string) => createHash("sha256").update(code).digest("hex");
  function mintSignInLink(account: string): string | null {
    const known = store.accountOf(account);
    // A full link is for an account with a password: a local owner without one gets only mintLocalLink's.
    if (known === null || known.role !== "approver" || known.revokedAt !== null || !known.passwordSet) return null;
    return holdSignInLink({ kind: "full", account, accountGeneration: known.generation, expires: Date.now() + SIGN_IN_LINK_MS });
  }
  /** v147: this console start's key epoch (easy-start C2): the browser-key wave binds each session's mutation key to it. */
  const keyEpoch = options.keyEpoch ?? randomBytes(16).toString("hex");
  /** This computer, and nothing in front of it: a loopback peer that names a loopback address, with no sign of a proxy —
   * any forwarding header at all (Forwarded, X-Forwarded-*, X-Real-IP, Via, …) disqualifies the request. The one reading
   * (public-access.ts), which guards.ts also applies to every request a local owner's session makes. */
  const fromThisComputer = (request: IncomingMessage): boolean => requestFromThisComputer(request);
  const fastTransportOf = (request: IncomingMessage): FastOwnerTransport => classifyFastTransport(request, {
    publicHost: publicOrigin?.host ?? null,
    tailnetAddresses: () => tailnetInterfaceAddresses(options.tailnetInterfaces),
  });
  const fastPrincipalOf = (who: Who | null | undefined, request: IncomingMessage): FastOwnerPrincipal | null => {
    if (who == null) return null;
    const hash = who.via === "cookie" ? sessions.hashOf(who.session) : null;
    return buildFastPrincipal(pageReaderOf(store), who, hash, fastTransportOf(request));
  };
  /**
   * Cockpit B2: a request's password-freshness facts — the one place they are made (scope.ts honours them). Every
   * reader looks at the session as it is at the moment of the act, never a snapshot taken before the body arrived:
   * still signed in here, under the account's current credential generation, after any Forget.
   */
  function freshFactsOf(request: IncomingMessage, who: Who | null, allowlisted = false): FreshFacts | null {
    if (who?.via !== 'cookie') return null;
    const session = who.session, local = fromThisComputer(request);
    // The same validity lookupSession applies, read again at the act: held here, within its idle and absolute
    // lifetimes, under the account's current credential generation, not revoked.
    const live = () => {
      // Session stamps are on the server clock (login, touch), so the lifetime re-check reads that clock too.
      const now = clock().getTime(), account = store.accountOf(who.name);
      return sessions.holds(session) && sessions.savedNow(session) && sessionWithinLifetime(session, now)
        && account !== null && account.revokedAt === null && account.generation === session.generation;
    };
    return { actor: who.name, local, fastTransport: () => fastOwnerTransportAllowed(store, fastTransportOf(request), who.authority), allowlisted, live,
      passwordAt: () => session.passwordAt ?? null, ssoReauthAt: () => session.ssoReauthAt ?? null,
      ssoNow: () => session.ssoNowAt ?? null,
      consumeSsoNow: () => {
        const was = session.ssoNowAt;
        delete session.ssoNowAt;
        // A refund puts back only what this spend took, once, and only if nothing newer arrived (Forget still floors it).
        let refunded = false;
        return () => { if (refunded) return; refunded = true; if (was !== undefined && session.ssoNowAt === undefined) session.ssoNowAt = was; };
      },
      floor: () => session.freshFloor ?? 0,
      // Only a direct local request may start a password window (a typed password elsewhere proves now, nothing more).
      stamp: at => { if (local && live()) session.passwordAt = at; } };
  }
  async function providerFor(issuer: string): Promise<{ ok: true; provider: OidcProvider } | { ok: false; said: string }> {
    if (ssoProvider !== null && ssoProvider.issuer === issuer && Date.now() - ssoProvider.at < 10 * 60_000) return { ok: true, provider: ssoProvider.provider };
    const found = await discoverOidc(issuer, options.ssoFetch ?? fetch);
    if (found.ok) ssoProvider = { issuer, provider: found.provider, at: Date.now() };
    return found;
  }
  /** The identity provider as last discovered: what starting a sign-in uses (a GET, so it fetches nothing,
   * docs/plans/get-side-effects.md). Discovered as the console starts, by the background checks every ten minutes, and
   * when sign-in settings are saved or tested. */
  function providerKnown(issuer: string): OidcProvider | null {
    return ssoProvider !== null && ssoProvider.issuer === issuer ? ssoProvider.provider : null;
  }
  { const settings = ssoSettings(); if (settings !== null) void providerFor(settings.issuer).catch(() => undefined); }
  /** Password sign-in is only for instance operators when the provider says so (a way in if it's down). */
  const passwordAllowed = (name: string) => { const settings = ssoSettings(); return settings === null || settings.passwords === "everyone" || store.isInstanceOperator(name); };
  const minutesWords = (ms: number) => { const minutes = Math.max(1, Math.ceil(ms / 60_000)); return minutes >= 120 ? `${Math.round(minutes / 60)} hours` : `${minutes} minute${minutes === 1 ? "" : "s"}`; };
  /** A sign-in event names the account only when it exists: what someone typed into the name box stays out of history. */
  const signInActor = (name: string | null): string => name !== null && store.accountOf(name) !== null ? name : "unknown account";
  const recordSignIn = (actor: string, action: string, outcome: string, detail: string | null = null) => {
    try { store.recordAction({ at: clock().toISOString(), actor, repo: null, taskId: null, runId: null, action, outcome, source: "sign-in", detail }); }
    catch (error) { logEvent("error", "ledger.write-failed", { action, error: error instanceof Error ? error.message : String(error) }); }
  };
  passwordGuardOf(store).onLock = (account, lockMs) => {
    const actor = signInActor(account);
    recordSignIn(actor, "account locked", "locked", `${DEFAULT_GUARD_POLICY.failuresBeforeLock} wrong passwords in a row; locked for ${minutesWords(lockMs)}`);
    logEvent("warn", "sign-in.locked", { account: actor, minutes: Math.ceil(lockMs / 60_000) });
  };
  let joinGlobal = { tokens: 30, refilledAt: Date.now() };
  const approvalNonces = new Map<string, ApprovalNonce>();

  // Startup authority: the configured repos and roots as their identities say (startupCeiling). Missing or unresolved
  // paths remain restrictive. Native additions come only from the controller after its admission checks.
  const { ceiling, unresolved: unresolvedRepos, defaultProject, configured, configuredPaths } = startupCeiling(
    [...(options.repo === undefined ? [] : [options.repo]), ...(options.repos ?? [])],
    options.projectRoots ?? [],
    options.identities === undefined ? undefined : identities,
    identities.strict,
  );

  /** No ceiling configured at all: the legacy trust-everything mode, named. */
  // An `up` console (it is handed its admitted set) is never unscoped: with every saved project away it is empty.
  // Judged by what was configured, never by what has resolved so far: a console whose folders haven't answered yet is
  // scoped and empty, not unscoped.
  const unscopedMode = !configured && options.admittedRepos === undefined;
  /** Per-row visibility under the ceiling — the authorization question for reads. */
  /** The exact repositories this console serves now: `up`'s live admitted set when it supplies one, else startup's. */
  const exactRepos = (): readonly string[] => options.admittedRepos?.() ?? ceiling.repos;
  /** Repositories this console added outside every projects folder (pages.ts projectsOpen, a password typed now):
   * served at once, before the builder connects them; one deleted or removed here leaves with it. */
  const consoleAdmitted = new Set<string>();
  const liveCeiling = () => {
    const repos = [...exactRepos(), ...(options.additionalProjectRepos?.() ?? []), ...stillAdmitted(consoleAdmitted, deletedRepos, repo => projectRowKnown(store, repo))];
    // An admitted set that is empty for now is an empty ceiling, never the legacy unscoped mode.
    return { repos: repos.length === 0 && ceiling.roots.length === 0 && !unscopedMode ? [NO_PROJECT] : repos, roots: ceiling.roots, canon: identities.strict };
  };
  const outsideAdmissions = outsideAdmissionsOf(consoleAdmitted);
  /** The explicit, currently proved project list. The callback is supplied
   * only by `up`, after it has independently checked git-ness and the root
   * ceiling; this server still filters every row through its own ceiling. */
  /** Projects deleted while this console runs: gone from its lists though a builder started with them still watches. */
  const deletedRepos = new Set<string>();
  /** Those still gone: a project added again (from here, `repos add`, or the lead) has its row back and shows again. */
  const goneRepos = (): ReadonlySet<string> => {
    if (deletedRepos.size === 0) return deletedRepos;
    for (const one of store.listProjects()) deletedRepos.delete(one.path);
    return deletedRepos;
  };
  const managedRepos = (): string[] => {
    const reads = pageReadsOf(store);
    if (reads === null) return resolveManagedRepos();
    const facts = requestContext.getStore();
    return [...reads.value(JSON.stringify(["managed-repos", facts?.actor, facts?.tokenProjects]), resolveManagedRepos)];
  };
  const resolveManagedRepos = (): string[] => {
    const seen = new Set<string>();
    const repos: string[] = [];
    const gone = goneRepos(), shown = visibleNow();
    for (const path of [...exactRepos(), ...(options.currentRepos?.() ?? [])]) {
      const canonical = identities.hot(path);
      if (seen.has(canonical) || !shown(canonical) || gone.has(canonical)) continue;
      seen.add(canonical);
      repos.push(canonical);
    }
    return repos;
  };
  /** Settings → Project's view of a project: what's held for it, what's running, and whether this person may delete it. */
  const projectViewOf = (repo: string, who: Who): ProjectSettingsView => ({
    canCapture: who.via === "cookie" && who.role === "approver" && !store.isDemo() && !options.rehearsal && store.accountCanAccess(who.name, repo),
    repo, name: projectName(repo), holdings: projectHoldings(store, repo), running: projectRunning(store, repo, clock()),
    canDelete: who.via === "cookie" && store.isInstanceOperator(who.name),
    ...(process.platform === "win32" ? { windowsAccess: true } : {}),
    builds: projectBuildsOf(repo, who),
    access: projectAccessOf(repo),
    network: { setting: store.projectNetwork(repo), canChange: process.platform === "win32" && who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.accountCanAccess(who.name, repo), requests: process.platform === "win32" ? pendingNetworkRequests(store, repo) : [] },
    fallback: { setting: fallbackSettingOf(store, repo), canChange: who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.accountCanAccess(who.name, repo) },
    writes: { setting: store.projectWrites(repo), canChange: process.platform === "win32" && who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.accountCanAccess(who.name, repo) },
    sandbox: { setting: store.projectSandbox(repo), canChange: process.platform === "win32" && who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.accountCanAccess(who.name, repo) },
    checkAccess: {
      setting: process.platform === "win32" ? store.projectCheckAccess(repo) : "unsandboxed", changed: store.projectCheckAccessChange(repo),
      ...(process.platform === "win32" ? {} : { shareSignIns: store.projectCheckAccess(repo) === "sign-ins" }),
      canNarrow: who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.accountCanAccess(who.name, repo),
      canWiden: who.via === "cookie" && !store.isDemo() && store.isInstanceOperator(who.name),
      unconfinedHere: !(options.fenceAvailable?.() ?? fenceHere) && store.unfencedAgentsAllowed(),
      signInsUnavailable: signInsUnavailableWords(options.platform ?? process.platform),
    },
    liveView: (() => {
      const choice = savedCommands(store, repo);
      const defaultOn = commandDefaultOn(store, clock());
      const commands = choice ?? defaultOn;
      const canChange = who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.accountCanAccess(who.name, repo);
      return { commands, canChange, choice, defaultOn,
        ...(canChange && choice !== true ? { nonce: mintApprovalNonce(who.name, LIVE_VIEW_CONSENT, liveViewConsentDigest(repo)) } : {}),
        ...(canChange && choice !== null && defaultOn ? { resetNonce: mintApprovalNonce(who.name, LIVE_VIEW_CONSENT, liveViewConsentDigest(repo, true)) } : {}) };
    })(),
  });
  /** Settings → Project → Build access: the project's named tools and whether each loads for its builds. */
  const projectAccessOf = (repo: string): NonNullable<ProjectSettingsView["access"]> => {
    try {
      const policy = store.orgPolicy();
      return { tools: projectToolsOf(store, repo).map(tool => {
        const refused = toolRefusal(policy, tool.name);
        const set = secretsSetFor(repo, tool.spec, toolHome);
        // As a launch decides (toolLaunchFor): a tool the organisation doesn't allow, or missing a secret, is left out.
        return refused !== null ? { name: tool.name, loads: false, words: refused }
          : { name: tool.name, loads: tool.spec.secrets.every(one => one.optional || set.includes(one.name)), words: toolStanding(tool, set).words };
      }) };
    } catch {
      return { problem: "Couldn't read this project's tools right now." };
    }
  };
  /** Settings → Project → Builds at once: the saved number, its workers' capacity, and what builds now. */
  const projectBuildsOf = (repo: string, who: Who): NonNullable<ProjectSettingsView["builds"]> => {
    const capacities = store.listRunners().filter(one => one.retiredAt === null && one.repos.includes(repo)).map(one => one.capacity);
    return {
      setting: (() => { const file = store.databaseFile(); return file === null ? PROJECT_CONCURRENCY_DEFAULT : projectConcurrency(file, repo); })(),
      capacity: capacities.length === 0 ? null : Math.max(...capacities),
      building: store.runningBuildsByRepo(clock()).get(repo) ?? 0,
      canChange: who.via === "cookie" && who.role === "approver" && store.accountCanAccess(who.name, repo),
    };
  };
  /** Codex's own MCP servers for a project (`codex mcp list --json`), for "Found on this computer"; null when Codex can't say. */
  const codexServers = async (repo: string): Promise<unknown[] | null> => {
    try {
      const listed = await (options.codexToolList ?? (async (cwd: string) => {
        const result = await execRun("codex", ["mcp", "list", "--json"], { cwd, timeoutMs: 10_000, omitEnv: ALL_CREDENTIAL_ENV, own: {} });
        return result.code === 0 ? result.stdout : null;
      }))(repo);
      const parsed = listed === null ? null : JSON.parse(listed) as unknown;
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  /** One project's Tools page: its tools with which secrets are set (never values), the common tools not yet added, and what this computer already has. */
  // A test's own folder for tool secrets and found tools; Toolroll's own (beside its database, and this home) otherwise.
  const toolHome = options.toolHome;
  const toolsViewOf = (repo: string, codex: unknown[] | null, kit: string | null = null, wanted: string | null = null): ToolsView => {
    const tools = projectToolsOf(store, repo);
    const names = new Set(tools.map(one => one.name));
    return {
      repo, project: repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo,
      // Secrets that can't be read (a refused folder, a locked keychain) read as none set: the page says why once (storage).
      tools: tools.sort((a, b) => Number(b.lastTest?.connection === "sign-in") - Number(a.lastTest?.connection === "sign-in")).map(tool => { let secretsSet: string[] = []; try { secretsSet = secretsSetFor(repo, tool.spec, toolHome); } catch { secretsSet = []; } return { tool, secretsSet }; }),
      // A service that connects by signing in (or an app's own Connect) is offered only that way.
      catalog: TOOL_CATALOG.filter(one => !names.has(one.name) && oneClickOf(one.name) === null && localConnectOf(one.name) === null),
      connections: connectionsOf(store, repo, toolHome), kit, wanted,
      // The project's own .mcp.json as the background pass last read it off the console's thread (never read here).
      found: discoverTools(repo, codex, toolHome, process.env, options.identities === undefined ? undefined : savedProjectMcp.get(repo) ?? null).filter(one => !names.has(one.spec.name)),
      storage: toolSecretStorage(),
    };
  };
  const codingProjects = (): string[] => [...new Set([...managedRepos(), ...store.listProjects().map(project => project.path)])].filter(repo => rowVisible(liveCeiling(), repo));
  /** Open chat streams (live replies), ended when the server closes. */
  let liveTurnStarted: (thread: number) => void = () => {};
  /** Google sign-ins in progress (v89): each consent visit's state, for 10 minutes. */
  const googleVisits = new Map<string, GoogleVisit>();
  /** One-click connections on their way: the service's sign-in page and back, 15 minutes at most. */
  const connectVisits = new Map<string, ConnectVisit>();
  /** Flows open in a browser (v88): who's here, and a nudge when one changes. */
  // Live views push on write (live-bus.ts): each commit moves the workspace revision, the rooms hear it.
  const liveBus = createLiveBus();
  const liveFollower = followWorkspace(store, () => workspaceRevision.current(), liveBus, { file: store.databaseFile() });
  const flowRooms = createFlowRooms(flow => flowFingerprint(store, flow), { bus: liveBus });
  const taskRooms = createTaskRooms(
    root => encodeTaskParts(taskFingerprintParts(store, root, clock())),
    {
      bus: liveBus,
      prepareWave: ({ key, fingerprint, previous }) => {
        const prev = decodeTaskParts(previous);
        const next = decodeTaskParts(fingerprint);
        if (prev !== null && next !== null && prev.structural === next.structural && prev.now !== next.now) {
          try { return liveTaskNowWave(store, key, clock()); } catch { return null; }
        }
        return null;
      },
      viewerFrame: ({ viewer, fingerprint, revision, cursor, initial, wave }) => {
        const at = decodeTaskParts(fingerprint)?.at ?? fingerprint;
        if (!viewer.connection.frames) return { at, revision };
        if (initial) return { at, revision, cursor };
        if (wave != null && (viewer.admitsWave === undefined || viewer.admitsWave(wave))) {
          try {
            const activity = wave.activityFor(viewer.localOwner === true);
            return { at, revision, cursor, entityId: wave.rootId, delta: { kind: "task-now", taskId: wave.taskId, rootId: wave.rootId, runId: wave.runId, activity } satisfies LiveDelta };
          } catch { /* fall back to resync below */ }
        }
        return { at, revision, cursor, delta: { kind: "resync" } satisfies LiveDelta };
      },
    },
  );
  const teamChatProvider = (project: string | null = null, personal?: () => boolean): ReturnType<TeamChatProviderResolver> => { const enabled = chatEnablement(project, personal); return enabled.ok ? { config: enabled.config, key: enabled.key, codexHome: join(providerHome, ".codex") } : null; };
  const team = createTeamRuntime({ store, repos: codingProjects, evidenceRoot, clock, workspaceRevision,
    ...(options.chatFetcher ? { fetcher: options.chatFetcher } : {}),
    provider: teamChatProvider,
    ...(options.subscriptionChatRunner ? { subscriptionRunner: options.subscriptionChatRunner } : {}),
  });
  // The personal lead queue (docs/plans/lead-message-queue.md). Projects and a message's task are re-proved AS the
  // person (never from a live request's context), and its live reply display is the console's own (chat handlers below,
  // reached only once the server is listening).
  const asActor = <T>(account: string, work: () => T): T => requestContext.run({ csrf: "", returnTo: "/", actor: account }, work);
  const admittedReposFor = (account: string): string[] => asActor(account, () => managedRepos());
  // Lead chat attachments (ADR 0006, Slice 2) live beside the database: a phone's files and the console's images that
  // waited in the queue (the queue runtime gives each turn its own).
  const chatAttachmentsRoot = chatAttachmentsRootFor(store);
  const personalQueue = createPersonalQueueRuntime({
    store, evidenceRoot, clock, admittedReposFor,
    provider: (project, account, personal) => asActor(account, () =>
      teamChatProvider(project, () => personal && store.isInstanceOperator(account))), attachmentsRoot: chatAttachmentsRoot,
    contextStands: (account, context) => asActor(account, () => {
      const admitted = managedRepos();
      if (context.project !== undefined && !admitted.includes(context.project)) return false;
      if (context.task === undefined) return true;
      const family = store.taskFamilyOf(context.task, admitted, false);
      if (family === null) return false;
      if (context.result === undefined) return true;
      const run = store.getRun(context.result);
      return run !== null && family.versions.some(one => one.refId === run.taskRef);
    }),
    names: { project: projectName, modes: TASK_COMPOSER_MODES },
    // A queued message's partials are shaped as its final reply will be: for its words, with this console's own addresses.
    live: { begin: (thread, asked, turn) => chatHandlers.beginLiveTurn(thread, { asked, appOrigin: [publicOrigin?.origin ?? null, options.configDir === undefined ? null : loadConsoleUrl(process.env, options.configDir)] }, false, turn), end: (thread, ok, progress) => chatHandlers.endLiveTurn(thread, ok, progress) },
    ...(options.chatFetcher ? { fetcher: options.chatFetcher } : {}),
    ...(options.subscriptionChatRunner ? { subscriptionRunner: options.subscriptionChatRunner } : {}),
  });
  // Only browser sessions receive HTML cards. The CLI keeps its summary contract.
  const teamBrowserReply = (reply: TeamResponse, actor: { name: string; generation: number }): TeamResponse => {
    const snapshot = reply.snapshot;
    if (!snapshot?.selected || !snapshot.proposals) return reply;
    return { ...reply, snapshot: { ...snapshot, proposals: snapshot.proposals.map(summary => {
      const proposal = store.getLeadProposal(summary.id);
      if (!proposal || proposal.thread !== snapshot.selected!.threadId) return summary;
      const decision = proposal.kind === 'answer' && typeof proposal.payload['decision'] === 'number' ? store.getDecision(proposal.payload['decision']) : null;
      return { ...summary, card: teamProposalCardData(store, actor, proposal, snapshot, decision, clock(), teamChatProvider) };
    }) } };
  };
  const proofWrites = new Set(["ledger.checkpoint", "settings.data-send", "settings.backups-now-send"]);
  // v112: one request budget per server for person API tokens, shared by every route a token signs in at (request-budget.ts).
  const requestBudget = new RequestBudget({ store, ...(options.requestBudgetClock === undefined ? {} : { clock: options.requestBudgetClock }) });
  // Unproved password attempts share a source budget. Only successful proof spends an account budget.
  const sourceClock = options.requestBudgetClock === undefined ? {} : { clock: options.requestBudgetClock };
  const passwordSourceBudget = new SourceAdmission({ perMinute: SOURCE_BUDGET_DEFAULTS.password, ...sourceClock });
  const passwordAccountBudget = new SourceAdmission({ perMinute: SOURCE_BUDGET_DEFAULTS.password, keyMode: "exact", ...sourceClock });
  const teamsSourceBudget = new SourceAdmission({ perMinute: SOURCE_BUDGET_DEFAULTS.teamsSource, ...sourceClock });
  const teamsTenantBudget = new SourceAdmission({ perMinute: SOURCE_BUDGET_DEFAULTS.teamsTenant, ...sourceClock });
  const oauthTokenBudget = new SourceAdmission({ perMinute: SOURCE_BUDGET_DEFAULTS.oauthToken, ...sourceClock });
  const presentsPassword = (request: IncomingMessage): boolean => /^Bearer (.+):(.+)$/.test(request.headers.authorization ?? "");
  const admitPasswordSource = (request: IncomingMessage): Admission =>
    presentsPassword(request) ? passwordSourceBudget.admit(joinSourceOf(request)) : { ok: true };
  /** Called only with a proved identity; cookies spend neither bearer budget. */
  const admitBearer = (request: IncomingMessage, actor: { name: string; principal?: Principal }): Admission => {
    if (actor.principal !== undefined) return requestBudget.admit(actor.principal.tokenId, "api");
    return presentsPassword(request) ? passwordAccountBudget.admit(actor.name) : { ok: true };
  };
  /** Every project this person may pick in the console — the switcher, Projects, Settings, Tools and Flows read this
   * one list: the live admitted set (taskless projects included) and every project with saved work, each through
   * the ceiling and this account's project grants. A project removed or deleted here is gone from it. */
  const consoleProjects = (): string[] => {
    const gone = goneRepos(), shown = visibleNow();
    return [...new Set([...(admissionList() ?? []), ...managedRepos(), ...store.knownRepos()])].filter(one => shown(one) && !gone.has(one));
  };
  /** Unreadable deferred projects that belong to this `up` console (narrowed by `up`, never widening `liveCeiling()`). */
  const deferredProjectVisible = (repo: string): boolean => {
    if (deletedRepos.has(repo) || restricted()) return false;
    const deferred = options.deferredRepos?.();
    if (deferred === undefined || !deferred.includes(repo)) return false;
    const actor = requestContext.getStore()?.actor;
    return actor === undefined || store.accountCanAccess(actor, repo);
  };
  /** Whether a stored blocked-project notice is within this console's configured project scope (or its own `up` deferred set). */
  const blockedProjectVisible = (repo: string): boolean => !deletedRepos.has(repo) && (visible(repo) || deferredProjectVisible(repo));

  const server = createServer((request, response) => {
    instrumentRequest(store.telemetry, request, response);
    // Every password checked while answering counts against where this request came from (sign-in-guard.ts).
    // A GET or HEAD only reads (docs/plans/get-side-effects.md): store reads that would tidy up as they go don't.
    const answer = () => consoleFolders(options, identities, () => withRequestAuthor(() => routeRequest(request, response)));
    void withPasswordSource(joinSourceOf(request), () => request.method === "GET" || request.method === "HEAD" ? asReadOnlyRequest(answer) : answer()).catch(error => {
      if (error instanceof SaveChanged && !response.headersSent) return respond(response, 409, "text/plain; charset=utf-8", error.message);
      // The rest of this request is never read, so its connection can't be used again: left open, it was held for the
      // whole keep-alive time, signed in or not.
      if (error instanceof BodyTooLarge && !response.headersSent) {
        response.setHeader("Connection", "close");
        return respond(response, 413, "text/plain; charset=utf-8", "That's too long to send. Shorten it and try again.");
      }
      // Every unhandled error is logged (v99): the path and the message, never the request's body or query. The reference
      // is what a person's error page shows, so the log line can be found from it.
      const reference = `err_${randomBytes(4).toString("hex")}`;
      logEvent("error", "serve.error", { method: request.method, path: redactedPath(new URL(request.url ?? "/", "http://placeholder").pathname), error: error instanceof Error ? error.message : String(error), reference });
      if (envValue(process.env, "SERVE_DEBUG") === "1") console.error("SERVE ERROR:", error);
      if (!response.headersSent) {
        const updating = error instanceof Error && error.message.includes(UPDATE_PAUSED);
        if (updating) response.setHeader("Retry-After", "5");
        // A browser asking for a page gets a page (Wave E): what happened, whether anything changed, the reference. It
        // holds no error text. Everything else keeps the plain answer.
        if (/\btext\/html\b/.test(String(request.headers.accept ?? "")) && (request.method === "GET" || request.method === "POST")) {
          const read = request.method === "GET";
          const at = new URL(request.url ?? "/", "http://placeholder");
          try { return page(response, updating ? 503 : 500, serverErrorPage({ updating, read, reference, at: new Date(), retry: read ? at.pathname + at.search : null })); }
          catch { /* the plain answer below */ }
        }
        respond(response, updating ? 503 : 500, "text/plain; charset=utf-8", updating ? UPDATE_PAUSED : "something broke");
      } else {
        response.end();
      }
    });
  });
  // Keep idle kept-alive connections longer than a fronting proxy does (Tailscale serve, a reverse proxy) so the
  // backend never closes a socket the proxy is about to reuse (a reset request); headers must outlast keep-alive.
  // Node's 5 s default also raced slow test runs: a request sent just as the server closed the idle socket was reset.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  if (options.rehearsal !== true) {
    server.once('listening', () => store.telemetry.start());
    server.once('close', () => store.telemetry.stop());
  }
  if (leaveRehearsal !== null) server.once('close', leaveRehearsal);

  // --public-url (arc 3): validated to EXACTLY an https origin. Its host
  // joins the allowed set, its origin authorizes POSTs, and cookies turn
  // Secure. Anything malformed refuses at startup, loudly.
  const publicOrigin = (() => {
    if (options.publicUrl === undefined) return null;
    let parsed: URL;
    try {
      parsed = new URL(options.publicUrl);
    } catch {
      throw new Error("--public-url is not a URL");
    }
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.hash !== "" || parsed.search !== "" || (parsed.pathname !== "/" && parsed.pathname !== "")) {
      throw new Error("--public-url is exactly an https origin — no path, query, or credentials");
    }
    return parsed;
  })();
  const cookieSecure = publicOrigin === null ? "" : "; Secure";
  /** Where Google may send someone back to (v89): the public https address, or this computer's own. */
  const consoleOrigin = (host: string | undefined): string | null =>
    host === undefined ? null : publicOrigin !== null && host === publicOrigin.host ? publicOrigin.origin : /^(localhost|127\.0\.0\.1|\[::1\]):[0-9]{1,5}$/.test(host) ? `http://${host}` : null;

  /** This computer's tailnet names, the last ones read (onboarding). */
  let tailnet: readonly string[] = [];
  if (options.tailnetNames !== undefined) {
    const readTailnet = options.tailnetNames;
    const refresh = () => { void readTailnet().then(names => { tailnet = names; }, () => {}); };
    refresh();
    const timer = setInterval(refresh, 5 * 60_000);
    timer.unref?.();
    server.on("close", () => clearInterval(timer));
  }
  {
    // The engine API's upkeep rides this tick (engine-api.ts: a Flexible thread's answers past their deadlines; nothing
    // while Flexible is off). Its handlers exist before the first tick: they are made while this server is built.
    // No upkeep in a rehearsal: it would settle and stop the copy's threads, whose processes are the real computer's.
    const flushBudget = () => {
      try { requestBudget.flush(); } catch (error) { console.error("Could not save request limits", error); }
      if (!leadClosing && options.rehearsal !== true) {
        // Like the queue timers, let busy upkeep retry next tick without holding up HTTP.
        backgroundWrites(store, () => engineHandlers.upkeep());
        void backgroundWrites(store, updateActivities);
      }
    };
    const timer = setInterval(flushBudget, REQUEST_BUDGET_FLUSH_MS);
    timer.unref?.();
    server.once("close", () => { clearInterval(timer); flushBudget(); });
  }
  const servedPort = (): number | null => {
    const address = server.address();
    return typeof address === "object" && address !== null ? address.port : null;
  };
  /** The names this server answers as. Anything else is a rebind, refused. */
  const allowedHost = (host: string | undefined): boolean => {
    if (host === undefined) return false;
    const port = servedPort();
    const locals =
      port === null ? [] : [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, ...tailnet.map(name => `${name}:${port}`)];
    return [...locals, ...(options.allowedHosts ?? []), ...(publicOrigin === null ? [] : [publicOrigin.host])].includes(host);
  };
  /** Easy-start C2: a protected loopback install (bound to loopback only, no --allow-host, no public URL, no tailnet
   * names) has one browser host, and there every browser mutation also presents the session's key (mutation-key.ts). */
  const browserKeys = createBrowserKeys({
    enabled: options.browserKey === true,
    epoch: keyEpoch,
    protectedHost: () => {
      const address = server.address(), port = servedPort();
      if (typeof address !== "object" || address === null || port === null) return null;
      if ((options.allowedHosts ?? []).length > 0 || publicOrigin !== null || tailnet.length > 0) return null;
      return address.address === "127.0.0.1" ? `127.0.0.1:${port}` : address.address === "::1" ? `[::1]:${port}` : null;
    },
    // A terminal client's key (engine-api.ts): this console's own loopback names on its served port, whatever else it serves.
    servedPort,
  });
  /** The exact command that starts this console again as it runs now, plus a listening address or one more allowed host. */
  const consoleCommand = (change: { host?: string; allow?: string }): string => {
    const port = servedPort() ?? 4180;
    const address = server.address();
    const bound = typeof address === "object" && address !== null ? address.address : "127.0.0.1";
    const host = change.host ?? (bound === "127.0.0.1" || bound === "::1" ? null : bound === "::" ? "0.0.0.0" : bound);
    const allowed = [...(options.allowedHosts ?? []), ...(change.allow === undefined ? [] : [change.allow])];
    return [`toolroll ${options.upConsole === true ? "up" : "serve"}`, ...(host === null ? [] : [`--host ${host}`]), ...(port === 4180 ? [] : [`--port ${port}`]),
      ...(allowed.length === 0 ? [] : [`--allow-host ${allowed.join(",")}`])].join(" ");
  };
  /** The wrong-host page's facts: the address opened, where the console answers, and the exact command that admits it. */
  const wrongHost = (host: string | undefined) => {
    const opened = host !== undefined && /^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$|^\[[0-9A-Fa-f:.]{2,45}\](:[0-9]{1,5})?$/.test(host) ? host : null;
    return { opened, served: `127.0.0.1:${servedPort() ?? 4180}`, command: opened === null ? null : consoleCommand({ allow: opened }) };
  };

  function mintApprovalNonce(name: string, taskId: string, digest: string): string {
    const nonce = randomBytes(16).toString("hex");
    if (approvalNonces.size >= NONCE_CAP) {
      const oldest = approvalNonces.keys().next().value;
      if (oldest !== undefined) approvalNonces.delete(oldest);
    }
    approvalNonces.set(nonce, { name, taskId, digest, expiresAt: Date.now() + NONCE_TTL_MS });
    return nonce;
  }

  /** Single use, bound to who saw which digest of which task, and young. Only the submission it was minted for (its
   * person, purpose and digest) spends it, at once and synchronously, whatever happens after; any other leaves it for
   * its owner, so nobody can burn someone else's form. An expired one is gone whoever asks. */
  function consumeApprovalNonce(nonce: string, name: string, taskId: string, digest: string): boolean {
    const held = approvalNonces.get(nonce);
    if (held === undefined) return false;
    if (held.expiresAt < Date.now()) { approvalNonces.delete(nonce); return false; }
    if (held.name !== name || held.taskId !== taskId || held.digest !== digest) return false;
    approvalNonces.delete(nonce);
    return true;
  }

  const hookContext: RemoteHookContext = { store, clock, options };
  async function routeRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Webhooks come through a public relay (Tailscale Funnel, a reverse
    // proxy) that forwards its own host name. The host check guards pages a
    // signed-in browser reads; a delivery carries no session and its answer
    // reveals nothing, so /hooks/ is answered before it, and only there.
    const hook = new URL(request.url ?? "/", "http://placeholder");
    // v99: a liveness probe for a load balancer or orchestrator. It answers before the host check (a probe
    // uses the address it reached), reads one row, and says nothing else about the installation.
    const method = request.method ?? "GET";
    const matchedRoute = matchRoute(method, hook.pathname);
    const resultRead = method === "GET" && matchedRoute?.id === "task.page" && hook.searchParams.get("tab") === "result" && request.headers.authorization === undefined;
    const dispatch = () => handle(request, response, hook, method, matchedRoute);
    return resultRead ? withWorkReads(dispatch, "result-admission") : dispatch();
  }

  async function handle(request: IncomingMessage, response: ServerResponse, hook: URL, method: string, matchedRoute: ReturnType<typeof matchRoute>): Promise<void> {
    // Where a slow answer's time went (latency-timeline.ts): milestones by route id only, kept when it took a second.
    const timeline = new Timeline();
    timeline.mark("route matched");
    const edgeRoute = matchedRoute?.stage === 'edge' ? matchedRoute : null;
    const wrongMethodEdge = edgeRoute === null ? ROUTES.find(row => row.stage === 'edge' && new RegExp(row.pattern).test(hook.pathname)) ?? null : null;
    // D7: a password on a request still signs in this release, announced on every answer and named in every refusal;
    // from the release that removes it, it is refused here before anything checks it.
    if (isPasswordBearer(request.headers.authorization)) {
      if (!(options.passwordBearerAccepted ?? passwordBearerAccepted())) {
        request.resume();
        return hook.pathname.startsWith('/api/')
          ? respond(response, 401, 'application/json; charset=utf-8', JSON.stringify({ ...(hook.pathname.startsWith('/api/team') ? { version: 1 } : {}), ok: false, code: 'password-bearer-refused', message: PASSWORD_BEARER_REFUSED }))
          : respond(response, 401, 'text/plain; charset=utf-8', PASSWORD_BEARER_REFUSED);
      }
      announcePasswordBearer(response);
    }
    if (edgeRoute?.host === 'before') return dispatchEdge(edgeRoute, { url: hook, who: null, request, response, method });
    if (wrongMethodEdge?.host === 'before') return refuseEdge(request, response, hook.pathname, wrongMethodEdge);
    if (!allowedHost(request.headers.host)) {
      return respond(response, 421, "text/html; charset=utf-8", wrongHostPage(wrongHost(request.headers.host)));
    }
    // Easy-start C2: a protected loopback install has one browser origin, whose storage holds the session's mutation key.
    // A browser's page read at another loopback name (localhost, [::1]) moves there; machine callers and protocol
    // adapters (an API token, MCP's own addresses) are left where they are.
    const canonical = browserKeys.canonicalHost();
    if (canonical !== null && request.headers.host !== canonical && (method === "GET" || method === "HEAD") && request.headers.authorization === undefined
      && (edgeRoute === null || edgeRoute.domain === "people")) {
      request.resume();
      response.writeHead(308, { location: `http://${canonical}${hook.pathname}${hook.search}`, "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
      response.end();
      return;
    }
    // A real domain (public-access.ts): HSTS for the public https host reached over HTTPS, and no API token over
    // plain HTTP from outside this computer and the tailnet — refused before anything reads or checks it.
    const transport = transportOf({ peer: request.socket.remoteAddress, joinSource: forwardedSourceOf(request), forwardedProto: request.headers["x-forwarded-proto"], forwarded: request.headers["forwarded"] });
    const hsts = hstsFor(publicOrigin?.host ?? null, request.headers.host, transport);
    if (hsts !== null) response.setHeader("Strict-Transport-Security", hsts);
    const insecure = plainHttpRefusal(transport, hook.pathname, request.headers.authorization);
    if (insecure !== null) {
      request.resume();
      return respond(response, 403, "text/plain; charset=utf-8", insecure);
    }

    const url = new URL(request.url ?? "/", "http://placeholder");
    // A token in a URL is a token in history, logs, and referers. Refused
    // outright rather than ignored, so nobody learns the habit works.
    if (url.searchParams.has("token")) {
      return respond(response, 400, "text/plain; charset=utf-8", "credentials never travel in URLs");
    }
    if (edgeRoute === null && isEdgeAddress(url.pathname)) return refuseEdge(request, response, url.pathname, wrongMethodEdge);
    // Live rooms share the browser identity/context below; their adapter carries token limits into each room.
    if (edgeRoute !== null && edgeRoute.domain !== 'people' && edgeRoute.domain !== 'live') return dispatchEdge(edgeRoute, { url, who: null, request, response, method });
    // Passive polls authenticate without extending the browser session.
    const fragmentName = url.searchParams.get("fragment");
    const workspaceRead = method === "GET" && url.searchParams.get('format') === 'workspace';
    // A workspace read's purpose (live-pages-and-home.md A1.4): bookkeeping only. Read on workspace GETs alone; on any other
    // request the header means nothing. No authorisation decision below reads it.
    const purpose = workspaceRead ? readPurpose(request.headers['x-toolroll-read']) : 'poll';
    // The reads below never extend the session, whatever their header says.
    const noTouch = edgeRoute?.domain === 'live' || (fragmentName !== null && NO_TOUCH_FRAGMENTS.has(fragmentName)) || /^\/code\/[a-f0-9]{32}\/state$/.test(url.pathname) || url.pathname === '/term/state'
      // The Agents view's Live grid only watches: its polls never extend or write the session.
      || url.pathname === '/agents/live' || /^\/agents\/live\/[0-9]{1,15}$/.test(url.pathname) || (url.pathname === '/agents' && url.searchParams.get('view') === 'live')
      // The engine API's LiveSession windows (engine-api.ts) are the same passive reads.
      || /^\/agents\/live\/(?:run\/[0-9]{1,15}|thread\/[0-9a-f]{32})$/.test(url.pathname);
    // A followed link (`navigate`) extends the session exactly as the HTML GET of the same address would; every other
    // workspace read (a re-read, a prefetch) does not.
    const touch = !(method === "GET" && (noTouch || (workspaceRead && purpose !== 'navigate')));
    // A read ahead is answered only for a browser session, only for the prefetch allowlist (in-place.ts): anything else
    // hears 204 before any sign-in bookkeeping (a token's last use, a sign-in charge) is written.
    if (purpose === 'prefetch' && (request.headers.authorization !== undefined || !prefetchRoute(matchedRoute?.id, url))) {
      request.resume();
      return respond(response, 204, "text/plain; charset=utf-8", "");
    }
    const refuseBudget = (admitted: Admission): boolean => {
      if (admitted.ok) return false;
      request.resume();
      if (admitted.status === 429) response.setHeader("Retry-After", String(admitted.retryAfter));
      respond(response, admitted.status, "text/plain; charset=utf-8", admitted.status === 429 ? limitWords(admitted.limit, admitted.retryAfter) : "Request limits could not be checked; nothing ran. Try again shortly.");
      return true;
    };
    // One source charge before password proof and one account/token charge after it, including GET /login.
    if (refuseBudget(admitPasswordSource(request))) return;
    const refusedToken: { principal?: Principal; elsewhere?: boolean } = {};
    const remoteLook = matchedRoute?.id === "settings.appearance-send"
      || (matchedRoute?.id === "settings.group-general" && url.search === "?appearance=1");
    const directions = matchedRoute?.stage === "console" && /^(api|engine)\.directions\.(list|add|update|remove)$/.test(matchedRoute.id);
    const remoteTerminal = isRemoteTerminalRequest(request) && (directions || remoteLook || edgeRoute?.domain === "live"
      || (matchedRoute?.stage === "console" && REMOTE_TUI_READ_ROUTES.has(matchedRoute.id)));
    const who = identify(request, touch, edgeRoute?.domain === 'live' || remoteTerminal || directions, refusedToken);
    timeline.mark("signed in");
    // Local-owner slice 0: a local owner's session presented from anywhere but this computer (another address, a
    // proxy, a tailnet or LAN name) signs in no one and changes nothing. Sign-in pages still answer (a password signs
    // in there); everything else is refused in plain words.
    if (refusedToken.elsewhere === true && edgeRoute?.domain !== 'people') {
      request.resume();
      response.setHeader("x-toolroll-refused", "local-owner-elsewhere");
      return respond(response, 403, "text/plain; charset=utf-8", LOCAL_OWNER_ELSEWHERE);
    }
    // PATCH, PUT and DELETE are spoken only where a row declares them (Standing Directions, Roadmap); anywhere else they are refused
    // outright as any other method is, never read as a form.
    const isWriteMethod = method === "POST" || ((method === "PATCH" || method === "PUT" || method === "DELETE") && matchedRoute?.method === method);
    if (refusedToken.principal !== undefined) {
      if (refuseBudget(requestBudget.admit(refusedToken.principal.tokenId, "api"))) return;
      if (isWriteMethod) {
        request.resume();
        return respond(response, 403, "text/plain; charset=utf-8", REMOTE_MESSAGES["step-up"]);
      }
    }
    if (who?.via === "bearer" && refuseBudget(admitBearer(request, who))) return;
    if (remoteTerminal) {
      if (who === null || who.via !== "bearer" || who.principal === undefined) {
        return sendTerminalConnectionRefusal(request, response, 401, "unauthenticated");
      }
      const remoteAdmitted = admitRemoteTerminalRequest(request, store, who.principal, clock);
      if (!remoteAdmitted.ok) {
        return sendTerminalConnectionRefusal(request, response, remoteAdmitted.status, remoteAdmitted.error);
      }
    }
    // A read ahead from anything but a signed-in browser session (signed out, a token): 204, never the sign-in page.
    if (purpose === 'prefetch' && who?.via !== 'cookie') {
      request.resume();
      return respond(response, 204, "text/plain; charset=utf-8", "");
    }
    const passwordProof = who?.via === 'cookie' ? { name: who.name, generation: who.session.generation } : null;
    const fresh = freshFactsOf(request, who, matchedRoute?.freshness === 'allowlist');
    if (edgeRoute?.domain === 'people') return freshFacts.run(fresh, () => provenPasswordAccount.run(passwordProof, () => dispatchEdge(edgeRoute, { url, who, request, response, method })));


    if (who === null) {
      // A password on a request that did not sign in is a machine's refusal, never a login page.
      if (isPasswordBearer(request.headers.authorization)) return respond(response, 401, "text/plain; charset=utf-8", "authenticate first");
      // A GET to an exact task or result (a phone's deep link) signs in and
      // comes back to it — the destination is a same-site path only.
      return method === "GET"
        ? redirect(response, loginHref(url.pathname + url.search))
        : respond(response, 401, "text/plain; charset=utf-8", "authenticate first");
    }

    const workRoute = matchedRoute?.stage === "console" && (matchedRoute.id === "work.rows" || matchedRoute.id === "engine.decide.deck"
      || matchedRoute.id === "home");
    const advanced = advancedShownFor(store, who.name);
    const savedLook = savedAppearance(store, who.name);
    const legacyScheme = who.via === "cookie" ? pinnedTheme(request.headers.cookie) : null;
    const appearance = savedLook ?? { ...defaults, scheme: legacyScheme ?? "auto" };
    const requestFacts = {
      settingsNav: () => settingsNavFor(who.via === "cookie" && store.isInstanceOperator(who.name), who.role === "approver", advanced),
      appearance,
      migrateAppearance: !savedLook && who.via === "cookie" && (legacyScheme !== null || pinnedAccent(request.headers.cookie) !== null),
      theme: appearance.scheme === "auto" ? null : appearance.scheme,
      accent: appearance.accent,
      ...(pinnedSwipeDecide(request.headers.cookie) ? { swipeDecide: true } : {}),
      updateSeen: /(?:^|;\s*)so-update-seen=([0-9A-Za-z.-]{1,60})(?:;|$)/.exec(request.headers.cookie ?? "")?.[1] ?? null,
      actor: who.name,
      csrf: who.via === "cookie" ? who.session.csrf : "",
      ...(typeof request.headers["accept-encoding"] === "string" ? { acceptEncoding: request.headers["accept-encoding"] } : {}),
      // How the page's server render writes times: the zone this browser remembered, its locale (workspace-ssr.ts).
      viewer: viewerOf(request.headers),
      returnTo: safeReturn(url.pathname + url.search),
      // This console's own addresses: a lead reply's links there read as "the task", "the result", "Settings → Lead".
      appOrigins: [consoleOrigin(request.headers.host), publicOrigin?.origin ?? null, options.configDir === undefined ? null : loadConsoleUrl(process.env, options.configDir)],
      // Every signed-in page shares the workspace shell; pages showing a one-time secret opt out (forceSensitive).
      browser: who.via === 'cookie',
      ...(who.via === "cookie" && who.authority === "full" ? { sharedThreadsHref: "/chat?team=1" } : {}),
      // Fast mode (single owner, verified loopback or Tailscale transport, read once for rendering; every act proves
      // it again inside its transaction): step-up fields render as nothing, and `fastActs` lists the exact
      // FAST_OWNER_ACTS authorized by `fastOwnerMay` so forms omit password fields for allowed acts only.
      passwordless: who.via === 'cookie' && who.authority !== 'local-owner' && sessionStandsIn(store)
        && ownerModeSetting(store, clock()).owner === who.name
        && fastOwnerTransportAllowed(store, fastTransportOf(request), who.authority),
      fastActs: who.via === 'cookie'
        ? (() => {
            const p = fastPrincipalOf(who, request);
            const at = clock();
            return FAST_OWNER_ACTS.filter(act => fastOwnerMay(act, p, at));
          })()
        : [],
      // Settings → Advanced: this person's own switch (read once for rendering; it hides links and never decides an act).
      advanced,
      openProject: who.via === 'cookie' ? who.session.project : null,
      // v100: signed in with the identity provider: its label, and whether it checked them recently enough to stand in for a password.
      // Cockpit B2: "fresh" is an explicit re-check made on request and not yet spent (read live; one step-up uses it).
      sso: who.via === 'cookie' && who.session.sso !== undefined ? { label: ssoSettings()?.label ?? "your identity provider",
        get fresh() { return freshFacts.getStore() != null && ssoNowAvailable(who.name); } } : undefined,
      // Refusals before a Work snapshot is available must not build a sidebar on this thread.
      ...(workRoute && reads !== null ? {} : { refusal: (answer: ServerResponse, status: number, view: BrowserRefusalView) => sendScreen(answer, status,
        viewScreen(status === 404 ? "Not found" : "Request refused", view, { chrome: chromeFor(who.via === "cookie" ? who.session.project : null, "work") })) }),
      workspaceRead,
      readPurpose: purpose,
      ...(workspaceRead && request.headers[PAGE_WORK_HEADER] === String(PAGE_WORK_VERSION) ? { appWork: true } : {}),
      ...(matchedRoute?.stage === 'console' ? { routeId: matchedRoute.id } : {}),
      freshWork: ["request", "task", "result"].some(name => url.searchParams.has(name)),
      ...(workspaceRead && typeof request.headers['if-none-match'] === 'string' ? { workspaceIfNoneMatch: request.headers['if-none-match'] } : {}),
      workspaceRequest: url.searchParams.get('request'),
      timeline,
      // Easy-start C2: every page that posts carries the key fill while the key is required; a session whose key is from
      // an earlier start (or has none) is told to reconnect.
      keyFill: browserKeys.required(),
      // Easy start: a local owner with no password sees "Set a password to do this." where a step-up field would be.
      ...(who.via === "cookie" && who.authority === "local-owner" && store.accountOf(who.name)?.passwordSet === false
        ? { localStepUp: localOwnerRefusal(false, method === "GET" ? passwordSetNext(pagePathOf(url)) : "/").href } : {}),
      reconnect: browserKeys.stale(who, method === "GET" ? safeReturn(pagePathOf(url)) : "/"),
      // The terminal workbench's acts: refusals answered as `{ outcome, words }` (http.ts refusedInPlace), shape only.
      ...(method === "POST" && who.via === "cookie" && request.headers["x-toolroll-act"] === "in-place" && request.headers["x-toolroll-client"] === "terminal" ? { terminalAct: true } : {}),
      ...(who.via === "bearer" && who.principal !== undefined ? { tokenProjects: who.principal.projects } : {}),
    };
    // A read ahead writes nothing, not even a slow request's record.
    if (purpose !== 'prefetch') response.once("finish", () => keepSlowRequest(store, timeline, matchedRoute?.id ?? "unmatched", response.statusCode, clock()));
    if (method === "GET" || isWriteMethod) return freshFacts.run(fresh, () => provenPasswordAccount.run(passwordProof, () => requestContext.run(requestFacts, async () => {
      if (edgeRoute?.domain === 'live') return dispatchEdge(edgeRoute, { url, who, request, response, method });
      const consoleRoute = matchedRoute?.stage === "console" ? matchedRoute : null;
      const pages = consoleRoute?.id.includes(".pages.") === true;
      let body: URLSearchParams | null = null;
      try {
        if (isWriteMethod) body = await form(request, consoleRoute?.bodyCap ?? BODY_CAP, consoleRoute?.jsonBody === true, pages ? PAGE_DRAIN : 0);
      } catch (error) {
        if (!(error instanceof BodyTooLarge) || !pages) throw error;
        response.setHeader("Connection", "close");
        const message = consoleRoute?.bodyCap ? PAGE_TOO_LARGE : "Keep the request within 64 KB.";
        return respond(response, 413, "application/json", JSON.stringify({ ok: false, error: "too-large", message }));
      }
      const target = actionTarget(url, who, request, body === null ? null : readForm(body, CONSOLE_FORMS.ledgerTarget));
      // Only caller and scope are conclusive here. Project resolution can answer, so it must follow the audit.
      const bearerPolicy = isWriteMethod && who.via === "bearer" && matchedRoute?.stage === "console"
        ? evaluateRoutePolicy(matchedRoute, routePrincipalOf(who), () => true) : null;
      const execute = async () => {
        // THE ROUTE TABLE (server/route-table.ts): nothing reaches a handler unless a row declares this method and
        // path and admits this kind of caller. Undeclared addresses retain the legacy instance-access refusal
        // for project-limited accounts, before the unrestricted router's not-found response.
        const route = consoleRoute;
        if (route === null) return restricted()
          ? refuse(response, who, 403, "This area requires instance access. Your account operates within its assigned projects.", "/projects")
          : refuse(response, who, 404, "There's no page at this address.", "/chat");
        // Easy-start C1: a local owner's session reaches only the rows marked for it (route-table.ts `local`), decided
        // first, before the route's policy reads anything and before any handler runs, GET and POST alike.
        if (who.via === "cookie" && who.authority !== "full" && (route.local !== "allow" || localPrincipalOf(who, route) === null)) {
          request.resume();
          return refuseLocalOwner(response, who, method, url, request.headers.accept);
        }
        const policy = bearerPolicy ?? evaluateRoutePolicy(route, routePrincipalOf(who),
          source => projectRequestAllowed(route, source, url, who, request, response, body));
        if (bearerPolicy?.ok && !projectRequestAllowed(route, route.project, url, who, request, response, body)) return;
        if (!policy.ok) {
          if (policy.reason === "project") return;
          request.resume();
          if (isWriteMethod && who.via === "bearer" && who.principal?.scope === "read") return refuse(response, who, 403, REMOTE_MESSAGES.read);
          // A viewer's act stays refused even when the table rejects their caller first (for example a
          // password bearer at a step-up route). Preserve the viewer wording and explicit protocol refusals.
          if (policy.reason === "scope" || (isWriteMethod && who.role === "viewer" && !route.viewer && route.callerRefusal === undefined)) {
            return refuse(response, who, 403, route.scopeRefusal ?? "your login can watch, not act — ask an approver to upgrade you");
          }
          return route.callerRefusal === undefined
            ? refuse(response, who, 403, "This address needs a browser sign-in.")
            : respond(response, route.callerRefusal.status, route.callerRefusal.type, route.callerRefusal.body);
        }
        if (method === "GET") {
          // Authorize every read before considering a conditional response.
          // Task/result opening and receipt reconciliation always re-read work.
          const facts = requestContext.getStore();
          if (facts?.workspaceRead && who.via === 'cookie' && route.id === 'chat.page' &&
              !url.searchParams.has('task') && !url.searchParams.has('result') && !url.searchParams.has('request')) {
            const key = createHash('sha256').update(JSON.stringify([workspaceIncarnation, who.name,
              who.session.generation, who.session.csrf, who.session.project, who.session.projectRevision,
              admissionList(), url.pathname + url.search, localSignIn?.signedIn ?? null, readinessDigest(), facts.fastActs ?? null])).digest('hex');
            const revision = workspaceRevision.current(), now = clock();
            facts.liveRevision = revision;
            const prior = workspaceValidators.get(key);
            if (prior && prior.revision === revision && prior.expiresAt > now.getTime() && validatorMatches(request.headers['if-none-match'], prior.etag)) {
              response.setHeader('ETag', prior.etag);
              response.setHeader('X-Toolroll-Revision', revision);
              response.setHeader('Vary', 'Accept-Encoding');
              return respond(response, 304, 'application/json; charset=utf-8', '');
            }
            const expiresAt = workspaceRevision.expiresAt(now);
            // A clock-bound refresh receives a different validator even when
            // no database row changed (for example an expired worker lease).
            facts.workspaceValidator = { key, revision, expiresAt,
              etag: weakValidator(createHash('sha256').update(`${key}:${revision}:${expiresAt}`).digest('hex')) };
          } else if (!(workRoute && reads !== null) && facts?.workspaceRead && who.via === 'cookie' && EARLY_PAGES.has(route.id) && facts.freshWork !== true) {
            // Home's and Projects' re-reads: the body this exact session, address and form last received at this
            // revision (its content validator) is still the body while the revision and the clock boundary stand, so
            // it hears 304 before anything is built. Never across sessions, accounts, scopes or forms of the page: each
            // is part of the key. The validator is stored only after a 200 (below), under the oldest revision its
            // reads stood for.
            const key = createHash('sha256').update(JSON.stringify([workspaceIncarnation, 'early', who.name,
              who.session.generation, who.session.csrf, who.session.project, who.session.projectRevision,
              admissionList(), url.pathname + url.search, localSignIn?.signedIn ?? null, readinessDigest(), facts.appearance ?? null,
              facts.updateSeen ?? null, facts.readPurpose ?? null, facts.appWork === true, facts.advanced ?? null, facts.passwordless ?? null, facts.fastActs ?? null])).digest('hex');
            const revision = workspaceRevision.current(), now = clock();
            facts.liveRevision = revision;
            const prior = workspaceValidators.get(key);
            if (prior && prior.revision === revision && prior.expiresAt > now.getTime() && validatorMatches(request.headers['if-none-match'], prior.etag)) {
              response.setHeader('ETag', prior.etag);
              response.setHeader('X-Toolroll-Revision', revision);
              response.setHeader('Vary', 'Accept-Encoding');
              return respond(response, 304, 'application/json; charset=utf-8', '');
            }
            facts.earlyValidator = { key, revision, expiresAt: Math.min(workspaceRevision.expiresAt(now), now.getTime() + EARLY_MAX_AGE_MS) };
          }
          // Work knows its exact inputs at the handler, including the very first visit.
          const ahead = workRoute || route.retired ? null : await prefetchChrome(route, url, who);
          // The live anchor: the revision this page's data stands for, read before the page reads anything (a
          // validator's own revision, else a snapshot's, else the cursor now). Never newer than the data; a later
          // snapshot one behind lowers it below.
          if (facts !== undefined && facts.liveRevision === undefined) facts.liveRevision = ahead?.snapshot?.revision ?? workspaceRevision.current();
          // A validator stands for the OLDEST revision and the earliest clock boundary of everything the page reads: a
          // snapshot one revision behind lowers its revision (it will then never match a later request at the newer
          // one), and a snapshot's own boundary (a hold or lease ending) caps its expiry, whichever revision it read.
          if (ahead?.snapshot !== undefined && facts !== undefined) {
            const taken = ahead.snapshot, older = (revision: string) => revisionOrder(taken.revision) < revisionOrder(revision) ? taken.revision : revision;
            if (facts.liveRevision !== undefined) facts.liveRevision = older(facts.liveRevision);
            if (facts.earlyValidator !== undefined) facts.earlyValidator = { ...facts.earlyValidator,
              revision: older(facts.earlyValidator.revision), expiresAt: Math.min(facts.earlyValidator.expiresAt, taken.expiresAt) };
            const chat = facts.workspaceValidator;
            if (chat !== undefined) {
              const revision = older(chat.revision), expiresAt = Math.min(chat.expiresAt, taken.expiresAt);
              facts.workspaceValidator = { key: chat.key, revision, expiresAt,
                etag: weakValidator(createHash('sha256').update(`${chat.key}:${revision}:${expiresAt}`).digest('hex')) };
            }
          }
          timeline.mark("chrome and worker reads");
          // Never use a preflight permission answer after awaiting a worker, even on a cache hit.
          const deliver = () => {
            // The worker wait lets a sign-out, credential/access change or console ceiling change land. Prove the
            // cookie and route again before rendering protected content or answering with a content validator.
            if (who.via === 'cookie') {
              const current = identify(request, false);
              if (current?.via !== 'cookie' || current.session !== who.session) return redirect(response, loginHref(url.pathname + url.search));
              if (!projectRequestAllowed(route, route.project, url, who, request, response, null)) return;
            } else if (remoteTerminal && who.via === 'bearer' && who.principal !== undefined) {
              const recheck = admitRemoteTerminalRequest(request, store, who.principal, clock);
              if (!recheck.ok) return sendTerminalConnectionRefusal(request, response, recheck.status, recheck.error);
              if (!projectRequestAllowed(route, route.project, url, who, request, response, null)) return;
            }
            // One read of the work projection and its rows' saved facts for the whole page (work-reads.ts): this request's
            // own, gone when it ends.
            if (ahead === null) return withWorkReads(() => handleGet(route, url, who, request, response));
            // The pages a worker read ahead serve this visit's own reads of them (the same reader and options only), and
            // the pages it asks for are what the next visit to this address reads ahead.
            return withWorkReads(async () => {
              providePages(store, ahead.pages);
              try { return await handleGet(route, url, who, request, response); }
              finally { learnPages(ahead.learn, askedPages() as SnapshotPage[]); }
            });
          };
          return route.id === "task.page" && url.searchParams.get("tab") === "result"
            ? outsideWorkReads(() => withWorkReads(deliver, "result-admission")) : deliver();
        }
        return handlePost(route, url, who, request, response, body!);
      };
      // Easy-start C1: an allowed row runs as the local owner, in the act the row is (execute refuses every other): the
      // prover answers "local-owner" only for that act, and every write it makes re-proves it still stands.
      const local = who.via === "cookie" && who.authority !== "full" && matchedRoute?.stage === "console" && matchedRoute.local === "allow" ? localPrincipalOf(who, matchedRoute) : null;
      if (local !== null) response.once("close", () => { local.request!.ended = true; });
      const run = (): Promise<void> => local === null ? execute() : asLocalOwner(local, execute);
      if (method === "GET") return projectAuthority.run({ actor: who.name, repo: target.repo }, run);
      // Request acceptance is separate from durable work completion. Never
      // persist a body, query string, token, password, or arbitrary URL.
      const entry = { at: clock().toISOString(), actor: who.name, ...target, source: "request" as const, ...(who.via === "bearer" && who.token !== undefined ? { detail: `API token: ${who.token}` } : {}) };
      // Commit each entry with its cursor. A savepoint keeps the audit even if the owner lapsed,
      // and the cursor trigger still wakes live views without a second signal from transact().
      const audit = (row: Parameters<typeof store.recordAction>[0]) => store.savepoint(() => store.recordAction(row));
      const requested = { ...entry, outcome: "requested" };
      const defer = writer && bearerPolicy && !bearerPolicy.ok && bearerPolicy.reason !== "project";
      if (!defer) {
        try { audit(requested); }
        catch (error) {
          if (isDatabaseBusy(error) && matchedRoute && proofWrites.has(matchedRoute.id)) {
            return respond(response, 503, "text/plain; charset=utf-8", "Try again shortly.");
          }
          throw error;
        }
      }
      let result: Parameters<typeof store.recordAction>[0];
      try {
        await projectAuthority.run({ actor: who.name, repo: target.repo }, run);
        const createdTask = requestContext.getStore()?.createdTask;
        const placement = createdTask === undefined ? null : store.lookupRef(createdTask);
        result = { ...entry, ...(placement === null ? {} : { repo: placement.repo, taskId: placement.externalId }), at: clock().toISOString(), outcome: response.statusCode >= 500 ? "error" : response.statusCode >= 400 ? "refused" : "accepted" };
        if (!defer) audit(result);
      } catch (error) {
        if (defer) audit(requested);
        audit({ ...entry, at: clock().toISOString(), outcome: "error" });
        throw error;
      }
      if (defer) {
        try { writer.enqueue({ kind: "refusal", rows: [requested, result] }); }
        catch (error) { console.error("Could not save request refusal", error); }
      }
    })));
    return respond(response, 405, "text/plain; charset=utf-8", "no such method here");
  }

  function actionTarget(url: URL, who: Who, request: IncomingMessage, body: FormView<FormFieldOf<"ledgerTarget">> | null = null): { repo: string | null; taskId: string | null; runId: number | null; action: string } {
    if (url.pathname === '/code' || url.pathname.startsWith('/code/')) {
      let repo = body?.get('repo') ?? null;
      const match = /^\/code\/([a-f0-9]{32})/.exec(url.pathname);
      if (match && coding && who.via === 'cookie') {
        try { repo = coding.get(match[1]!, { name: who.name, generation: who.session.generation }).repo; } catch { /* The route refuses unknown/foreign sessions. */ }
      }
      return { repo, taskId: null, runId: null, action: `coding ${body ? url.pathname.split('/').at(-1) : 'view'}` };
    }
    const shared=/^\/chat\/(?:action\/([0-9]{1,15})|proposal\/([0-9]{1,15})\/(?:confirm|dismiss))$/.exec(url.pathname);
    if (shared) {
      const proposal = store.getLeadProposal(Number(shared[1] ?? shared[2]));
      const action = proposal?.kind === 'action' ? sharedActionPayload(proposal.payload) : null;
      const room = proposal ? store.handle.prepare('SELECT id FROM team_conversation WHERE thread=?').get(proposal.thread) : null;
      let admitted = proposal && store.getLeadThread(proposal.thread)?.approver === who.name;
      if (room && who.via === 'cookie') {
        try { team.domain.access({ name: who.name, generation: who.session.generation }, String(room['id']), 'contributor'); admitted = true; }
        catch { admitted = false; }
      }
      if (admitted && proposal) {
        const taskId = typeof action?.request['task'] === 'string' ? action.request['task'] : typeof proposal.payload['task'] === 'string' ? proposal.payload['task'] : null;
        const repo = (action?.repo || null) ?? (taskId ? store.lookupRef(taskId)?.repo : null) ?? (typeof proposal.payload['repo'] === 'string' ? proposal.payload['repo'] : null);
        return { repo, taskId, runId: typeof action?.request['run'] === 'number' ? action.request['run'] : null, action: action?.operation ?? `chat ${proposal.kind}` };
      }
    }
    if (url.pathname.startsWith('/settings/skills')) return {repo:body?.get('repo')??url.searchParams.get('repo')??projectOf(who,request)??null,taskId:null,runId:null,action:body?'project skills change':'project skills view'};
    if (url.pathname.startsWith('/settings/knowledge')) return {repo:body?.get('repo')??url.searchParams.get('repo')??projectOf(who,request)??null,taskId:null,runId:null,action:body?'project knowledge change':'project knowledge view'};
    const task = matchTaskPath(url.pathname, "(?:/([a-z-]+))?$");
    if (task !== null) return { repo: resultReaderOf(store).lookupRef(task.taskId)?.repo ?? null, taskId: task.taskId, runId: null, action: `task ${task.verb || "view"}` };
    const resource = /^\/(r|d|i)\/([0-9]{1,15})(?:\/([a-z-]+)(?:\/[0-9]+)?)?$/.exec(url.pathname);
    if (resource !== null) {
      const id = Number(resource[2]);
      const runId = resource[1] === "r" ? id : resource[1] === "d" ? store.getDecision(id)?.run ?? null : store.openIncidents().find(one => one.id === id)?.run ?? null;
      const run = runId === null ? null : store.getRun(runId);
      const ref = run === null ? null : store.refForId(run.taskRef);
      return { repo: ref?.repo ?? null, taskId: ref?.externalId ?? null, runId, action: `${resource[1] === "d" ? "decision" : resource[1] === "i" ? "incident" : "run"} ${resource[3] ?? "view"}` };
    }
    if (/^\/engine\/chat\/thread\/[A-Za-z0-9%._:-]{1,4200}\/read$/.test(url.pathname)) {
      return { repo: null, taskId: null, runId: null, action: "chat thread read" };
    }
    const known = new Set(["/recipes/prepare", "/recipes/preview", "/recipes/import", "/recipes/save", "/recipes/launch", "/tasks/add", "/queue/move", "/queue/note", "/people/invite", "/people/invite-revoke", "/people/revoke", "/people/projects", "/projects/select", "/projects/open", "/mode/confirm", "/mode/sign", "/mode/revoke", "/settings/chat-approval/save", "/settings/chat-approval/off", "/settings/project/live-view"]);
    const placed = url.pathname === "/tasks/add" ? body?.get("repo")?.trim() : null;
    return { repo: url.pathname.startsWith("/people/") ? null : placed ? identities.strict(placed) ?? placed : projectOf(who, request) ?? null, taskId: null, runId: null,
      action: known.has(url.pathname) ? url.pathname.slice(1).replaceAll("/", " ") : "console request" };
  }

  async function handleGet(route: RouteDeclaration, url: URL, who: Who, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const now = clock();
    let project = projectOf(who, request);
    if (project === undefined) {
      return refuse(response, who, 403, "that project is outside what this server was configured to show");
    }
    // A project link is a read context, not a session-changing operation.
    // Prove it against both admission and the known project catalog before
    // collection queries; unknown/foreign paths reveal no work.
    if ((route.id === 'tasks' || route.id === 'work' || route.id === 'system') && url.searchParams.has('project')) {
      const wanted = url.searchParams.get('project') ?? '';
      if (url.searchParams.getAll('project').length !== 1 || !visible(wanted) ||
          ![...managedRepos(), ...store.listProjects().map(one => one.path)].includes(wanted)) {
        return refuse(response, who, 404, 'That project is not available in this workspace.', '/projects');
      }
      project = wanted;
    }
    // Home (UI revamp wave B) shows every project unless its address names one (proved the same way), and the rail's
    // and the dock's Needs-you count follow that same one scope.
    if (route.id === 'home') {
      const wanted = url.searchParams.get('project');
      if (wanted !== null && (url.searchParams.getAll('project').length !== 1 || !visible(wanted) ||
          ![...managedRepos(), ...store.listProjects().map(one => one.path)].includes(wanted))) {
        return refuse(response, who, 404, 'That project is not available in this workspace.', '/');
      }
      project = wanted;
    }
    // All projects, asked for by name on Tasks (its project filter): the rolled-up list, admission-bound as ever.
    // Tasks (P1.4) says every project as scope=all; an old link's all=1 still reads so.
    if (route.id === 'tasks' && !url.searchParams.has('project') && ((url.searchParams.get('scope') === 'all' && url.searchParams.getAll('scope').length === 1)
      || (url.searchParams.get('all') === '1' && url.searchParams.getAll('all').length === 1))) project = null;
    if ((route.id === 'work.rows' || route.id === 'engine.decide.deck') && who.via === 'bearer' && isRemoteTerminalRequest(request) && !url.searchParams.has('project') && request.headers['x-standing-orders-project'] === undefined) {
      project = null;
    }
    // Every page's Tasks count covers this one project view, whatever project the page itself shows.
    const facts = requestContext.getStore();
    if (facts !== undefined) facts.lens = project;
    // Exact result links carry their own read context. Check the stored
    // placement against both account and instance access before using it;
    // viewing a result never changes the session's selected project, and
    // the page's project switch keeps showing the person's own choice.
    const chosenProject = project;
    if (route.id === "review" && url.searchParams.has("result")) {
      const wanted = url.searchParams.get("result") ?? "";
      const ref = wanted.length > 0 && wanted.length <= 64 && !hasForbiddenControls(wanted) ? store.lookupRef(wanted) : null;
      const namedProject = url.searchParams.get("project");
      if (url.searchParams.getAll("result").length !== 1 || url.searchParams.getAll("run").length > 1 || url.searchParams.getAll("project").length > 1 ||
          (namedProject !== null && (ref === null || !visible(ref.repo) || namedProject !== ref.repo))) {
        return refuse(response, who, 404, "No such result in your projects.", "/");
      }
      if (who.via === "cookie" && ref !== null && visible(ref.repo)) project = ref.repo;
    }

    // Nothing open and more than one thing to choose: land on the opener.
    // Decisions and their evidence stay reachable — answering must never be
    // blocked by project state — and the opener itself must not loop.
    // A run's page and its evidence (workspace package 1): a bookmarked
    // `/r/<id>` from All projects used to bounce to the opener until a
    // project was chosen. The handler below re-proves the run's repo
    // against the ceiling and the account (`runVisible`) before a byte
    // renders, so letting the path through widens nothing.
    // The chat's two read-only refresh routes (package 2 revision): the
    // page itself is allowed from All projects, so its status poll and
    // task fragment must be too — a 303 to the opener answered the poll
    // with HTML and the page wrongly said the sign-in was lost. Each
    // route keeps its own cookie, role, session, ceiling, and task
    // admission checks. Shared action links likewise recheck the saved
    // owner and project in their handler, so they stay reachable from All
    // projects without changing the selected project or granting access.
    // Which reads first need an open project is the route table's `needsProject` column; an exact result link
    // and the all-projects board carry their own read context.
    const needsProject =
      who.via === "cookie" && project === null && !unscopedMode &&
      route.needsProject &&
      !(route.id === "review" && url.searchParams.has("result")) &&
      !(route.id === "board" && url.searchParams.get("scope") === "all") && !(route.id === "tasks" && url.searchParams.get("scope") === "all");
    if (needsProject) return redirect(response, `/projects?return=${encodeURIComponent(safeReturn(url.pathname + url.search))}`);
    const context = { url, who, request, response, route, now, project, chosenProject, posted: new URLSearchParams() };
    if (route.id !== "home" && route.id !== "work.rows" && route.id !== "engine.decide.deck" && route.id !== "engine.chat.tray" && route.id !== "engine.commands" && route.id !== "ledger") return dispatchConsole(route, context);
    return dispatchConsole(route, { ...context, proveWork: workProof(context) });
  }

  function workProof({ route, url, who, request, response, project, posted }: HandlerContext): () => boolean {
    const session = who.via === "cookie" ? { project: who.session.project, revision: who.session.projectRevision } : null;
    const address = url.href, generation = identities.generation();
    return (): boolean => {
      const deny = () => { respond(response, 403, "application/json", JSON.stringify({ error: "Your access changed. Sign in again." })); return false; };
      const remote = REMOTE_TUI_READ_ROUTES.has(route.id) && isRemoteTerminalRequest(request);
      const account = store.accountOf(who.name);
      if (who.via === "cookie") {
        const current = rereadBrowser(handlerRuntime, request, who);
        const hash = sessions.hashOf(who.session);
        const saved = hash === null ? null : store.webSession(hash);
        if (!current || !saved || saved.keyEpoch !== who.session.keyEpoch || saved.keyHash !== who.session.keyHash) {
          if (route.method === "GET") redirect(response, loginHref(url.pathname + url.search));
          else respond(response, 401, "text/plain; charset=utf-8", "authenticate first");
          return false;
        }
        if (saved.project !== session?.project || saved.projectRevision !== session.revision
          || who.session.project !== session.project || who.session.projectRevision !== session.revision) return deny();
      } else if (who.principal !== undefined) {
        if (remote) {
          const after = admitRemoteTerminalRequest(request, store, who.principal, clock);
          if (!after.ok) { sendTerminalConnectionRefusal(request, response, after.status, after.error); return false; }
        }
        const current = identify(request, false, remote, undefined, false);
        if (current?.via !== "bearer" || current.name !== who.name || current.generation !== who.generation || current.role !== who.role
          || JSON.stringify(current.principal) !== JSON.stringify(who.principal)) return deny();
      } else if (!passwordAllowed(who.name)) return deny();
      if (!account || account.revokedAt !== null || account.generation !== (who.via === "cookie" ? who.session.generation : who.generation)
        || (who.via === "bearer" && who.principal?.scope === "read" ? "viewer" : account.role) !== who.role
        || (who.via === "cookie" && who.authority !== "full" && (route.local !== "allow" || localPrincipalOf(who, route) === null))
        || (project !== null && !visible(project)) || url.href !== address || identities.generation() !== generation) return deny();
      if (route.id === "home" && project !== null && !sidebarProjects().some(one => one.path === project)) return deny();
      const policy = evaluateRoutePolicy(route, routePrincipalOf(who),
        source => projectRequestAllowed(route, source, url, who, request, response, route.method === "GET" ? null : posted));
      if (policy.ok) return true;
      return response.writableEnded ? false : deny();
    };
  }

  /**
   * The first run (adoption track, step 3): three plain steps derived from
   * live state on every render, never a stored cursor, and retired
   * PERMANENTLY by the first-success installation fact (Codex adoption
   * review, finding 14). Each step is either something this console can do,
   * or the exact command where only the CLI can (finding e).
   */
  function firstRunStepsNow(now: Date, deferHistory = false): FirstRunStep[] | null {
    const page = pageReadsOf(store)?.store;
    if (restricted() || (page ?? store).isDemo()) return null;
    const first = deferHistory ? (page ?? store).installationFact("first-success-at")
      : page ? page.installationFact("first-success-at") ?? page.firstBuiltAt() : store.firstSuccessAt(now);
    if (first !== null) return null;
    return firstRunSteps({ agentSignedIn: agentSignedIn(now), projects: managedRepos().length, hasTask: store.hasAnyWork(), firstResultAt: null, signInCommand: agentSignInCommand() });
  }
  /**
   * Whether a coding agent is signed in where the work runs. This machine's
   * own checks (the ones Settings makes) speak only for a worker on this
   * machine, or for the first one while none is registered yet (it is started
   * here); a worker elsewhere speaks through its own readiness report, and
   * the console never claims to have checked that machine (finding 15).
   * Nothing here waits on a probe: this machine's answer is the last one
   * seen, refreshed in the background, and null until the first one is in.
   */
  function agentSignedIn(now: Date): boolean | null {
    const here = hostname();
    const registered = store.listRunners().filter(one => one.retiredAt === null);
    const workers = registered.filter(one => runnerAlive(one, now));
    // This machine under any of its own names (machine-identity.ts): a hostname that moved with the network is still here.
    if (workers.some(one => !sameMachineHost(one.host, here) && store.providerReadiness(one.name).some(seen => seen.state === "ready"))) return true;
    return options.localRunner !== undefined || registered.length === 0 || workers.some(one => sameMachineHost(one.host, here)) ? localStepSignedIn() : false;
  }
  /** This computer's answer for the first-run step: Claude Code or Codex signed in, or any agent the readiness snapshot says can build. */
  function localStepSignedIn(): boolean | null {
    const base = localAgentSignedIn();
    return base === true || firstRunAgentDecision(localReadiness).signedIn ? true : base;
  }
  /** A validator input: a digest of the displayed readiness (ids, ready, fixes), so changed fix steps are never served stale. */
  function readinessDigest(): string | null {
    return localReadiness === null ? null : createHash('sha256').update(JSON.stringify(localReadiness.map(one => [one.id, one.ready, one.fixes]))).digest('hex').slice(0, 16);
  }
  let localSignIn: { at: number; signedIn: boolean; states: Record<"claude" | "codex", ProviderConnection["state"] | "unverified"> } | null = null;
  let localSignInChecking: Promise<void> | null = null;
  let filingRetry = false;
  let checkedBoth = false;
  /** Every supported agent on this computer, as the last detection saw them (agent-detect.ts): what the welcome and the
   * engine's agents read show. Null until the first detection answers. */
  let localAgents: AgentDetection | null = null;
  /** Each agent's build-readiness and numbered fixes, computed with `localAgents` (first-run-detect.ts readinessSnapshot); page reads only. */
  let localReadiness: AgentReadiness[] | null = null;
  let leadRecheckedAt = 0;
  /** Each agent's last signed-in answer, and when it was last seen: what an inconclusive check keeps (heldSignIn). */
  const signedInSeen = new Map<LocalAgent, { at: number; value: ProviderConnection }>();
  /**
   * A check that couldn't conclude (its status command ended at the deadline on a busy computer, or refused to run)
   * reads "unverified": it never takes back a sign-in seen within SIGNED_IN_HOLD_MS, so a slow check doesn't send the
   * first task to a plan or put "Sign in" back on screen. A conclusive answer (signed out, not installed, a refused key)
   * replaces it at once.
   */
  function heldSignIn(agent: LocalAgent, value: ProviderConnection | null, at: number): ProviderConnection | null {
    if (value !== null && SIGNED_IN_STATES.has(value.state)) { signedInSeen.set(agent, { at, value }); return value; }
    const seen = signedInSeen.get(agent);
    if (value === null || value.state === "unverified") return seen !== undefined && at - seen.at < SIGNED_IN_HOLD_MS ? seen.value : value;
    signedInSeen.delete(agent);
    return value;
  }
  /** Ask this computer's agent CLIs again (no model, nothing spent); `bypassCache` skips their 30-second cache. */
  function checkLocalAgents(bypassCache = false, reason?: "startup" | "filing"): Promise<void> {
    if (localSignInChecking !== null) return localSignInChecking;
    const before = observation;
    const filing = reason === "filing";
    filingRetry = false;
    checkedBoth = bypassCache;
    const ask = (provider: LocalAgent, again: boolean) => connectionCheck(provider, again).catch(() => null);
    // Settings may have checked again since detection. A sign-in must be verified here before it can choose models.
    const initial = filing ? Promise.resolve(LOCAL_AGENTS.map(connectionKnown))
      : Promise.all(LOCAL_AGENTS.map(one => ask(one, bypassCache)));
    localSignInChecking = initial
      .then(first => {
        const signedIn = first.some(one => one && SIGNED_IN_STATES.has(one.state));
        if (signedIn && !filing) return first;
        return Promise.all(first.map(async (value, i) => {
          if (!value || (filing && !observed.has(value))) return value;
          const provider = LOCAL_AGENTS[i]!;
          if (signedIn) return SIGNED_IN_STATES.has(value.state) ? ask(provider, true) : value;
          if (value.state !== "unverified" || (filing && !value.timedOut)) return value;
          // A failed worker may only be replaced after a live timeout and after its command has exited.
          if (status.display(value)?.failed) {
            if (!filing && (reason !== "startup" || (observed.get(value) ?? 0) <= before)) return value;
            if (!await status.retryableTimeout(value, provider)) return value;
          }
          return ask(provider, true);
        }));
      })
      .then(async answers => {
        const at = clock().getTime();
        const current = answers.map(value => value && (observed.get(value) ?? 0) > before ? value.state : "unverified" as const);
        checkedBoth = checkedBoth || answers.every(value => value && (observed.get(value) ?? 0) > before);
        const states = { claude: current[0]!, codex: current[1]! };
        const [claudeSeen, codexSeen] = answers.map((value, index) => heldSignIn(LOCAL_AGENTS[index]!, value, at));
        const claude = answers[0]?.state ?? "unverified", codex = answers[1]?.state ?? "unverified";
        // Claude Code's and Codex's own answers are published as soon as they are read, as before: the detection of every
        // other agent can take longer than a person's Check again waits (8 s), and the rows must not keep the last answer.
        localSignIn = { at: Date.now(), signedIn: [claude, codex].some(state => SIGNED_IN_STATES.has(state)), states: { claude, codex } };
        filingRetry = !filing && !localSignIn.signedIn && options.leadByDefault === true && !store.isDemo()
          && answers.some(value => value?.timedOut && (observed.get(value) ?? 0) > before);
        leadByDefault(states);
        // Models for an agent signed in after the first start (model-choices.ts fillRoutingOnSignIn): the first start's
        // policy and door, only while no models were ever chosen here, never touching the lead (one turned off stays
        // off). From this computer's sign-in check only (the background pass, or a person's Check now), never a GET.
        if (options.leadByDefault === true && !store.isDemo()) fillRoutingOnSignIn(store, states, clock());
        // Instant start (agent-detect.ts): every other supported agent too, the same check answering Claude Code and Codex
        // (its cache, just filled). The first task goes to the agent it picks: on any install where models were never
        // chosen or cleared, that agent's models are filled through the detected door (one transaction with the check
        // that nothing is set; ledgered, and the agent recorded once), never over a choice.
        // Claude Code's and Codex's answers are the ones just read above (a sign-in kept through an inconclusive check
        // included); every other agent's come from the check's cache.
        const held: Partial<Record<ProviderId, ProviderConnection>> = { ...(claudeSeen ? { claude: claudeSeen } : {}), ...(codexSeen ? { codex: codexSeen } : {}) };
        const check = (provider: ProviderId, again?: boolean): Promise<ProviderConnection> => { const kept = held[provider]; return kept !== undefined ? Promise.resolve(kept) : checkConnection(provider, again); };
        const answerFor = (binary: string) => held[binary as ProviderId];
        let detected: AgentDetection, readiness: AgentReadiness[];
        try {
        detected = await detectAgents({
          store, check,
          installed: (binary, path) => status.installed(answerFor(binary), binary, path),
          trustProblem: async binary => status.display(answerFor(binary))?.problem ?? null,
          home: providerHome,
          clock,
          routed: firstTaskRouted(store),
          acpChecked: acpCheckedHere(store, { runner: options.localRunner, home: providerHome }),
          acpCheckEvidence: acpCheckEvidenceHere(store, { runner: options.localRunner }),
        });
        // One snapshot: the detection and each agent's build-readiness are published together, so a page never sees a
        // half-updated one. signedIn keeps its meaning (Claude Code or Codex: the lead can run); the first-run
        // step also counts any build-ready agent (localStepSignedIn).
        readiness = readinessSnapshot(detected.agents, { store, home: providerHome, localRunner: options.localRunner, pathFacts: pathFactsFromDetection });
        } catch (error) {
          // A failed detection never keeps an earlier positive answer: the page falls back to checking.
          localAgents = null; localReadiness = null;
          throw error;
        }
        localAgents = detected;
        localReadiness = readiness;
        // Any of the 8 first-run CLIs, in order (first-run-detect.ts detectedFillPicks); an ACP agent only onto a model it
        // offered at a passing check here, else the next candidate is tried, and nothing is written if none can take it.
        if (options.leadByDefault === true && !store.isDemo()) fillFirstDetected(store, detectedFillPicks(localAgents)
          .filter(id => id !== "claude" && id !== "codex" || SIGNED_IN_STATES.has(states[id])), clock(), acpModelsHere(store));
      })
      .catch(() => {})
      .finally(() => { localSignInChecking = null; });
    return localSignInChecking;
  }
  /** An explicit check can share an active probe. A maintenance pass that only reused display values
   * cannot satisfy the request. All waiters share the same follow-up in that case. */
  async function requestLocalAgents(again = false): Promise<void> {
    if (again && localSignInChecking) {
      await localSignInChecking;
      if (checkedBoth) return;
    }
    return detachedWork(() => checkLocalAgents(again));
  }
  /** Joining detection and sharing its one follow-up use the same filing deadline. */
  async function localAgentsSettled(maxMs: number): Promise<void> {
    if (!localSignInChecking && !filingRetry) return;
    const deadline = clock().getTime() + maxMs;
    let stopTimer = () => {};
    const limit = new Promise<void>(done => { stopTimer = schedule(done, maxMs); });
    try {
      if (localSignInChecking) await Promise.race([localSignInChecking, limit]);
      if (clock().getTime() < deadline && firstTaskRouted(store) === null) {
        const next = localSignInChecking ?? (filingRetry && detachedWork(() => checkLocalAgents(false, "filing")));
        if (next) await Promise.race([next, limit]);
      }
    } finally { stopTimer(); }
  }
  /** The last answer only (docs/plans/get-side-effects.md): this computer is asked again by the background checks or a
   * person's Check now, never because a page was opened. */
  function localAgentSignedIn(): boolean | null {
    return localSignIn?.signedIn ?? null;
  }
  /**
   * The lead on by default (onboarding): with no lead set up yet, the agent CLI signed in on this computer runs it
   * (Claude Code first, else Codex) on its membership with today's safe defaults: the CLI's own default model, no daily
   * turn limit, no dollar spend, and every action it proposes still a card a person confirms. Once only, ever: a lead
   * someone turned off stays off, and Settings → Lead changes it.
   */
  function leadByDefault(states: Record<LocalAgent, ProviderConnection["state"]>): void {
    if (options.leadByDefault !== true || store.isDemo() || store.getChatConfig() !== null || store.installationFact(LEAD_BY_DEFAULT_FACT) !== null) return;
    const provider = states.claude === "connected" ? "claude-subscription" : states.codex === "connected" ? "codex-subscription" : null;
    if (provider === null) return;
    const now = clock();
    store.transact(() => {
      store.setChatConfig({ provider, model: "default", dailyTurns: resolveChatDailyTurns(provider), weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "toolroll", now);
      store.recordInstallationFact(LEAD_BY_DEFAULT_FACT, provider, now);
      // A laptop install (local mode on): the agent chosen here also starts the models, on its default preset, while
      // nothing is chosen yet, so the owner's first task plans without a password (model-choices.ts fillDefaultRouting).
      const agent = defaultAgentOf(provider);
      if (agent !== null && localModeOn(store)) fillDefaultRouting(store, agent, "toolroll", { kind: "first-start" }, now);
    });
  }
  // One-time upgrade: lift the old 50-turn automatic default on a subscription lead to no limit (0). A kept demo
  // database upgrades too, so its lead row and action ledger match a real installation.
  liftOldSubscriptionTurnDefault(store, clock());
  // Reconcile any saved direct-API price pin matching a known-superseded wrong fallback (idempotent, writes once).
  reconcileStaleChatPricePin(store, clock());
  // Look once at start, so the lead is on by the time the browser opens.
  if (options.leadByDefault === true && !store.isDemo() && store.getChatConfig() === null) void checkLocalAgents(false, "startup");
  /** What the lead runs on, in words for one line ("your Claude Code sign-in"); null for a direct API or no lead. */
  function leadWords(): string | null {
    const config = store.getChatConfig();
    if (config === null) return null;
    if (config.provider === "claude-subscription") return "your Claude Code sign-in";
    if (config.provider === "codex-subscription") return "your Codex sign-in";
    if (config.provider === "gemini-subscription") return "your Gemini sign-in";
    if (config.provider === "grok-subscription") return "your Grok sign-in";
    return null;
  }
  /** The one command that gets an agent signed in here, for this operating system: sign in when its CLI is installed, else install Claude Code and sign in. */
  function agentSignInCommand(): string {
    return signInCommandFor(localSignIn?.states ?? null, options.platform ?? process.platform, localAgents?.agents ?? null, localReadiness);
  }
  /** First tasks per project: the last ones found (safe generic ones until then), re-read in the background at most
   * every ten minutes. A render never waits on `gh` or `git grep`. */
  const firstTasks = new Map<string, { until: number; found: FirstTaskSuggestion[] | null; reading: boolean }>();
  /** The phone setup itself (Settings → Chat apps): a chat app, or this console over Tailscale. */
  function phoneSetup(who: Who): BrowserPhoneCard | undefined {
    if (who.role !== "approver" || store.isDemo()) return undefined;
    const port = servedPort() ?? 4180;
    const address = server.address();
    const bound = typeof address === "object" && address !== null ? address.address : "127.0.0.1";
    const name = tailnet[0] ?? null;
    const reachable = bound !== "127.0.0.1" && bound !== "::1";
    return {
      chatApps: [{ label: "Telegram", href: "/settings/telegram" }, { label: "Slack", href: "/settings/slack" }, { label: "Discord", href: "/settings/discord" }, { label: "Teams", href: "/settings/teams" }],
      tailnet: name === null ? null : { address: `http://${name}:${port}/`, restart: reachable ? null : consoleCommand({ host: "0.0.0.0" }) },
      dismissHref: "/onboarding/phone/dismiss",
    };
  }


  // ---- fleet chat (v13) ----------------------------------------------------

  const chatFetcher = options.chatFetcher ?? fetch;
  const chatEnv = options.chatEnv ?? process.env;
  // One OpenRouter key (openrouter-key.ts): the lead's old key file is folded into the shared one as the console starts,
  // never overwriting a different key (Settings asks a person to pick then), and preserving the weekly debit for standalone chat.
  if (!store.isDemo()) {
    try { adoptLeadOpenRouterKey(store, { ...(options.configDir === undefined ? {} : { configDir: options.configDir }), home: providerHome, env: chatEnv }); }
    catch (error) { console.warn(`Toolroll couldn't fold the lead's OpenRouter key into the shared one: ${error instanceof Error ? error.message : String(error)}`); }
  }
  /** The lead's last non-answer per BROWSER session (keyed by its csrf —
   * never by name, so two browsers on one account do not read each other's
   * notes), bound to the mate turn it came from so a note from a session
   * that has since ended never shows; bounded; read once. */
  const leadSaid = new Map<string, { turn: number | null; message: string }>();
  /** The unified conversation's rows for one reader (package 2): the SAME
   * rows the page renders and the status poll's fragments re-render, so a
   * live update can never show a card the page would not. A task lens
   * keeps only that task's coordinator cards; the lead's own thread is one
   * thread regardless of lens. */
  /** An earlier conversation shows whole up to this many messages (it never grows). */
  const PAST_PAGE_MESSAGES = 200;
  function leadConversationRows(who: Who, principal: VerifiedApprover, focusTask: TaskChatFocus | null, now: Date, chatProject: string | null = null, past: LeadThread | null = null, timeline = false): {
    messages: LeadMessage[]; proposals: LeadProposal[]; decisions: Map<number, Decision>; coordinatorProposals: CoordinatorProposal[]; pending: LeadTurn | null; recent: LeadTurn[]; ask: LeadAsk | null; staleAsk: number | null; asks: Map<number, LeadAsk>; queue: Map<number, LeadQueueRow>;
    previous: ReplacedThread | null; failure: string | null; thread: number | null; threadKey: string | null; readMark: { key: string; at: string } | null;
    older: string | null; extras: import("./browser-workspace.js").BrowserThreadExtra[];
  } {
    // An earlier conversation (New conversation), read only: its own words and cards, nothing running, nothing to answer.
    if (past !== null) {
      const messages = store.listLeadMessages(past.id, PAST_PAGE_MESSAGES), proposals = store.listLeadProposals(past.id);
      const asks = new Map(messages.flatMap(one => { const asked = one.role === "assistant" && one.turn !== null ? store.leadAsk(one.turn) : null; return asked === null ? [] : [[asked.turn, asked] as const]; }));
      projectReplyPages(store, who.name, principal.repos.filter(repo => visible(repo)), messages);
      crewLines(store, proposals, principal.repos.filter(repo => visible(repo)));
      taskHeadlines(proposals, replyTaskStatus(store, principal.repos, now, evidenceRoot));
      return { messages, proposals, decisions: decisionsFor(store, proposals), coordinatorProposals: [], pending: null, recent: [], ask: null, staleAsk: null, asks,
        queue: new Map(), previous: null, failure: null, thread: null, threadKey: null, readMark: null, older: null, extras: [] };
    }
    const allCoordinatorRows = store.listCoordinatorProposals({ repos: [...principal.repos], states: ["pending", "confirmed", "refused"], limit: 30 });
    const coordinatorProposals = focusTask !== null ? allCoordinatorRows.filter(one => focusTask.family.versions.some(version => version.id === one.payload["task"]))
      : chatProject !== null ? allCoordinatorRows.filter(one => one.repo === chatProject) : allCoordinatorRows;
    // A visit never starts or replaces a conversation.
    const found = store.liveLeadThreadFor(who.name, chatScopeOf(focusTask, chatProject));
    const thread = found !== null && principal.acceptsHistory(found.ceilingDigest) ? found : null;
    const proposals = thread === null ? [] : store.listLeadProposals(thread.id).filter(p => visibleProposal(store, who.name, p));
    // One reply runs at a time per person; this thread shows it only when
    // the reply is its own.
    const live = store.liveLeadTurnFor(who.name);
    const messages = thread === null ? [] : store.listVisibleLeadMessages(thread.id, CHAT_PAGE_MESSAGES);
    // The lead's question with buttons, while its reply is the last word in the thread.
    projectReplyPages(store, who.name, principal.repos.filter(repo => visible(repo)), messages, live?.id);
    const { turns, pending } = replyTurns(messages);
    crewLines(store, proposals, principal.repos.filter(repo => visible(repo)));
    taskHeadlines(proposals.filter(p => (p.state === "pending" ? pending : turns).has(p.turn)), replyTaskStatus(store, principal.repos, now, evidenceRoot));
    const last = messages.at(-1);
    const asking = last?.role === "assistant" && last.turn !== null && store.getLeadTurn(last.turn)?.approver === who.name ? store.leadAskOpen(last.turn, now) : null;
    // A question about this task loses its buttons once the version shown moved after it was asked (its plan
    // rewritten or approved, a new attempt started): its options answered a state that is gone. Its words stay, marked so.
    const staleAsk = asking !== null && focusTask !== null && taskMovedSince(store, focusTask.executionId, asking.createdAt) ? asking.turn : null;
    const ask = staleAsk === null ? asking : null;
    // Answered questions stay readable above the answer; only their buttons go.
    const asks = new Map(messages.flatMap(one => { const asked = one.role === "assistant" && one.turn !== null ? store.leadAsk(one.turn) : null; return asked === null ? [] : [[asked.turn, asked] as const]; }));
    // The person's queued messages in this thread: each shows waiting (with Remove) or why it was not sent.
    const queue = new Map(thread === null ? [] : personalQueue.queue.forThread(thread.id).map(row => [row.message, row] as const));
    // Legacy replaced history is display-only and never a fallback for a restricted reader.
    const replaced = thread !== null && principal.allProjects ? store.replacedLeadThread(thread) : null;
    const previousProposals = replaced === null ? [] : store.listLeadProposals(replaced.id);
    // How this thread's last reply ended, read from its saved turn (never process memory, which a restart loses): a
    // failed turn that saved no message of its own says why in the thread, until the next reply starts.
    const lastTurn = thread === null ? null : latestLeadTurnOfThread(store, thread.id);
    const failure = lastTurn !== null && lastTurn.state === "failed" && lastTurn.failureReason !== "taken-back" && !messages.some(one => one.role === "assistant" && one.turn === lastTurn.id)
      ? leadFailureText(lastTurn.failureReason, lastTurn.failureDetail ?? null) : null;
    // Only unscoped conversations admit their storage key as a timeline address.
    const threadKey = thread === null ? null : thread.scope.kind === "lead" ? `lead:${thread.id}` : `${thread.scope.kind}:${thread.scope.key}`;
    const window = !timeline || threadKey === null
      ? { older: null, extras: [] }
      : threadWindowExtras(
          store,
          { name: who.name, generation: who.via === "cookie" ? who.session.generation : who.generation },
          threadKey,
          { enrolled: managedRepos(), limitedTo: who.via === "bearer" ? who.principal?.projects ?? null : null },
          CHAT_PAGE_MESSAGES,
          displayLeadMessages(messages),
        );
    return {
      failure,
      thread: thread?.id ?? null,
      threadKey,
      readMark: thread === null ? null : readMarkOf(store, `lead:${thread.id}`, who.name),
      older: window.older,
      extras: window.extras,
      previous: replaced === null ? null : { messages: store.listLeadMessages(replaced.id, CHAT_PAGE_MESSAGES), proposals: previousProposals, decisions: decisionsFor(store, previousProposals) },
      messages,
      ask,
      staleAsk,
      asks,
      queue,
      proposals,
      decisions: decisionsFor(store, [...proposals, ...coordinatorProposals]),
      coordinatorProposals,
      pending: live !== null && thread !== null && live.thread === thread.id ? live : null,
      recent: store.recentLeadTurns(who.name, 5),
    };
  }
  /** The thread a chat surface speaks in (v77): the task's own thread, the
   * project's, or the lead conversation across every project. */
  function chatScopeOf(focusTask: TaskChatFocus | null, chatProject: string | null): LeadThreadScope {
    return focusTask !== null ? { kind: "task", key: focusTask.id } : chatProject !== null ? { kind: "project", key: chatProject } : LEAD_THREAD;
  }
  const liveTurns = new Map<number, LiveTurn>();

  /** The Ask panel (v77): the conversation a task, result or project page
   * docks beside itself — that page's own thread, the same session and
   * cards as /chat. Null when this person has no lead chat here. A page
   * view starts nothing (quiet page visits): with no membership
   * conversation yet, the panel binds its sends to NOT_STARTED_SESSION and
   * the first message starts one (chatSend). */
  function dockedConversation(who: Who, focusTask: TaskChatFocus | null, chatProject: string | null, now: Date, back: string, resultRunId: number | null = null): import("./browser-workspace.js").BrowserConversation | null {
    if (who.via !== "cookie" || who.role !== "approver" || (focusTask === null && chatProject === null)) return null;
    const enabled = chatEnablement(chatProject);
    const principal = enabled.ok ? leadPrincipal(who) : null;
    if (!enabled.ok || principal === null) return null;
    const found = store.activeLeadSession(who.name, enabled.credentialKey);
    const notStarted = (found === null || !principal.acceptsCeiling(found.ceilingDigest)) && enabled.billing === "subscription";
    const session = notStarted ? null : found;
    if (!notStarted && (session === null || !principal.acceptsCeiling(session.ceilingDigest) || session.approverGeneration !== principal.generation)) return null;
    const rows = leadConversationRows(who, principal, focusTask, now, chatProject);
    return {
      sessionId: session?.id ?? NOT_STARTED_SESSION, user: session?.approver ?? who.name, version: leadChatVersion({ ...rows, focusTask }),
      ...(rows.thread === null ? {} : { threadId: rows.thread }),
      messages: leadBrowserMessages(rows, back, { task: focusTask?.id ?? null, project: chatProject }),
      pendingTurnId: rows.pending?.id ?? null, requestId: randomBytes(16).toString("hex"), maxChars: LEAD_MESSAGE_MAX_CHARS,
      taskId: focusTask?.id ?? null, resultRunId, project: focusTask === null ? chatProject : null, failure: rows.pending === null ? rows.failure : null,
    };
  }
  /** The session-layer principal (ruling 3): cookie, csrf, and role were
   * proved at the edge; the row and the generation are re-proved here. */
  /** Start the person's lead conversation: the session every later turn
   * debits (a membership spends nothing; direct API gets a per-conversation
   * ceiling) and its thread. Starting ends any older session. */
  function startLeadConversation(who: Who, principal: VerifiedApprover, enabled: Extract<ChatEnablement, { ok: true }>, ceilingUsd: number, follow: LeadFollowStart, now: Date, scope: LeadThreadScope = LEAD_THREAD, request?: string): number | null {
    return store.transact(() => {
      if (store.personalLeadBusy(who.name)) return null;
      // A busy refusal must leave no start receipt, so the same draft can be retried.
      const start = () => {
        const ceilingMicrousd = enabled.billing === "subscription" ? 0 : Math.round(ceilingUsd * 1_000_000);
        const termsDigest = createHash("sha256").update(`${ceilingMicrousd}\n${principal.ceilingDigest}`).digest("hex");
        const sessionId = store.mintLeadSession(
          { approver: who.name, approverGeneration: principal.generation, credentialKey: enabled.credentialKey, ceilingMicrousd, ceilingDigest: principal.ceilingDigest, termsDigest },
          now,
        );
        // The thread the first message goes to (quiet page visits: a task's first message opens only the task's thread).
        const thread = store.openLeadThread(who.name, principal, now, scope).thread;
        carryLeadFollow(store, principal, store.getLeadSession(sessionId)!, thread, follow, now);
        if (who.via === "cookie") leadSaid.delete(who.session.csrf);
        return sessionId;
      };
      if (request === undefined) return start();
      return store.replay({ idempotencyKey: `mate-start:${who.name}:${request}`, actor: who.name, at: now }, "mate-start",
        () => ({ session: start() })).session;
    });
  }
  function leadPrincipal(who: Who, access: "read" | "act" = "act"): VerifiedApprover | null {
    // Read tokens have viewer role even when their account is an approver.
    if (who.role !== "approver" && !(access === "read" && who.via === "bearer" && who.principal?.scope === "read")) return null;
    if (who.via === "bearer" && !who.principal) return null;
    const limit = who.via === "cookie" ? null : who.principal!.projects;
    const repos = managedRepos().filter(repo => limit === null || limit.includes(repo));
    const generation = who.via === "cookie" ? who.session.generation : who.generation;
    const verified = verifyApproverStanding(store, who.name, generation, repos, limit === null ? "personal" : "restricted");
    return verified.ok ? verified.who : null;
  }
  const CHAT_CANDIDATES_PER_APPROVER = 9;
  const CHAT_CANDIDATE_TTL_MS = 30 * 60_000;

  /** The frozen explicit repo list, digested canonically (sorted) — every
   * candidate binds to it and filing re-proves it (v2 new finding 5). */

  /** The scripted lead answers only inside a demo database. */
  function demoLeadHere(): DemoLead | null {
    return options.demoLead !== undefined && store.isDemo() ? options.demoLead : null;
  }

  /** Every condition re-proved per request — the render and the POST each
   * ask again; nothing is cached into authority. */
  function chatEnablement(project: string | null = null, personal?: () => boolean): ChatEnablement {
    if (pageReaderOf(store).isDemo()) return { ok: false, code: "demo", why: "Chat is unavailable in this demo." };
    if (unscopedMode) return { ok: false, code: "unscoped", why: "Chat needs a project." };
    if (options.currentRepos === undefined && unresolvedRepos().length > 0) {
      return { ok: false, code: "unresolved", why: "A project folder is unavailable. Check its location on your Mac." };
    }
    // An intentionally empty installation may start personal research. A
    // previously enrolled but missing project is still an availability error.
    if (!managedRepos().length && (project !== null || !personal?.() || store.listProjects().length > 0))
      return { ok: false, code: "empty", why: "No projects are available." };
    const config = leadConfigFor(store, project);
    if (config === null) return { ok: false, code: "unconfigured", why: "Choose a Lead model to start chatting." };
    if (isSubscriptionChatProvider(config.provider)) {
      return {
        ok: true,
        billing: "subscription",
        config: config as ChatConfig & { provider: SubscriptionChatProviderId },
        key: null,
        keySource: null,
        price: null,
        credentialKey: subscriptionCredentialKey(config.provider),
      };
    }
    const price = priceForConfig(config, livePin(store, config.provider, config.model));
    if (price === null) return { ok: false, code: "unpriced", why: `Save the Lead settings again to update the price for ${config.model}.` };
    const key = chatKeyFor(config.provider);
    if (key === null) return { ok: false, code: "no-key", why: `There’s no ${config.provider} key.` };
    return { ok: true, billing: "metered", config: config as ChatConfig & { provider: DirectChatProviderId }, key: key.key, keySource: key.source, price, credentialKey: credentialKeyOf(config.provider, key.key) };
  }

  /**
   * Where a chat key comes from, in priority order: the serve process
   * environment, then the 0600 key file under the config directory (the
   * Telegram bot-token precedent — settable from the console, never the
   * database, never echoed whole). The file exists so onboarding lives
   * in the UI; the environment exists so operators who prefer it keep it.
   */
  function chatKeyFor(provider: DirectChatProviderId): { key: string; source: "environment" | "stored" } | null {
    // OpenRouter is the one shared key (openrouter-key.ts): the stored key, then the environment — as builders read it.
    if (provider === "openrouter-api") return readOpenRouterKey({ home: providerHome, env: chatEnv });
    const fromEnv = chatEnv[CHAT_KEY_ENV[provider]];
    if (fromEnv !== undefined && fromEnv !== "") return { key: fromEnv, source: "environment" };
    if (options.configDir === undefined) return null;
    try {
      const read = readFileSync(join(options.configDir, `chat-key-${provider}`), "utf8").trim();
      return read === "" ? null : { key: read, source: "stored" };
    } catch {
      return null;
    }
  }

  /** OpenRouter's live catalog, cached briefly: every selectable model
   * arrives WITH the price the config will pin (operator request — the
   * whole catalog, not a hand-pinned shortlist). null = no key or the
   * catalog is unreachable; callers fall back to the compiled table. */
  let catalogCache: { at: number; models: import("./converse.js").CatalogModel[]; credential?: string } | null = null;

  /** The catalog as last fetched, for a page to show (docs/plans/get-side-effects.md): a page never fetches it. The
   * background checks keep it current while an OpenRouter key is saved; saving a choice fetches it (chatCatalog). */
  function chatCatalogKnown(): import("./converse.js").CatalogModel[] | null {
    const key = chatKeyFor("openrouter-api");
    // A list fetched with another key (one written since, by the CLI too) is never shown for this one.
    return key === null || catalogCache?.credential !== openRouterCredentialKey(key.key) ? null : catalogCache.models;
  }
  async function chatCatalog(): Promise<import("./converse.js").CatalogModel[] | null> {
    const key = chatKeyFor("openrouter-api")?.key;
    if (key === undefined) return null;
    if (catalogCache !== null && catalogCache.credential === openRouterCredentialKey(key) && Date.now() - catalogCache.at < 600_000) return catalogCache.models;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const got = await fetchOpenRouterCatalog(key, chatFetcher, controller.signal);
      if (!got.ok) return null;
      catalogCache = { at: Date.now(), models: got.models, credential: openRouterCredentialKey(key) };
      return got.models;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function openProjectFor(saved: string | null, effective: string | null | undefined, visible: readonly { path: string }[]): string | null {
    return [saved, effective ?? null].find((path): path is string => path !== null && visible.some(one => one.path === path)) ?? null;
  }

  function settingsCrumbs(pathname: string, title: string, group?: string): Crumb[] | undefined {
    const isFrame = pathname === "/settings" || pathname.startsWith("/settings/") || pathname === "/setup" || pathname.startsWith("/setup/")
      || pathname === "/people" || pathname === "/mode" || pathname === "/control" || pathname === "/spend";
    if (!isFrame || pathname === "/settings") return undefined;
    const name = title === "" ? "Settings" : title.charAt(0).toUpperCase() + title.slice(1);
    const groupSlug = group
      ?? (pathname === "/settings/retention" || pathname === "/settings/storage" || pathname === "/settings/backups" || pathname === "/settings/data" || pathname === "/settings/monitoring" || pathname === "/settings/updates" || pathname === "/settings/integrations" || pathname === "/settings/support" ? "system"
      : pathname === "/settings/models" || pathname === "/settings/tools" || pathname === "/settings/agents" || pathname.startsWith("/settings/lead") ? "agents"
      : pathname.startsWith("/settings/computers") || pathname.startsWith("/settings/runners") ? "computers"
      : pathname === "/settings/alerts" || pathname.startsWith("/settings/slack") || pathname === "/settings/discord" || pathname === "/settings/teams" || pathname === "/settings/telegram" || pathname.startsWith("/settings/chat-approval") ? "alerts"
      : pathname === "/settings/approval" || pathname === "/settings/policy" || pathname === "/mode" || pathname === "/settings/release-approval" || pathname === "/settings/auto-finish" ? "approval"
      : pathname === "/settings/projects" || pathname === "/settings/project" || pathname === "/settings/pull-requests" || pathname === "/settings/checks" || pathname === "/settings/skills" || pathname === "/settings/flows" ? "projects"
      : pathname === "/settings/access" || pathname === "/settings/sessions" || pathname === "/settings/passkeys" || pathname === "/settings/sign-in" || pathname === "/settings/passwordless" || pathname === "/people" ? "access"
      : pathname === "/spend" ? "spend"
      : pathname === "/settings/general" ? "general"
      : undefined);
    const own = SETTINGS_GROUPS.find(([, slug]) => slug === groupSlug);
    if (own !== undefined && pathname !== own[2]) {
      return [{ label: "Settings", href: "/settings" }, { label: own[0], href: own[2] }, { label: name, href: null }];
    }
    return [{ label: "Settings", href: "/settings" }, { label: name, href: null }];
  }

  /**
   * Every chromed HTML response leaves through here. One place owns the sensitivity call,
   * the nonce, script composition, and the CSP — at most one nonce-bearing script per response,
   * connect-src only when that script fetches.
   */
  function sendScreen(response: ServerResponse, status: number, s: Screen): void {
    requestContext.getStore()?.timeline?.mark("handler done; rendering");
    const requestFacts = requestContext.getStore();
    const ssoFacts = requestFacts?.sso;
    let browserStepUp: BrowserStepUp | undefined;
    if (ssoFacts !== undefined) {
      const back = requestFacts?.returnTo ?? "/";
      browserStepUp = { label: ssoFacts.label, fresh: ssoFacts.fresh, confirmHref: `/login/sso?reauth=1&return=${encodeURIComponent(back)}` };
      if (s.workspace?.view?.kind === "flow") s = { ...s, workspace: { ...s.workspace, view: { ...s.workspace.view, stepUp: browserStepUp } } };
    }
    const localStepUp = requestFacts?.localStepUp;
    const fastActs = requestFacts?.fastActs && requestFacts.fastActs.length > 0 ? requestFacts.fastActs : undefined;
    const viewer = requestFacts?.viewer ?? { zone: "UTC", locale: "en-US", width: 1280 };
    const bodyNow = s.body ?? html``;
    const rawView = s.sensitive === undefined && !s.forceSensitive && s.workspace?.view != null && htmlString(bodyNow) === ""
      ? drawView(s.workspace.view, requestFacts?.csrf ?? "", viewer, clock().getTime(), { passwordless: requestFacts?.passwordless === true, ...(fastActs === undefined ? {} : { fastActs }), ...(browserStepUp === undefined ? {} : { stepUp: browserStepUp }), ...(localStepUp === undefined ? {} : { localStepUp }) })
      : null;
    const authored = authoredSensitive(s)
      || (rawView !== null && (ONE_TIME_SECRET.test(htmlString(rawView)) || SENSITIVE_INPUT.test(htmlString(rawView))));
    const sensitive = authored || s.forceSensitive === true;
    if (sensitive && s.refreshSeconds !== undefined) { const { refreshSeconds: _refresh, ...rest } = s; s = rest; }
    const compression: Compression | undefined = sensitive || requestFacts === undefined ? undefined : { accept: requestFacts.acceptEncoding, csrf: requestFacts.csrf };
    const keyFill = requestFacts?.keyFill === true ? KEY_FILL_SCRIPT : "";
    if (s.chrome !== undefined && s.chrome.crumbs === undefined) {
      const viewGroup = s.workspace?.view && typeof s.workspace.view === "object" && "group" in s.workspace.view && typeof (s.workspace.view as { group?: unknown }).group === "string"
        ? (s.workspace.view as { group: string }).group : undefined;
      const crumbs = settingsCrumbs(new URL(requestFacts?.returnTo ?? '/', 'http://standing-orders.local').pathname, s.title, viewGroup);
      if (crumbs !== undefined) s = { ...s, chrome: { ...s.chrome, crumbs } };
    }
    if (requestFacts?.browser && s.chrome && !s.forceSensitive && (requestFacts.workspaceRead || browserAssetsAvailable())) {
      const path = new URL(requestFacts.returnTo, 'http://standing-orders.local');
      path.searchParams.delete('format');
      path.searchParams.delete('request');
      const currentPath = path.pathname + path.searchParams.toString().replace(/^(?=.)/, '?');
      const extras = s.workspace ?? {};
      const notices = [...(extras.notices ?? [])];
      if (s.chrome.modeBanner) notices.push(s.chrome.modeBanner.words);
      if (s.chrome.updateWaiting) notices.push(s.chrome.updateWaiting.words);
      if (options.draining?.() === true) notices.push('Toolroll is restarting (draining). Saved work is kept; new builds start once it is back.');
      let crew: Pick<BrowserWorkspace, 'crew' | 'crewTruncated'> = { crew: [], crewTruncated: false };
      try {
        const project = s.chrome.active === 'chat' ? null : s.chrome.project;
        crew = extras.team?.tasks ? browserCrewFromIndex(extras.team.tasks, extras.team.selected?.id) : requestFacts.workCrew !== undefined ? requestFacts.workCrew
          : (() => {
            const access = { principal: 'operator' as const, repos: managedRepos(), includeUnplaced: false, viewer: requestFacts.actor ?? null };
            // A page read ahead may be one revision behind: use it for this request only, never saved for the next (as
            // sharedIndexPage does). browserCrewOf makes the same project check and asks for the same page.
            const admitted = project === null || access.repos === null || access.repos.includes(project);
            const ahead = admitted ? prefetchedPage<WorkIndexPage>(store, access, { limit: BROWSER_CREW_LIMIT, project, ...(evidenceRoot === undefined ? {} : { root: evidenceRoot }) }) : undefined;
            if (ahead !== undefined) return browserCrewFromIndex(ahead);
            return chromeRead(`crew\u0000${accessKey(access)}\u0000${project ?? ''}`, () => browserCrewOf(store, clock(), access, { evidenceRoot, project }));
          })();
      } catch { notices.push('Crew updates are unavailable. Open Tasks to inspect saved work.'); }
      try {
        const now = clock(), live = new Map<string, RunActivity>();
        if (requestFacts.workCrew === undefined && crew.crew.length > 0) for (const run of store.liveRuns(now)) {
          if (!visible(run.repo)) continue;
          const family = familyOf(run.taskId);
          if (family === null || !family.versions.some(v => v.refId === run.taskRef)) continue;
          const root = family.root.id;
          if (!live.has(root)) live.set(root, runActivityOf(store, run, now));
        }
        if (live.size > 0) crew = { ...crew, crew: crew.crew.map(item => { const activity = live.get(item.id); return activity === undefined ? item : { ...item, activity }; }) };
      } catch { /* the rows keep their status; the line returns on the next read */ }
      const needsYou = s.chrome.inboxCount;
      const tasksProject = s.chrome.inboxProject === undefined ? s.chrome.project : s.chrome.inboxProject;
      let chats: BrowserChatLink[] = [];
      try {
        const actor = requestFacts.actor ?? '';
        if (actor !== '') {
          chats = store.listLeadThreads(actor, 16).flatMap((thread): Omit<BrowserChatLink, 'active'>[] => {
            if (thread.scope.kind === 'project') {
              const repo = thread.scope.key;
              return visible(repo) && managedRepos().includes(repo) ? [{ kind: 'project', title: projectName(repo), href: projectChatHref(repo), at: thread.lastMessageAt }] : [];
            }
            if (thread.scope.kind === 'task') {
              const reader = pageReaderOf(store);
              const ref = reader.lookupRef(thread.scope.key), task = reader.getTask(thread.scope.key);
              return ref !== null && task !== null && visible(ref.repo) ? [{ kind: 'task', title: task.title, href: taskChatHref(thread.scope.key), at: thread.lastMessageAt }] : [];
            }
            return [];
          }).slice(0, 6).map(one => ({ ...one, active: one.href === currentPath }));
        }
      } catch { chats = []; }
      const conversation = extras.conversation ?? null;
      const request = requestFacts.workspaceRequest;
      const needsResultScript = conversation !== null && !extras.view && extras.result != null;
      const pageScript = needsResultScript ? RESULT_REVIEW_SCRIPT : (s.functional?.script ?? '');
      const routeInPlace = inPlaceRoute(requestFacts.routeId, path);
      const hasAppWork = s.functional?.app !== undefined && s.functional.app.length > 0;
      const covered = needsResultScript ? undefined : s.functional?.app;
      const work = covered !== undefined && covered.length > 0 && !sensitive && routeInPlace
        && (!requestFacts.workspaceRead || requestFacts.appWork === true) ? covered : null;
      const functional = work === null ? pageScript : '';
      const inPlace = routeInPlace && !sensitive && functional === '' && !(requestFacts.workspaceRead && hasAppWork && requestFacts.appWork !== true);
      const workspace: BrowserWorkspace = {
        version: 1, path: currentPath, title: s.title, user: requestFacts.actor ?? '', csrf: requestFacts.csrf, sensitive, inPlace,
        ...(work === null ? {} : { work }),
        ...(functional !== '' && !requestFacts.workspaceRead ? { scripted: true } : {}),
        openProject: openProjectFor(requestFacts.openProject ?? null, s.chrome.project, s.chrome.projects ?? []),
        ...(s.chrome.crumbs === undefined ? {} : { crumbs: s.chrome.crumbs }),
        ...(requestFacts.passwordless === true ? { passwordless: true } : {}),
        ...(fastActs === undefined ? {} : { fastActs }),
        ...(browserStepUp === undefined ? {} : { stepUp: browserStepUp }),
        ...(localStepUp === undefined ? {} : { localStepUp }),
        ...(requestFacts.actor ? { leadName: leadNameOf(store, requestFacts.actor) } : {}),
        refreshUrl: path.pathname + path.search,
        receipt: conversation !== null && request && REQUEST_TOKEN.test(request)
          ? { request, received: store.leadRequestReceived(conversation.sessionId, request) } : null,
        projects: browserProjectsOf(s.chrome.projects ?? []), ...crew,
        ...(() => { if (sensitive) return {}; try { return { projectStates: projectSummary() }; } catch { return {}; } })(),
        ...(() => {
          const facts = freshFacts.getStore();
          if (sensitive || facts == null || !facts.local || !facts.live()) return {};
          const at = facts.passwordAt();
          if (at === null || at <= facts.floor()) return {};
          const left = FRESH_WINDOW_MS - (Date.now() - at);
          return left <= 0 ? {} : { fresh: { minutes: Math.max(1, Math.ceil(left / 60_000)), forget: '/session/forget-password' } };
        })(),
        ...(() => {
          const actor = requestFacts.actor;
          if (sensitive || !actor || requestFacts.csrf === '' || requestFacts.advanced === false || !store.isInstanceOperator(actor)) return {};
          try { const usage = usageChipOf(store.providerLimits(), clock()); return usage === null ? {} : { usage }; } catch { return {}; }
        })(),
        ...(requestFacts.actor && (conversation || extras.team) && !s.chrome.demo && store.isInstanceOperator(requestFacts.actor) ? { canConfigureLead: true } : {}),
        conversation, ...(extras.team ? { team: extras.team } : {}), focus: extras.focus ?? null, result: extras.result ?? null,
        catchUp: extras.catchUp ?? null, controls: extras.controls ?? null, notices, view: extras.view ?? null,
        ...(s.chrome.demo ? { demo: { text: DEMO_BANNER, short: DEMO_BANNER_SHORT } } : {}),
        ...(!s.chrome.demo && requestFacts.sharedThreadsHref ? { sharedThreadsHref: requestFacts.sharedThreadsHref } : {}),
        navigation: browserNavigationOf(currentPath, needsYou, s.chrome.inboxLabel),
        ...(requestFacts.advanced === false ? { advanced: false as const } : {}),
        needsYou: { count: needsYou, saturated: s.chrome.inboxSaturated === true, scope: tasksProject ?? null,
          label: s.chrome.inboxLabel ?? `${needsYou} ${needsYou === 1 ? 'needs' : 'need'} you`,
          href: tasksProject === null ? '/?view=needs-you' : `/?project=${encodeURIComponent(tasksProject)}&view=needs-you` },
        chats,
        ...(() => {
          const kind = extras.view?.kind;
          if (sensitive || !requestFacts.actor || (kind !== 'work' && kind !== 'task')) return {};
          try { const seed = presenceSeedOf(store, requestFacts.actor, extras.view?.kind === 'task' ? extras.view.id : null); return seed === null ? {} : { presence: seed }; } catch { return {}; }
        })(),
        ...(() => { if (sensitive) return {}; try { return { needsYouByProject: projectCounts(clock()).map(one => ({ path: one.repo, count: one.totals['needs-you'] })) }; } catch { return {}; } })(),
        ...(s.refreshSeconds === undefined ? {} : { refreshSeconds: Math.max(5, Math.floor(s.refreshSeconds)) }),
        ...(s.chrome.signIn === undefined ? {} : { signIn: s.chrome.signIn }),
        ...(s.chrome.update === undefined ? {} : { update: s.chrome.update }),
        ...(s.chrome.nodeSqlite === undefined ? {} : { nodeSqlite: s.chrome.nodeSqlite }),
        ...(extras.firstRun === undefined ? {} : { firstRun: extras.firstRun }),
        ...(extras.phone === undefined ? {} : { phone: extras.phone }),
        ...(requestFacts.reconnect == null ? {} : { reconnect: requestFacts.reconnect }),
      };
      const liveRevision = requestFacts.liveRevision;
      if (requestFacts.workspaceRead) {
        const validator = requestFacts.workspaceValidator;
        if (status === 200 && validator !== undefined) {
          workspaceValidators.set(validator.key, validator);
          response.setHeader('ETag', validator.etag);
        }
        // Hash content WITHOUT `liveRevision` so an unrelated write still returns 304 for unchanged pages,
        // while `X-Toolroll-Revision` and the 200 JSON payload bind the snapshot's revision for `/live` continuity.
        const body = JSON.stringify(workspace);
        if (liveRevision !== undefined) response.setHeader('X-Toolroll-Revision', liveRevision);
        if (status === 200 && validator === undefined && path.pathname !== '/chat') {
          const etag = weakValidator('w' + createHash('sha256').update(body).digest('base64url'));
          response.setHeader('ETag', etag);
          const early = requestFacts.earlyValidator;
          if (early !== undefined) workspaceValidators.set(early.key, { etag, revision: early.revision, expiresAt: early.expiresAt });
          if (validatorMatches(requestFacts.workspaceIfNoneMatch, etag)) { response.setHeader('Vary', 'Accept-Encoding'); return respond(response, 304, 'application/json; charset=utf-8', ''); }
        }
        const wireBody = liveRevision === undefined ? body : `${body.slice(0, -1)},"liveRevision":${JSON.stringify(liveRevision)}}`;
        return respond(response, status, 'application/json; charset=utf-8', wireBody, compression);
      }
      const nonce = randomBytes(16).toString('base64');
      const fallbackBody = htmlString(bodyNow) !== '' || extras.view == null ? bodyNow
        : (browserStepUp === undefined && localStepUp === undefined && rawView !== null ? rawView
          : drawView(extras.view, requestFacts.csrf, viewer, clock().getTime(), { passwordless: requestFacts.passwordless === true, ...(fastActs === undefined ? {} : { fastActs }), ...(browserStepUp === undefined ? {} : { stepUp: browserStepUp }), ...(localStepUp === undefined ? {} : { localStepUp }) }) ?? bodyNow);
      const document = bareDocument({ title: s.title, body: fallbackBody, workspace: true });
      const drawn = requestFacts.viewer === undefined ? null : drawWorkspace(workspace, requestFacts.viewer);
      // The stylesheets the first paint waits on, named with the answer's headers: the browser asks for them as the
      // headers arrive, a round trip's worth of the document sooner than its head would have it (phone speed).
      const preloadStyles = [WORKSPACE_STYLE.path, browserAssetPath('workspace.css'), ...browserStylePaths(lazyPartsOf(workspace))];
      response.setHeader('Link', preloadStyles.map(href => `<${href}>; rel=preload; as=style`).join(', '));
      const initialWorkspace = liveRevision === undefined ? workspace : { ...workspace, liveRevision };
      return page(response, status, browserWorkspaceDocument(document, initialWorkspace, nonce,
        functional + MOBILE_VIEWPORT_SCRIPT + keyFill, html``, drawn), nonce, true, compression);
    }
    if (s.forceSensitive === true) {
      const fill = keyFill !== "" && /<form\b[^>]*method="post"/i.test(htmlString(bodyNow)) ? keyFill : "";
      const script = (s.functional?.script ?? "") + fill;
      if (script === "") return page(response, status, focusDocument(s.title, bodyNow));
      const nonce = randomBytes(16).toString("base64");
      return page(response, status, focusDocument(s.title, bodyNow, { nonce, script }), nonce, s.functional?.fetches === true);
    }
    const functional = s.functional?.script ?? "";
    const rawBody = htmlString(bodyNow) === "" && s.workspace?.view != null
      ? (browserStepUp === undefined && localStepUp === undefined && rawView !== null ? rawView
        : drawView(s.workspace.view, requestFacts?.csrf ?? "", viewer, clock().getTime(), { passwordless: requestFacts?.passwordless === true, ...(fastActs === undefined ? {} : { fastActs }), ...(browserStepUp === undefined ? {} : { stepUp: browserStepUp }), ...(localStepUp === undefined ? {} : { localStepUp }) }) ?? bodyNow)
      : bodyNow;
    const script = functional + keyFill;
    const nonce = script === "" ? undefined : randomBytes(16).toString("base64");
    const document = bareDocument({
      title: s.title,
      body: rawBody,
      ...(s.refreshSeconds === undefined ? {} : { refreshSeconds: s.refreshSeconds }),
      ...(nonce === undefined ? {} : { live: { nonce, script, fallbackRefresh: s.functional?.fetches === true } }),
    });
    return page(response, status, document, nonce, s.functional?.fetches === true, compression);
  }
  /** The needs-you count every surface wears, read from this request's own
   * Work counts (one read per request, kept only while the workspace revision
   * it was read at stands), so a live page's badge and its Needs you tab
   * always agree. */
  function needsYouBadge(project: string | null): { count: number; saturated: boolean } {
    return needsYouCount(project);
  }
  const bustBadge = (): void => {};

  /** Enrolled projects first (most recently opened), then the repos this server was told to serve that nobody has
   * opened yet — the switcher lists every project it is allowed to show, each exactly once. */
  function sidebarProjects(): { path: string; name: string }[] {
    const seen = new Set<string>();
    const rows: { path: string; name: string }[] = [];
    const shown = visibleNow();
    for (const one of [
      ...resultReaderOf(store).listProjects().map(one => ({ path: one.path, name: one.name })),
      ...managedRepos().map(path => ({ path, name: projectName(path) })),
    ]) {
      if (seen.has(one.path) || !shown(one.path) || goneRepos().has(one.path)) continue;
      seen.add(one.path);
      rows.push(one);
    }
    return rows;
  }
  /** The sidebar's projects with their states (agent-state.ts), for the request's own reader: the page's first read
   * and the summary room's snapshots are this one function, so the two never disagree. Never marks anything seen.
   * Work with no project yet is its own entry when this reader may see it and something counts there. */
  function projectSummary(): BrowserProjectState[] {
    const projects = sidebarProjects();
    const actor = requestContext.getStore()?.actor ?? '';
    const access = workAccess();
    const rows = requestContext.getStore()?.workSummary ?? chromeRead(summaryKey(actor, access, projects), () => projectSummaryOf(store, clock(), access, actor, projects, evidenceRoot));
    // Each project's Needs-you count, as the Tasks list counts it (the rail's figure; the badge's when it is scoped to
    // one project), so a live snapshot keeps them current. Orientation only: without them the rows are as ever.
    let counts: ReturnType<typeof projectCounts>;
    // Read from the same snapshot as the rows when a worker read both (work-snapshots.ts), so the two always agree.
    const held = requestContext.getStore()?.chromeReads?.get(countsKey(access)) as ReturnType<typeof projectCounts> | undefined;
    try { counts = held ?? projectCounts(clock()); } catch { return rows; }
    const needsOf = (path: string | null) => counts.find(one => one.repo === path)?.totals['needs-you'] ?? 0;
    return boundProjectSummary(rows.map(one => one.others === true ? one : { ...one, needsYou: needsOf(one.path) }));
  }
  /** What one account may see now, as the summary room keys it: a narrowed ceiling or grant is a different key, so a
   * snapshot read for the wider scope never reaches it. Null: no such account. */
  const projectScopeFor = (account: string): string | null => {
    const reader = store.accountOf(account);
    if (!reader || reader.revokedAt !== null) return null;
    return requestContext.run({ csrf: '', returnTo: '/', actor: account }, () => {
      // Canonical: what may be seen, never the order it was last opened in.
      const access = workAccess();
      return JSON.stringify({ generation: reader.generation, placement: identities.generation(), projects: sidebarProjects().map(one => one.path).sort(), access: { ...access, repos: access.repos === null ? null : [...access.repos].sort() } });
    });
  };
  /** One account's summary snapshot, read as that account for this exact scope, then a newline and its Needs-you count
   * over every project (the badge's own figure, needsYouCount): the summary room's fingerprint, which live.ts
   * summaryFrame splits. Null when the account is gone or its scope moved. */
  const projectSummaryFor = (account: string, scope: string, signal: AbortSignal): Promise<string | null> =>
    // The summary room feeds the console's sidebar, so its count is a browser's (askCount).
    requestContext.run({ csrf: "", returnTo: "/", actor: account, browser: true }, async () => {
      if (projectScopeFor(account) !== scope) return null;
      if (reads === null) return withWorkReads(() => {
        const states = JSON.stringify(projectSummary());
        return `${states}\n${needsYouCount(null).count}`;
      });
      const access = workAccess(), projects = sidebarProjects();
      const answer = await reads.snapshot({ now: clock().toISOString(), pages: [],
        chrome: { actor: account, access, projects, evidenceRoot } }, signal, 'background');
      if (signal.aborted || projectScopeFor(account) !== scope) return null;
      if (!snapshotStands(handlerRuntime, answer) || !answer.summary || !answer.counts
        || JSON.stringify(projects) !== JSON.stringify(sidebarProjects())) throw Error("Summary changed during read.");
      const facts = requestContext.getStore()!;
      facts.workSummary = answer.summary;
      facts.workCounts = answer.counts;
      return `${JSON.stringify(projectSummary())}\n${needsYouCount(null).count}`;
    });

  /** The sidebar's facts for this request. */
  function chromeFor(
    project: string | null,
    active: Chrome["active"],
    _listPane?: unknown,
    scope?: Chrome["scope"],
  ): Chrome {
    const store = pageReaderOf(options.store);
    if (restricted() && !visible(project)) project = null;
    const actor = requestContext.getStore()?.actor;
    // One Tasks count per request: Needs you in the request's project view
    // (the open project, else every admitted project), never the page's own
    // project — a flow or task in another project shows the same number.
    const lens = requestContext.getStore()?.lens;
    const inboxProject = lens !== undefined && (!restricted() || visible(lens)) ? lens : project;
    const badge = needsYouBadge(inboxProject);
    const liveMode = project === null ? null : store.activeMode(project, clock());
    const liveModeTerms = liveMode === null ? null : modeTermsFromJson(liveMode.termsJson);
    let projectPeek: ProjectPeek | null | undefined = project === null ? null : undefined;
    if (project !== null) {
      try {
        projectPeek = projectFamilyPeek(project, clock());
      } catch {
        // Chrome is orientation, never a reason to fail the actual screen.
        projectPeek = undefined;
      }
    }
    const facts = requestContext.getStore();
    return {
      active,
      code: Boolean(facts?.csrf && actor && store.isInstanceOperator(actor)),
      project,
      projectScoped: restricted(),
      ...(projectPeek === undefined ? {} : { projectPeek }),
      // Enrolled projects first (most recently opened), then the repos this
      // server was told to serve that nobody has opened yet — the switcher
      // lists every project it is allowed to show, each exactly once.
      projects: sidebarProjects(),
      ...(facts === undefined ? {} : { csrf: facts.csrf, returnTo: facts.returnTo }),
      inboxCount: badge.count,
      inboxSaturated: badge.saturated,
      inboxProject,
      inboxLabel: needsYouLabelOf(badge.count, inboxProject === null ? null
        : store.listProjects().find(one => one.path === inboxProject)?.name ?? projectName(inboxProject), badge.saturated),
      settings: true,
      ...(store.isDemo() ? { demo: true } : {}),
      ...(() => { const signIn = signInNotices(store); return signIn.length === 0 ? {} : { signIn }; })(),
      ...(() => {
        // Operators only (only someone at this computer can update it), and gone once this version is dismissed.
        if (!facts?.csrf || !actor || !store.isInstanceOperator(actor)) return {};
        const update = updateFacts();
        if (update === null || !update.newer || update.release === null || facts.updateSeen === update.release.version) return {};
        return { update: { version: update.release.version, security: update.release.security, href: "/settings/system#updates", dismissHref: "/settings/updates/dismiss" } };
      })(),
      ...(() => {
        // Operators only: only someone at this computer can upgrade Node, and candidate paths stay off restricted views.
        if (nodeSqliteNotice === null || !facts?.csrf || !actor || !store.isInstanceOperator(actor)) return {};
        return { nodeSqlite: nodeSqliteNotice };
      })(),
      ...(() => {
        const databaseFile = store.databaseFile();
        // Settings → Updates says a `toolroll update` in full; every other page (and the app's update everywhere) names it once.
        if (!actor || databaseFile === null || !store.isInstanceOperator(actor)) return {};
        const waiting = waitingUpdate(databaseFile, run => store.stopQuiescenceProblem(run) !== null, clock());
        return waiting === null || (!waiting.app && facts?.returnTo?.startsWith("/settings/updates")) ? {} : { updateWaiting: { words: waiting.short } };
      })(),
      ...(liveMode === null || liveModeTerms === null
        ? {}
        : {
            modeBanner: {
              name: liveMode.name,
              words: `${liveMode.name} mode until ${liveMode.absoluteExpiry.slice(0, 16).replace("T", " ")} UTC${
                liveModeTerms.autoApproveFiling ? ` — every scope ${liveMode.signedBy} files builds without further ceremony` : ""
              }${liveModeTerms.permissionDefault === "escalated" ? " — FULL permissions by default" : ""}${liveModeTerms.publication === "automerge" ? " — merges fire themselves on green" : ""}`,
            },
          }),
      ...(!restricted() && !unscopedMode && (managedRepos().length > 0 || (actor !== undefined && store.isInstanceOperator(actor) && !store.listProjects().length)) ? { chat: true } : {}),
      // Live terminals: offered to an installation-wide operator (the routes prove it again).
      ...(actor !== undefined && !store.isDemo() && store.isInstanceOperator(actor) ? { code: true } : {}),
      ...(scope === undefined ? {} : { scope }),
    };
  }
  // All project counts are read together, at most once per workspace revision
  // for this reader's access. No task artifacts or processes are inspected to
  // paint a badge or a project switcher.
  function projectCounts(now: Date) {
    const facts = requestContext.getStore();
    if (facts?.workCounts !== undefined) return facts.workCounts;
    const access = workAccess();
    const counts = chromeRead(countsKey(access), () => workCountsByProject(store, now, access));
    if (facts !== undefined) facts.workCounts = counts;
    return counts;
  }
  function needsYouCount(project: string | null): { count: number; saturated: boolean } {
    const count = projectCounts(clock()).filter(one => project === null || one.repo === project)
      .reduce((sum, one) => sum + one.totals['needs-you'], 0);
    return { count: count + askCount(project), saturated: false };
  }
  /** What Work lists under Needs you besides tasks (workflow decisions, held releases, blocked projects, setup), for
   * a browser approver as work reads list them: read once per workspace revision, which every flow write moves. */
  function askCount(project: string | null): number {
    const facts = requestContext.getStore();
    const name = facts?.actor;
    if (name === undefined || facts?.browser !== true || pageReaderOf(store).accountOf(name)?.role !== 'approver') return 0;
    const access = workAccess();
    return chromeRead(`asks\u0000${name}\u0000${project ?? ''}\u0000${accessKey(access)}`, () => {
      const now = clock();
      const asks = otherAsks(pageReaderOf(store), now, { access, project, asks: askInputs(handlerRuntime, name, project, now) });
      return (asks.turbo?.length ?? 0) + asks.held.length + asks.flows.length + (asks.projects?.length ?? 0) + (asks.harnessProblems?.length ?? 0) + asks.setup.length;
    });
  }
  /** One work index page for an already-admitted reader, through the chrome cache: a whole view the chat landing reads
   * on every refresh. */
  function sharedIndexPage(access: WorkSummaryAccess, options: WorkIndexOptions): WorkIndexPage {
    // Receipt reconciliation, task and result reads always read work afresh (disk state included).
    if (requestContext.getStore()?.freshWork === true) return workIndexPage(store, clock(), access, options);
    // A page a read worker read ahead for this visit (work-snapshots.ts); asking also teaches the address this page.
    const ahead = prefetchedPage<WorkIndexPage>(store, access, options);
    if (ahead !== undefined) return ahead;
    return chromeRead(indexKey(access, options), () => workIndexPage(store, clock(), access, options));
  }
  /** A chrome read for this request: what it already read (its prefetch included) stands for the whole request, else
   * the revision cache's value, else `compute()` now. */
  function chromeRead<T>(key: string, compute: () => T): T {
    const facts = requestContext.getStore();
    const held = facts?.chromeReads?.get(key);
    if (held !== undefined) return held as T;
    const cached = chromeReads.read(key, compute);
    const value = pageReadsOf(store) ? structuredClone(cached) : cached;
    if (facts !== undefined) (facts.chromeReads ??= new Map()).set(key, value);
    return value;
  }
  /** A workspace revision's place in order (`v1:<n>`); unreadable ones sort first, so they are taken as the oldest. */
  const revisionOrder = (revision: string): number => Number(/^v1:(\d+)$/.exec(revision)?.[1] ?? -1);
  /** Workspace re-reads answered 304 before building when nothing moved (see the GET path): pages whose every fact is
   * in the database or bounded by the revision's clock boundary. Not chat (its own validator), not task, run, result
   * or decision pages (they read saved evidence afresh), not Settings or Agents (provider probes, live processes). */
  const EARLY_PAGES = new Set(["home", "projects.page"]);
  /** An early validator stands at most this long, however far off its clock boundary is (relative words stay fresh). */
  const EARLY_MAX_AGE_MS = 30_000;
  /** More pages that wear the chrome, whose chrome is read in a visit's snapshot (work-snapshots.ts) — as is every
   * Settings page's. */
  const SNAPSHOT_PAGES = new Set(["spend", "people.page", "kit.page", "subagent.page", "routine.page", "sweep.page"]);
  /** Pages that wear the chrome (the sidebar's states and the Tasks count). */
  const CHROME_PAGES = new Set(["home", "work", "board", "agents", "task.page", "run.page", "chat.page", "review", "tasks", "inbox",
    "next", "done", "projects.page", "flows.page", "flow.page", "settings.page", "decision.page", "menu"]);
  /** Query parameters that route `/chat` away from the personal landing views (team chat, thread lenses, past view). */
  const CHAT_LANDING_EXCLUDED_PARAMS = ["project", "room", "team", "conversation", "lead", "proposal", "task", "past"] as const;
  /** Before a chromed page renders: its chrome reads (and the chat landing's views) run on a read worker, so the
   * request thread finds them cached instead of computing them. The reader is the one this request admitted; the keys
   * carry its exact access (console-chrome.ts). Without a worker, or when one fails, the page computes them as before. */
  async function prefetchChrome(route: RouteDeclaration, url: URL, who: Who): Promise<{ pages: Map<string, unknown>; learn: string; snapshot?: { revision: string; expiresAt: number } } | null> {
    if (reads === null || who.via !== "cookie" || !(CHROME_PAGES.has(route.id) || SNAPSHOT_PAGES.has(route.id) || route.id.startsWith("settings."))) return null;
    // One snapshot for the whole visit (work-snapshots.ts): the chrome and every page this address read last time.
    // Receipt reconciliation, task and result reads read work afresh (and teach nothing).
    if (snapshots !== null && requestContext.getStore()?.freshWork !== true) {
      try {
        const prepared = withWorkReads(() => {
          const facts = requestContext.getStore();
          const actor = facts?.actor ?? "";
          const access = workAccess(), projects = sidebarProjects();
          const query = new URLSearchParams(url.searchParams);
          query.delete("format");
          const learn = JSON.stringify([route.id, url.pathname, query.toString(), actor, accessKey(access)]);
          const result = route.id === "task.page" && url.searchParams.get("tab") === "result";
          const chatLanding = route.id === "chat.page" && demoLeadHere() === null
            && !CHAT_LANDING_EXCLUDED_PARAMS.some(name => url.searchParams.has(name));
          // The task pane follows the session project except for a restricted reader.
          // Ask for Crew on the very first chat landing visit under its exact access key so cold loads run on the worker.
          const learned = learnedPages.get(learn);
          const managed = chatLanding && learned === undefined ? managedRepos() : null;
          const pages: SnapshotPage[] = learned ?? (chatLanding ? [
            { access: { principal: "operator", repos: managed!, includeUnplaced: false, viewer: facts?.actor ?? null },
              options: { limit: BROWSER_CREW_LIMIT, project: null, ...(evidenceRoot === undefined ? {} : { root: evidenceRoot }) } },
          ] : []);
          const task = result && restricted() ? matchTaskPath(url.pathname, "") : null;
          const project = task ? resultReaderOf(store).lookupRef(task.taskId)?.repo ?? null : who.session.project;
          const job: SnapshotJob = { now: clock().toISOString(), chrome: { access, actor, projects, evidenceRoot: evidenceRoot ?? null },
            pages: result ? [{ access: { principal: "operator", repos: managedRepos(), includeUnplaced: false, viewer: actor },
              options: { limit: BROWSER_CREW_LIMIT, project, ...(evidenceRoot === undefined ? {} : { root: evidenceRoot }) } }] : pages };
          // Live refresh / recovery reads (`readWorkspace`, readPurpose === "poll") must receive the current
          // revision rather than a 1-revision-lagged speculative snapshot that omits the write they are recovering from.
          const exact = result || (facts?.workspaceRead === true && facts.readPurpose === "poll");
          return { facts, actor, access, projects, learn, result, exact, job };
        });
        const snapshot = await snapshots.take(prepared.job, prepared.exact);
        if (snapshot !== null && prepared.facts !== undefined) {
          if (prepared.result) prepared.facts.resultChrome = { revision: snapshot.revision, expiresAt: snapshot.expiresAt };
          const held = prepared.facts.chromeReads ??= new Map();
          if (snapshot.counts !== null) held.set(countsKey(prepared.access), structuredClone(snapshot.counts));
          if (snapshot.summary !== null) held.set(summaryKey(prepared.actor, prepared.access, prepared.projects), structuredClone(snapshot.summary));
          const pages = new Map<string, unknown>();
          snapshot.keys.forEach((one, at) => { const page = snapshot.pages[at]; if (page != null) pages.set(one, page); });
          return { pages, learn: prepared.learn, snapshot: { revision: snapshot.revision, expiresAt: snapshot.expiresAt } };
        }
        return { pages: new Map(), learn: prepared.learn };
      } catch { /* the page computes what is missing */ }
    }
    await prefetchChromeEach(route, who);
    return null;
  }
  /** What the next visit to an address reads ahead: the pages this one asked for (a few, the newest addresses kept). */
  function learnPages(key: string, asked: SnapshotPage[]): void {
    learnedPages.delete(key);
    if (learnedPages.size >= 256) learnedPages.delete(learnedPages.keys().next().value!);
    learnedPages.set(key, asked.slice(0, 16));
  }
  /** Without a snapshot: the chrome's reads on a worker each, into the revision cache. */
  async function prefetchChromeEach(route: RouteDeclaration, who: Who): Promise<void> {
    if (reads === null) return;
    try {
      const actor = requestContext.getStore()?.actor ?? "";
      const access = workAccess(), projects = sidebarProjects(), now = clock();
      // Populate only the revision cache. Each answer must still pass its revision/expiry check when rendering:
      // another job can remain pending while an earlier answer's approval or Needs-you state changes.
      const fill = async <T>(key: string, read: () => Promise<T>) => { await chromeReads.fill(key, read); };
      const jobs = [
        fill(countsKey(access), () => reads.workCounts(now, access)),
        fill(summaryKey(actor, access, projects), () => reads.projectSummary(now, access, actor, projects, evidenceRoot)),
      ];
      if (route.id === "chat.page") {
        // The conversation's briefing (chat.ts: the fleet snapshot's states), read as chat reads it.
        const repos = managedRepos();
        if (repos.length > 0 && requestContext.getStore()?.freshWork !== true) {
          const fleet = { principal: "operator" as const, repos, includeUnplaced: false, viewer: who.name };
          const options: WorkIndexOptions = { limit: 100, ...(evidenceRoot === undefined ? {} : { root: evidenceRoot }) };
          jobs.push(fill(indexKey(fleet, options), () => reads.workIndexPage(now, fleet, options)));
        }
      }
      await Promise.all(jobs);
    } catch { /* the page computes what is missing */ }
  }
  /** A live page's own beat without a docked chat: 10 s while any admitted task is building, else 30 s. */
  function liveRefreshSeconds(): number {
    return projectCounts(clock()).some(one => one.totals.running > 0) ? 10 : 30;
  }

  /** This exact run's review facts for the shared projection (review
   * fixes, finding 4): the store's bounded retry projection plus the live
   * reviewer's own liveness — read per run, so an older selected result
   * never wears a newer run's review. */
  const reviewFactsFor = (runId: number): ReviewFacts | null => {
    const reader = pageReaderOf(store);
    const autoReview = buildReviewOf(reader, runId);
    const automaticPending = autoReview?.state === "pending";
    const run = automaticPending ? reader.getRun(runId) : null;
    const ref = run === null ? null : reader.refForId(run.taskRef);
    const reviewer = automaticPending && ref !== null ? reviewAgentName(reader, ref.externalId, ref.repo, autoReview?.reviewerRun) : null;
    return reviewFactsOf(reader.reviewRetryStateOf(runId), runner => {
      const one = reader.getRunner(runner)?.runner;
      return one !== undefined && runnerAlive(one, clock());
    }, automaticPending, reviewer, autoReview?.reviewPart);
  };


  // ---- the live peek (A2; three review rounds' findings are the spec) ----
  //
  // Names and counts only, never content; nothing durable, ever. The cache
  // holds finished ESCAPED fragments keyed by run:base:epoch — the epoch
  // rotates with every lease AND release, so a stale entry's key can never
  // be asked for again; hits still re-prove the whole guard list.
  const peekCache = new Map<string, { fragment: Html; bytes: number; at: number }>();
  let peekCacheBytes = 0;
  const peekInFlight = new Map<string, Promise<Html>>();
  const peekBySession = new Map<string, number>();
  const PEEK_CACHE_TTL_MS = 10_000;
  const PEEK_CACHE_ENTRIES = 8;
  const PEEK_CACHE_BYTES = 256 * 1024;
  const PEEK_FRAGMENT_BYTES = 32 * 1024;
  const PEEK_GLOBAL_INFLIGHT = 4;
  const PEEK_SESSION_INFLIGHT = 2;

  const peekEvict = () => {
    for (const [key, entry] of peekCache) {
      if (peekCache.size <= PEEK_CACHE_ENTRIES && peekCacheBytes <= PEEK_CACHE_BYTES) break;
      peekCache.delete(key);
      peekCacheBytes -= entry.bytes;
    }
  };

  /** One typed sentence inside the region — plain words, no raw errors.
   * `final` marks conditions that cannot heal for this run (finished,
   * superseded, wrong machine): the region poller reads the marker and
   * stops, instead of refetching a dead build every beat forever. */
  const peekSay = (message: string, final = false): Html =>
    html`<p class="meta"${final ? html` data-region-stop` : ""}>${message}</p>`;

  /** The sanitize pipeline (finding 30/35): normalize → mask → escape. */
  const peekName = (path: string): Html => {
    const normalized = path.replace(/[\u0000-\u001f\u007f]/g, "");
    const masked = scanForSecrets(normalized).length > 0 ? "[redacted: a credential-shaped name]" : normalized;
    return textHtml(masked);
  };

  async function handlePost(
    route: RouteDeclaration,
    url: URL,
    who: Who,
    request: IncomingMessage,
    response: ServerResponse,
    posted: URLSearchParams,
  ): Promise<void> {
    // Every POST passes the shared mutation guard. Caller, scope, project (including a limited account's posted repo)
    // and role were admitted by the route table.
    const denied = authorizeMutation(request, who, readForm(posted, CONSOLE_FORMS.mutationGuard), { allowJson: route.jsonBody === true });
    if (denied !== null) return refuse(response, who, denied.status, denied.message, "/", denied.reconnect?.kind === "password" ? { label: "Reconnect", href: denied.reconnect.href } : undefined);
    // Standing can change after a token was minted: a viewer's act stays refused, cookie and bearer alike, except
    // the row's session-local acts.
    if (who.role === "viewer" && !route.viewer) return refuse(response, who, 403, "your login can watch, not act — ask an approver to upgrade you");
    const now = clock();
    // Any accepted mutation may change what the inbox owes; the badge
    // re-counts within five seconds either way, this just makes it exact.
    bustBadge();
    return dispatchConsole(route, { url, who, request, response, route, now, project: projectOf(who, request) ?? null, chosenProject: projectOf(who, request) ?? null, posted });
  }

  // Only explicitly authorized conversations receive automatic turns. The
  // deterministic scan is idle without new meaningful work; shutdown drains it.
  let leadMaintenance: ReturnType<typeof startMaintenance> | null = null;
  let leadFollowWake: ReturnType<typeof startLeadFollowWake> | null = null;
  let leadClosing = false;
  // Started in the console's folder scope (folder-gate.ts), so their own timers and the personal queue's kick (which
  // restores the context it was started in, never a request's) read folders as the console's work does.
  // A rehearsal (the deploy check, release-from-main.md) answers pages only: no queue, no team, no lead upkeep.
  if (options.rehearsal !== true) server.once('listening', () => consoleFolders(options, identities, () => {
    if (!options.backgroundChecks) void detachedWork(syncLibrary);
    team.start();
    personalQueue.start();
    const runFollow = async (trigger: "receipt" | "sweep") => {
      // Even an idle pass opens a write transaction to settle expired turns. Wait off the console thread.
      if (!await writerFree(store, WRITER_WAIT_MS, { shouldStop: () => leadClosing })) return;
      return runLeadFollowPass({ store, repos: managedRepos, evidenceRoot, clock, trigger,
        live: { begin: (thread, turn) => chatHandlers.beginLiveTurn(thread, {}, true, turn),
          end: (thread, ok, progress) => chatHandlers.endLiveTurn(thread, ok, progress) },
        provider: () => { const enabled = chatEnablement(); return enabled.ok ? { config: enabled.config, key: enabled.key, codexHome: join(providerHome, ".codex") } : null; },
        fetcher: chatFetcher, ...(options.subscriptionChatRunner ? { subscriptionRunner: options.subscriptionChatRunner } : {}),
        // The scan's projections on a read worker, never on this event loop (lead-follow.ts observe).
        ...(reads === null ? {} : { observe: job => reads.leadObservations(job), runTurn: turn => runLeadTurn(turn, reads) }) });
    };
    // Safety fallback sweep (10 s) for commitments and non-worker transitions; worker done receipts wake immediately via WakeHub below.
    leadMaintenance = startMaintenance({ intervalMs: 10_000, shouldStop: () => leadClosing,
      run: () => runFollow("sweep"),
      // Pending delivery is durable and is read again on the next pass; a failure is said where follow status is read.
      onError: error => recordLeadFollowFailure(store, error, clock()),
    });
    let receiptWakeInFlight: Promise<void> | null = null;
    leadFollowWake = startLeadFollowWake({
      store,
      shouldStop: () => leadClosing,
      onReceiptWake: () => {
        if (receiptWakeInFlight !== null) return receiptWakeInFlight;
        receiptWakeInFlight = runFollow("receipt")
          .catch(error => recordLeadFollowFailure(store, error, clock()))
          .finally(() => { receiptWakeInFlight = null; });
        return receiptWakeInFlight;
      },
      onError: error => recordLeadFollowFailure(store, error, clock()),
    });
  }));
  // Background checks (docs/plans/get-side-effects.md): what pages show about this computer's agent sign-ins and the
  // services Toolroll uses is asked here, on a timer, and a page reads the last answer. A page visit never starts a
  // process or a network call, and never acts on what a check finds: lifting a sign-in pause and the lead-by-default
  // rule run from this pass (or a person's Check now), not from a GET.
  let libraryState: "starting" | "delayed" | undefined =
    options.backgroundChecks && !options.rehearsal && !store.isDemo() ? "starting" : undefined;
  // The first index waits until the console has settled, so a start (and a short `up --for`) never shares its CPU with
  // an index worker; maintenance passes before then skip it. Pages show "starting" and read the native source meanwhile.
  let libraryFirstAt = Number.POSITIVE_INFINITY;
  let libraryFirst: ReturnType<typeof setTimeout> | null = null;
  const LIBRARY_FIRST_DELAY_MS = 15_000;
  // The first timer and the recurring pass must not interleave projections from different snapshots.
  let indexing = false;
  async function syncLibrary() {
    if (leadClosing || indexing || store.isDemo()) return;
    indexing = true;
    try {
      const file = store.databaseFile();
      const shown = visibleNow();
      if (options.backgroundChecks && file && file !== ":memory:") {
        await indexLibraryOffThread(store, file, evidenceRoot, store.listProjects().map(p => p.path).filter(shown));
      } else indexLibrary(store, evidenceRoot, shown);
      libraryState = undefined;
    } catch {
      // The next maintenance pass retries. Reads still recheck the native source.
      libraryState = "delayed";
    } finally { indexing = false; }
  }
  let backgroundChecks: ReturnType<typeof startMaintenance> | null = null;
  // The processes that read a project for the console (learning-look.ts) end with it: one has the database open.
  const looksStop = new AbortController(), looks = new Set<Promise<unknown>>();
  const look = <T>(work: Promise<T>): Promise<T> => { looks.add(work); void work.catch(() => {}).finally(() => looks.delete(work)); return work; };
  let signInChecks: ReturnType<typeof startMaintenance> | null = null;
  let agentsCheckedAt = 0;
  if (options.backgroundChecks === true && options.rehearsal !== true) server.once('listening', () => {
    libraryFirstAt = Date.now() + LIBRARY_FIRST_DELAY_MS;
    libraryFirst = setTimeout(() => { libraryFirst = null; void syncLibrary(); }, LIBRARY_FIRST_DELAY_MS);
    libraryFirst.unref?.();
    // This Toolroll's folder for secrets, checked once now, so a page can read which are set without preparing it.
    try { secretFolder(); } catch { /* a page says secrets can't be read; the next action reports why */ }
    const passes = { intervalMs: options.backgroundChecksMs ?? BACKGROUND_CHECKS_MS, schedule, shouldStop: () => leadClosing,
      onError: () => { /* each check keeps its own last answer; the next pass asks again */ } };
    // Start this timer first. A full pass joins these checks, but a slow recovery or lookup never holds the next sign-in.
    let signInPass = Promise.resolve();
    signInChecks = startMaintenance({ ...passes,
      run: () => signInPass = consoleFolders(options, identities, async () => {
        const now = clock().getTime();
        const waits: Promise<unknown>[] = [];
        // While neither agent is signed in and one couldn't be read (its check ran out of time on a busy computer, say),
        // it is asked again on the next pass, not two minutes later: the welcome would say "couldn't check" all that time.
        const unread = localSignIn !== null && !localSignIn.signedIn && Object.values(localSignIn.states).includes("unverified");
        // A timer may fire a little early by the clock, so a pass's worth is nine tenths of one.
        const every = options.backgroundChecksMs ?? (unread ? BACKGROUND_CHECKS_MS : LOCAL_AGENTS_EVERY_MS);
        if (now - agentsCheckedAt >= every * 0.9) {
          agentsCheckedAt = now;
          // Asked again past the checks' short cache, which would only repeat the answer that couldn't be read.
          waits.push(checkLocalAgents(unread));
          // The other agents Settings lists: their last answer is what the page shows.
          for (const provider of PROVIDER_IDS.filter(isKeyedProvider).filter(one => one !== "claude" && one !== "codex")) waits.push(connectionCheck(provider).catch(() => undefined));
        }
        await Promise.all(waits);
      }),
    });
    void signInChecks.runNow();
    backgroundChecks = startMaintenance({ ...passes,
      run: () => consoleFolders(options, identities, async () => {
        const signInsAsked = signInPass.catch(() => {}); // Its failure never cuts this pass short.
        const waits: Promise<unknown>[] = [signInsAsked];
        // Project identities, resolved off the thread: what pages asked about, and answers gone stale.
        waits.push(identities.refresh([...configuredPaths, ...exactRepos(), ...(options.currentRepos?.() ?? []), ...store.listProjects().map(one => one.path), ...store.knownRepos()]).then(() => Date.now() >= libraryFirstAt ? syncLibrary() : undefined));
        integrations.refreshIfDue();
        const sso = ssoSettings();
        if (sso !== null && (ssoProvider === null || ssoProvider.issuer !== sso.issuer || Date.now() - ssoProvider.at >= 10 * 60_000)) waits.push(providerFor(sso.issuer));
        if (chatKeyFor("openrouter-api") !== null) waits.push(chatCatalog());
        const openrouter = readOpenRouterKey({ home: providerHome, env: chatEnv })?.key ?? null;
        // The cache answers until its list is due again (ten minutes, or 30 s after a failure), then fetches.
        if (openrouter !== null) waits.push(modelCatalog(openrouter));
        // What used to be closed by whichever page read it first: an operating mode or a flow's "runs on its own"
        // grant past its expiry, a stalled update, old coordinator proposals. (Lead turns past their deadline are the
        // follow pass's, which settles them even while an update drains.)
        const at = clock();
        try {
          briefly(store, () => {
            store.closeExpiredModes(at);
            closeExpiredUnattendedGrants(store, at);
            store.sweepCoordinatorProposals(at);
          }, 25);
        } catch (error) { if (!isDatabaseBusy(error)) throw error; } // Still expired. Retry cleanup next pass.
        // The demo's scripted story, if a beat timer missed (its pages only read it).
        try { options.demoLead?.advance(at); } catch { /* the next pass tries again */ }
        const databaseFile = store.databaseFile();
        if (databaseFile !== null && !updateChecksOff(process.env, options.configDir ?? dirname(databaseFile)).off) {
          const last = lastChecks.known<{ version: string } | { problem: string }>("release");
          if (lastChecks.due("release", last !== null && "problem" in last.value ? 60_000 : 15 * 60_000)) waits.push(checkRelease());
          if (!store.isDemo() && store.schemaCurrent() && lastChecks.due("skill-bundles", 24 * 60 * 60_000)) {
            waits.push(lastChecks.run("skill-bundles", async () => {
              await sweepSkillBundleUpdates(store, { actor: "toolroll", now: clock() });
              return true;
            }));
          }
        }
        // Chat's first tasks (issues and TODOs) while the first run is open and nothing is filed yet.
        if (firstRunStepsNow(clock()) !== null && !store.hasAnyWork()) {
          for (const repo of managedRepos()) {
            const entry = firstTasks.get(repo);
            if (entry !== undefined && (entry.reading || entry.until > Date.now())) continue;
            const reading = { until: Date.now() + 10 * 60_000, found: entry?.found ?? null, reading: true };
            firstTasks.set(repo, reading);
            // A test's runner reads in-process; otherwise in a process of its own (learning-look.ts), so the hardened
            // git's synchronous reads of the project's folder never hold the console's thread.
            waits.push((options.firstTaskRunner !== undefined ? findFirstTasks(repo, options.firstTaskRunner) : look(firstTasksOffThread(repo, undefined, looksStop.signal))).then(found => { reading.found = found; }, () => {}).finally(() => { reading.reading = false; }));
          }
        }
        // Learning recovered from reviewed runs (and a project's saved rows carried to its current identity), which
        // Settings → Learning and Knowledge used to do as they opened.
        if (lastChecks.due("learning", 10 * 60_000)) {
          waits.push(lastChecks.run("learning", async () => {
            // Its reads of each project's Git folder are synchronous, so with a database file they run in a process of
            // their own (learning-look.ts): a folder that doesn't answer costs its own recovery, never the console. An
            // in-memory database (a test) can't be shared, so it is read here.
            if (databaseFile !== null) {
              await look(recoverLearningOffThread({ databaseFile, evidenceRoot, repos: managedRepos(), ...(store.localCheckpointerActive() ? {} : { disableCheckpointer: true }) }, { stop: looksStop.signal, ...(options.learningRunner === undefined ? {} : { runner: options.learningRunner }) }));
              return;
            }
            for (const repo of managedRepos()) {
              try { acceptedIdentities(store, repo); } catch { /* the next pass tries again */ }
              try { recoverLearning(store, evidenceRoot, repo); } catch { /* the next pass tries again */ }
            }
          }));
        }
        // What Codex has configured, per project, for Settings → Tools to offer.
        for (const repo of managedRepos()) {
          // The project's own .mcp.json, read off the console's thread (folder-look.ts) for the Tools page and the lead.
          if (options.identities !== undefined && lastChecks.due(`project-mcp:${repo}`, 10 * 60_000)) {
            waits.push(lastChecks.run(`project-mcp:${repo}`, async () => { const looked = await lookProjectMcp(repo); if (looked.ok) savedProjectMcp.set(repo, looked.value); return looked.ok; }));
          }
          // Wait for this pass's answer, then verify again just before starting Codex. The shared connection checker
          // joins any in-flight probe for the same credentials, including one from the next sign-in pass.
          if (lastChecks.due(`codex-tools:${repo}`, 10 * 60_000)) waits.push(signInsAsked.then(() => {
            if (leadClosing || !SIGNED_IN_STATES.has(knownConnections.get("codex")?.state ?? "")) return;
            return lastChecks.run(`codex-tools:${repo}`, async () => SIGNED_IN_STATES.has((await connectionCheck("codex", true)).state) ? codexServers(repo) : null);
          }));
        }
        if (databaseFile !== null && lastChecks.due("storage", 30 * 60_000)) {
          // On a thread of its own (checkout-plan-off-loop.ts): each checkout's look is a whole synchronous .git walk.
          waits.push(lastChecks.run("storage", () => databaseFile === ":memory:" ? checkoutPlan(store, storagePool(databaseFile), clock(), { manual: true })
            : checkoutPlanOffLoop(databaseFile, options.poolRoot ?? join(dirname(databaseFile), "worktrees"), clock(), { manual: true })));
        }
        // The same reading the chrome does, outside a page visit, so it releases a stalled `toolroll update` and a stalled
        // desktop update in every folder the chrome looks in.
        if (databaseFile !== null) { try { waitingUpdate(databaseFile, run => store.stopQuiescenceProblem(run) !== null, at); } catch { /* shown as last saved */ } }
        await Promise.all(waits);
      }).finally(() => options.onBackgroundPass?.()),
    });
    void backgroundChecks.runNow();
  });
  // Keep native process custody until shutdown has verified agent/tool exit.
  // Coding custody does not depend on subagents or the lead's follow pass, so
  // it closes at once and never waits behind a model turn: a stop must release
  // the owner record well inside the service's exit window (Oct 2: deploys
  // over 0.9.11 found it still held by a killed process).
  /** Set once the terminal handlers exist (below): drops every socket and ends every program. */
  const terminalClosing: { close?: () => Promise<Error | null>; problem?: Error | null } = {};
  let codingClosing: Promise<void> | null = null;
  const closeCoding = (): Promise<void> => {
    leadClosing = true;
    return codingClosing ??= Promise.resolve().then(() => coding?.close());
  };
  const bounded = (work: Promise<unknown> | undefined): Promise<void> => new Promise<void>(done => {
    const timer = setTimeout(done, SHUTDOWN_WAIT_MS);
    void Promise.resolve(work).catch(() => {}).finally(() => { clearTimeout(timer); done(); });
  });
  /** Phone access, once made below (the close override runs later, after it exists). */
  let phoneAccessRef: import('./companion/access.js').PhoneAccess | null = null;
  let sharedBrowserManagerRef: BrowserControlManager | null = null;
  const captures = new CanvasCaptureManager({
    disabled: options.rehearsal === true || store.isDemo(),
    consolePort: servedPort,
    fence: (repo, own, port) => canvasServerFence(store, repo, own, port, evidenceRoot),
    onUpdated: () => liveBus.publish({ revision: `canvas:${Date.now()}` }),
  });
  const closeServer = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    leadClosing = true;
    const signInStopped = agentSignIn.close();
    try { requestBudget.flush(); } catch { /* saved again on the close event when it can be */ }
    flowRooms.close();
    taskRooms.close();
    remoteHandlers.close();
    liveHandlers.close();
    directChatHandlers.close();
    sharedBrowserManagerRef?.closeAll();
    detachReads();
    liveFollower.close();
    if (libraryFirst !== null) { clearTimeout(libraryFirst); libraryFirst = null; }
    looksStop.abort();
    void Promise.all([stopLibraryIndexing(), bounded(Promise.allSettled(looks)), bounded(signInStopped), status.close(), captures.close(), closeCoding(), terminalClosing.close?.().then(problem => { terminalClosing.problem = problem; }), bounded(team.close()), bounded(personalQueue.close()), bounded(leadFollowWake?.stop()), bounded(leadMaintenance?.stop()), bounded(signInChecks?.stop()), bounded(backgroundChecks?.stop()), bounded((snapshots?.close(), reads?.close())), bounded(engineHandlers.close()), bounded(phoneAccessRef?.stop())])
      // The server always closes; a terminal whose processes couldn't be proved stopped is the close's error.
      // Every live stream and handler is closed by now, so the sockets left are idle keep-alives (kept 65 s, above) or
      // streams their clients already dropped: close them all, so they never hold the shutdown open.
      .then(() => new Promise<Error | undefined>(resolve => { closeServer(resolve); server.closeAllConnections?.(); }))
      .then(async error => {
        try { await writer?.close(); }
        catch (problem) {
          if (!error || (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING") {
            error = problem instanceof Error ? problem : Error("Could not save pending requests.");
          }
        } finally {
          if (writer && store.requestWriter === writer) store.requestWriter = null;
        }
        callback?.(error ?? terminalClosing.problem ?? undefined);
      }).catch(error => {
      if (callback) callback(error instanceof Error ? error : Error('Coding session shutdown failed.'));
      else server.emit('error', error);
    });
    return server;
  }) as Server['close'];

  const handlerRuntime: ServerRuntime = {
    workSnapshots: snapshots, workReader: reads, workRevision: workspaceRevision, sidebarProjects,
    localRouteAllowed: (who, route) => route.local === "allow" && localPrincipalOf(who, route) !== null,
    terminalAvailable: terminals.host !== null,
    codingActorAllowed, codingProjectAllowed, store, sendScreen, chromeFor, visible, managedRepos, unscopedMode, admissionList, routeViewOf,
    workAccess, evidenceRoot, firstRunStepsNow, restricted, revisionDocOf, familyOf, failureOf, dockedConversation, planViewOf, mintApprovalNonce,
    planContractViewOf, familiesInView, runIsTaskResult, explainAttempt, taskChatFocus, familyTasksInView, clock, taskRooms, identify, liveCeiling,
    taskScreen, runVisible, runIsLive, options, reviewFactsFor, resultDetailOf, taskRepoOf, ceiling, taskViewData, consoleProjects, deferredProjectVisible, blockedProjectVisible, flowRooms,
    providerHome, toolHome, leadPrincipal, chatScopeOf, liveTurns, personalQueue, leadConversationRows, demoLeadHere, teamBrowserReply, team,
    teamChatProvider, pullRequestTargetOf, chatEnablement, startLeadConversation, projectFamilyPeek, needsYouBadge, liveRefreshSeconds,
    sharedIndexPage, chatKeyFor, chatCatalog, chatCatalogKnown, checkLocalAgents: requestLocalAgents, localAgentsSettled, agentSignInCommand, connectionCheck,
    connectionKnown, lastChecks, checkRelease, modelCatalog, modelSeams, toolsViewOf, codexServers, projectViewOf, sessions, integrations,
    consoleOrigin, storagePool, ssoSettings, leadWords, settingsUpdates, phoneSetup, authenticateApprover, projectOf, bustBadge, revisionDestination,
    deletedRepos, lookupSession, authorizeMutation, leadSaid, armTaskResume, chatFetcher, consumeApprovalNonce, recordSignIn,
    providerFor, providerKnown, connectVisits, googleVisits, ssoOffer, signInLinks, linkKey, fromThisComputer, fastTransportOf, fastPrincipalOf, freshFactsOf, passwordAllowed, arrival,
    cookieSecure, ssoVisits, ssoHandoffs, joinSourceOf, signInBudget, signInActor, minutesWords, joinBySource, CHAT_CANDIDATE_TTL_MS,
    CHAT_CANDIDATES_PER_APPROVER, peekSay, peekCache, PEEK_CACHE_TTL_MS, peekInFlight, PEEK_GLOBAL_INFLIGHT, peekBySession, PEEK_SESSION_INFLIGHT,
    peekName, PEEK_FRAGMENT_BYTES, peekEvict, allowedHost, revisionViewOf, revisionLedgerOf, firstTasks, authenticateCredential, identities, keyEpoch,
    browserKeys, outsideAdmissions, heldApprovalNonce,
    get coding() { return coding; }, set coding(value) { coding = value; },
    get codingProblem() { return codingProblem; }, set codingProblem(value) { codingProblem = value; },
    get liveTurnStarted() { return liveTurnStarted; },
    get leadRecheckedAt() { return leadRecheckedAt; }, set leadRecheckedAt(value) { leadRecheckedAt = value; },
    get localSignIn() { return localSignIn; }, set localSignIn(value) { localSignIn = value; },
    get ssoProvider() { return ssoProvider; }, set ssoProvider(value) { ssoProvider = value; },
    get setupAttemptsLeft() { return setupAttemptsLeft; }, set setupAttemptsLeft(value) { setupAttemptsLeft = value; },
    get joinGlobal() { return joinGlobal; }, set joinGlobal(value) { joinGlobal = value; },
    get catalogCache() { return catalogCache; }, set catalogCache(value) { catalogCache = value; },
    get peekCacheBytes() { return peekCacheBytes; }, set peekCacheBytes(value) { peekCacheBytes = value; },
    get localAgents() { return localAgents; },
    get localReadiness() { return localReadiness; },
    agentStepDone: () => agentSignedIn(clock()),
    get defaultProject() { return defaultProject(); },
  };
  const tasksHandlers = createTasksHandlers(handlerRuntime);
  const pagesHandlers = createPagesHandlers(handlerRuntime, { showOrder: tasksHandlers.showOrder,
    directChatSearchScope: ctx => directChatHandlersRef?.searchScope(ctx) ?? null });
  // Phone access (the Toolroll iPhone app): off until an approver turns it on in Settings → Phone. Its reads are the
  // Engine API's own, for the paired device's account, in this process (companion/reads.ts).
  // The Canvas reads & pin actions (companion/canvas.ts) ride along under the same account & approver checks.
  // The phone's room stream (workspace.events) joins GET /live's own rooms; its chat room is the phone chat's thread.
  let liveHandlersRef: ReturnType<typeof createLiveHandlers> | null = null;
  let companionChatRef: ReturnType<typeof createCompanionChat> | null = null;
  let terminalHandlersRef: ReturnType<typeof createTerminalHandlers> | null = null;
  const sessionViewOf = (owner: string, threadId: string) => terminalHandlersRef?.sessionViewOf(owner, threadId) ?? null;
  const companionReads = withCompanionCanvas(createCompanionReads({ runtime: handlerRuntime, readWorkRows: pagesHandlers.readWorkRows, subscribeBus: listener => liveBus.subscribe(() => listener()),
    joinLive: (principal, device, rooms, onRecord, onEnd) => liveHandlersRef === null
      ? { ok: false, code: 'unsupported', message: 'Live updates are starting. Try again.' }
      : liveHandlersRef.deviceStream({ ...device, ...(companionChatRef === null ? {} : { chat: (task: string | null) => companionChatRef!.liveRoomOf(principal, task) }) }, rooms, onRecord, onEnd),
    sessionViewOf,
    workspaceLabel: workspaceLabelOf, toolrollVersion: PACKAGE_VERSION }), { runtime: handlerRuntime, manager: captures,
    onMutated: () => liveBus.publish({ revision: `phone:${Date.now()}` }) });
  const engineHandlers = createEngineHandlers(handlerRuntime);
  const settingsHandlers = createSettingsHandlers(handlerRuntime);
  const phoneChanged = () => liveBus.publish({ revision: `phone:${Date.now()}` });
  // Codex's code sign-in for a paired phone starts the same way the Agents screen starts one: agent-pty.ts.
  const agentSignIn = createAgentSignIn(handlerRuntime, (program, pane, admit, stop) => startAgentPty(store, givenRepos(options),
    options.agentCommandEnv ?? (() => process.env), program, pane, options.agentSignInSpawn ?? null, admit, stop),
    () => options.agentSignInSpawn !== undefined || loadPtySpawn() !== null, phoneChanged);
  const companionActions = createCompanionActions({ runtime: handlerRuntime, phoneMerge: true, workspaceLabel: workspaceLabelOf,
    agents: createCompanionAgents(handlerRuntime, settingsHandlers, engineHandlers.checkAgents, phoneChanged, agentSignIn),
    onMutated: phoneChanged });
  phoneReadsByServer.set(server, companionReads);
  phoneActionsByServer.set(server, companionActions);
  // Lead chat from the iPhone (ADR 0006): sends wait in the person's queue and run as the lead's own work; a watch
  // follows the console's own live reply in its thread.
  const directChatHandlers = createDirectChatHandlers(handlerRuntime, {
    bus: liveBus,
    sessionViewOf,
    ...(options.directChatSeams === undefined ? {} : { seams: options.directChatSeams, disableLegacyImport: true }),
  });
  settleInterruptedDirectCards(store, new Date());
  const phoneTerminals = options.internalPhoneTerminals !== false && terminals.host !== null && !store.isDemo()
    ? { store, host: terminals.host, access: terminalAccess(handlerRuntime, terminals.host), label: workspaceLabelOf,
      subscribe: (check: () => void) => liveBus.subscribe(check) }
    : undefined;
  if (phoneTerminals !== undefined) phoneTerminalAccessByServer.set(server, phoneTerminals.access);
  const directChat = createCompanionDirectChat({
    runtime: handlerRuntime,
    host: directChatHandlers.host,
    onMutated: phoneChanged,
    workspaceLabel: workspaceLabelOf,
    ...(phoneTerminals === undefined ? {} : {
      terminalAccess: phoneTerminals.access,
      sessionViews: {
        describe: sessionViewOf,
        openTerminal: input => terminalHandlersRef === null
          ? Promise.resolve({ ok: false as const, status: 503, error: "Direct Chat terminals are starting. Try again." })
          : terminalHandlersRef.openTerminal(input.threadId, {
              owner: input.owner,
              admit: input.admit,
              ...(input.waitForTurn === undefined ? {} : { waitForTurn: input.waitForTurn }),
            }),
        closeTerminal: (owner, threadId) => terminalHandlersRef === null
          ? Promise.resolve({ ok: false as const, status: 503, error: "Direct Chat terminals are starting. Try again." })
          : terminalHandlersRef.closeTerminal(threadId, owner),
      },
    }),
  });
  phoneDirectChatByServer.set(server, directChat);
  const companionChat = createCompanionChat({ directChat, runtime: handlerRuntime, queue: personalQueue, liveTurns,
    subscribeBus: listener => liveBus.subscribe(() => listener()), demoLead: demoLeadHere,
    // Attachments (Slice 2) are kept beside the database; result images are re-verified from the evidence folder.
    attachmentsRoot: chatAttachmentsRoot, ...(evidenceRoot === undefined ? {} : { evidenceRoot }),
    team: team.execute,
    onMutated: () => liveBus.publish({ revision: `phone:${Date.now()}` }) });
  companionChatRef = companionChat;
  // New task, send-back, and Wave 2 task controls from the iPhone (companion/work.ts).
  const companionWork = createCompanionWork({ runtime: handlerRuntime, sendWorkflow: companionChat.sendWorkflow,
    onMutated: () => liveBus.publish({ revision: `phone:${Date.now()}` }) });
  const companionRoadmap = createCompanionRoadmap({ runtime: handlerRuntime,
    onMutated: (boardId, seq) => liveBus.publish({ revision: `roadmap:${boardId ?? "global"}:${seq ?? Date.now()}` }) });
  const sharedBrowserManager = options.browserManager ?? new BrowserControlManager({
    onUpdated: () => liveBus.publish({ revision: `browser:${Date.now()}` }),
  });
  sharedBrowserManagerRef = sharedBrowserManager;
  const sharedCredentialBroker = options.credentialBroker ?? new CredentialBroker();
  const sharedBrowserHandlers = createSharedBrowserHandlers(handlerRuntime, {
    manager: sharedBrowserManager,
    broker: sharedCredentialBroker,
    onMutated: () => liveBus.publish({ revision: `browser:${Date.now()}` }),
  });
  const companionBrowser = createCompanionBrowser({
    runtime: handlerRuntime,
    manager: sharedBrowserManager,
    credentials: sharedCredentialBroker,
    onMutated: () => liveBus.publish({ revision: `phone:${Date.now()}` }),
  });
  // Only the console knows which projects this phone can see. Use the same Work page and extra asks as work.rows.
  let sendingActivities = false;
  async function updateActivities() {
    if (sendingActivities) return;
    sendingActivities = true;
    try {
      if (store.isDemo() || !phoneAccessRef?.enabled()) return;
      if (!store.handle.prepare("SELECT 1 FROM companion_push_token WHERE kind='liveactivity' LIMIT 1").get()) return;
      const configDir = options.configDir ?? (readFile === null ? undefined : dirname(readFile));
      if (configDir === undefined) return;
      const sender = getOrCreateStoreApnsCoordinator(store, { configDir, clock: () => clock().getTime() });
      await sender?.syncLiveActivities(name => asActor(name, () => {
        if (leadClosing || !phoneAccessRef?.enabled()) return null;
        const access = workAccess();
        // Read every few seconds while a phone shows it, so nothing is counted again until something changes.
        return chromeReads.read(`activity:${name}:${JSON.stringify(access)}`, () => {
          const page = sharedIndexPage(access, { limit: 1, root: evidenceRoot });
          const asks = otherAsks(store, clock(), { access, project: null, asks: store.accountOf(name)?.role !== "approver" ? null :
            { name, phone: true, managed: [], flows: managedRepos().filter(visible), steps: null, blocked: [] } });
          const problems = (asks.harnessProblems ?? []).filter(one => one.repo === null || visible(one.repo));
          const merges = store.accountOf(name)?.role === "approver" ? readyMerges(store, clock(), access, name, null).length : 0;
          return { page, other: asks.flows.length + asks.held.length + (asks.turbo?.length ?? 0) + problems.length + merges };
        });
      }));
    } catch { /* Best effort. The next upkeep retries without logging phone data. */ }
    finally { sendingActivities = false; }
  }
  const companionPush = createCompanionPush({ store });
  const companionUpdate = createCompanionUpdate({
    runtime: handlerRuntime,
    onMutated: () => liveBus.publish({ revision: `phone:${Date.now()}` }),
  });
  const phoneAccess = createPhoneAccess({
    ...(phoneTerminals ? { terminals: phoneTerminals } : {}),
    store,
    reads: companionReads,
    actions: companionActions,
    chat: companionChat,
    directChat,
    work: companionWork,
    roadmap: companionRoadmap,
    browser: companionBrowser,
    push: companionPush,
    update: companionUpdate,
    log: line => console.error(line),
    // Where a phone's Handoff opens this console on the Mac: its public address when it has one, else its own loopback.
    consoleUrl: () => publicOrigin !== null ? publicOrigin.origin : servedPort() === null ? null : `http://127.0.0.1:${servedPort()}`,
    bonjour: options.rehearsal !== true,
  });
  phoneAccessRef = phoneAccess;
  // A failure to resume phone access is reported, never a crash of the console.
  phoneAccess.resume().catch(error => console.error(`phone access: couldn't resume: ${error instanceof Error ? error.message : String(error)}`));
  const phoneSettingsHandlers = createPhoneSettingsHandlers(handlerRuntime, { access: phoneAccess,
    ...(phoneTerminals ? { terminalSettings: { access: phoneTerminals.access, runtime: handlerRuntime } } : {}) });
  const flowsHandlers = createFlowsHandlers(handlerRuntime);
  let directChatHandlersRef: ReturnType<typeof createDirectChatHandlers> | null = null;
  const chatHandlers = createChatHandlers(handlerRuntime, {
    directChatHost: () => directChatHandlersRef?.host ?? null,
    directChatStop: (owner, threadId) => directChatHandlersRef === null
      ? { ok: false, status: 503, error: "Direct Chat host is not ready." }
      : directChatHandlersRef.host.stopThread(owner, threadId),
    directChatDiff: (owner, threadId) => directChatHandlersRef === null
      ? { ok: false, status: 503, error: "Direct Chat host is not ready." }
      : directChatHandlersRef.host.inspectThreadDiff(owner, threadId),
    publishDirectChat: threadId => liveBus.publish({ revision: `dc:${threadId}:lead:${Date.now()}` }),
    sharedBrowser: createSharedBrowserLeadRunner({
      manager: sharedBrowserManager,
      broker: sharedCredentialBroker,
      onMutated: () => liveBus.publish({ revision: `browser:${Date.now()}` }),
    }),
  });
  const passkeySignIn = createPasskeySignInHandlers(handlerRuntime);
  const peopleHandlers = createPeopleHandlers(handlerRuntime, passkeySignIn.addressOf);

  const remoteRuntime: RemoteRuntime = {
    consoleAccess: { visible, admissionList, managedRepos },
    identify, browserKeys, freshFactsOf, store, admitPasswordSource, admitBearer, allowedHost, team, teamBrowserReply, requestBudget, options,
    codingProjects, codingActorAllowed, codingProjectAllowed, liveCeiling, clock, evidenceRoot, consoleOrigin, managedRepos, joinSourceOf,
    ssoSettings, oauthTokenBudget, hookContext, teamsSourceBudget, teamsTenantBudget, taskRooms,
    get coding() { return coding; },
    get terminalHost() { return () => terminals.host; },
  };
  const liveHandlers = createLiveHandlers(handlerRuntime, { bus: liveBus, workspaceRevision, chatProjectOf: chatHandlers.chatProjectOf, projectSummaryFor, projectScopeFor });
  liveHandlersRef = liveHandlers;
  // A reply starts: the console's open pages and the iPhone's watches both follow it.
  liveTurnStarted = thread => { liveHandlers.turnStarted(thread); companionChat.turnStarted(thread); };
  // The one upgrade this server takes is a terminal's socket (terminals.ts listens); anything else is dropped.
  const terminalHandlers = createTerminalHandlers(handlerRuntime, { ...terminals, bus: liveBus, allowedHost, publicOrigin, forwardedSourceOf, server,
    directChatHost: () => directChatHandlersRef?.host ?? null,
    ...(options.agentCommandEnv === undefined ? {} : { agentEnv: options.agentCommandEnv }),
    ...(options.directChatSeams?.locateBinary === undefined ? {} : { locateClaude: () => options.directChatSeams!.locateBinary!("claude") }),
    ...(options.directChatSeams?.planLogin === undefined ? {} : { planLogin: options.directChatSeams.planLogin }) });
  terminalClosing.close = terminalHandlers.close;
  directChatHandlersRef = directChatHandlers;
  // A chat whose terminal was open when Toolroll stopped: what it wrote since is read once, before any page asks.
  terminalHandlersRef = terminalHandlers;
  terminalHandlers.reconcileSessionViews();
  const remoteHandlers = createRemoteHandlers(remoteRuntime);
  const registry = createHandlerRegistry([
    ...tasksHandlers.registrations, ...flowsHandlers.registrations, ...chatHandlers.registrations,
    ...settingsHandlers.registrations, ...peopleHandlers.registrations, ...passkeySignIn.registrations, ...pagesHandlers.registrations,
    ...remoteHandlers.registrations, ...phoneSettingsHandlers.registrations, ...liveHandlers.registrations, ...terminalHandlers.registrations, ...directChatHandlers.registrations, ...createSweepHandlers(handlerRuntime).registrations,
    ...createWelcomeHandlers(handlerRuntime).registrations, ...engineHandlers.registrations,
    ...createDirectionHandlers(handlerRuntime).registrations,
    ...createRoadmapHandlers(handlerRuntime, { bus: liveBus }).registrations,
    ...createDecideHandlers(handlerRuntime).registrations,
    ...createChatThreadHandlers(handlerRuntime).registrations,
    ...createPanelHandlers(handlerRuntime).registrations,
    ...createHandoffHandlers(handlerRuntime, { bus: liveBus }).registrations,
    ...createTaskOverviewHandlers(handlerRuntime).registrations,
    ...libraryHandlers(handlerRuntime, () => libraryState),
    ...canvasPagesHandlers(handlerRuntime),
    ...canvasHandlers(handlerRuntime, captures),
    ...sharedBrowserHandlers.registrations,
  ]);
  /** The row's role, after admission and before its one handler. */
  async function dispatchConsole(route: RouteDeclaration, ctx: HandlerContext): Promise<void> {
    const { who, response, url } = ctx;
    if (!holdsRole(route, who, name => store.isInstanceOperator(name))) {
      ctx.request.resume();
      const refusal = route.roleRefusal!;
      return "message" in refusal ? refuse(response, who, 403, refusal.message, refusal.back) : respond(response, refusal.status, refusal.type, refusal.body);
    }
    if (writer?.pending) {
      const proof = proofWrites.has(route.id) || route.id === "ledger.export" || route.id === "task.evidence"
        || (route.id === "ledger" && url.searchParams.get("format") === "csv");
      if (proof || ["ledger", "metrics", "settings.monitoring", "settings.sessions"].includes(route.id)
        || (route.id === "people.page" && url.searchParams.has("person"))
        || (route.id === "task.page" && url.searchParams.get("tab") === "record")) {
        const prove = ctx.proveWork ?? workProof(ctx);
        const saved = await writer.waitForSave();
        if (!outsideWorkReads(prove)) return;
        if (!holdsRole(route, who, name => store.isInstanceOperator(name))) return refuse(response, who, 403, "Your access changed. Sign in again.");
        if (!saved && proof) return respond(response, 503, "text/plain; charset=utf-8", "Try again shortly.");
        ctx.now = clock();
      }
    }
    if (who.via === "cookie") markLocalActivity();
    return registry.console(route, ctx);
  }
  async function dispatchEdge(route: RouteDeclaration, ctx: Omit<import('./server/handler-context.js').EdgeContext, 'route'>): Promise<void> {
    if (route.callers.length === 1 && route.callers[0] === 'cookie' && ctx.request.headers.authorization !== undefined) {
      return respond(ctx.response, 403, 'text/plain; charset=utf-8', 'This address needs a browser sign-in.');
    }
    if (route.proof === 'public') {
      const policy = evaluateRoutePolicy(route, { caller: 'anonymous', capability: 'none' }, source => source === 'none');
      if (!policy.ok) return respond(ctx.response, policy.status, 'text/plain; charset=utf-8', 'This address needs a browser sign-in.');
    }
    return withEdgePolicy(route, () => registry.edge(route, { ...ctx, route }));
  }

  /** Easy-start C1: the local owner a browser session acts as on an allowed row, bound to its session's saved row and
   * the generations it was made under; null when it no longer stands (refused like any other row). */
  function localPrincipalOf(who: Extract<Who, { via: "cookie" }>, route: RouteDeclaration): LocalPrincipal | null {
    const sessionHash = sessions.hashOf(who.session);
    if (route.localAct === null || who.session.localGeneration === null || sessionHash === null) return null;
    if (FAST_ONLY_LOCAL_ACTS.has(route.localAct) && ownerMode(store, clock()) !== "fast") return null;
    const principal: LocalPrincipal = { account: who.name, localGeneration: who.session.localGeneration, accountGeneration: who.session.generation,
      transport: "browser", act: route.localAct, sessionHash, request: { ended: false } };
    return localOwnerStandsNow(store, principal) ? principal : null;
  }
  /** What a local owner hears on a row not marked for it: set a first password, or sign in with the one set. */
  function refuseLocalOwner(response: ServerResponse, who: Who, method: string, url: URL, accept: string | undefined): void {
    // The page it was refused on, built here from the request (never from a header): a form's nearest page above it.
    const words = localOwnerRefusal(store.accountOf(who.name)?.passwordSet === true, refusalNext(method, url));
    // Which refusal this was, for the shell (it offers the same way on) and the route inventory's rule table.
    response.setHeader("x-toolroll-refused", "local-owner");
    if (String(accept ?? "").includes("application/json")) return respond(response, 403, "application/json", JSON.stringify({ ok: false, said: words.message, href: words.href }));
    return refuse(response, who, 403, words.message, words.href, { label: words.action, href: words.href });
  }

  // Defined last, so the reviewed functions above keep their places (password-freshness.test.ts).
  function holdSignInLink(link: SignInLink): string {
    for (const [key, one] of signInLinks) if (one.expires < Date.now()) signInLinks.delete(key);
    while (signInLinks.size >= 20) signInLinks.delete(signInLinks.keys().next().value!);
    const code = randomBytes(32).toString("base64url");
    signInLinks.set(linkKey(code), link);
    return `${SIGN_IN_LINK_PATH}${code}`;
  }
  /** Easy-start C4: a local owner's one-time link. It names no account: local mode's own owner, read now, while local
   * mode is on and the owner is active. Redemption reads local mode again and issues only a local-owner session. */
  function mintLocalLink(): string | null {
    const binding = localOwnerBinding(store);
    if (binding === null) return null;
    return holdSignInLink({ kind: "local-owner", ...binding, expires: Date.now() + SIGN_IN_LINK_MS });
  }
  /** The approval card's nonce (engine-api.ts): the one still held for this person, task and digest when there is one,
   * else a new one. A card read again hands back the same nonce, so reading never grows the pool (or pushes another
   * open form out of it). */
  function heldApprovalNonce(name: string, taskId: string, digest: string): string {
    const now = Date.now();
    for (const [nonce, held] of approvalNonces) {
      if (held.expiresAt >= now && held.name === name && held.taskId === taskId && held.digest === digest) return nonce;
    }
    return mintApprovalNonce(name, taskId, digest);
  }
  const writer = inRehearsal() ? null : store.attachRequestWriter();
  if (options.backgroundChecks) writer?.start();
  return Object.assign(server, { mintSignInLink, mintLocalLink, keyEpoch, closeCoding });
}

export { pinnedTheme } from "./server/bare-document.js";
export { SENSITIVE_INPUT } from "./server/sensitivity.js";
export { redactedPath,SHUTDOWN_WAIT_MS,type ServeOptions } from "./server/http.js";

/** Each console's phone reads (companion/reads.ts), as its phone access runs them: the paired phone's authorization
 * boundary, read in-process by its tests (companion/reads.test.ts) against a real console. Holds nothing a caller in
 * this process couldn't build itself. */
const phoneActionsByServer = new WeakMap<object, import('./companion/actions.js').CompanionActionHandlers>();
export function phoneActionsOf(server: object) { return phoneActionsByServer.get(server); }
const phoneDirectChatByServer = new WeakMap<object, import('./companion/direct-chat.js').CompanionDirectChat>();
export function phoneDirectChatOf(server: object): import('./companion/direct-chat.js').CompanionDirectChat | undefined {
  return phoneDirectChatByServer.get(server);
}
const phoneTerminalAccessByServer = new WeakMap<object, import('./companion/terminal-access.js').TerminalAccess>();
export function phoneTerminalAccessOf(server: object): import('./companion/terminal-access.js').TerminalAccess | undefined {
  return phoneTerminalAccessByServer.get(server);
}
const phoneReadsByServer = new WeakMap<object, import('./companion/daemon.js').CompanionReadHandlers>();
export function phoneReadsOf(server: object): import('./companion/daemon.js').CompanionReadHandlers | undefined {
  return phoneReadsByServer.get(server);
}
export { TASK_COMPOSER_MODES,type TaskComposerMode } from "./server/chat-projection.js";
export { wrongHostPage } from "./server/bare-auth-pages.js";
export { diffFileAnchor,editorFileHref,needActionOf,orderChangedFiles,plainConclusionOf,rankReviewQueue,reviewFilePriority,reviewPriorityOf,withinSignedTouches,type ReviewFileRow,type ReviewPriority,type ReviewQueueFacts } from "./result-projection.js";
export { earlierVersionsWords,revisionLineageWords,type RouteView } from "./task-projection.js";
export { SIGN_IN_LINK_MS,SIGN_IN_LINK_PATH,type DecisionServer } from "./server/session.js";

/**
 * The console's configured repos and roots. Without identities (embedders and tests) they resolve once, synchronously,
 * as before. With them, the console resolves them in the background after it listens (operate.ts startConsole), so
 * each is read from the last answer: a configured path counts by its real path from the moment its folder answers,
 * and until then only by its spelling, which the strict `canon` never matches for an unresolved row.
 */
function startupCeiling(repos: readonly string[], roots: readonly string[], identities: ProjectIdentities | undefined, canon: (path: string) => string | null): {
  ceiling: { readonly repos: readonly string[]; readonly roots: readonly string[]; canon: (path: string) => string | null };
  unresolved: () => readonly string[];
  /** The project every fresh session opens with: the sole configured repo once resolved, else none. */
  defaultProject: () => string | null;
  /** Whether any repo or root was configured at all (an unscoped console has none). */
  configured: boolean;
  /** Every configured repo and root as given: what the background pass resolves, answered or not. */
  configuredPaths: readonly string[];
} {
  const configured = repos.length > 0 || roots.length > 0;
  const configuredPaths = [...repos, ...roots];
  if (identities === undefined) {
    const once = resolveCeiling(repos, roots);
    return {
      ceiling: { ...once.ceiling, canon },
      unresolved: () => once.unresolved,
      defaultProject: () => once.ceiling.repos.length === 1 && once.ceiling.roots.length === 0 ? once.ceiling.repos[0] as string : null,
      configured,
      configuredPaths,
    };
  }
  // Only resolved entries authorize: an unresolved configured path is in no list, so it matches nothing (not even its
  // own spelling) and is no session's default until its folder answers.
  const resolved = (paths: readonly string[]): string[] => [...new Set(paths.flatMap(path => { const real = identities.known(path); return typeof real === "string" ? [real] : []; }))];
  const ceiling = {
    get repos() { return resolved(repos); },
    get roots() { return resolved(roots); },
    canon,
  };
  return {
    ceiling,
    unresolved: () => [...repos, ...roots].filter(path => typeof identities.known(path) !== "string"),
    defaultProject: () => repos.length === 1 && roots.length === 0 ? resolved(repos)[0] ?? null : null,
    configured,
    configuredPaths,
  };
}

/** Each console's folder gate (folder-gate.ts), made once for its options. */
const consoleGates = new WeakMap<ServeOptions, FolderGate>();
/**
 * Runs the console's own work (a request, a background pass) in its folder scope: with identities resolved off its
 * thread (up and serve), it reads a person's folder synchronously only while that folder answered a look lately; its
 * own data (the database's folder, evidence, build checkouts) is read freely. Without identities (embedders, tests):
 * as before. Work that isn't the console's (a worker in the same process) never runs in it.
 */
function consoleFolders<T>(options: ServeOptions, identities: ProjectIdentities, work: () => T): T {
  if (options.identities === undefined) return work();
  let gate = consoleGates.get(options);
  if (gate === undefined) {
    const databaseFile = options.store.databaseFile();
    gate = consoleFolderGate(identities, [options.configDir, options.evidenceRoot, options.poolRoot, databaseFile === null ? undefined : dirname(databaseFile)]);
    consoleGates.set(options, gate);
  }
  return inFolderScope(gate, work);
}

/** The repositories a console added from outside every projects folder that are still added: not deleted or removed
 * here, and still holding their admission (a removal anywhere, `repos remove` or the lead, drops the project row). One
 * that was removed leaves for good: adding it again takes the password again. Checked on every read of the ceiling. */
function stillAdmitted(admitted: Set<string>, gone: ReadonlySet<string>, added: (repo: string) => boolean): string[] {
  for (const repo of admitted) if (gone.has(repo) || !added(repo)) admitted.delete(repo);
  return [...admitted];
}

/** Where pages.ts puts a repository it added from outside every projects folder: this console's live set (above). */
function outsideAdmissionsOf(admitted: Set<string>): ServerRuntime["outsideAdmissions"] {
  return { admit: repo => { admitted.add(repo); } };
}
