import { detachedWork } from "../remote-run.js";
import { applyRecovery, changedRequest } from "../native-recovery.js";
import { changeTurbo, turboSettings, turboProject } from "../turbo.js";
import { rereadBrowser } from "./live.js";
import { cardButtonProject } from "../chat-card.js";
import { leadCatalog, effortProblem } from "../lead-effort.js";
import { EngineError } from "../engine-error.js";
import { saveTaskWorkflows } from "../new-task-workflows.js";
import { leadConfigFor, projectLead, saveSubscriptionLead } from "../project-lead.js";
import { PASSWORDLESS_OTHERS, PASSWORDLESS_STILL_ASKS, PASSWORDLESS_TRADE, passwordlessSetting, setPasswordless } from "../passwordless.js";
import { projectCanvas } from "./library.js";
import { forgetOpenRouterKey, keepOpenRouterKey, openRouterKeyConflict, readOpenRouterManagementKey, saveOpenRouterKey } from "../openrouter-key.js";
import { openRouterCreditsNeedManagementKey } from "../subscription-usage.js";
import { approveNetworkRequest } from "../agent-network-request.js";
import { declareJustMe, installModeNow, sessionStandsIn, soloNow, TEAM_FACT_WORDS } from "../install-mode.js";
import { fastOwnerMay, liveInstallOwner, ownerMode, ownerModeSetting, OWNER_MODE_OTHER_ACCESS_WORDS, setOwnerMode } from "../owner-mode.js";
import { stopView } from "../computer-use/stop.js";
import { pairComputer } from "../computer-use/pairing.js";
import { changeComputerPolicy, computerSettings } from "../computer-use/policy.js";
import { checkPasskeyAction, consumePasskeyAction, type PasskeyAssertionProof } from "../companion/passkey-gate.js";
import { ACP_AGENTS, ACP_PROVIDER_IDS, isAcpProvider, isKeyedProvider, ownSignInOf } from "../acp-agents.js";
import { canSetCommandDefault, commandDefaultOn, commandSettings, dismissCommandNotice, LIVE_VIEW_CONSENT, liveViewConsentDigest, setLiveCommands } from "../live-detail.js";
import { CONSOLE_FORMS,readForm } from "../contracts/console-api.js";
import { clearFallbackChain, fallbackSettingOf, parseEntry, setFallbackChain, setPaidGrant, type FallbackEntry } from "../fallback.js";
import { galleryTemplateOf } from "../flow-gallery.js";
import { finishGoogleConsent,GOOGLE_CALLBACK } from "../google-mail.js";
import { kitInstalled,kitOf } from "../kits.js";
import { CONNECT_CALLBACK,connectionsOf,finishConnect,localConnectOf,oneClickOf } from "../mcp-connect.js";
import { learningView } from "../project-learning.js";
import { learnedLessons } from "../review-lessons.js";
import { lessonNoteOf } from "../lesson-notes.js";
import { decideTidy, disabledLessons, listTidy, proposeTidy, restoreDecision, restoreLesson, restoreReference, undoableMerges, unmergeDecisions } from "../memory-tidy.js";
import { skillTestResult } from "../project-skills.js";
import { discoverTools,projectToolsOf } from "../project-tools.js";
import { lookProjectMcp } from "../folder-look.js";
import { publishingOf } from '../pull-request-flow.js';
import { approveReviewCheck, listReviewChecks, revokeReviewCheck, type ProjectReviewCheck } from "../review-checks.js";
import { labelOf, nameOf } from "../subagent-admin.js";
import { grantTool } from "../subagent-tools.js";
import { adapterPolicy } from "./route-policy.js";

import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { INSTALLATION_SCOPE } from "../agentconfig.js";
import { checkEngineResponse, ENGINE_API_VERSION } from "../contracts/engine-api.js";
import { rulesSummary } from "../approval-policy.js";
import { installMethod } from "../install-method.js";
import { logEvent } from "../log.js";
import { modeTermsFromJson } from "../modes.js";
import { envValue } from "../names.js";
import { REMOTE_MESSAGES } from "../operate-remote.js";
import {
projectName
} from "../project.js";
import { ALL_CREDENTIAL_ENV,MONEY_CAPABILITIES,validModelId,type ProviderId } from "../provider.js";
import { CHAT_KEY_ENV, isSubscriptionChatProvider, priceOf } from "../converse.js";
import { coordinatorAgentOf } from "../agent-handoff.js";
import type { ChatProviderId, DirectChatProviderId } from "../store.js";
import { updateChecksOff } from "../releases.js";
import {
authenticateAccount
} from "../scope.js";
import { budgetLabel,monthOf } from "../spend.js";
import { compareReportsPath, compareViewDataOf, loadCompareReports } from "../lead-compare-eval.js";
import { leadCacheReport } from "../lead-cache.js";
import { limitNeedsYou } from "../settings-shared.js";
import { packagedChangelog } from "./whats-new.js";
import { headlines, whatsNewPage } from "../whats-new.js";
import { PACKAGE_VERSION } from "../version.js";
import type {
  ChatAppViewData,
  KnowledgeViewData,
  LearningViewData,
  ProviderKeyRow,
  SettingsBlockItem,
  SettingsFieldSpec,
  SettingsBrowserView,
  SettingsSectionBlock,
  SkillLibraryViewData,
  ProjectSkillCard,
  ProjectSkillsData,
  SkillCardData,
  SpendViewData,
} from "../browser/views/settings-types.js";
import type { HandlerContext } from './handler-context.js';
import { handlersOf } from './handler-registry.js';
import type { ServerRuntime } from './runtime.js';
import { relativeAge, when } from "./chrome-helpers.js";
import { oneTimeChangeDocScreen, oneTimeChatPairScreen, oneTimeSigningSecretScreen, settingsViewScreen } from "./one-time-secret.js";
import { refuse } from "./refuse.js";
import { requestContext } from "./request-context.js";
import {
  BACKUP_EVERY_HOURS,
  GROUP_PATHS,
  groupTitle,
  LIVE_EVERY,
  loopbackAddress,
  MAX_KEEP,
  settingsWorkers,
  shortPathOf,
  telegramDeliveryWords,
  telegramTrouble,
  notificationProjects,
  limitsView,
  OPENROUTER_CREDITS_HINT,
  type LeadFormFacts,
  type LimitEdit,
  type LimitRowView,
  type ProjectSettingsView,
  type RoleView,
  type SettingsFacts,
  type SettingsGroup,
  type SuggestedView,
} from "../settings-data.js";
import { routePrincipalOf } from "./route-policy.js";
import { askedSection, changeDocumentData, generalSections, renderAreaData, resolveSettingsProject, systemVersion, type SectionBase, type SectionImpls, type SectionPerson } from "./settings-sections.js";
import { computersSections,RUNNER_REGISTER,type ComputersSubject } from "./settings-computers.js";
import { computersOf } from "./agents-computers.js";
import { buildersFor } from "../dispatch.js";
import { CHANGE_DOCUMENTS } from "./settings-section-table.js";
import { retiredRedirect } from "./retired-routes.js";
import { HANDOFF_STYLE,redirect,respond,safeReturn,sayTo,signInSpent,startedHere,taskHref,whileOpen } from "./http.js";
import { html, htmlString, joinHtml, type Html } from "../html.js";
import { authorityOfWho,browserCaller,sessionWithinLifetime,type Who } from "./session.js";
/** settings handlers, moved without changing their route bodies. */
import { DEFAULT_ACCENT } from "../accent-colors.js";
import { admitRemoteTerminalRequest } from "../terminal-connection.js";
import { defaults, parseAppearance, savedAppearance, writeAppearance } from "../appearance.js";
import { paletteCSS } from "../design/palettes.js";
import { buildsOnly } from "../acp-agents.js";
import { resolvePhaseAgent } from "../agentconfig.js";
import { parseProtectedPaths } from "../approval-policy.js";
import { changeFastApprovals, fastApprovalView } from "../fast-approvals.js";
import { releaseApprovalSetting, setReleaseApproval } from "../release-auto.js";
import { leadPlanApprovalSetting, setLeadPlanApproval } from "../lead-plan-approval.js";
import { autoFinishSetting, setAutoFinish } from "../auto-finish.js";
import { enableFlexible, FLEXIBLE_LAPSE_WORDS, FLEXIBLE_LEVEL_WORDS, FLEXIBLE_UNAVAILABLE, flexibleAvailable, flexibleSetting, flexibleSettingsView, flexibleTermsWords, isFlexibleLevel, lowerFlexible, setFlexibleSetting, turnFlexibleOff } from "../agent-thread/guards.js";
import { entryMovesOnWords, entryWords } from "../fallback.js";
import { flexibleSignInStatus, recheckFlexibleSignIn, removeFlexibleSignIn, saveFlexibleSignIn, setupTokenFromPaste, signInCheckWords, tidyFlexibleSignIns } from "../agent-thread/sign-in.js";
import { passwordFreeOwner } from "../task-outcome-cli.js";
import { realpathSync } from "node:fs";
import { BACKUP_EVERY_HOURS as _BACKUP_EVERY_HOURS, backupFolderOf,backupNow,checkBackupFolder,databaseTag,defaultBackupFolder } from "../backup.js";
import { BATCH_HINT, projectBatchChecks,setProjectBatchChecks } from '../batch-policy.js';
import { fastStartOn,setFastStart } from '../fast-start.js';
import { ALL_PROJECTS as CHAT_APPROVAL_ALL,chatApprovalWords,setChatApproval } from "../chat-approval.js";
import { ChatState } from "../chat-delivery-state.js";
import { CHECK_LEVELS, CHECK_LEVEL_HINTS, CHECK_LEVEL_WORDS,isCheckLevel,liveQuickCommand,projectCheckLevel,quickVerifyKey,setProjectCheckLevel, type CheckLevel } from '../check-levels.js';
import type { QuickSuggestion } from "../quick-checks.js";
import { checkoutPlan,cleanCheckouts,discardCheckout,previewDigest,whyWords, type CheckoutItem, type CheckoutPlan } from "../checkout-cleanup.js";
import { approveSetup,previewSetup,type SetupInputs } from "../control-setup.js";
import { connectionWords } from "../provider-connection.js";
import { hasDisguisedText } from '../decision.js';
import { checkDiscordCredentials,clearDiscordCredentials,DiscordError,loadDiscordCredentials,saveDiscordCredentials } from "../discord-api.js";
import { buildExport,exportZip } from "../export.js";
import { firstResultWords } from "../first-run.js";
import { readEmailSettings,saveEmailSettings,sendingAccount,sendThroughServer } from "../flow-actions.js";
import { starterOf,switchOnStarter } from "../flow-starters.js";
import { disconnectGoogle,googleConnected,googleConsent,readGoogleMail,saveGoogleClient } from "../google-mail.js";
import { onePasswordItems, onePasswordTool } from "../agent-thread/onepassword.js";
import { DestinationIssue, forgetServiceAccountToken, hasServiceAccount, saveServiceAccountToken } from "../agent-thread/secret-destinations.js";
import { STATE_WORDS, integrationSummary, secretsNote, type Integration, type IntegrationGroup, type SecretsKept } from "../integrations.js";
import { setYouiyouxIntake } from "../youiyoux-intake.js";
import { clearProviderKey, keyStatus, plausibleKey, PROVIDER_KEY_ENV, readAuthMode, readProviderKey, saveProviderKey, setAuthMode, SUBSCRIPTION_CAPABLE, verdictWords, verifyProviderKey } from "../keys.js";
import { NOTE_SURFACE } from "../lesson-notes.js";
import { checkAboutYou,saveAboutYou } from "../lead-about.js";
import { cancelCommitment,conditionWords,openCommitments } from '../lead-commitments.js';
import { leadIdentityOf } from '../lead-identity.js';
import { aboutYouOf } from '../lead-about.js';
import { modelName as leadModelName, quickLeadModel } from '../lead-route.js';
import { checkLeadIdentity } from "../lead-identity.js";
import { mailboxAccess,readThroughImap } from "../mailbox.js";
import { grantOf, readOnlyGrant, startConnect } from "../mcp-connect.js";
import { decideProposal,defaultTidyAnalyzer,listProposals } from "../memory-pass.js";
import { checkModels,earlierModels,GEMINI_AGY_MODELS,isNewModel,livePin,modelOptions,modelWords,reconcileStaleChatPricePin,RUNTIME_TOOLS,runtimeStates,seenModels,setWatch,updateRuntime,watchState,type RuntimeTool } from "../model-catalog.js";
import { acceptSuggestion, dismissSuggestion, grantWords, keepRule, modelName, ruleWords, rulesOf, setSuggestModels, startTrial, stopTrial, suggestionsFor, suggestionWords, suggestModelsOn, trialOffersFor, trialOfferWords, trialsOf, trialWords, turnOffRule } from "../route-rules.js";
import type { RuleDoor } from "../route-store.js";
import { customStepAgents, migrateLegacyGeminiPair, stepModels, stepRows } from "./step-models.js";
import { dismissReviewSuggestion, reviewSuggestion } from "./review-suggestion.js";
import { isEffortLevel } from "../contracts/provider.js";
import { ALL_SLOTS,STARTER_ROUTES,applyModelChoices,browserWords,checkScope,defaultAgentOf,fillDefaultRouting,GEMINI_NEON,newerModels,previewModelChange,recentRuns,rowAt,slotKey,SLOTS,slotWords,stateDigest,switchChange,verifyModelAuthority,type ModelAuthority,type ModelChange } from "../model-choices.js";
import { HEADROOM_FIVE_HOUR_LIMIT,HEADROOM_WEEKLY_LIMIT,exactModelId } from "../phase-routing.js";
import { RISKY_MEANS,SIZE_MEANS,SIZING_CLAUDE_MODEL } from "../task-sizing.js";
import { CHAT_APPROVE_ALL,CHECK_REPAIR_LIMIT,MODE_MAX_DAYS,modeDigestOf,modeTermsJson,modeWords,presetTerms,type ModeName,type ModeTerms } from "../modes.js";
import { monitoringChange,readMonitoring,saveMonitoring, type MonitoringSettings } from "../monitoring-settings.js";
import { targetOf } from "../monitoring.js";
import type { LedgerEntry } from "../action-ledger.js";
import { checkPolicy,chosenProviders, LEVEL_HINTS as POLICY_LEVEL_HINTS, LEVEL_NAMES as POLICY_LEVEL_NAMES, parseList, PERMISSION_LEVELS, POLICY_PROVIDERS, policyParts, PROVIDER_NAMES, type SavedPolicy } from "../policy.js";
import { parseProjectConcurrency,saveProjectConcurrency } from "../project-concurrency.js";
import { MAX_NETWORK_HOSTS, normalizeHost } from "../egress.js";
import { isWritesMode } from "../writes-mode.js";
import { isCheckAccess, signInHostsMissing, signInsUnavailableWords, checkChangeNeedsOperator } from "../check-access.js";
import { LOCAL_MODE_CONFINES, localModeOn } from "../local-owner.js";
import { changeOwnView, policyInForce, setAdvancedPreference, type AdvancedDoor } from "../advanced.js";
import { advancedShownNow } from "../advanced-view.js";
import { parseMachLookup, parseReadDeny } from "../legacy-access.js";
import { setCodeMapSwitch,type MapDoor } from "../code-map-acts.js";
import { deleteProject,holdingsWords,PROJECT_RECOVERY_DELETE_MESSAGE } from "../project-delete.js";
import { applySavedKnowledge,changeKnowledge,knowledgeVersion,knowledgeView, type KnowledgeDraft } from "../project-knowledge.js";
import { changeLearning } from "../project-learning.js";
import { listDecisions,recordDecision,retireDecision } from "../project-memory.js";
import type { SavedSkill } from "../contracts/project-skills.js";
import { changeSkills,effectiveSkillsForRepo,githubSkill,importSkill,reviseSkillTest,skillsView,testSkill,type SkillFile,type SkillsView } from "../project-skills.js";
import { pluginLeftOutLines } from "../plugin-bundle-source.js";
import { listSkillBundles, changeLibrarySkill, currentLibrary, dismissHeldBundleUpdate, enabledLibrarySkills, installSkillBundle, removeSkillBundle, importLibrarySkill, rollbackSkillBundle, setBundleAutoUpdate, setProjectSkillOptOut, skillLibraryView, sweepSkillBundleUpdates, type SkillLibraryView } from "../skill-library.js";
import { LOCAL_SKILL_TOOLS, LOCAL_TOOL_LABELS, setLocalSkillSync, syncEnabledLocalTools, type LocalSkillTool } from "../skill-local-sync.js";
import { signedIn } from "../oauth-run-token.js";
import { addToolTo,catalogTool,localAppOf,removeToolFrom,setToolSecret,splitCommandLine,testToolOf,toolSecretStorage,type ToolSpec } from "../project-tools.js";
import { liftAuthPause } from "../provider-auth.js";
import { isProviderId,PROVIDER_IDS } from "../provider.js";
import { checkPublishing,MERGE_METHODS,saveMergeSettings,savePublishing,type MergeMethod, type Publishing } from '../pull-request-flow.js';
import { isQualityMode } from "../quality.js";
import { setUpdateChecks } from "../releases.js";
import { removeRepos,updateRepos } from "../repos.js";
import { repositoryContext,repositoryContextRead } from '../repository-context.js';
import { parseLimit,PER_DAY_MAX as REQUEST_BUDGET_PER_DAY_MAX,PER_MINUTE_MAX as REQUEST_BUDGET_PER_MINUTE_MAX,setLimitOverride,type LimitOverride } from "../request-budget.js";
import { countWords as retentionCountWords, lastSweepAt,parsePeriod,periodChoices,periodLabel,RETENTION_KINDS,retentionPlan,type RetentionCount, type RetentionKind, type RetentionPeriods } from "../retention.js";
import { modelChanges } from "../run-model.js";
import { addProjectInstructions,ASSISTANTS,detectPreparation,modelChoices,previewProjectInstructions } from "../setup-guide.js";
import { checkSlackCredentials,clearSlackCredentials,loadSlackCredentials,saveSlackCredentials,SLACK_MANIFEST,SlackError } from "../slack-api.js";
import { ACK_REFUSED_META } from "../chat-live.js";
import { approvalFactsNow, viewScreen } from "./screen.js";
import { spendReport,spendReportCsv,spendRows } from "../spend-report.js";
import { notEnoughWords, pricesWords, savingsReportOrError, sideWords } from "../route-savings.js";
import { notePlanLimitsViewed } from "../plan-limits-demand.js";
import { budgetStates,monthNamed,rememberedRepoPaths,spendItems,usd as spendUsd,subagentNames as subagentNamesOf } from "../spend.js";
import { removeSsoSettings,saveSsoSettings,SSO_CALLBACK,ssoChangeWords } from "../sso-settings.js";
import type { OidcSettings } from "../oidc.js";
import { lastSweep,saveSweep,storageSweepOff, sweepDetails, sweepWords as storageSweepWords, type SweepRecord } from "../storage-sweep.js";
import { sweepSchedule, sweepScheduleWords, type SweepSchedule } from "../storage-sweep-schedule.js";
import { landedSummary, type LandedSummary } from "../landed-cleanup.js";
import { bytesWords, CLEANUP_CHOICES, DEFAULT_LOW_DISK_GB, IDLE_CHOICES, idleCleanupWords, LOW_DISK_CHOICES, parseCleanup, parseIdle, parseLowDiskGb } from "../storage.js";
import { setTaskSizing, taskSizingSetting } from "../task-sizing.js";
import { localActNow, localOwnerRefusal } from "../local-owner.js";
import { carriedChatDailyTurns,checkoutIdle,checkoutLowDiskGb,isDigestTime,leadQuickAnswersOn,liveBackupState,setCheckoutIdle,setCheckoutLowDiskGb,localModeOf,RESULT_SCREENSHOTS,setLeadQuickAnswers,setLiveBackupSettings,setLocalModeOff,type BackupRun, type BackupSettings, type LiveBackupState, type MonitoringStatus, type ResultScreenshots,type Store, type VerifyCommand } from "../store.js";
import { defaultLiveFolder,liveCopies,liveFolderOf,liveFolderProblem } from "../live-backup.js";
import { checkTeamsCredentials,clearTeamsCredentials,loadTeamsCredentials,saveTeamsCredentials,TeamsError } from "../teams-api.js";
import { TEAMS_MESSAGES_PATH } from "../teams.js";
import { UNSENT_REPLY_MS, hashPairingCode,loadBotToken,mintPairingCode,PAIRING_TTL_MS,redactToken,saveBotToken,TOKEN_ENV } from "../telegram.js";
import { commandRuntime,consoleDriftWords,currentRuntime,markWhatsNewSeen,runtimeUpdateStatus,runtimeUpdateTerminal,STEP_WORDS,UPDATE_STEPS,updateWaitingOf,type RuntimeUpdateJournal,type UpdateStep,type When } from "../toolroll-update.js";
import { reviewedRollback, updateActDeps } from "./engine-api.js";
import { updateStatus } from "../update-status.js";
import { cancelUpdate, DEFAULT_UPDATE_AT, requestUpdate } from "../update-actions.js";
import { effectivePrimary,isMessagingChannel,loadPrimary,savePrimary } from "../webhooks.js";
import type { EdgeContext } from './handler-context.js';
import { chatReturnWithSaid,goOutside } from "./http.js";
import { loginHelpOf } from "./login-help.js";
import { eligibleModelChangeTasks, migrateFastModeNetworks, proposeNetworkChanges, rerouteAgentLabel, rerouteReplyWords, rerouteWaitingTasks } from "../route-change.js";

/** The five operations of each chat app's settings (Slack, Teams, Discord). */
type ChatAppAction = "connect" | "pair" | "unpair" | "disconnect" | "alerts";
export function createSettingsHandlers(runtime: ServerRuntime) {
  const { identities, store, providerHome, managedRepos, consoleProjects, sendScreen, chromeFor, connectionCheck, connectionKnown, lastChecks, checkRelease, clock, modelCatalog, modelSeams, toolsViewOf, codexServers, projectViewOf, sessions, restricted, options, integrations, consoleOrigin, evidenceRoot, storagePool, visible, ssoSettings, checkLocalAgents, chatKeyFor, chatCatalogKnown, leadWords, agentSignInCommand, settingsUpdates, phoneSetup, authenticateApprover, authenticateCredential, deletedRepos, projectOf, providerFor, admissionList, toolHome, connectVisits, mintApprovalNonce, consumeApprovalNonce, googleVisits } = runtime;

  /** A Settings page drawn from section blocks (settings-form.tsx SettingsSectionBlockView): its notices from the address
   * unless given, and Back to its group's page unless it is a group's page itself (`back: null`). */
  type AreaPage = { group: Extract<SettingsBrowserView, { kind: "settings-area" }>["group"]; heading?: string; lead: string; back?: null; said?: string | null; problem?: string | null; jump?: Extract<SettingsBrowserView, { kind: "settings-area" }>["jump"]; askedSection?: string | null; sections: SettingsSectionBlock[] };
  const areaScreen = (ctx: HandlerContext, title: string, page: AreaPage, chrome: "settings" | "projects" = "settings", sensitive = true) => sendScreen(ctx.response, 200, settingsViewScreen(title, {
    kind: "settings-area", group: page.group, title: page.heading ?? title, lead: page.lead, ...(page.back === null ? {} : { back: `/settings/${page.group}` }),
    said: page.said !== undefined ? page.said : ctx.url.searchParams.get("said"), problem: page.problem !== undefined ? page.problem : ctx.url.searchParams.get("problem"),
    jump: page.jump ?? [], askedSection: page.askedSection ?? null, sections: page.sections,
  }, { chrome: chromeFor(ctx.project, chrome), sensitive }));

  // What agent work cost, by month: API dollars, plan usage and unknown cost apart (spend-report.ts), with this
  // month's limits below the totals. An instance operator's page. A limit opens its form in place (?edit=<scope:key>) and saves
  // to /spend/budget with a step-up.
  async function spendPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now } = ctx;
    const current = monthOf(now);
    const asked = url.searchParams.get("month");
    const month = asked === null ? current : monthNamed(asked);
    if (month === null) return refuse(response, who, 400, "Choose a month like 2026-09.", "/spend");
    const rows = spendRows(store.handle, month.from, month.to);
    const subagentNames = subagentNamesOf(store.handle);
    if (url.searchParams.get("format") === "csv") {
      response.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="toolroll-spend-${month.name}.csv"`, "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return void response.end(spendReportCsv(rows, subagentNames));
    }
    const shift = (by: number) => { const at = new Date(`${month.name}-01T00:00:00.000Z`); at.setUTCMonth(at.getUTCMonth() + by); return at.toISOString().slice(0, 7); };
    // Limits read what the budget gate counts today (spend.ts spendItems): always this month's, whichever month is shown.
    const items = spendItems(store.handle, current.from, current.to);
    const saved = store.budgets();
    const pathOf = rememberedRepoPaths();
    const budgets = budgetStates(saved, items, pathOf);
    const canonicalRepoKey = (value: string): string => { try { return realpathSync(value); } catch { return value; } };
    const has = (scope: string, key: string) => saved.some(one => one.scope === scope && (scope === "project" ? canonicalRepoKey(one.key) === canonicalRepoKey(key) : one.key === key));
    // Everything and each project with no limit yet, with what it spent this month (counted as a limit would count it).
    const spentFor = (scope: "installation" | "project", key: string) => {
      const { spentMicrousd, estimated } = budgetStates([{ id: 0, scope, key, limitMicrousd: 1, hardStop: false, updatedBy: "", updatedAt: "" }], items, pathOf)[0]!;
      return { spentMicrousd, ...(estimated ? { estimated } : {}) };
    };
    const unlimited: LimitRowView[] = [
      ...(has("installation", "*") ? [] : [{ target: "installation:*", label: "Everything", budget: null, ...spentFor("installation", "*") }]),
      ...consoleProjects().filter(repo => !has("project", repo)).map(repo => ({ target: `project:${repo}`, label: projectName(repo), budget: null, ...spentFor("project", repo) })),
    ];
    const targets = [
      ...store.accountFacts().filter(one => one.revokedAt === null && !has("person", one.name)).map(one => ({ value: `person:${one.name}`, label: one.name, group: "People" as const })),
      ...store.subagents([...new Set([...managedRepos(), ...store.knownRepos()])]).filter(one => !has("subagent", String(one.id)))
        .map(one => ({ value: `subagent:${one.id}`, label: `${subagentNames.get(one.id) ?? one.handle} (${projectName(one.repo)})`, group: "Subagents" as const })),
    ];
    const editing = url.searchParams.get("edit");
    const stop = url.searchParams.get("stop");
    const edit: LimitEdit | null = editing === null || editing === "" ? null : {
      target: editing, usd: url.searchParams.get("usd"), stop: stop === null ? null : stop === "1",
      fieldError: url.searchParams.get("field") === "usd" ? url.searchParams.get("problem") : null,
      problem: url.searchParams.get("field") === "usd" ? null : url.searchParams.get("problem"),
    };
    // A person looking at plan limits: the limits loop keeps them fresh for the next ten minutes (plan-limits-demand.ts).
    notePlanLimitsViewed(store, now);
    const windows = limitsView(store.providerLimits(), [], { project: projectName, subagent: id => subagentNames.get(id) ?? `Subagent ${id}` }, now);
    // Suggestions and rules (results-routing slice 4): read-only, for every project this console shows, with each row's
    // words drawn here (route-savings.ts), where its figures are read.
    const savingsRead = savingsReportOrError(store, consoleProjects(), now);
    const savings = savingsRead === null || "error" in savingsRead ? savingsRead : { ...savingsRead, rows: savingsRead.rows.map(row => ({ ...row,
      sides: { configured: sideWords(row.configured), cheaper: sideWords(row.cheaper) }, notEnough: notEnoughWords(row), pricesLine: pricesWords(row) })) };
    // Each saved limit's row, named as a person reads it: the one Settings flags (Needs you) first, then the other saved
    // limits, then Everything and each project with none yet.
    const savedRows: LimitRowView[] = budgets.map(budget => ({ target: `${budget.scope}:${budget.key}`, budget, spentMicrousd: budget.spentMicrousd,
      label: budget.scope === "installation" ? "Everything" : budget.scope === "project" ? projectName(budget.key)
        : budgetLabel(budget, budget.scope === "subagent" ? subagentNames.get(Number(budget.key)) ?? `Subagent ${budget.key}` : undefined).replace(/'s$/, "") }));
    const limitRows = [...savedRows.filter(one => limitNeedsYou(one.budget!)), ...savedRows.filter(one => !limitNeedsYou(one.budget!)), ...unlimited];
    const view = { month: month.name, previous: shift(-1), next: month.name === current.name ? null : shift(1), current: current.name, report: spendReport(rows),
      budgets, unlimited, targets, windows, subagentNames, edit, facts: approvalFactsNow(), savings, limitRows };
    const changes = modelChanges(store, view.report.topRuns.map(run => run.runId));
    for (const run of view.report.topRuns) run.model = changes.get(run.runId)?.line ?? run.model;
    // A refusal for the open form shows in the form; anything else under the limits' heading.
    const said = { said: url.searchParams.get("said"), problem: edit === null ? url.searchParams.get("problem") : null };
    const spendData: SpendViewData = {
      ...view,
      repo: null,
      subagentNames: [...subagentNames.entries()],
      leadCache: leadCacheReport(store, now, 7),
    };
    return sendScreen(response, 200, settingsViewScreen("Spend", {
      kind: "settings-spend",
      view: spendData,
      projects: consoleProjects().map(repo => ({ repo, name: projectName(repo) })),
      said: said.said,
      problem: said.problem,
    }, { chrome: chromeFor(null, "spend"), sensitive: true }));
  }
  async function modePage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, project } = ctx;
    if (project === null) {
      return refuse(response, who, 409, "Open a project first: a mode is signed for one project.", "/projects");
    }
    const live = store.activeMode(project, now);
    const liveTerms = live === null ? null : modeTermsFromJson(live.termsJson);
    return sendScreen(response, 200, settingsViewScreen("Operating mode", {
      kind: "settings-mode",
      view: {
        project, name: projectName(project), maxDays: MODE_MAX_DAYS, approver: who.role === "approver", hasMergeGrant: store.hasMergeCapableGrant(project, now),
        said: url.searchParams.get("said"), problem: url.searchParams.get("problem"),
        live: live === null || liveTerms === null ? null : { name: live.name, signedBy: live.signedBy, until: when(live.absoluteExpiry), words: modeWords(liveTerms) },
      },
    }, { chrome: chromeFor(project, "mode") }));
  }
  const controlPage = (view: "setup" | "connection") => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, response, project } = ctx;
    if (project === null) return redirect(response, "/projects");
    const saved = store.phaseConfig(project, "build");
    const asked = url.searchParams.get("provider") ?? saved?.provider ?? "claude";
    if (!isProviderId(asked)) return refuse(response, who, 400, "Choose a known provider.", "/control");
    // The last sign-in check: Check again posts (docs/plans/get-side-effects.md).
    const connection = connectionKnown(asked);
    if (view === "connection") {
      const command = asked === "claude" ? "claude auth login" : asked === "codex" ? "codex login" : asked === "gemini" ? "gemini" : null;
      return sendScreen(response, 200, settingsViewScreen(`${ASSISTANTS[asked].name} connection`, {
        kind: "settings-control",
        sub: "connection",
        connection: {
          repo: project,
          providers: [{
            id: asked,
            name: ASSISTANTS[asked].name,
            status: connection?.state ?? "unchecked",
            detail: connection ? connectionWords(connection) : "Not checked yet",
          }],
          runners: [],
          summary: command === null
            ? `${ASSISTANTS[asked].name} ${connection?.state === "connected" ? "is connected" : "connection"}`
            : `${ASSISTANTS[asked].name} ${connection?.state === "connected" ? "is connected" : "connection"} · Sign in on this computer with: ${command}`,
        },
      }, { chrome: chromeFor(project, "settings") }));
    }
    const setup = store.liveWorktreeSetup(project);
    const preparation = detectPreparation(project);
    const live = asked === "openrouter" ? [] : modelOptions(store, asked, clock(), providerHome).map(({ value, label }) => ({ value, label }));
    const configured = saved?.provider === asked ? saved.model : null;
    const models = live.length === 0 ? modelChoices(asked, configured, providerHome)
      : configured && !live.some(one => one.value === configured) ? [{ value: configured, label: `${configured} — current choice` }, ...live] : live;
    const instructions = previewProjectInstructions(project);
    const installationBuild = store.phaseConfig(INSTALLATION_SCOPE, "build");
    const routineDefault = STARTER_ROUTES.claude.rows["build"] ?? "";
    const preselected = installationBuild?.provider === asked && installationBuild.model !== null && models.some(one => one.value === installationBuild.model) ? installationBuild.model
      : asked === "claude" && models.some(one => one.value === routineDefault) ? routineDefault : models[0]?.value ?? "";
    const inputs: SetupInputs = { provider: asked, model: saved?.provider === asked ? saved.model ?? "" : preselected, command: setup?.command ?? (saved === null ? preparation?.command ?? "" : ""), seconds: String((setup?.timeoutMs ?? 300_000) / 1000) };
    const activeMode = store.activeMode(project, clock());
    return sendScreen(response, 200, settingsViewScreen("Project setup", {
      kind: "settings-control",
      sub: "setup",
      setup: {
        repo: project,
        repoName: projectName(project),
        projects: consoleProjects().map(r => ({ repo: r, name: projectName(r) })),
        provider: asked,
        providers: PROVIDER_IDS.map(id => [id, id === "gemini" ? "Gemini CLI" : ASSISTANTS[id]?.name ?? id] as const),
        connectionState: connection?.state ?? "unchecked",
        connectionDetail: connection ? connectionWords(connection) : "Not checked yet",
        model: inputs.model,
        command: inputs.command,
        seconds: inputs.seconds,
        mode: activeMode?.name ?? "locked",
        modeWords: activeMode ? `${activeMode.name} until ${when(activeMode.absoluteExpiry)}` : "Locked",
        instructionsInstalled: instructions.ok ? instructions.installed : false,
        instructionsNote: instructions.ok ? null : instructions.message,
        runners: [],
      },
    }, { chrome: chromeFor(project, "settings") }));
  };
  // Settings → Projects → Pull requests → Check setup: git and GitHub, for one project, by an approver who may turn it on.
  async function pullRequestsCheck(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const repo = readForm(posted, CONSOLE_FORMS.pullRequestsCheck).get("repo") ?? "";
    const known = [...new Set([...managedRepos(), ...store.knownRepos(), ...store.listProjects().map(one => one.path)])];
    if (who.via !== "cookie" || !known.includes(repo) || !visible(repo)) return refuse(response, who, 404, "No such project.", "/projects");
    if (who.role !== "approver" || store.isDemo()) return refuse(response, who, 403, "An approver can turn on pull requests.", "/projects");
    await lastChecks.run(`publishing:${repo}`, () => checkPublishing(repo, options.publishExec === undefined ? {} : { exec: options.publishExec }));
    return redirect(response, `/settings/pull-requests?repo=${encodeURIComponent(repo)}`);
  }
  // Settings → Storage → Check now: measure the checkouts again.
  async function storageCheck(ctx: HandlerContext): Promise<void> {
    const databaseFile = store.databaseFile();
    if (databaseFile !== null) await measureStorage(databaseFile);
    return redirect(ctx.response, "/settings/storage");
  }
  const measureStorage = (databaseFile: string) => lastChecks.run("storage", () => checkoutPlan(store, storagePool(databaseFile), clock(), { manual: true }));
  // Settings → Updates → Check now: ask npm once, whether or not automatic checks are on.
  async function updatesCheck(ctx: HandlerContext): Promise<void> {
    await checkRelease();
    return redirect(ctx.response, "/settings/updates");
  }
  // Check again (Settings → providers, Project setup): ask this computer's CLI, or test the saved key, now.
  async function connectionCheckNow(ctx: HandlerContext): Promise<void> {
    const { response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.connectionCheck);
    const provider = body.get("provider") ?? "";
    const back = safeReturn(body.get("return") ?? "/settings/agents#providers");
    if (!isProviderId(provider)) return redirect(response, back);
    await connectionCheck(provider, true).catch(() => undefined);
    return redirect(response, back);
  }
  // Refresh models (Project setup, OpenRouter): load the list again, then show the setup page with it.
  async function modelsRefresh(ctx: HandlerContext): Promise<void> {
    const { response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.modelsRefresh);
    await modelCatalog(readProviderKey("openrouter", providerHome), true);
    const query = new URLSearchParams({ provider: "openrouter", ...(body.get("task") ? { task: body.get("task")! } : {}) });
    return redirect(response, `/control?${query.toString()}`);
  }
  async function modelsPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const now = clock();
    const view = modelsView(who.via === "cookie" && store.isInstanceOperator(who.name), who.via === "cookie" ? who.session.csrf : "", now, url.searchParams.get("said"), url.searchParams.get("problem"), url.searchParams);
    const providerKeys: ProviderKeyRow[] = PROVIDER_IDS.filter(isKeyedProvider).map(provider => {
      const key = keyStatus(provider, providerHome), connection = connectionKnown(provider) ?? undefined;
      const mode = readAuthMode(provider, providerHome) === "api-key" ? "api-key" as const : "subscription" as const;
      const name = ASSISTANTS[provider]?.name ?? provider;
      const statusTone = connection?.state === "connected" || connection?.state === "key-works" || key.set ? "ok" as const : connection?.state === "key-refused" ? "bad" as const : "neutral" as const;
      const statusWords = connection ? connectionWords(connection) : key.set ? "API key saved" : "Not set up";
      return { provider, name, mode, subscriptionCapable: SUBSCRIPTION_CAPABLE[provider], statusTone, statusWords, detail: `${mode} · ${PROVIDER_KEY_ENV[provider]}`, keyStored: key.set, envName: PROVIDER_KEY_ENV[provider] };
    });
    return sendScreen(response, 200, settingsViewScreen("Models", {
      kind: "settings-models",
      view: { ...view, facts: approvalFactsNow(), reviewSuggestion: view.canManage && !view.preview
        ? reviewSuggestion(runtime, who.name, view.scope.value === INSTALLATION_SCOPE ? null : view.scope.value, now) : undefined },
      projects: consoleProjects().map(repo => ({ repo, name: projectName(repo) })),
      repo: view.scope.value,
      providerKeys,
      openrouter: null,
      advancedOn: advancedShownNow(),
      said: view.said,
      problem: view.problem,
    }, { chrome: chromeFor(project, "settings"), sensitive: true }));
  }
  async function skillsPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const projects = consoleProjects();
    const chosen = url.searchParams.has("cardButton") ? cardButtonProject(store, who.name, projects, url)
      : url.searchParams.get("repo") ?? project ?? projects[0] ?? "";
    if (chosen === null) return refuse(response, who, 404, "That project link is no longer available.", "/projects");
    if (chosen && !projects.includes(chosen)) return refuse(response,who,403,"That project is outside your access.","/projects");
    return skillsScreen(ctx, chosen, { said: url.searchParams.get("said"), problem: url.searchParams.get("problem") }, 200);
  }
  async function toolsPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const projects = consoleProjects();
    const chosen = url.searchParams.has("cardButton") ? cardButtonProject(store, who.name, projects, url)
      : url.searchParams.get("repo") ?? project ?? projects[0] ?? "";
    if (chosen === null) return refuse(response, who, 404, "That project link is no longer available.", "/projects");
    if (chosen && !projects.includes(chosen)) return refuse(response, who, 403, "That project is outside your access.", "/projects");
    const kit = kitOf(url.searchParams.get("kit") ?? "")?.id ?? null, wanted = (oneClickOf(url.searchParams.get("connect") ?? "") ?? localConnectOf(url.searchParams.get("connect") ?? ""))?.id ?? null;
    const approver = who.role === "approver" && who.via === "cookie";
    const view = chosen
      ? toolsViewOf(chosen, approver ? lastChecks.known<unknown[] | null>(`codex-tools:${chosen}`)?.value ?? null : null, kit, wanted)
      : { repo: "", project: "No project", connections: [], kit, wanted, tools: [], catalog: [], found: [] };
    if (chosen && approver) view.others = projects.filter(one => one !== chosen).map(one => ({ repo: one, project: projectName(one), open: connectionsOf(store, one, toolHome).filter(c => c.state === "open").map(c => c.id) }));
    return sendScreen(response, 200, settingsViewScreen("Tools", {
      kind: "settings-tools",
      view,
      projects: projects.map(repo => ({ repo, name: projectName(repo) })),
      canManage: approver,
      said: url.searchParams.get("said"),
      problem: url.searchParams.get("problem"),
    }, { chrome: chromeFor(chosen || project, "settings"), sensitive: true }));
  }
  // Settings → Project: what Toolroll holds for a project; an instance operator deletes it here.
  async function projectPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const projects = consoleProjects();
    const asked = url.searchParams.get("repo");
    const chosen = asked ?? (project != null && projects.includes(project) ? project : projects[0] ?? "");
    if (chosen && !projects.includes(chosen)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    const leadPlanSetting = chosen === "" ? null : leadPlanApprovalSetting(store, chosen, ctx.now);
    const view = chosen === ""
      ? { repo: "", name: "Projects", holdings: { tasks: 0, runs: 0, chats: 0, artifacts: 0 } as unknown as ProjectSettingsView["holdings"], running: [], canDelete: false }
      : {
          canvasHref: projectCanvas(runtime, ctx, chosen),
          ...projectViewOf(chosen, who),
          remoteUrl: store.projectRemote(chosen),
          codeMap: codeMapView(chosen),
          flexible: flexibleSettingsView(store, chosen, { name: who.name, canChange: who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.accountCanAccess(who.name, chosen) }),
          turbo: turboSettings(store, chosen, who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.accountCanAccess(who.name, chosen)),
          leadPlans: {
            enabled: leadPlanSetting!.enabled,
            fastMode: ownerMode(store, ctx.now) === "fast",
            canChange: who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.accountCanAccess(who.name, chosen),
            changed: leadPlanSetting!.setBy !== null && leadPlanSetting!.at !== null ? { by: leadPlanSetting!.setBy, at: leadPlanSetting!.at } : null,
          },
        };
    if ("liveView" in view && view.liveView && url.searchParams.get("commands") === "1") view.liveView.expanded = true;
    const net = "network" in view ? view.network : undefined;
    const networkRequest = process.platform !== "win32" || net === undefined
      ? null
      : {
          repo: chosen,
          canChange: net.canChange,
          hosts: net.setting.hosts,
          mode: net.setting.mode,
          loopback: net.setting.loopback,
          pending: (net.requests ?? []).map(one => ({
            id: one.id,
            repo: one.repo,
            requester: one.requester,
            why: one.why,
            digest: one.digest,
            words: one.words,
            termsJson: JSON.stringify({ id: one.id, repo: one.repo, change: one.change, before: one.before, after: one.after, digest: one.digest, words: one.words }),
          })),
        };
    const flex = "flexible" in view ? view.flexible : undefined;
    const flexibleSummary = flex === undefined ? null : {
      termsLines: flex.standing.state === "on"
        ? flexibleTermsWords(flex.standing.terms)
        : "terms" in flex.proposal ? flexibleTermsWords(flex.proposal.terms) : [],
      lapseWords: flex.standing.state === "lapsed" ? FLEXIBLE_LAPSE_WORDS[flex.standing.reason] : null,
    };
    const fallbackLines = ("fallback" in view ? view.fallback?.setting?.entries ?? [] : []).map(one => `${entryWords(one)}. ${entryMovesOnWords(one)}.`);
    return sendScreen(response, 200, settingsViewScreen("Project", {
      kind: "settings-project",
      mode: "main",
      view,
      projects: projects.map(repo => ({ repo, name: projectName(repo) })),
      networkRequest,
      canRemove: view.canDelete,
      advancedOn: advancedShownNow(),
      sandboxEngineWords: process.platform === "win32" ? "Windows" : "Toolroll guard",
      fallbackLines,
      flexibleSummary,
      missingSignInHosts:
        "checkAccess" in view && view.checkAccess?.setting === "sign-ins" && net !== undefined
          ? signInHostsMissing(net.setting)
          : [],
      said: url.searchParams.get("said"),
      problem: url.searchParams.get("problem"),
    }, { chrome: chromeFor(chosen || null, "settings"), sensitive: true }));
  }
  /** The project's code map section: the switch and the link to the map. */
  function codeMapView(repo: string): NonNullable<ProjectSettingsView["codeMap"]> {
    const row = store.handle.prepare("SELECT code_map FROM project WHERE path = ?").get(repo);
    return { on: row === undefined || Number(row["code_map"]) === 1, href: `/projects/${encodeURIComponent(projectName(repo))}/map` };
  }
  async function codeMapAct(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const repo = posted.get("repo") ?? "";
    const back = (key: "said" | "problem", words: string) => redirect(response, `/settings/project?repo=${encodeURIComponent(repo)}&${key}=${encodeURIComponent(words)}#code-map`);
    if (posted.getAll("repo").length !== 1 || posted.getAll("on").length > 1) return back("problem", "That form was sent twice over. Nothing changed.");
    if (!consoleProjects().includes(repo) || !store.accountCanAccess(who.name, repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    const door: MapDoor = who.authority === "local-owner" ? { kind: "local-owner", actor: who.name } : { kind: "person", person: modelsAuthority(who, "session") };
    const on = posted.get("on") === "1";
    const done = setCodeMapSwitch(store, door, repo, on, now);
    if (!done.ok) return back("problem", done.problem);
    return back("said", on ? "The code map is on." : "The code map is off.");
  }
  // v102: Settings → Approvals and safety: the defaults for new tasks, a project's separation of duties and release
  // approval, and the way to its operating mode. Anyone who sees the project reads them; each form's own route decides
  // who may change it (an approver for the defaults and releases, an instance operator for the rules).
  async function approvalPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project, now } = ctx;
    const fast = who.via === "cookie" ? fastApprovalView(store, { by: who.name, now, projects: consoleProjects, visible }) : null;
    if (url.searchParams.get("fast") === "1") {
      response.setHeader("Cache-Control", "no-store");
      return respond(response, 200, "application/json", JSON.stringify({ fast }));
    }
    const projects = consoleProjects();
    const chosen = url.searchParams.get("repo") ?? project ?? projects[0] ?? "";
    if (chosen && !projects.includes(chosen)) return refuse(response, who, 403, "That project is outside your access.", "/settings/approval");
    const approvers = chosen === "" ? 0 : store.listApprovers().filter(one => { const account = store.accountOf(one.name); return account !== null && account.revokedAt === null && account.role === "approver" && store.accountCanAccess(one.name, chosen); }).length;
    const release = chosen === "" ? null : releaseApprovalSetting(store, chosen);
    const notice = { said: url.searchParams.get("said"), problem: url.searchParams.get("problem") };
    const csrf = who.via === "cookie" ? who.session.csrf : "";
    const releases = chosen !== "";
    const limited = restricted();
    const permission = store.permissionDefault(), quality = store.qualityDefault();
    const changed = (at: string | null, by: string | null) => at === null ? null : `Changed ${when(at)}${by === null ? "" : ` by ${by}`}`;
    const live = chosen === "" ? null : store.activeMode(chosen, now);
    const rulesView = chosen === ""
      ? { repo: "", name: "", rules: { notRequester: false, protectProject: false, protectedPaths: [], updatedBy: null, updatedAt: null }, canChange: false, approvers: 0, summary: "" }
      : (() => { const rules = store.approvalRules(chosen); return { repo: chosen, name: projectName(chosen), rules, canChange: who.via === "cookie" && store.isInstanceOperator(who.name), approvers, summary: rulesSummary(rules) }; })();
    const releaseView = !releases || release === null ? null : { repo: chosen, auto: release.auto, setBy: release.setBy, at: release.at, canChange: who.via === "cookie" && who.role === "approver" && !store.isDemo() && store.accountCanAccess(who.name, chosen) };
    return sendScreen(response, 200, settingsViewScreen("Approvals and safety", {
      kind: "settings-approval",
      computer: who.via === "cookie" && who.authority === "full" ? computerSettings(store, chosen, who.name, url.searchParams.get("computerProblem")) : null,
      fast,
      facts: {
        said: url.searchParams.get("fastResult"),
        problem: url.searchParams.get("fastProblem"),
        permission: limited ? null : { mode: permission.mode, canManage: who.role === "approver" && csrf !== "", changed: changed(permission.updatedAt, permission.updatedBy) },
        quality: limited ? null : { mode: quality.mode, canManage: who.role === "approver" && csrf !== "", changed: changed(quality.updatedAt, quality.updatedBy) },
      },
      projects: projects.map(repo => ({ repo, name: projectName(repo) })),
      chosen,
      rules: rulesView,
      release: releaseView,
      autoFinish: chosen === "" ? null : { repo: chosen, on: autoFinishSetting(store, chosen).on, fast: ownerMode(store, now) === "fast", canChange: releaseView?.canChange === true },
      mode: chosen === "" ? "Open a project to sign one" : live === null ? `${projectName(chosen)}: locked, approvals stay with people` : `${projectName(chosen)}: ${live.name} until ${when(live.absoluteExpiry)}`,
      advanced: { on: advancedShownNow(), modeActive: projects.some(repo => { try { return store.activeMode(repo, now) !== null; } catch { return true; } }), policy: policyInForce(store) },
      said: notice.said,
      problem: notice.problem,
    }, { chrome: chromeFor(chosen || project, "settings"), sensitive: true }));
  }
  // Sprint 8: Settings → Policy, the organisation policy and its history. Anyone signed in reads it; an instance operator changes it.
  async function policyPage(ctx: HandlerContext): Promise<void> {
    const { who } = ctx;
    const repos = consoleProjects();
    const toolNames = [...new Set(repos.flatMap(repo => store.projectTools(repo).map(one => one.name)))].sort();
    const policy = store.orgPolicy();
    const canChange = who.via === "cookie" && store.isInstanceOperator(who.name);
    const history = store.policyHistory(50);
    return areaScreen(ctx, "Policy", { group: "approval", lead: "Limits no task can go past, whatever its mode or approver.", sections: buildPolicySections(policy, history, canChange, toolNames) });
  }
  // Settings → Flows: the starter flows live under New flow → Starter flows now. This address (and a task's "Do this
  // every time…", ?starter=) lands there with the project, the starter asked about and how a switch went.
  async function flowsPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const projects = consoleProjects();
    const chosen = url.searchParams.get("repo") ?? project ?? projects[0] ?? "";
    if (chosen && !projects.includes(chosen)) return refuse(response, who, 403, "That project is outside your access.", "/settings");
    const query = new URLSearchParams({ group: "starters" });
    if (chosen) query.set("repo", chosen);
    for (const key of ["starter", "said", "problem"]) { const value = url.searchParams.get(key); if (value !== null) query.set(key, value.slice(0, 400)); }
    return redirect(response, `/flows/new?${query.toString()}`);
  }
  // Settings → Integrations: which integrations work. The list is the last checks; a render never waits on one.
  async function integrationsPage(ctx: HandlerContext): Promise<void> {
    const { response } = ctx;
    const who = browserCaller(ctx.who);
    if (!options.configDir) return refuse(response, who, 403, "An installation approver sees integrations.", "/settings");
    const list = integrations.list().filter(one => mayCheckIntegration(who.name, one.key));
    const sections = buildIntegrationsSections(list, integrations.checking, toolSecretStorage());
    const here = onePasswordTool() !== null, account = await hasServiceAccount(options.configDir).catch(() => false);
    if (here || account) sections.push(onePasswordSection(here, account));
    return areaScreen(ctx, "Integrations", { group: "system", lead: "Which connected services work.", sections }, "settings", false);
  }
  // v104: Settings → Monitoring, where the audit stream and traces go. An instance operator's page.
  async function monitoringPage(ctx: HandlerContext): Promise<void> {
    const { request, response } = ctx;
    const who = browserCaller(ctx.who);
    if (!options.configDir) return refuse(response, who, 403, "An instance operator sets up monitoring.", "/settings");
    const m = readMonitoring(options.configDir);
    const statusList = store.monitoringStatus();
    const head = store.ledgerHeadId();
    const origin = consoleOrigin(request.headers.host);
    return areaScreen(ctx, "Monitoring", { group: "system", lead: "Send the audit stream and traces to your own systems.", sections: buildMonitoringSections(m, statusList, head, origin) });
  }
  async function whatsNew(ctx: HandlerContext): Promise<void> {
    const view = whatsNewPage(packagedChangelog().versions, ctx.url.searchParams.get("before"), ctx.now.getUTCFullYear());
    return sendScreen(ctx.response, 200, viewScreen("What's new", { kind: "whats-new", view },
      { chrome: chromeFor(ctx.project, "settings") }));
  }

  // Settings → Updates: the installed version, three ways to update, the update's steps live, then What's new. An instance operator's page.
  async function updatesPage(ctx: HandlerContext): Promise<void> {
    const { url, response, project } = ctx;
    const who = browserCaller(ctx.who);
    const databaseFile = store.databaseFile();
    if (databaseFile === null) return refuse(response, who, 403, "An instance operator updates Toolroll.", "/settings");
    // A stalled update is released by the background pass, never by opening this page (docs/plans/get-side-effects.md).
    const status = runtimeUpdateStatus(dirname(databaseFile), clock());
    const statusSummary = restartCarryWords(status.expectedRestartSeconds, status.carryingOver, status.journal?.phase === "complete");
    if (url.searchParams.get("fragment") === "steps") return respond(response, 200, "text/html; charset=utf-8", status.journal ? updateStepsFragment(status.journal, status.running, statusSummary) : html`<div id="update-live" data-done="1"></div>`);
    const current = options.updates?.current ?? PACKAGE_VERSION;
    const canonical = updateStatus({ stateDir: dirname(databaseFile), current, now: clock() });
    const active = status.journal !== null && !runtimeUpdateTerminal(status.journal.phase);
    const journal = status.journal === null ? null : buildUpdateJournalView(status.journal, status.expectedRestartSeconds, status.carryingOver);
    if (url.searchParams.get("format") === "status") {
      return respond(response, 200, "application/json; charset=utf-8", JSON.stringify({
        done: !active,
        running: status.running,
        version: current,
        journal,
        expectedRestartSeconds: status.expectedRestartSeconds,
        carryingOver: status.carryingOver,
      }));
    }
    const checksOff = updateChecksOff(process.env, options.configDir ?? dirname(databaseFile)).off;
    const known = lastChecks.known<{ version: string } | { problem: string }>("release")?.value ?? null;
    const method = options.updates?.method ?? installMethod();
    const driftStr = runtimeDriftHere(current, method);
    const latest = active ? { version: current } : known ?? (checksOff ? { off: true as const } : { pending: true as const });
    const newerVersion = "version" in latest && latest.version !== current ? latest.version : null;
    const waiting = updateWaitingOf(dirname(databaseFile), run => store.stopQuiescenceProblem(run) !== null);
    return sendScreen(response, 200, settingsViewScreen("Updates", {
      kind: "settings-updates",
      view: {
        current,
        latest,
        method: method.kind,
        updateCommand: "",
        check: { on: !checksOff, canManage: true, byEnv: checksOff },
        workers: [],
        journal,
        running: status.running,
        // An earlier updater may have saved no headlines for this installation.
        whatsNew: status.whatsNew && {
          version: status.whatsNew.version,
          notes: (status.whatsNew.notes.length ? status.whatsNew.notes
            : headlines(packagedChangelog().releases, status.whatsNew.version)).slice(0, 3),
        },
        rollbackTo: canonical.rollbackTo,
        rollbackAttemptId: canonical.rollbackAttemptId ?? null,
        drift: driftStr === null ? null : { installed: newerVersion ?? current, running: current, message: driftStr },
        active,
        waiting: waiting === null ? null : { words: waiting.words, short: waiting.short },
        expectedRestartSeconds: status.expectedRestartSeconds,
        carryingOver: status.carryingOver,
      },
      said: url.searchParams.get("said"),
      problem: url.searchParams.get("problem"),
    }, { chrome: chromeFor(project, "settings"), sensitive: true }));
  }
  // v105: Settings → Retention, how long each kind of data is kept. An instance operator's page.
  async function retentionPage(ctx: HandlerContext): Promise<void> {
    const { now } = ctx;
    browserCaller(ctx.who);
    const periods = store.retentionPeriods();
    const chosen = Object.keys(store.retentionChosen()) as RetentionKind[];
    const plan = await retentionPlan(store, evidenceRoot, now);
    const lastSweep = lastSweepAt(store);
    return areaScreen(ctx, "Retention", { group: "system", lead: "How long each kind of data is kept.", sections: buildRetentionSections(periods, chosen, plan.counts, lastSweep) });
  }
  async function checkAppFolders(ctx: HandlerContext): Promise<void> {
    // A stale settings form can still reach this credential route. Keep its original
    // operator and session checks, without scanning or updating any app folders.
    const { who, response } = ctx;
    if (who.via !== "cookie" || who.authority !== "full" || who.role !== "approver") {
      return refuse(response, who, 403, "Only an operator can manage storage.", "/settings/storage");
    }
    const body = readForm(ctx.posted, CONSOLE_FORMS.appFolders);
    const stands = () => store.isInstanceOperator(who.name) && store.accountOf(who.name)?.generation === who.session.generation
      && sessions.holds(who.session) && sessions.savedNow(who.session) && sessionWithinLifetime(who.session, clock().getTime());
    const proved = store.transact(() => {
      if (!stands() || body.getAll("password").length > 1 || !authenticateCredential(who, body.get("password") ?? "").ok) return null;
      return true;
    });
    return refuse(response, who, proved ? 410 : 403, proved ? "Toolroll no longer blocks access to other apps’ files." : "Reload Storage to see the current settings.", "/settings/storage");
  }
  // Settings → Storage: what task checkouts use, cleaning up now (the preview behind the password), and when a
  // finished task's clean checkout goes by itself. An instance operator's page.
  async function storagePage(ctx: HandlerContext): Promise<void> {
    const { response, now } = ctx;
    const who = browserCaller(ctx.who);
    const databaseFile = store.databaseFile();
    if (databaseFile === null) return refuse(response, who, 403, "An instance operator looks after storage.", "/settings");
    const lead = "Task folders on this computer, and cleaning them up.";
    const measured = lastChecks.known<CheckoutPlan>("storage");
    if (measured === null) {
      return areaScreen(ctx, "Storage", { group: "system", lead, sections: [{
          id: "storage",
          title: "Task folders not measured yet",
          lead: "Toolroll measures the task folders in the background. Check now measures them at once.",
          items: [{ type: "form", form: { action: "/settings/storage/check", save: { label: "Check now", sm: true }, fields: [] } }],
        }] }, "settings", false);
    }
    const plan = { ...measured.value, cleanup: store.checkoutCleanup(), idle: checkoutIdle(store), lowDiskGb: checkoutLowDiskGb(store) };
    const sweep = { last: lastSweep(store), off: storageSweepOff(), schedule: sweepSchedule(store, now) };
    const measuredTime = new Date(measured.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    return areaScreen(ctx, "Storage", { group: "system", lead, sections: buildStorageSections(plan, sweep, landedSummary(store), measuredTime) });
  }
  // Settings → Projects → Pull requests: one project's setup.
  async function pullRequestsPage(ctx: HandlerContext): Promise<void> {
    const { who } = ctx;
    const known = [...new Set([...managedRepos(), ...store.knownRepos(), ...store.listProjects().map(one => one.path)])];
    const repo = projectForPage(ctx, "/settings/pull-requests", "Pull requests", known);
    if (repo === null || who.via !== "cookie") return;
    const publishing = publishingOf(store, repo);
    const canChange = who.role === "approver" && !store.isDemo();
    const check = publishing.on || !canChange ? null : lastChecks.known<Awaited<ReturnType<typeof checkPublishing>>>(`publishing:${repo}`)?.value ?? "unchecked";
    return areaScreen(ctx, "Pull requests", { group: "projects", lead: `How finished work in ${projectName(repo)} reaches GitHub.`, sections: buildPullRequestsSections(repo, projectName(repo), canChange, publishing, check) }, "projects");
  }
  // Settings → Projects → Checks: how much checks after each build, and the quick command beside the full one.
  async function checksPage(ctx: HandlerContext): Promise<void> {
    const { who } = ctx;
    const known = [...new Set([...managedRepos(), ...store.knownRepos(), ...store.listProjects().map(one => one.path)])];
    const repo = projectForPage(ctx, "/settings/checks", "Checks", known);
    if (repo === null || who.via !== "cookie") return;
    const quick = liveQuickCommand(store, repo);
    const canChange = who.role === "approver" && !store.isDemo();
    const level = projectCheckLevel(store, repo).level;
    const full = store.liveVerifyCommand(repo);
    const suggestions = quick === null && canChange ? lastChecks.known<QuickSuggestion[]>(`quick-checks:${repo}`)?.value ?? [] : [];
    const setup = ctx.url.searchParams.get("setup");
    const review = store.reviewSwitch(repo, clock());
    const batch = projectBatchChecks(store, repo).on;
    const fast = fastStartOn(store, repo);
    const needsPassword = who.authority === "local-owner" && store.accountOf(who.name)?.passwordSet !== true;
    const reviewChecks = listReviewChecks(store, repo);
    const sections = buildChecksSections(repo, canChange, level, full, quick, suggestions, review.on, batch, fast, needsPassword, reviewChecks);
    if (setup !== null && suggestions.length) {
      const section = sections.find(one => one.id === "quick-check")!;
      section.state = "";
      section.right = { items: [{ type: "actions", actions: [{ label: "Skip", variant: "ghost", href: safeReturn(setup) }] }] };
      return areaScreen(ctx, "Project setup", { group: "projects", lead: projectName(repo), sections: [section] }, "projects");
    }
    return areaScreen(ctx, "Checks", { group: "projects", lead: `What runs after each build in ${projectName(repo)}.`, sections }, "projects");
  }
  // Sprint 8: Settings → Backups, how the last backup went and the schedule. An instance operator's page.
  async function backupsPage(ctx: HandlerContext): Promise<void> {
    const { response, now } = ctx;
    const who = browserCaller(ctx.who);
    const databaseFile = store.databaseFile();
    if (databaseFile === null) return refuse(response, who, 403, "An instance operator looks after backups.", "/settings");
    const settings = store.backupSettings();
    const live = liveBackupState(store);
    const folder = backupFolderOf(settings, databaseFile);
    const runs = store.backupRuns(20);
    const liveFolder = liveFolderOf(live.settings, databaseFile);
    const newest = liveCopies(liveFolder, databaseTag(databaseFile))[0] ?? null;
    return areaScreen(ctx, "Backups", { group: "system", lead: "When and where the database is copied.", sections: buildBackupSections(settings, folder, defaultBackupFolder(databaseFile), runs, live, liveFolder, newest?.name ?? null, now) });
  }
  // v105: Settings → Data, where an instance operator downloads everything. The download is a POST with the password.
  async function dataPage(ctx: HandlerContext): Promise<void> {
    browserCaller(ctx.who);
    return areaScreen(ctx, "Data", { group: "system", heading: "Data export", lead: "Everything except secrets, as one download.", said: null, sections: [{
        id: "data-export",
        title: "Download data export",
        items: [
          { type: "note", text: "Includes projects, tasks, decisions, and settings as JSON. API keys, passwords, and tokens are excluded." },
          {
            type: "form",
            form: {
              id: "data-export-form",
              proof: "data",
              action: "/settings/data",
              download: true,
              native: true,
              save: { label: "Download export" },
              confirm: "Download data export",
              fields: [],
            },
          },
        ],
      }] });
  }
  // v100: Settings → Sign-in, the identity provider people sign in with. An instance operator's page.
  async function signInPage(ctx: HandlerContext): Promise<void> {
    const { request, response } = ctx;
    const who = browserCaller(ctx.who);
    if (!options.configDir) return refuse(response, who, 403, "An instance operator sets up sign-in.", "/settings");
    const origin = consoleOrigin(request.headers.host);
    const projects = consoleProjects().map(path => ({ path, name: projectName(path) }));
    const settings = ssoSettings();
    const linked = settings !== null && store.ssoIdentitiesOf(who.name).some(one => one.issuer.replace(/\/+$/, "") === settings.issuer);
    return areaScreen(ctx, "Sign-in", { group: "access", heading: "Sign-in with a provider", lead: "OpenID Connect sign-in for your team.", sections: buildSsoSections(settings, origin === null ? null : `${origin}${SSO_CALLBACK}`, projects, linked) });
  }
  /** Passwordless (docs/plans/passwordless.md): lowest-friction one-click approvals by default on solo installs, with opt-in extra password confirmation whenever wanted. */
  async function passwordlessPage(ctx: HandlerContext): Promise<void> {
    const { url } = ctx;
    browserCaller(ctx.who);
    const setting = passwordlessSetting(store);
    const said = url.searchParams.get("said"), problem = url.searchParams.get("problem");
    const since = setting.at === null ? null : `${setting.on ? "on" : "off"} since ${new Date(setting.at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}, by ${setting.setBy ?? "someone"}`;
    const on = sessionStandsIn(store);
    const solo = soloNow(store);
    return areaScreen(ctx, "Passwordless", { group: "access", heading: "Approval confirmation", lead: on
      ? "One-click approvals are active (the default on solo installs). Turn on extra password confirmation below whenever you want a second check."
      : "Extra password confirmation is on: routine approvals ask for your password again.", said, problem, sections: [{
        id: "passwordless",
        title: on ? "One-click approvals (lowest friction)" : "Extra password confirmation is on",
        ...(since === null ? (solo && on ? { state: " · default on this solo install" } : {}) : { state: ` · ${since}` }),
        lead: on
          ? "Your active browser session approves plans, merges, settings, budgets and terminals in one click, with no inline password prompt on cards. Turn on extra security below if you want approvals to ask for your password each time."
          : "Every routine approval, merge, setting and terminal asks for your password again (a typed password stays remembered on this computer for 1 hour for standard approvals). Switch back below for one-click approvals.",
        items: [
          { type: "bullets", title: "Always asks for your password", items: PASSWORDLESS_STILL_ASKS },
          { type: "note", text: PASSWORDLESS_TRADE },
          { type: "note", text: PASSWORDLESS_OTHERS },
          on
            ? { type: "form", form: { action: "/settings/passwordless", hidden: { action: "off" }, save: { label: "Require password on approvals" }, fields: [] } }
            : { type: "form", form: { id: "passwordless-form", proof: "passwordless-on", action: "/settings/passwordless", hidden: { action: "on" }, save: { label: "Use one-click approvals" }, confirm: "Use one-click approvals", fields: [] } },
        ],
      }] });
  }
  async function passwordlessSave(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.passwordless);
    const back = sayTo(response, "/settings/passwordless");
    const action = body.get("action");
    if (action === "off") {
      setPasswordless(store, false, who.name, now);
      return back("said", "Passwordless is off. Step-ups ask for your password again.");
    }
    if (action !== "on") return back("problem", "Choose on or off.");
    // Turning it on is a credential act: a password typed now (or a one-use provider re-check), never a session.
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to turn Passwordless on.");
    setPasswordless(store, true, who.name, now);
    return back("said", "Passwordless is on. Approvals need no password now; changes that add a way in still ask.");
  }
  async function knowledgePage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const projects = consoleProjects();
    const chosen = url.searchParams.get("repo") ?? project ?? projects[0] ?? "";
    if (chosen && (!projects.includes(chosen) || !visible(chosen))) return refuse(response, who, 403, "That project is outside your access.", "/settings/knowledge");
    const projectChoices = projects.map(repo => ({ repo, name: projectName(repo) }));
    if (chosen && url.searchParams.has("version")) {
      try {
        const revision = Number(url.searchParams.get("version"));
        const view = knowledgeView(store, chosen, who.name);
        const selectedKnowledge = knowledgeVersion(store, chosen, who.name, revision);
        return sendScreen(response, 200, settingsViewScreen("Knowledge history", {
          kind: "settings-knowledge",
          mode: "history",
          projects: projectChoices,
          history: {
            repo: chosen,
            repoName: projectName(chosen),
            selected: { revision, instructions: selectedKnowledge.instructions },
            versions: (view.history ?? []).map((h: { revision: number; at?: string; actor?: string; summary?: string }) => ({
              revision: h.revision,
              at: h.at ?? "",
              actor: h.actor ?? "",
              summary: h.summary ?? `Revision ${h.revision}`,
            })),
          },
          said: null,
          problem: null,
        }, { chrome: chromeFor(chosen, "settings") }));
      } catch {
        return sendScreen(response, 200, settingsViewScreen("Knowledge", {
          kind: "settings-knowledge",
          mode: "result",
          projects: projectChoices,
          result: { title: "Knowledge", text: "That revision is unavailable.", backHref: `/settings/knowledge?repo=${encodeURIComponent(chosen)}`, backLabel: "Back to Knowledge" },
          said: null,
          problem: null,
        }, { chrome: chromeFor(chosen, "settings") }));
      }
    }
    let viewData: KnowledgeViewData | undefined;
    let errMsg: string | null = null;
    if (chosen) {
      try {
        const query = (url.searchParams.get("q") ?? "").slice(0, 1000);
        const mode = url.searchParams.get("mode") === "impact" ? "impact" : "search";
        viewData = buildKnowledgeViewData(store, chosen, who.name, projectName(chosen), dirname(evidenceRoot), query, mode);
      } catch {
        errMsg = "Project knowledge is unavailable. Reload to retry.";
      }
    }
    return sendScreen(response, 200, settingsViewScreen("Knowledge", {
      kind: "settings-knowledge",
      mode: viewData ? "main" : "result",
      projects: projectChoices,
      ...(viewData ? { view: viewData } : { result: { title: "Knowledge", text: errMsg ?? "Add a project to keep its knowledge here.", backHref: "/projects", backLabel: "Open Projects" } }),
      errorMessage: errMsg,
      said: url.searchParams.get("saved") === "1" ? "Saved for future tasks." : url.searchParams.get("said"),
      problem: url.searchParams.get("problem"),
    }, { chrome: chromeFor(chosen || project, "settings") }));
  }
  async function learningPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const projects = consoleProjects();
    const chosen = url.searchParams.get("repo") ?? project ?? projects[0] ?? "";
    if (chosen && (!projects.includes(chosen) || !visible(chosen))) return refuse(response, who, 403, "That project is outside your access.", "/settings/learning");
    const projectChoices = projects.map(repo => ({ repo, name: projectName(repo) }));
    let data: LearningViewData | null = null;
    let errMsg: string | null = null;
    if (chosen) {
      try {
        data = buildLearningViewData(store, evidenceRoot, chosen, who.name, projectName(chosen), Math.max(0, Number(url.searchParams.get("before")) || 0), clock());
      } catch {
        errMsg = "Learning is unavailable. Reload to retry. Task results are unchanged.";
      }
    } else {
      errMsg = "No project is available.";
    }
    return sendScreen(response, 200, settingsViewScreen("Learning", {
      kind: "settings-learning",
      view: data,
      projects: projectChoices,
      errorMessage: errMsg,
      reloadHref: `/settings/learning${chosen ? `?repo=${encodeURIComponent(chosen)}` : ""}`,
      said: url.searchParams.get("said"),
      problem: url.searchParams.get("problem"),
    }, { chrome: chromeFor(chosen || project, "settings") }));
  }
  // Settings → Lead (onboarding): what runs the lead in one line, and the full form under Advanced.
  async function leadPage(ctx: HandlerContext): Promise<void> {
    const { url, response, now, project } = ctx;
    const who = browserCaller(ctx.who);
    const config = store.getChatConfig();
    const { effortsFor, models, display } = leadCatalog(providerHome);
    const shown = display(config);
    const codexModels = modelOptions(store, "codex", now, providerHome, models);
    const facts: LeadFormFacts = {
      keyFacts: (["anthropic-api", "openrouter-api"] as const).map(one => {
        const found = chatKeyFor(one);
        return { provider: one, state: found === null ? "none" : found.source, tail: found === null || found.source === "environment" ? null : redactToken(found.key) };
      }),
      openrouterModels: chatCatalogKnown()?.map(one => one.id) ?? null,
      liveModels: [...modelOptions(store, "claude", now, providerHome), ...codexModels],
      claudeEfforts: effortsFor("claude-subscription", "opus"),
      codexEfforts: Object.fromEntries(codexModels.map(({ value }) => [value, effortsFor("codex-subscription", value)])),
      csrf: who.session.csrf,
      returnTo: "/settings/lead",
    };
    const keyWords = facts.keyFacts.map(one => one.state === "none" ? `${one.provider}: none yet` : one.state === "environment" ? `${one.provider}: from the environment` : `${one.provider}: stored ${one.tail ?? ""}`.trim()).join(" · ");
    const subagents = store.subagents(consoleProjects().filter(repo => store.accountCanAccess(who.name, repo))).map(one => ({
      id: one.id,
      name: labelOf(one),
      role: projectName(one.repo),
      model: "",
      status: one.state === "paused" ? "Paused" : "Active",
    }));
    const modelsList = [...new Set(["default", ...(facts.liveModels ?? []).map(m => m.value), ...(facts.openrouterModels ?? []), ...(config === null ? [] : [config.model])])];
    const signedIn = runtime.localSignIn?.states.claude === "connected" ? "Claude Code" : runtime.localSignIn?.states.codex === "connected" ? "Codex" : null;
    return sendScreen(response, 200, settingsViewScreen("Lead", {
      kind: "settings-lead",
      data: {
        facts,
        current: config === null ? null : { provider: config.provider, model: config.model, effort: shown?.effort ?? null, effortUnavailable: shown?.effortUnavailable === true, weeklyCeilingMicrousd: config.weeklyCeilingMicrousd, dailyTurns: config.dailyTurns },
        signedIn,
        command: agentSignInCommand(),
        words: leadWords(),
        subscription: config !== null && isSubscriptionChatProvider(config.provider),
        models: modelsList,
        modelLabels: (facts.liveModels ?? []).map(m => [m.value, m.label] as const),
        keyWords,
        subagents,
        subagentMode: url.pathname === "/settings/lead/subagents",
        promises: openCommitments(store, who.name, 50).map(one => ({ id: one.id, what: one.what, when: conditionWords(store, one.condition), until: one.expiresAt })),
        // Name and persona, what the lead knows about this person, and quick answers (each saved line says so once).
        identity: leadIdentityOf(store, who.name),
        saved: url.searchParams.get("saved"),
        about: aboutYouOf(store, who.name),
        quick: { on: leadQuickAnswersOn(store), model: leadModelName(quickLeadModel(store)), canChange: who.role === "approver" && store.isInstanceOperator(who.name) },
        // Two different OpenRouter keys saved (openrouter-key.ts): one line and a choice, for an instance operator.
        openrouterConflict: openRouterKeyConflict({ ...(options.configDir === undefined ? {} : { configDir: options.configDir }), home: providerHome }),
        compareEval: compareViewDataOf(loadCompareReports(compareReportsPath(store.databaseFile()))),
      },
      said: url.searchParams.get("said"),
      problem: url.searchParams.get("problem"),
    }, { chrome: chromeFor(project, "settings"), sensitive: true }));
  }
  /** A chat app's own page (ChatAppPageView); Teams, Discord and Slack keep their settings in the config folder. */
  const chatAppPage = (title: string, data: (ctx: HandlerContext, name: string, dir: string) => ChatAppViewData, needsDir = true) => async (ctx: HandlerContext): Promise<void> => {
    const who = browserCaller(ctx.who);
    if (needsDir && !options.configDir) return refuse(ctx.response, who, 403, `An installation approver can connect ${title}.`, "/settings");
    return sendScreen(ctx.response, 200, settingsViewScreen(title, { kind: "settings-chat-app", data: data(ctx, who.name, options.configDir ?? ""), said: null, problem: null }, { chrome: chromeFor(ctx.project, "settings"), sensitive: true }));
  };
  const telegramPage = chatAppPage("Telegram", (ctx, name) => buildTelegramViewData(store, options.telegramTokenFile === undefined ? null : loadBotToken(process.env, options.telegramTokenFile)?.botId ?? null, name, ctx.now), false);
  const teamsPage = chatAppPage("Teams", (_, name, dir) => buildTeamsViewData(store, dir, name, options.publicUrl ?? null));
  const discordPage = chatAppPage("Discord", (_, name, dir) => buildDiscordViewData(store, dir, name));
  const slackPage = chatAppPage("Slack", (_, name, dir) => buildSlackViewData(store, dir, name));
  async function slackManifest(ctx: HandlerContext): Promise<void> {
    const { who, response } = ctx;
    if (!options.configDir) return refuse(response,who,403,"An installation approver can connect Slack.","/settings");
    response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Content-Disposition":'attachment; filename="toolroll-slack.json"',"Cache-Control":"no-store"});
    response.end(JSON.stringify(SLACK_MANIFEST,null,2));return;
  }
  async function settingsHome(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response, now, project } = ctx;
    // The overview and its group pages (docs/plans/settings-revamp.md §3): one handler reads the facts once and draws
    // the page asked for; each section's form posts to its own route, which proves the act again.
    const group: SettingsGroup = GROUP_PATHS[url.pathname] ?? "hub";
    const minimal = options.telegramTokenFile === undefined || restricted();
    const csrf = who.via === "cookie" ? who.session.csrf : "";
    const operator = who.via === "cookie" && store.isInstanceOperator(who.name);
    const existing = options.telegramTokenFile === undefined ? null : loadBotToken({}, options.telegramTokenFile);
    const hasEnv = (envValue(process.env, "TELEGRAM_TOKEN") ?? "") !== "";
    const messaging =
      options.configDir === undefined || minimal
        ? null
        : effectivePrimary(process.env, options.configDir, options.telegramTokenFile !== undefined && loadBotToken(process.env, options.telegramTokenFile) !== null);
    const push = minimal || csrf === "" ? null : {
      // The section lights only where a secure context exists: the stated
      // public origin, or localhost development (arc 3 finding 2).
      available: options.publicUrl !== undefined || (request.headers.host ?? "").startsWith("localhost") || (request.headers.host ?? "").startsWith("127.0.0.1"),
      devices: store.listPushSubscriptions(who.name).filter(one => one.retiredAt === null || one.retiredReason === "gone")
        .map(one => ({ id: one.id, words: `${one.uaWords} · since ${when(one.createdAt)}`, state: one.retiredAt !== null ? "expired" as const : one.consecutiveFailures >= 20 ? "failing" as const : "ok" as const, removable: one.retiredAt === null })),
    };
    const providerKeys = who.role !== "approver" || minimal || csrf === ""
      ? null
      // ACP agents sign in their own way; Toolroll keeps no key for them, so the key list holds only the others.
      : await Promise.all(PROVIDER_IDS.filter(isKeyedProvider).map(async provider => {
          const key = keyStatus(provider, providerHome), connection = connectionKnown(provider) ?? undefined;
          const mode = readAuthMode(provider, providerHome) === "api-key" ? "api-key" as const : "subscription" as const;
          const ambient = (process.env[PROVIDER_KEY_ENV[provider]] ?? "") !== "";
          const name = ASSISTANTS[provider]?.name ?? provider;
          const status = connection !== undefined && connection.state === "connected"
            ? { tone: "ok" as const, words: [connectionWords(connection), connection.plan].filter(Boolean).join(" · ") }
            : mode === "subscription"
              ? { tone: connection === undefined ? "neutral" as const : "warn" as const, words: connection === undefined ? "Uses its own sign-in" : connectionWords(connection) }
              : connection?.state === "key-works" ? { tone: "ok" as const, words: "API key works" } : connection?.state === "key-refused" ? { tone: "warn" as const, words: "API key refused" }
              : key.set ? { tone: "ok" as const, words: "API key saved" } : ambient ? { tone: "ok" as const, words: "Key from this computer’s environment" } : { tone: "off" as const, words: "Not set up" };
          // Two different OpenRouter keys saved (openrouter-key.ts): said once here, chosen in Settings → Lead.
          const conflict = provider === "openrouter" && openRouterKeyConflict({ ...(options.configDir === undefined ? {} : { configDir: options.configDir }), home: providerHome });
          if (conflict) Object.assign(status, { tone: "warn", words: "Two different keys are saved. This one is used; choose one in Settings → Lead" });
          // OpenRouter refused /credits with this key and no management key is saved (subscription-usage.ts).
          const databaseFile = store.databaseFile();
          const creditsHint = provider === "openrouter" && (key.set || ambient) && databaseFile !== null && openRouterCreditsNeedManagementKey(databaseFile)
            && readOpenRouterManagementKey({ home: providerHome }) === null;
          return {
            ...(creditsHint ? { hint: OPENROUTER_CREDITS_HINT } : {}),
            provider, name, tone: status.tone, words: status.words,
            connection: connection === undefined ? null : { words: connectionWords(connection), facts: [connection.email, connection.plan, connection.method].filter(Boolean).join(" · ") },
            usage: `${mode === "subscription" ? "Uses its own sign-in, so no API-key spend" : "Uses the API key"} · ${key.set ? `key stored${key.updatedAt === null ? "" : ` ${key.updatedAt.slice(0, 10)}`}` : ambient ? "key in this server's environment" : "no key stored"}`,
            envName: PROVIDER_KEY_ENV[provider], subscriptionCapable: SUBSCRIPTION_CAPABLE[provider], mode, set: key.set,
          };
        }));
    const telegramBot = options.telegramTokenFile === undefined ? null : loadBotToken(process.env, options.telegramTokenFile);
    const digest = telegramBot === null || minimal ? null : (() => {
      const cadence = store.telegramDigest();
      return { everyMs: cadence.everyMs, held: store.countRoutinePending() };
    })();
    const chosen = minimal || csrf === "" ? null : store.notificationPreference(who.name);
    const system = group === "system"
      ? systemVersion({ installation: !minimal, operator, via: who.via }, PACKAGE_VERSION, () => settingsUpdates(who.name, csrf), runtimeDriftNow)
      : { version: null, updates: null };
    const lastBackup = operator ? store.backupRuns(1)[0] ?? null : null;
    const accounts = minimal || !operator ? null : store.accountFacts().filter(one => one.revokedAt === null);
    const passwordless = minimal ? null : sessionStandsIn(store);
    const facts: SettingsFacts = {
      name: who.name, approver: who.role === "approver", operator, browser: who.via === "cookie", installation: !minimal,
      said: url.searchParams.get("said"), problem: url.searchParams.get("problem"),
      theme: requestContext.getStore()?.theme ?? "system", accent: requestContext.getStore()?.accent ?? DEFAULT_ACCENT,
      ...system,
      permission: minimal ? null : (() => { const one = store.permissionDefault(); return { mode: one.mode, canManage: who.role === "approver" && csrf !== "", changed: one.updatedAt === null ? null : `Changed ${when(one.updatedAt)}${one.updatedBy === null ? "" : ` by ${one.updatedBy}`}` }; })(),
      quality: minimal ? null : (() => { const one = store.qualityDefault(); return { mode: one.mode, canManage: who.role === "approver" && csrf !== "", changed: one.updatedAt === null ? null : `Changed ${when(one.updatedAt)}${one.updatedBy === null ? "" : ` by ${one.updatedBy}`}` }; })(),
      providers: providerKeys,
      workers: minimal ? null : settingsWorkers(store, now),
      firstResult: system.version === null ? null : (() => {
        // The installation fact: when the first Ready result arrived, measured from the first account.
        const at = store.firstSuccessAt(now), since = store.installationStartedAt();
        return at === null || since === null ? null : firstResultWords(since, at);
      })(),
      chat: chosen === null ? null : { mode: chosen.mode, digestAt: chosen.digestAt, screenshots: chosen.screenshots, projects: notificationProjects(store, who.name) },
      messaging,
      push,
      digest: digest === null || csrf === "" || chosen?.mode === "quiet" ? null : { every: digest.everyMs === null ? "off" : String(Math.round(digest.everyMs / 60_000)), held: digest.everyMs === null ? null : `${digest.held} routine update${digest.held === 1 ? "" : "s"} held` },
      telegram: {
        // The installation's bot: no part of it (not even its id or last characters) for a project-limited account.
        state: minimal ? "" : hasEnv ? "from the environment" : existing === null ? "not set" : "saved",
        current: minimal ? "" : hasEnv ? `set in the environment (${TOKEN_ENV}), which takes precedence over anything saved here` : existing === null ? "not set" : `saved: ${redactToken(existing.token)} (bot ${existing.botId})`,
        delivery: minimal ? null : telegramDeliveryWords(store, telegramBot), failing: !minimal && telegramTrouble(store, telegramBot),
      },
      email: who.role === "approver" && csrf !== "" && !minimal ? (() => {
        // v87: the mail server flows send email through; the password is never shown back.
        // v89: where Inbox triggers read it, and a connected Google account (its client secret is never shown back either).
        const email = readEmailSettings(options.configDir ?? null), google = (() => { try { return readGoogleMail(options.configDir ?? null); } catch { return null; } })(), origin = consoleOrigin(request.headers.host);
        const googleView = { connected: googleConnected(options.configDir ?? null)?.address ?? null, clientId: google?.clientId ?? "", redirect: origin === null ? null : `${origin}${GOOGLE_CALLBACK}` };
        return email === null ? { set: false, host: "", port: 587, secure: false, user: "", from: "", imapHost: "", imapPort: 993, google: googleView }
          : { set: true, host: email.host, port: email.port, secure: email.secure, user: email.user, from: email.from, imapHost: email.imap?.host ?? "", imapPort: email.imap?.port ?? 993, google: googleView };
      })() : null,
      phone: who.via === "cookie" && !minimal ? phoneSetup(who) ?? null : null,
      projects: consoleProjects().map(repo => ({ repo, name: projectName(repo) })),
      people: accounts === null ? null : { approvers: accounts.filter(one => one.role === "approver").map(one => one.name), viewers: accounts.filter(one => one.role !== "approver").map(one => one.name), invites: store.openInvites(now).length },
      passwordless,
      sso: operator ? (() => { try { const sso = ssoSettings(); return sso === null ? null : sso.label ?? "your identity provider"; } catch { return null; } })() : null,
      access: { sessions: store.webSessions(who.name).length, tokens: store.apiTokens(who.name).filter(one => one.revokedAt === null && Date.parse(one.expiresAt) > now.getTime()).length },
      local: (() => {
        const mode = localModeOf(store);
        if (mode === null || !mode.enabled || who.via !== "cookie") return null;
        return { owner: who.authority !== "full", passwordSet: store.accountOf(who.name)?.passwordSet === true, canTurnOff: who.authority === "full" && operator };
      })(),
      advanced: { on: requestContext.getStore()?.advanced !== false, canChange: who.via === "cookie" },
      // The folder Toolroll adds projects from, read only: shown to whoever may see installation settings.
      projectsFolder: restricted() || runtime.unscopedMode ? null
        : { folders: runtime.ceiling.roots.map(path => ({ path, shown: shortPathOf(path) })) },
      backup: backupFacts(lastBackup),
    };
    return sendScreen(response, 200, settingsViewScreen(groupTitle(group), {
      kind: "settings-home",
      group,
      facts,
    }, { chrome: chromeFor(project, "settings"), sensitive: true }));
  }
  // A person says a provider's sign-in works again: its sign-in pause
  // lifts, its tasks may start, and one short message says so.
  async function providerResume(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const provider = url.pathname.split("/")[2]!;
    if (!isProviderId(provider)) return refuse(response, who, 400, "unknown provider", "/");
    if (who.role !== "approver") return refuse(response, who, 403, "Only an operator can resume an agent's work.", "/");
    const body = readForm(ctx.posted, CONSOLE_FORMS.resumeTasks);
    if (body.has("shown") || body.has("task")) {
      if (who.via !== "cookie" || who.authority === "local-owner" || store.isDemo() ||
          !applyRecovery(store, body.get("task") ?? "", who.name, clock(), "resume", body.get("shown") ?? "", visible, provider))
        return refuse(response, who, 409, changedRequest, "/");
      return redirect(response, "/");
    }
    liftAuthPause(store, provider, "person", who.name, clock());
    return redirect(response, "/");
  }
  // The update notice is dismissed per browser and per version: a newer release shows it again.
  // Cockpit B2: Forget — nothing verified on this session before now counts as fresh (a CSRF-checked post, like every act).
  async function forgetPassword(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.forgetPassword);
    if (who.via === "cookie") { who.session.freshFloor = Date.now(); delete who.session.passwordAt; delete who.session.ssoReauthAt; delete who.session.ssoNowAt; }
    return redirect(response, safeReturn(body.get("return") ?? "/"));
  }
  async function updatesDismiss(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.updatesDismiss);
    const version = body.get("version") ?? "";
    if (!/^[0-9A-Za-z.-]{1,60}$/.test(version)) return refuse(response, who, 400, "Choose a version to dismiss.", "/settings/system#updates");
    response.setHeader("Set-Cookie", `so-update-seen=${version}; SameSite=Lax; Path=/; Max-Age=31536000`);
    if (body.get("quiet") === "1") { response.writeHead(204); response.end(); return; }
    return redirect(response, safeReturn(body.get("return") ?? "/settings/system#updates"));
  }
  // The daily check's switch: an installation setting, so an operator's. (Its own address: POST /settings/updates starts an update.)
  async function updatesChecks(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.updatesChecks);
    if (options.configDir === undefined) return refuse(response, who, 404, "Updates are not set up on this console.", "/settings");
    if (!store.isInstanceOperator(who.name)) return refuse(response, who, 403, "Only an operator can change update checks.", "/settings/system#updates");
    const on = body.get("check") === "on";
    setUpdateChecks(options.configDir, on);
    return redirect(response, `/settings/system?said=${encodeURIComponent(on ? "Toolroll looks for a newer version once a day." : "Update checks are off.")}#updates`);
  }
  async function skillsRevise(ctx: HandlerContext): Promise<void> {
    const { response, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.skillsRevise);
    try {
      const run=Number(body.get('run')),source=skillTestResult(store,run,who.name);
      if(!source||!visible(source.repo)||body.get('repo')!==source.repo||(['run','repo','nonce','feedback'] as const).some(k=>body.getAll(k).length!==1))return refuse(response,who,403,'That skill test is outside your access.','/settings/skills');
      try{const revision=reviseSkillTest(store,{run,actor:who.name,feedback:body.get('feedback')??'',nonce:body.get('nonce')??''},clock());return redirect(response,`/t/${encodeURIComponent(revision.id)}`);}
      catch(error){return sendScreen(response,409,settingsViewScreen('Revise skill test',{
        kind:'settings-skills',
        mode:'error',
        repo:source.repo,
        projectName:projectName(source.repo),
        projects:consoleProjects().map(r=>({repo:r,name:projectName(r)})),
        errorText:error instanceof Error?error.message:'The test could not be created.',
        said:null,
        problem:null,
      },{chrome:chromeFor(source.repo,'settings')}));}
    } catch {return refuse(response,who,409,'The source test could not be verified. Open its result and try again.','/settings/skills');}
  }
  const skillsAct = (op: "import" | "change") => async (ctx: HandlerContext): Promise<void> => {
    const { response, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.skillsChange);
    const repo=body.get('repo')??'',back=`/settings/skills?repo=${encodeURIComponent(repo)}`;
    if (!visible(repo)||!consoleProjects().includes(repo)) return refuse(response,who,403,'That project is outside your access.','/projects');
    if ([...new Set(body.keys())].some(k=>body.sent.getAll(k).length!==1)) return refuse(response,who,400,'Invalid skills form.',back);
    try {
      const view=skillsView(store,repo,who.name);
      if(body.get('identity')!==view.identity||body.get('revision')!==String(view.revision)) throw Error('Skills changed in another window. Review the current selection and try again.');
      if(op==='import') {
        const method=body.get('method');let files:SkillFile[],source:string;
        if(method==='paste'){files=[{path:'SKILL.md',base64:Buffer.from(body.get('content')??'').toString('base64')}];source='Pasted SKILL.md';}
        else if(method==='folder'){files=JSON.parse(body.get('files')??'[]') as SkillFile[];source='Uploaded local folder';}
        else if(method==='github'){const imported=await githubSkill(body.get('url')??'');files=imported.files;source=imported.source;}
        else throw Error('Choose how to add the skill.');
        const skill=importSkill(store,repo,who.name,files,source,clock());return redirect(response,`${back}&skill=${skill.sha}#skill-${skill.sha}`);
      }
      const action=body.get('action');
      if(action==='test'){const task=testSkill(store,{repo,actor:who.name,sha:body.get('sha')??'',sample:body.get('sample')??'',nonce:body.get('nonce')??''},clock());return redirect(response,`/t/${encodeURIComponent(task.id)}`);}
      if(action!=='enable'&&action!=='disable'&&action!=='restore')throw Error('Choose a supported skills action.');
      changeSkills(store,{repo,actor:who.name,identity:view.identity,revision:view.revision,action,sha:body.get('sha')??'',restore:Number(body.get('restore'))},clock());
      return redirect(response,`${back}&saved=1`);
    } catch(error) {
      const message=error instanceof Error?error.message:'Skills could not be saved. Try again.';
      return skillsScreen(ctx, repo, { problem: message, ...(op === "import" && body.get("method") === "paste" ? { pasteDraft: body.get("content") ?? "" } : {}) }, 409);
    }
  };
  // v105: set or remove a monthly budget. An instance operator, with a step-up; the ledger keeps before → after. The
  // amount is checked before the password (nothing is written before the password is proved), so a refused amount
  // shows next to its field with the person's draft kept.
  async function spendBudget(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.spendBudget);
    const targetField = body.get("target") ?? "";
    const remove = body.get("action") === "remove";
    const draft = { usd: body.get("usd") ?? "", stop: body.get("stop") === "1" ? "1" : "0" };
    const done = (words: string) => redirect(response, `/spend?said=${encodeURIComponent(words)}`);
    const refused = (words: string, field?: "usd") => redirect(response, `/spend?${new URLSearchParams({ edit: targetField === "" ? "new" : targetField, ...draft, ...(field ? { field } : {}), problem: words }).toString()}`);
    const target = /^(installation|project|person|subagent):(.+)$/.exec(targetField);
    if (target === null) return refused("Choose what the limit is for. Nothing changed.");
    const scope = target[1] as "installation" | "project" | "person" | "subagent", key = target[2]!;
    const known = scope === "installation" ? key === "*"
      : scope === "project" ? consoleProjects().includes(key)
      : scope === "person" ? store.accountFacts().some(one => one.name === key && one.revokedAt === null)
      : store.subagents([...new Set([...managedRepos(), ...store.knownRepos()])]).some(one => String(one.id) === key);
    if (!known) return refused("That isn't a project, person or subagent here. Nothing changed.");
    const dollars = Number((body.get("usd") ?? "").replace(/[$,\s]/g, ""));
    if (!remove && (!Number.isFinite(dollars) || dollars < 1 || dollars > 10_000_000)) return refused("Use a whole number of dollars, at least $1, like 40. Nothing changed.", "usd");
    if (!authenticateApprover(who, body.get("password") ?? "").ok) return refused("That password didn't match. Nothing changed.");
    const label = budgetLabel({ scope, key }).replace(/'s$/, "");
    if (remove) {
      const existing = store.budgets().find(one => one.scope === scope && one.key === key);
      if (existing === undefined || !store.removeBudget(existing.id, who.name, now)) return refused("That limit is already gone. Nothing changed.");
      return done(`${label}: limit removed.`);
    }
    const saved = store.setBudget({ scope, key, limitMicrousd: Math.round(dollars) * 1_000_000, hardStop: body.get("stop") === "1" }, who.name, now);
    return done(`${label}: ${spendUsd(saved.limitMicrousd)} a month${saved.hardStop ? ", new API work pauses at the limit" : ", alerts only"}.`);
  }
  // Settings → Project → Builds at once: an approver for the project sets it; the ledger keeps before → after.
  async function projectConcurrency(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectConcurrency);
    const repo = body.get("repo") ?? "";
    const known = consoleProjects();
    if (!known.includes(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    if (who.via !== "cookie" || who.role !== "approver" || !store.accountCanAccess(who.name, repo)) return refuse(response, who, 403, "An approver for this project sets how many tasks build at once.", "/settings/project");
    const back = sayTo(response, `/settings/project?repo=${encodeURIComponent(repo)}`);
    const n = parseProjectConcurrency(body.get("concurrency") ?? "");
    if (n === null) return back("problem", "Builds at once is a whole number from 1 to 64. Nothing changed.");
    const databaseFile = store.databaseFile();
    if (databaseFile === null) return back("problem", "This database keeps no settings files. Nothing changed.");
    const changed = saveProjectConcurrency(databaseFile, repo, n);
    store.recordProjectConcurrency(who.name, repo, changed.before, changed.after, now);
    store.bumpWake();
    return back("said", changed.before === changed.after ? "Nothing changed." : `Saved. Up to ${n} at once.`);
  }
  async function projectLiveView(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectLiveView);
    const path = body.get("repo");
    const act = body.get("act");
    if (path === null || ["repo", "act", "password", "nonce"].some(key => posted.getAll(key).length > 1)) {
      return refuse(response, who, 400, "Reload Settings and try again.", "/settings");
    }
    const repo = path === "" ? null : path;
    const canChange = () => who.via === "cookie" && who.role === "approver" && !store.isDemo() &&
      (repo === null ? store.isInstanceOperator(who.name) && (act !== "all-on" || canSetCommandDefault(store, who.name, clock())) :
        consoleProjects().includes(repo) && visible(repo) && store.accountCanAccess(who.name, repo));
    if (who.via !== "cookie" || !canChange()) return refuse(response, who, 403, "You can’t change this setting.", "/settings");
    const back = sayTo(response, repo === null ? "/settings/general" : `/settings/project?repo=${encodeURIComponent(repo)}`);
    const inherit = act === "inherit-on" || act === "inherit-off";
    const on = act === "on" || act === "inherit-on" || act === "all-on";
    const unchecked = act === null && !!body.get("nonce");
    if (repo === null ? act !== "all-on" && act !== "all-off" && act !== "dismiss" && !unchecked : !inherit && act !== "on" && act !== "off") {
      return back("problem", "That change isn't available.");
    }
    if (on) {
      if (!consumeApprovalNonce(body.get("nonce") ?? "", who.name, LIVE_VIEW_CONSENT, liveViewConsentDigest(repo, inherit))) return back("problem", "That form was already used or is out of date. Try again from this page.");
      if (who.authority === "local-owner" && store.accountOf(who.name)?.passwordSet === false) return back("problem", localOwnerRefusal(false, "/").message);
      if (!authenticateCredential(who, body.get("password") ?? "", repo).ok) return back("problem", "Enter your Toolroll password to show commands.");
    }
    const saved = store.transact(() => {
      if (!canChange() || store.accountOf(who.name)?.generation !== who.session.generation || !sessions.holds(who.session)
          || !sessions.savedNow(who.session) || !sessionWithinLifetime(who.session, clock().getTime())) return null;
      if (act === "dismiss") return dismissCommandNotice(store, who.name, body.get("nonce") ?? "", now) ? { said: "Dismissed." } : null;
      if (inherit && commandDefaultOn(store, clock()) !== on) return null;
      return setLiveCommands(store, { repo, commands: inherit ? null : on, by: who.name, via: "the console" }, now);
    });
    return saved ? back("said", saved.said) : back("problem", "Settings or access changed. Reload and try again.");
  }
  // Settings → Project → Network (egress.ts): what the project's builds may reach. An approver for the project changes it
  // with their password typed now; the ledger keeps before → after. New scopes use it; approved ones keep theirs.
  async function projectNetwork(ctx: HandlerContext): Promise<void> {
    if (process.platform !== "win32") return refuse(ctx.response, ctx.who, 410, "Toolroll no longer uses this setting.", "/settings/project");
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectNetwork);
    const repo = body.get("repo") ?? "";
    if (!consoleProjects().includes(repo) || !visible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    if (who.via !== "cookie" || who.role !== "approver" || store.isDemo() || !store.accountCanAccess(who.name, repo)) return refuse(response, who, 403, "An approver for this project changes what its builds may reach.", "/settings/project");
    const back = sayTo(response, `/settings/project?repo=${encodeURIComponent(repo)}`, "#network");
    // An agent's request: only the server's terms apply (agent-network-request.ts), bound to the digest the page showed;
    // the posted mode, hosts and local are never read on that road.
    const request = body.get("request") ?? "";
    const hosts = request !== "" ? [] : (body.get("hosts") ?? "").split(/[\s,]+/).filter(Boolean).map(normalizeHost);
    if (hosts.some(one => one === null)) return back("problem", "A host is a name like api.stripe.com or *.stripe.com: no address, port or path. Nothing changed.");
    if (hosts.length > MAX_NETWORK_HOSTS) return back("problem", `A project lists at most ${MAX_NETWORK_HOSTS} hosts. Nothing changed.`);
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to change what builds may reach.");
    if (request !== "") {
      const approved = approveNetworkRequest(store, { id: request, repo, digest: body.get("digest") ?? "", by: who.name, now });
      return back(approved.ok ? "said" : "problem", approved.ok ? `Approved the agent's request.${waitingWords(approved.waiting)}` : approved.problem);
    }
    // One transaction: the setting, and each idle task in the project re-filed on it, waiting for the same Approve.
    const { changed, waiting } = store.transact(() => {
      const changed = store.setProjectNetwork(repo, { mode: body.get("mode") === "open" ? "open" : "allowlist", hosts: hosts as string[], loopback: body.get("local") === "any" ? "any" : "proxy-only" }, who.name, now);
      return { changed, waiting: proposeNetworkChanges(store, repo, now) };
    });
    const same = JSON.stringify(changed.before) === JSON.stringify(changed.after);
    return back("said", same ? "Nothing changed." : `Saved.${waitingWords(waiting)}`);
  }
  // Delete a project, in two steps: its name, then what goes and the password. An instance operator; the ledger keeps who and what.
  async function projectDelete(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.projectDelete);
    const repo = body.get("repo") ?? "";
    const known = consoleProjects();
    if (!known.includes(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    const back = (key: "said" | "problem", words: string, to = repo) => redirect(response, `/settings/project?${to === "" ? "" : `repo=${encodeURIComponent(to)}&`}${key}=${encodeURIComponent(words)}`);
    const view = projectViewOf(repo, who);
    if ((body.get("name") ?? "").trim() !== view.name) return back("problem", `Type ${view.name} exactly to delete it.`);
    const confirm = (problem: string | null) => sendScreen(response, 200, settingsViewScreen(view.name, {
      kind: "settings-project",
      mode: "delete-confirm",
      deleteProblem: problem,
      view,
      projects: known.map(r => ({ repo: r, name: projectName(r) })),
      networkRequest: null,
      canRemove: true,
      advancedOn: advancedShownNow(),
      sandboxEngineWords: process.platform === "win32" ? "Windows" : "Toolroll guard",
      said: null,
      problem: null,
    }, { chrome: chromeFor(repo, "settings"), sensitive: true }));
    if (view.running.includes(PROJECT_RECOVERY_DELETE_MESSAGE)) return back("problem", PROJECT_RECOVERY_DELETE_MESSAGE);
    if (view.running.length > 0) return back("problem", `Nothing was deleted: ${view.running.join(", ")}. Stop it, then try again.`);
    if (body.get("step") !== "delete") return confirm(null);
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return confirm("That password didn't match. Nothing was deleted.");
    const done = await deleteProject(store, repo, { actor: who.name, via: "console", now, evidenceRoot, poolRoot: options.poolRoot ?? null });
    if (!done.ok) return back("problem", done.said);
    if (options.registryPath !== undefined) await updateRepos(options.registryPath, repos => removeRepos(repos, [repo])).catch(() => undefined);
    deletedRepos.add(repo);
    if (who.session.project === repo) { who.session.project = null; who.session.projectRevision += 1; sessions.persist(who.session); }
    return back("said", `Deleted ${view.name}: ${holdingsWords(done.removed)}.${done.left.length > 0 ? ` Git kept ${done.left.length === 1 ? "one item" : `${done.left.length} items`}: ${done.left.join("; ")}.` : ""}`, "");
  }
  // Sprint 8: an instance operator saves the organisation policy, with a step-up; the ledger keeps each rule's before → after.
  async function policySave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.policy);
    const back = sayTo(response, "/settings/policy");
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "That password didn't match. Nothing changed.");
    const chosen = body.getAll("provider");
    const checked = checkPolicy({ providers: chosenProviders(chosen), models: parseList(body.get("models")), tools: parseList(body.get("tools")), ceiling: body.get("ceiling") ?? "" });
    if (!checked.ok) return back("problem", `${checked.problem} Nothing changed.`);
    const before = policyParts(store.orgPolicy());
    const after = policyParts(store.setOrgPolicy(checked.policy, who.name, now));
    const same = (Object.keys(before) as (keyof typeof before)[]).every(rule => before[rule] === after[rule]);
    return back("said", same ? "Nothing changed." : "Policy saved.");
  }
  // v102: an instance operator changes a project's approval rules, with a step-up; the ledger keeps before → after.
  async function approvalSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.approval);
    const repo = body.get("repo") ?? "";
    const known = consoleProjects();
    if (!known.includes(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/approval");
    const back = sayTo(response, `/settings/approval?repo=${encodeURIComponent(repo)}`);
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "That password didn't match. Nothing changed.");
    const protect = body.get("protect") ?? "none";
    const paths = parseProtectedPaths(body.get("paths") ?? "");
    if (!paths.ok) return back("problem", paths.problem);
    if (protect === "paths" && paths.paths.length === 0) return back("problem", "List at least one path to protect, or protect the whole project.");
    const next = { notRequester: body.get("not_requester") === "1", protectProject: protect === "project", protectedPaths: protect === "paths" ? paths.paths : [] };
    store.setApprovalRules(repo, next, who.name, now);
    return back("said", `Saved. ${rulesSummary(next)}`);
  }
  // v112: request limits for API tokens (request-budget.ts). An instance operator, in a browser, with their password;
  // never over /api/cli or /mcp (a token never reaches a console form).
  async function requestLimitsSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.requestLimits);
    const back = sayTo(response, "/settings/sessions");
    const target = body.get("target") ?? "";
    const token = target === "*" ? null : store.apiTokens(null).find(one => one.id === target && one.revokedAt === null) ?? null;
    if (target !== "*" && token === null) return back("problem", "That token is no longer live. Nothing changed.");
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to change request limits.");
    const read = (name: "read-per-minute" | "act-per-minute" | "per-minute" | "per-day") => parseLimit(body.get(name) ?? "", name === "per-day" ? REQUEST_BUDGET_PER_DAY_MAX : REQUEST_BUDGET_PER_MINUTE_MAX);
    const clear = body.get("action") === "clear";
    const fields = clear ? { readPerMinute: null, actPerMinute: null, perDay: null }
      : token === null ? { readPerMinute: read("read-per-minute"), actPerMinute: read("act-per-minute"), perDay: read("per-day") }
      : { readPerMinute: token.access === "read" ? read("per-minute") : null, actPerMinute: token.access === "act" ? read("per-minute") : null, perDay: read("per-day") };
    const problem = Object.values(fields).find((value): value is { problem: string } => value !== null && typeof value === "object");
    if (problem !== undefined) return back("problem", `${problem.problem} Nothing changed.`);
    setLimitOverride(store, target, fields as LimitOverride, who.name, now);
    const label = token === null ? "Everyone's tokens" : token.name;
    return back("said", clear || Object.values(fields).every(value => value === null) ? `${label}: default limits.` : `${label}: limits saved.`);
  }
  async function signInSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.signIn);
    if (!options.configDir) return refuse(response, who, 403, "An instance operator sets up sign-in.", "/settings");
    const back = sayTo(response, "/settings/sign-in");
    const action = body.get("action") ?? "";
    const before = ssoSettings();
    if (action === "test") {
      if (before === null) return back("problem", "Sign-in with a provider isn't set up.");
      runtime.ssoProvider = null;
      const found = await providerFor(before.issuer);
      return found.ok ? back("said", `${before.label} answers: it's ready for people to sign in.`) : back("problem", found.said);
    }
    // Sign-in methods and the identity provider are the login itself: a credential act, a password typed now.
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to change sign-in.");
    if (action === "remove") {
      removeSsoSettings(options.configDir);
      runtime.ssoProvider = null;
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: null, taskId: null, runId: null, action: "sign-in with a provider turned off", outcome: "changed", source: "policy", detail: ssoChangeWords(before, null) });
      return back("said", "Sign-in with the provider is off. Passwords work for everyone again.");
    }
    if (action !== "save") return back("problem", "Choose a sign-in action.");
    const rules = [];
    for (let index = 0; index < 50 && body.has(`group-${index}`); index++) rules.push({ group: body.get(`group-${index}`) ?? "", role: body.get(`role-${index}`) ?? "", projects: body.getAll(`projects-${index}`) });
    const saved = saveSsoSettings(options.configDir, { issuer: body.get("issuer") ?? "", clientId: body.get("client-id") ?? "", clientSecret: body.get("client-secret") ?? "", label: body.get("label") ?? "",
      scopes: body.get("scopes") ?? "", groupsClaim: body.get("groups-claim") ?? "", passwords: body.get("passwords") ?? "", rules }, before);
    if (!saved.ok) return back("problem", saved.said);
    // The provider has to answer before anyone depends on it.
    runtime.ssoProvider = null;
    const found = await providerFor(saved.settings.issuer);
    store.recordAction({ at: now.toISOString(), actor: who.name, repo: null, taskId: null, runId: null, action: before === null ? "sign-in with a provider turned on" : "sign-in with a provider changed", outcome: "changed", source: "policy", detail: ssoChangeWords(before, saved.settings) });
    return found.ok ? back("said", `Saved. People can sign in with ${saved.settings.label}.`) : back("problem", `Saved, but ${saved.settings.label} didn't answer: ${found.said}`);
  }
  // Settings → Updates: start the `toolroll update` job. A step-up; the job writes the ledger entries.
  const updatesAct = (op: "update" | "seen" | "cancel" | "rollback") => async (ctx: HandlerContext): Promise<void> => {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.updates);
    const databaseFile = store.databaseFile();
    if (databaseFile === null) return refuse(response, who, 403, "An instance operator updates Toolroll.", "/settings");
    const stateDir = dirname(databaseFile);
    const back = sayTo(response, "/settings/updates");
    if (op === "seen") { markWhatsNewSeen(stateDir); return redirect(response, "/settings/updates"); }
    // The same acts as POST /engine/update and its /cancel (update-actions.ts): one refusal, one result, everywhere.
    if (op === "cancel") {
      const expectedAttemptId = body.get("attemptId");
      if (!expectedAttemptId) return back("problem", "Review the current update again.");
      const cancelled = cancelUpdate({ stateDir, now: clock() }, { expectedAttemptId });
      return back(cancelled.ok ? "said" : "problem", cancelled.message);
    }
    if (!authenticateApprover(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to update.");
    const deps = updateActDeps({ stateDir, databaseFile, actor: who.name, now: clock(), updates: options.updates });
    if (op === "rollback") {
      const result = await reviewedRollback(deps, posted);
      return back(result.ok ? "said" : "problem", result.message);
    }
    const version = body.get("version") ?? "";
    const when: When | null = ({ now: "now", "when-idle": "when-idle", tonight: "at" } as Record<string, When>)[body.get("when") ?? ""] ?? null;
    if (!/^\d+\.\d+\.\d+$/.test(version) || when === null) return back("problem", "Choose when to update.");
    const started = await requestUpdate(deps, { when, at: when === "at" ? DEFAULT_UPDATE_AT : null, version,
      expectedPriorId: body.get("attemptId") || null });
    // The job records its first step within moments; show it rather than the old page.
    return back(started.ok ? "said" : "problem", started.message);
  };
  // v105: change how long each kind of data is kept. A step-up; the ledger keeps before → after for each kind.
  async function retentionSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.retention);
    const back = sayTo(response, "/settings/retention");
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to change retention.");
    const before = store.retentionPeriods();
    // Only what the page offers (or the period already set): a hand-made value doesn't save.
    const offered = (kind: RetentionKind, days: number | null | undefined) => days !== undefined && periodChoices(kind, before[kind]).includes(days) ? days : undefined;
    const chosen = RETENTION_KINDS.map(({ kind }) => ({ kind, days: body.has(kind) ? offered(kind, parsePeriod(body.get(kind) ?? "")) : before[kind] }));
    if (chosen.some(one => one.days === undefined)) return back("problem", "Choose a period for each kind of data.");
    const changed = chosen.filter(one => one.days !== before[one.kind]);
    for (const one of changed) store.setRetentionPeriod(one.kind, one.days ?? null, who.name, now);
    return back("said", changed.length === 0 ? "Nothing changed." : "Saved. The next daily sweep uses these periods.");
  }
  // Settings → Storage: when a finished task's clean checkout goes, cleaning up what the preview showed, and throwing
  // away a checkout kept for its changes. Each takes the password; the ledger keeps every change and removal.
  const storageAct = (op: "cleanup" | "clean" | "discard") => async (ctx: HandlerContext): Promise<void> => {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.storage);
    const databaseFile = store.databaseFile();
    if (databaseFile === null) return refuse(response, who, 403, "An instance operator looks after storage.", "/settings");
    // What the page shows next is measured again after the change.
    const said = sayTo(response, "/settings/storage");
    const back = async (kind: Parameters<typeof said>[0], words: string) => { await measureStorage(databaseFile).catch(() => undefined); return said(kind, words); };
    const what = op === "clean" ? "clean up" : op === "discard" ? "discard a task folder" : "change automatic cleanup";
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", `Enter your Toolroll password to ${what}.`);
    if (op === "cleanup") {
      const cleanup = parseCleanup(body.get("cleanup") ?? "");
      if (cleanup === undefined) return back("problem", "Choose when a finished task's folder is removed.");
      const idle = body.get("idle") === null ? checkoutIdle(store) : parseIdle(body.get("idle") ?? "");
      if (idle === undefined) return back("problem", "Choose when an idle task's folder is removed.");
      const lowDiskGb = body.get("low_disk_gb") === null ? checkoutLowDiskGb(store) : parseLowDiskGb(body.get("low_disk_gb") ?? "");
      if (lowDiskGb === undefined) return back("problem", "Choose a valid free-space floor for low-disk cleanup.");
      const same = cleanup === store.checkoutCleanup() && idle === checkoutIdle(store) && lowDiskGb === checkoutLowDiskGb(store);
      store.setCheckoutCleanup(cleanup, who.name, now);
      setCheckoutIdle(store, idle, who.name, now);
      setCheckoutLowDiskGb(store, lowDiskGb, who.name, now);
      return back("said", same ? "Nothing changed." : "Saved.");
    }
    const pool = storagePool(databaseFile);
    if (op === "clean") {
      // Only what the preview showed goes: when that changed since, the person looks again.
      const plan = await checkoutPlan(store, pool, clock(), { manual: true });
      if (plan.go.length === 0) return back("said", "Nothing to clean up.");
      if (body.get("preview") !== previewDigest(plan)) return back("problem", "What a clean-up would remove changed since you looked. Check the list again.");
      const done = await cleanCheckouts(store, pool, clock, { manual: true, actor: who.name, only: new Set(plan.go.map(one => one.path)) });
      saveSweep(store, { at: clock().toISOString(), source: "manual", actor: who.name, parts: [{ kind: "checkouts", count: done.removed.length, bytes: done.freed, failed: done.kept.filter(one => one.why === "git refused").length, items: done.removed.slice(0, 20).map(one => one.path) }] });
      return back("said", done.removed.length === 0 ? "Nothing was removed: those task folders are no longer ready to go." : `Removed ${done.removed.length} task folder${done.removed.length === 1 ? "" : "s"}, about ${bytesWords(done.freed)}. Their branches stay.`);
    }
    const done = await discardCheckout(store, pool, body.get("path") ?? "", now, who.name);
    return done.ok ? back("said", `Discarded, about ${bytesWords(done.bytes)}. Its branch stays.`) : back("problem", done.message);
  };
  // Pull requests for one project: turn on (the checks run again and must match what the page showed), merge
  // settings, or turn off. Each takes the password and lands in the ledger.
  async function pullRequestsSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.pullRequests);
    const repo = body.get("repo") ?? "";
    const known = [...new Set([...managedRepos(), ...store.knownRepos(), ...store.listProjects().map(one => one.path)])];
    if (who.via !== "cookie") return refuse(response, who, 403, REMOTE_MESSAGES["step-up"]);
    if (!known.includes(repo) || !visible(repo)) return refuse(response, who, 404, "No such project.", "/projects");
    if (who.role !== "approver" || store.isDemo()) return refuse(response, who, 403, "An approver sets up pull requests.", "/projects");
    const back = sayTo(response, `/settings/pull-requests?repo=${encodeURIComponent(repo)}`);
    const act = body.get("act");
    // Turning pull requests on lets Toolroll push this project to GitHub: a credential act (network reach), never the
    // session; settings and turning off are ordinary step-ups.
    const provedGeneration = store.accountOf(who.name)?.generation ?? -1;
    if (!(act === "on" ? authenticateCredential(who, body.get("password") ?? "", repo) : authenticateApprover(who, body.get("password") ?? "", repo)).ok) return back("problem", "Enter your Toolroll password to change pull requests.");
    if (act === "on") {
      const checked = await checkPublishing(repo, options.publishExec === undefined ? {} : { exec: options.publishExec });
      if (!checked.ok) return back("problem", checked.message);
      // After the wait: the account that typed the password still stands as it did.
      const account = store.accountOf(who.name);
      if (account === null || account.revokedAt !== null || account.role !== "approver" || account.generation !== provedGeneration || !store.accountCanAccess(who.name, repo)) return back("problem", "Your access changed meanwhile. Nothing changed.");
      if (checked.plan.githubRepo !== body.get("github") || checked.plan.base !== body.get("base")) return back("problem", "GitHub answered differently from what you saw. Check the details again.");
      savePublishing(store, checked.plan, who.name, {}, now);
      return back("said", "Pull requests are on.");
    }
    if (act === "settings") {
      const method = body.get("method") ?? "";
      if (!(MERGE_METHODS as readonly string[]).includes(method)) return back("problem", "Choose a merge method.");
      const saved = saveMergeSettings(store, repo, { mergeMethod: method as MergeMethod, mergeWhenGreen: body.get("when-green") === "1" }, who.name, now);
      return saved.ok ? back("said", "Saved.") : back("problem", saved.message);
    }
    if (act === "off") {
      const revoked = store.revokePublicationGrant(repo, who.name, now);
      if (revoked) store.recordAction({ at: now.toISOString(), actor: who.name, repo, taskId: null, runId: null, action: "pull requests turned off", outcome: "off", source: "policy" });
      return back("said", revoked ? "Pull requests are off." : "Pull requests were already off.");
    }
    return back("problem", "That change isn't available.");
  }
  // Checks for one project: the level, or the quick command (approved like `verify set --quick`). Each takes
  // the password and lands in the ledger.
  async function checksSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.checks);
    const repo = body.get("repo") ?? "";
    const known = [...new Set([...managedRepos(), ...store.knownRepos(), ...store.listProjects().map(one => one.path)])];
    if (who.via !== "cookie") return refuse(response, who, 403, REMOTE_MESSAGES["step-up"]);
    if (!known.includes(repo) || !visible(repo)) return refuse(response, who, 404, "No such project.", "/projects");
    if (who.role !== "approver" || store.isDemo()) return refuse(response, who, 403, "An approver sets a project's checks.", "/projects");
    const back = sayTo(response, `/settings/checks?repo=${encodeURIComponent(repo)}`);
    const act = body.get("act");
    const fastReviewOk = act === "review" && fastOwnerMay("review-switch", runtime.fastPrincipalOf(who, ctx.request), now);
    if (!fastReviewOk) {
      if (!authenticateApprover(who, body.get("password") ?? "", repo).ok) return back("problem", "Enter your Toolroll password to change checks.");
    }
    // The automatic review switch: the policy log keeps before → after.
    if (act === "review") {
      const on = body.get("on") === "1";
      store.setReviewSwitch(repo, on, who.name, now);
      return back("said", on ? "Automatic review is on." : "Automatic review is off.");
    }
    // Batch checks: off by default; the ledger keeps before → after.
    if (act === "batch") {
      const on = body.get("on") === "1";
      const changed = setProjectBatchChecks(store, repo, on, who.name, now);
      return back("said", !changed.changed ? "Saved." : on ? "Batch checks are on." : "Batch checks are off.");
    }
    // Small tasks start right away: a person's own logged settings act, behind this form's password.
    if (act === "small-tasks") {
      const on = body.get("on") === "1";
      store.upsertProject(repo, projectName(repo), now);
      setFastStart(store, repo, on, who.name, now);
      return back("said", on ? "Small tasks start right away." : "Small tasks wait for a plan.");
    }
    if (act === "level") {
      const level = body.get("level");
      if (!isCheckLevel(level)) return back("problem", "Choose Quick, Full or Off.");
      const changed = setProjectCheckLevel(store, repo, level, who.name, now);
      return back("said", changed.changed ? `Checks are ${CHECK_LEVEL_WORDS[level]}.` : "Saved.");
    }
    if (act === "quick") {
      const command = (body.get("command") ?? "").trim();
      const seconds = Number(body.get("timeout") ?? "180");
      if (command === "" || command.length > 2000 || hasDisguisedText(command)) return back("problem", "Enter the quick command: one line of up to 2000 characters.");
      if (/([A-Za-z0-9_-]*(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|credential)[A-Za-z0-9_-]*\s*[=:]\s*)(?![$"']?\$)\S+/i.test(command) || /\/\/[^\s/@]+:[^\s/@]+@/.test(command)) {
        return back("problem", "That command seems to hold a credential. Use an environment variable instead.");
      }
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) return back("problem", "Choose a time limit from 1 to 3600 seconds.");
      store.setVerifyCommand({ repo: quickVerifyKey(repo), command, timeoutMs: seconds * 1000, approvedBy: who.name }, now);
      store.recordAction({ at: now.toISOString(), actor: who.name, repo, taskId: null, runId: null, action: "quick check approved", outcome: "approved", source: "policy", detail: command.slice(0, 200) });
      return back("said", "Quick check approved.");
    }
    if (act === "quick-clear") {
      const cleared = store.clearVerifyCommand(quickVerifyKey(repo), who.name, now);
      if (cleared) store.recordAction({ at: now.toISOString(), actor: who.name, repo, taskId: null, runId: null, action: "quick check removed", outcome: "removed", source: "policy" });
      return back("said", cleared ? "Quick check removed. Quick builds run the full check." : "There was no quick check.");
    }
    if (act === "review-check-approve") {
      const commandId = (body.get("command_id") ?? "").trim();
      const kind = body.get("kind") === "files" ? "files" : "shell";
      const seconds = Number(body.get("timeout") ?? "90");
      const setupPolicy = body.get("setup_policy") === "readonly-deps" ? "readonly-deps" : "none";
      const baseArgs = (body.get("base_args") ?? "").split(/\s+/).map(s => s.trim()).filter(Boolean);
      const targetGlobs = (body.get("target_globs") ?? "").split(/[,\n]/).map(s => s.trim()).filter(Boolean);
      const maxFiles = Number(body.get("max_files") ?? "10");
      const saved = approveReviewCheck(store, {
        repo,
        commandId,
        kind,
        ...(kind === "shell" ? { command: body.get("command") ?? "" } : { binary: body.get("binary") ?? "", baseArgs, targetGlobs, maxFiles }),
        setupPolicy,
        timeoutMs: Math.round(seconds) * 1000,
        approvedBy: who.name,
      }, now);
      return saved.ok ? back("said", `Review check "${saved.check.commandId}" approved.`) : back("problem", saved.problem);
    }
    if (act === "review-check-revoke") {
      const commandId = (body.get("command_id") ?? "").trim();
      const revoked = revokeReviewCheck(store, repo, commandId, who.name, now);
      return back("said", revoked ? `Review check "${commandId}" revoked.` : "That review check was already revoked.");
    }
    return back("problem", "That change isn't available.");
  }
  // Sprint 8: back up now. An instance operator; the outcome is kept like a scheduled one's.
  async function backupStart(ctx: HandlerContext): Promise<void> {
    const { who, response } = ctx;
    const databaseFile = store.databaseFile();
    if (databaseFile === null) return refuse(response, who, 403, "An instance operator looks after backups.", "/settings");
    const made = await backupNow(store, databaseFile, "manual", clock);
    if (made.ok && made.checkpoint !== null && "problem" in made.checkpoint) return redirect(response, `/settings/backups?problem=${encodeURIComponent(`Backed up. The activity log failed its tamper check, so it was not anchored: ${made.checkpoint.problem}`)}`);
    return redirect(response, made.ok ? `/settings/backups?said=${encodeURIComponent("Backed up.")}` : `/settings/backups?problem=${encodeURIComponent(`The backup failed: ${made.error}`)}`);
  }
  // Sprint 8: change the backup schedule. A step-up; the ledger keeps before → after.
  async function backupsSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.backups);
    const databaseFile = store.databaseFile();
    if (databaseFile === null) return refuse(response, who, 403, "An instance operator looks after backups.", "/settings");
    const back = sayTo(response, "/settings/backups");
    if (!authenticateApprover(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to change backups.");
    const every = body.get("every") ?? "";
    const hours = Number(every);
    if (every !== "off" && !(BACKUP_EVERY_HOURS as readonly number[]).includes(hours)) return back("problem", "Choose how often to back up.");
    const keep = Number(body.get("keep") ?? "");
    if (!Number.isSafeInteger(keep) || keep < 1 || keep > MAX_KEEP) return back("problem", `Keep between 1 and ${MAX_KEEP} backups.`);
    const typed = (body.get("folder") ?? "").trim();
    const folder = typed === "" || typed === defaultBackupFolder(databaseFile) ? null : typed;
    if (folder !== null) {
      const problem = checkBackupFolder(folder, [...new Set([...managedRepos(), ...store.knownRepos(), ...(options.poolRoot === undefined ? [] : [options.poolRoot])])]);
      if (problem !== null) return back("problem", problem);
    }
    // The continuous copy (live-backup.ts): how often, and a folder that is a plain, private folder of this user's
    // outside every project and checkout. A form without these fields leaves it as it is.
    const liveBefore = liveBackupState(store).settings;
    const liveEvery = body.get("live_every") ?? null;
    const liveMinutes = Number(liveEvery);
    if (liveEvery !== null && liveEvery !== "off" && !(LIVE_EVERY as readonly number[]).includes(liveMinutes)) return back("problem", "Choose how often to copy continuously.");
    const liveTyped = body.get("live_folder") === null ? liveBefore.folder ?? "" : (body.get("live_folder") ?? "").trim();
    const liveFolder = liveTyped === "" || liveTyped === defaultLiveFolder(databaseFile) ? null : liveTyped;
    if (liveFolder !== null) {
      const problem = liveFolderProblem(liveFolder, [...new Set([...managedRepos(), ...store.knownRepos(), ...(options.poolRoot === undefined ? [] : [options.poolRoot])])]);
      if (problem !== null) return back("problem", problem);
    }
    const before = store.backupSettings();
    store.setBackupSettings({ enabled: every !== "off", everyHours: every === "off" ? before.everyHours : hours, keep, folder }, who.name, now);
    setLiveBackupSettings(store, { enabled: liveEvery === null ? liveBefore.enabled : liveEvery !== "off", everyMinutes: liveEvery === null || liveEvery === "off" ? liveBefore.everyMinutes : liveMinutes,
      keep: liveBefore.keep, folder: liveFolder }, who.name, now);
    return back("said", every === "off" ? "Saved. Scheduled backups are off." : "Saved.");
  }
  // v105: download everything as a .zip. An instance operator, with a step-up; the ledger records it.
  async function dataExport(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.data);
    if (!authenticateApprover(who, body.get("password") ?? "").ok) {
      return redirect(response, `/settings/data?problem=${encodeURIComponent("Enter your Toolroll password to download the export.")}`);
    }
    store.recordAction({ at: now.toISOString(), actor: who.name, repo: null, taskId: null, runId: null, action: "everything exported", outcome: "exported", source: "access", detail: "downloaded as a .zip" });
    const exported = buildExport(store, { who: who.name, now, evidenceRoot, configDir: options.configDir ?? null });
    const zip = exportZip(exported);
    response.writeHead(200, { "content-type": "application/zip", "content-disposition": `attachment; filename="${exported.root}.zip"`, "content-length": String(zip.length),
      "cache-control": "no-store", "x-content-type-options": "nosniff" });
    return void response.end(zip);
  }
  // Settings → Flows → Switch on: a starter flow's zones and trigger, made together.
  async function flowsOn(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.flowsOn);
    const repo = body.get("repo") ?? "";
    const back = sayTo(response, `/settings/flows?repo=${encodeURIComponent(repo)}`);
    const known = [...new Set([...(admissionList() ?? []), ...managedRepos(), ...store.knownRepos()])];
    if (store.isDemo()) return refuse(response, who, 403, "An approver switches starter flows on.", "/settings/flows");
    if (!known.includes(repo) || !visible(repo)) return refuse(response, who, 404, "No such project.", "/settings/flows");
    const starter = starterOf(body.get("starter") ?? "");
    if (starter === null) return back("problem", "Choose a starter flow.");
    const switched = switchOnStarter(store, starter, repo, who.name, clock(), options.configDir ?? null);
    return switched.ok ? back("said", switched.said) : back("problem", switched.said);
  }
  // Settings → Integrations → youiyoux → Turn off / Turn on: whether a project's change requests become tasks.
  async function integrationsYouiyoux(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.integrationsYouiyoux);
    const repo = body.get("repo") ?? "";
    const back = sayTo(response, "/settings/integrations");
    const known = [...new Set([...(admissionList() ?? []), ...managedRepos(), ...store.knownRepos()])];
    if (store.isDemo()) return refuse(response, who, 403, "An approver turns youiyoux requests on or off.", "/settings/integrations");
    if (!known.includes(repo) || !visible(repo)) return refuse(response, who, 404, "No such project.", "/settings/integrations");
    const on = body.get("on") === "1";
    setYouiyouxIntake(store, repo, on, who.name, clock());
    return back("said", on ? `youiyoux requests in ${basename(repo)} become tasks again.` : `youiyoux requests in ${basename(repo)} are off.`);
  }
  // Settings → Integrations → 1Password: the service account `op` uses when nobody is at this computer to approve it.
  async function onePasswordSave(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    if (!options.configDir || store.isDemo()) return refuse(response, who, 403, "An instance operator sets up 1Password.", "/settings/integrations");
    const root = options.configDir, body = readForm(posted, CONSOLE_FORMS.onePassword), back = sayTo(response, "/settings/integrations");
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to change 1Password. Nothing changed.");
    try {
      if (body.get("remove") === "1") {
        await forgetServiceAccountToken(root);
        return back("said", "Service account removed. 1Password may ask for approval on this computer again.");
      }
      await saveServiceAccountToken(root, (body.get("token") ?? "").trim());
    } catch (error) { return back("problem", error instanceof DestinationIssue ? error.message : "Couldn’t save the token on this computer. Try again."); }
    const problem = await whileOpen(response, signal => onePasswordItems({ root, signal }, "")).then(() => null, (error: unknown) => error instanceof DestinationIssue ? error.message : "1Password couldn’t answer. Try again.");
    return problem === null ? back("said", "Service account saved. 1Password answered.") : back("problem", `Service account saved, but it doesn’t work yet. ${problem}`);
  }
  // Settings → Integrations → Check connection: one harmless read-only check of one integration, now.
  function mayCheckIntegration(account: string, key: string): boolean {
    if (!key.startsWith("mcp:")) return true;
    const project = key.slice(4, key.lastIndexOf(":"));
    return visible(project) && store.accountCanAccess(account, project);
  }
  async function integrationsTest(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.integrationsTest);
    if (!options.configDir) return refuse(response, who, 403, "An installation approver tests integrations.", "/settings");
    const key = body.get("key") ?? "";
    const back = sayTo(response, "/settings/integrations");
    if (!mayCheckIntegration(who.name, key)) return back("problem", "That integration isn’t available.");
    const checked = (await integrations.check([key])).find(one => one.key === key);
    if (checked === undefined) return back("problem", "That integration isn't here any more.");
    return checked.state === "connected" ? back("said", `${checked.name} works${checked.account === null ? "" : ` (${checked.account})`}.`)
      : back("problem", `${checked.name}: ${checked.action.kind === "fix" ? checked.action.words : checked.state === "unreachable" ? STATE_WORDS.unreachable : "not set up."}`);
  }
  // v104: change where monitoring goes. A step-up; the ledger keeps before → after (addresses, never secrets).
  async function monitoringSave(ctx: HandlerContext): Promise<void> {
    const { who, request, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.monitoring);
    if (!options.configDir) return refuse(response, who, 403, "An instance operator sets up monitoring.", "/settings");
    const back = sayTo(response, "/settings/monitoring");
    // Where alerts go (addresses, and secrets in their headers): a credential act, never the session.
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to change monitoring.");
    const before = readMonitoring(options.configDir);
    // Never into Toolroll's own folder, a project or the build checkouts: an agent could read the stream there.
    const saved = saveMonitoring(options.configDir, { webhook: body.get("webhook") ?? "", folder: body.get("folder") ?? "", tracesEndpoint: body.get("traces") ?? "",
      headerName: body.get("header-name") ?? "", headerValue: body.get("header-value") ?? "", rotate: body.get("rotate") === "1" }, before,
      [...new Set([...managedRepos(), ...store.knownRepos(), ...(options.poolRoot === undefined ? [] : [options.poolRoot])])]);
    if (!saved.ok) return back("problem", saved.said);
    const after = saved.settings;
    // A destination that's new or points elsewhere starts over on the monitoring loop's next pass.
    const change = monitoringChange(before, after, saved.secret !== null);
    if (change !== null) {
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: null, taskId: null, runId: null, action: "monitoring changed", outcome: "changed", source: "policy", detail: change });
    }
    if (saved.secret !== null && after.webhook !== null) {
      return sendScreen(response, 200, oneTimeSigningSecretScreen({
        chrome: chromeFor(projectOf(who, request) ?? null, "settings"),
        webhookUrl: after.webhook.url,
        secret: saved.secret,
      }));
    }
    return back("said", "Saved. Deliveries start within a few seconds.");
  }
  async function toolsConnect(ctx: HandlerContext): Promise<void> {
    const { who, request, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.toolsConnect);
    const repo = body.get("repo") ?? "";
    const reachable = (one: string) => visible(one) && store.accountCanAccess(who.name, one) && consoleProjects().includes(one);
    if (!reachable(repo)) return refuse(response, who, 403, "That project is outside your access.", "/projects");
    // "Also connect to …": a service connected on the shown project, signed in again for another project.
    const also = body.get("also");
    const split = also === null ? -1 : also.indexOf(":");
    const service = oneClickOf(also === null ? body.get("service") ?? "" : split > 0 ? also.slice(0, split) : "");
    // An app on this computer (Figma's desktop app) connects here, never "also" elsewhere.
    const local = service === null && also === null ? localConnectOf(body.get("service") ?? "") : null;
    const chosen = service ?? local;
    const target = also === null ? repo : split > 0 ? also.slice(split + 1) : "";
    // From a gallery template that uses this tool: it comes back to that template's page, for this project.
    const gallery = also === null && chosen !== null ? galleryTemplateOf(body.get("template") ?? "") : null;
    const template = gallery !== null && (gallery.tools ?? []).includes(chosen!.id) ? gallery.id : null;
    const kit = template === null ? kitOf(body.get("kit") ?? "")?.id ?? null : null;
    // A Connect that fails comes back to its own button, where the reason is said (no #fragment: one stops the alert's
    // autofocus); an "Also connect to" refusal goes back to the Connect card.
    const back = (words: string, page = repo) => template !== null ? redirect(response, `/flows/new/${template}?repo=${encodeURIComponent(page)}&problem=${encodeURIComponent(words)}`)
      : redirect(response, `/settings/tools?repo=${encodeURIComponent(page)}${kit === null ? "" : `&kit=${kit}`}${chosen === null || also !== null ? "" : `&connect=${chosen.id}`}&problem=${encodeURIComponent(words)}${also === null ? "" : "#connect"}`);
    // The page posts the project it showed; a post from a page showing another project is stale.
    const shown = body.get("shown") ?? "";
    if (shown !== repo) return back("The project changed; connect again.", reachable(shown) ? shown : repo);
    if (chosen === null) return back("Choose a service to connect.");
    if (also !== null && service !== null) {
      if (!reachable(target)) return refuse(response, who, 403, "That project is outside your access.", "/projects");
      if (connectionsOf(store, repo, toolHome).find(one => one.id === service.id)?.state !== "connected") return back(`${service.label} isn't connected to ${projectName(repo)}.`);
      if (connectionsOf(store, target, toolHome).find(one => one.id === service.id)?.state !== "open") return back(`${projectName(target)} already has ${service.label}.`);
    }
    // Connecting a tool stores a sign-in for it: a credential act (a password typed now, never the session, solo or not).
    // The generation is the one the password was checked against, read before it and before any wait: a rotation in
    // between refuses here, and one later refuses at the callback (standing() compares this exact generation).
    const provedGeneration = store.accountOf(who.name)?.generation ?? -1;
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("Enter your Toolroll password to connect a tool.");
    if ((store.accountOf(who.name)?.generation ?? -2) !== provedGeneration) return back("Your sign-in changed. Connect again.");
    // An app on this computer: added like a common tool and tested; one that can't be reached isn't kept.
    if (local !== null) {
      const had = projectToolsOf(store, repo).find(one => one.name === local.id);
      if (had !== undefined && localAppOf(had.spec) === null) return back(`This project already has a tool called ${local.id}, set up another way. Remove it on this page to connect ${local.label}.`);
      if (had === undefined) {
        const { label: _label, ...spec } = catalogTool(local.id)!;
        const added = addToolTo(store, repo, spec, `${local.label}, connected on this computer`, who.name, clock(), { home: toolHome });
        if (!added.ok) return back(added.message);
      }
      const tested = await testToolOf(store, repo, local.id, clock(), { home: toolHome, omitEnv: ALL_CREDENTIAL_ENV });
      const connected = `${local.label} is connected: ${tested?.tools.length ?? 0} action${tested?.tools.length === 1 ? "" : "s"}.`;
      if (tested?.ok) return redirect(response, template !== null ? `/flows/new/${template}?repo=${encodeURIComponent(repo)}&said=${encodeURIComponent(connected)}`
        : `/settings/tools?repo=${encodeURIComponent(repo)}${kit === null ? "" : `&kit=${kit}`}&said=${encodeURIComponent(connected)}#tool-${local.id}`);
      if (had === undefined) removeToolFrom(store, repo, local.id, who.name, clock(), toolHome);
      return back(tested?.problem ?? `${local.label} didn't answer.`);
    }
    if (service === null) return back("Choose a service to connect.");
    const origin = consoleOrigin(request.headers.host);
    if (origin === null) return back("Connect tools from this computer (localhost) or from your https address.");
    // Reconnect read-only (from a connected service's Tools entry): the same sign-in, asking only to read.
    const readOnly = also === null && (body.get("access") === "read" ||
      (service.readActions !== undefined && readOnlyGrant(grantOf(repo, service.id, toolHome))));
    const started = await startConnect({ service: service.id, repo: target, by: who.name, origin, kit: also === null ? kit : null, template, readOnly }, options.connectFetch ?? fetch, clock().getTime());
    if (!started.ok) return back(started.said);
    // After the wait: the account still stands at the generation the password proved, or nothing is started.
    const standing = store.accountOf(who.name);
    if (standing === null || standing.revokedAt !== null || standing.role !== "approver" || standing.generation !== provedGeneration || !store.accountCanAccess(who.name, target)) return back("Your sign-in changed. Connect again.");
    for (const [key, visit] of connectVisits) if (visit.expires < clock().getTime()) connectVisits.delete(key);
    // The password above proves one thing: this connection, by this account as it is now, and (from a kit whose subagent
    // is set up) letting that subagent use this tool in this project. The callback holds the visit to exactly that.
    const kitSet = kit === null || also !== null ? null : kitOf(kit);
    const installed = kitSet === null || !kitSet.tools.some(one => one.tool === service.id) ? null : kitInstalled(store, kitSet, target);
    connectVisits.set(started.state, { ...started.visit, generation: provedGeneration,
      grant: installed === null ? null : { subagent: installed.mate.id, tool: service.id, repo: target } });
    return goOutside(response, started.go, `Going to ${service.label} to sign in…`, { state: started.state, path: CONNECT_CALLBACK, secure: origin.startsWith("https:") });
  }
  async function toolsChange(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.toolsChange);
    const repo = body.get("repo") ?? "";
    if (!visible(repo) || !consoleProjects().includes(repo)) return refuse(response, who, 403, "That project is outside your access.", "/projects");
    const back = sayTo(response, `/settings/tools?repo=${encodeURIComponent(repo)}`);
    // As for Connect: a post from a page that showed another project is refused, never applied here.
    const shown = body.get("shown") ?? "";
    if (shown !== repo) {
      const page = visible(shown) && consoleProjects().includes(shown) ? shown : repo;
      return redirect(response, `/settings/tools?repo=${encodeURIComponent(page)}&problem=${encodeURIComponent("The project changed; try again.")}`);
    }
    const action = body.get("action") ?? "";
    const name = body.get("name") ?? "";
    // Anything that adds what a build can run or reach, or a secret, is a credential act: a password typed now, never the
    // session (solo or Passwordless). The account it proved is held to the end, across the import's waits.
    const widening = ["add-catalog", "add-custom", "import", "secret"].includes(action);
    const provedGeneration = store.accountOf(who.name)?.generation ?? -1;
    if (widening && !authenticateCredential(who, body.get("password") ?? "").ok) {
      return back("problem", "Enter your Toolroll password to change this project's tools.");
    }
    const stillProved = (): boolean => { const account = store.accountOf(who.name); return account !== null && account.revokedAt === null && account.role === "approver" && account.generation === provedGeneration && store.accountCanAccess(who.name, repo); };
    const now = clock();
    const finish = (added: { ok: true; spec: ToolSpec } | { ok: false; message: string }, label: string) => {
      if (!added.ok) return back("problem", added.message);
      const needs = added.spec.secrets.filter(one => !one.optional).map(one => one.name);
      return back("said", `Added ${label}. ${needs.length > 0 ? `Set ${needs.join(" and ")} below to finish.` : "Test it to check it starts."} Work you approve from now on can use it.`, `#tool-${added.spec.name}`);
    };
    try {
      if (action === "add-catalog") {
        const chosen = catalogTool(body.get("catalog") ?? "");
        if (chosen === null) return back("problem", "Choose a tool from the list.");
        const { label: _label, ...spec } = chosen;
        return finish(addToolTo(store, repo, spec, "the common tools list", who.name, now, { home: toolHome }), chosen.label);
      }
      if (action === "add-custom") {
        const transport = body.get("transport") === "http" ? "http" : "stdio";
        const target = body.get("target") ?? "";
        const secrets = (body.get("secrets") ?? "").split(",").map(one => one.trim()).filter(Boolean);
        const parts = transport === "stdio" ? splitCommandLine(target) : [];
        const spec = { name, transport, command: parts[0] ?? null, args: parts.slice(1), url: transport === "http" ? target : null,
          secrets: secrets.map(one => ({ name: one, optional: false })), bearer: transport === "http" ? secrets[0] ?? null : null, headerSecrets: {}, about: "" } as ToolSpec;
        return finish(addToolTo(store, repo, spec, "added by hand", who.name, now, { home: toolHome }), name);
      }
      if (action === "import") {
        const wanted = body.getAll("import");
        if (wanted.length === 0) return back("problem", "Choose at least one tool to add.");
        // The project's own .mcp.json read now, off the console's thread (folder-look.ts).
        let projectConfig: Record<string, unknown> | null | undefined;
        if (options.identities !== undefined) {
          const looked = await lookProjectMcp(repo);
          if (!looked.ok) return back("problem", "This project's folder didn't answer. It may be on a drive that's disconnected, or waiting on macOS. Try again in a moment.");
          projectConfig = looked.value;
        }
        const found = discoverTools(repo, await codexServers(repo), toolHome, process.env, projectConfig);
        // After the waits: the account that typed the password still stands as it did, or nothing is added.
        if (!stillProved()) return back("problem", "Your access changed while this was read. Nothing was added.");
        const added: string[] = [], problems: string[] = [];
        for (const one of wanted) {
          const match = found.find(tool => tool.spec.name === one);
          if (match === undefined) { problems.push(`${one} is no longer on this computer`); continue; }
          const result = addToolTo(store, repo, match.spec, match.source, who.name, now, { values: match.values, home: toolHome });
          if (result.ok) added.push(one); else problems.push(result.message);
        }
        return problems.length > 0 ? back("problem", `${added.length > 0 ? `Added ${added.join(", ")}. ` : ""}${problems.join(" ")}`) : back("said", `Added ${added.join(", ")}. Test each to check it starts. Work you approve from now on can use them.`);
      }
      const tool = projectToolsOf(store, repo).find(one => one.name === name);
      if (tool === undefined) return back("problem", "That tool is no longer on this project.");
      if (action === "remove") {
        removeToolFrom(store, repo, name, who.name, now, toolHome);
        return back("said", `Removed ${name}. No build uses it from now on.`);
      }
      if (action === "test") {
        const test = await testToolOf(store, repo, name, now, { ...(options.connectFetch ? { fetcher: options.connectFetch } : {}), omitEnv: ALL_CREDENTIAL_ENV, home: toolHome });
        return test === null || !test.ok ? back("problem", `${name}: ${test?.problem ?? "the test did not run."}`, `#tool-${name}`) : back("said", `${name} works: ${test.tools.length} tool${test.tools.length === 1 ? "" : "s"}.`, `#tool-${name}`);
      }
      if (action === "secret") {
        const secret = body.get("secret") ?? "";
        if (!tool.spec.secrets.some(one => one.name === secret)) return back("problem", "Choose one of this tool's secrets.");
        if (signedIn(tool.spec)) return back("problem", `${name} is connected by signing in. Sign in again from Connect to renew it.`, `#tool-${name}`);
        setToolSecret(repo, name, secret, body.get("value") ?? "", toolHome);
        return back("said", `Saved ${secret} for ${name}. It is never shown again.`, `#tool-${name}`);
      }
      return back("problem", "Choose a supported tools action.");
    } catch (error) {
      return back("problem", error instanceof Error ? error.message : "Tools could not be changed. Try again.");
    }
  }
  async function appearanceSave(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.appearance);
    if (who.via === "bearer" && (posted.has("swipeDecide") || body.get("quiet") !== "1" || !who.principal)) {
      return respond(response, 403, "application/json", "{}");
    }
    const swipeField = body.get("swipeDecide");
    if (swipeField !== null) {
      if (swipeField !== "on" && swipeField !== "off") return refuse(response, who, 400, "Choose On or Off.", "/settings");
      response.setHeader("Set-Cookie", swipeField === "on"
        ? "so-swipe-decide=1; SameSite=Lax; Path=/; Max-Age=31536000"
        : "so-swipe-decide=; SameSite=Lax; Path=/; Max-Age=0");
      if (body.get("quiet") === "1") { response.writeHead(204); response.end(); return; }
      return redirect(response, safeReturn(body.get("return") ?? "/settings"));
    }
    let door: AdvancedDoor;
    if (who.via === "bearer") {
      door = { kind: "person", actor: who.name, generation: who.generation, live: () => {
        const proof = admitRemoteTerminalRequest(ctx.request, store, who.principal, clock);
        return proof.ok && proof.scope === "act" && who.principal?.account === who.name && who.role === "approver";
      } };
    } else {
      const session = who.session;
      door = who.authority === "full"
        ? { kind: "person", actor: who.name, generation: session.generation, live: () => sessions.holds(session) && sessions.savedNow(session) && sessionWithinLifetime(session, clock().getTime()) }
        : { kind: "local-owner", actor: who.name };
    }
    // Older forms used "theme" for the scheme alone.
    const theme = body.get("theme");
    const legacy = body.get("scheme") === null && (theme === "dark" || theme === "light" || theme === "system");
    const palette = body.get("palette");
    const look = palette !== null ? parseAppearance({ ...defaults, theme: palette }) : parseAppearance(legacy
      ? { ...requestContext.getStore()?.appearance, scheme: theme === "system" ? "auto" : theme }
      : { theme, scheme: body.get("scheme"), interface: body.get("interface"), accent: body.get("accent") });
    if (!look || posted.has("account") || posted.has("actor")) return refuse(response, who, 400, "Choose an available appearance.", "/settings/general");
    let saved = look;
    const ok = changeOwnView(store, door, () => {
      // The terminal changes just the palette. Merge it with the current account settings under this lock.
      const current = palette === null ? null : savedAppearance(store, who.name);
      const value = current ? parseAppearance({ ...current, theme: look.theme })
        ?? { ...current, theme: look.theme, accent: defaults.accent } : look;
      saved = writeAppearance(store, who.name, value, body.get("migrate") === "1");
      return true;
    });
    if (!ok) return refuse(response, who, 403, "Sign in again to save your appearance.", "/settings");
    if (who.via === "cookie") response.setHeader("Set-Cookie", ["so-theme", "so-accent"].map(key => key + "=; SameSite=Lax; Path=/; Max-Age=0"));
    if (body.get("quiet") === "1") return respond(response, 200, "application/json", JSON.stringify({ ...saved, saved: true }));
    return redirect(response, safeReturn(body.get("return") ?? "/settings/general"));
  }
  const modelsAct = (action: "check" | "watch" | "update" | "other") => async (ctx: HandlerContext): Promise<void> => {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.models);
    const back = (said: string, bad = false) => redirect(response, `/settings/models?${bad ? "problem" : "said"}=${encodeURIComponent(said)}`);
    if (action === "check") {
      const checked = await checkModels(store, now, modelSeams);
      return back(checked.ok ? `Checked. ${checked.added.filter(one => one.source !== "openrouter").length || "No"} new model${checked.added.filter(one => one.source !== "openrouter").length === 1 ? "" : "s"}.` : checked.problem ?? "The check did not finish.", !checked.ok);
    }
    if (action === "watch") {
      const enabled = body.get("enabled") === "1";
      setWatch(store, enabled, who.name, now);
      return back(enabled ? "Automatic checks are on." : "Automatic checks are off.");
    }
    if (action === "update") {
      const tool = body.get("tool") ?? "";
      if (!Object.hasOwn(RUNTIME_TOOLS, tool)) return back("Choose an installed CLI.", true);
      const updated = await updateRuntime(store, tool as RuntimeTool, who.name, now, modelSeams);
      return back(updated.message, !updated.ok);
    }
    return refuse(response, who, 404, "No such models action.", "/settings/models");
  };
  /** A knowledge save that failed: the page again (or `unavailable` in its place) with the draft kept and the reason said. */
  function knowledgeRefused(response: HandlerContext["response"], actor: string, repo: string, draft: object, error: unknown, unavailable: string): void {
    let viewData: KnowledgeViewData | undefined;
    try { viewData = buildKnowledgeViewData(store, repo, actor, projectName(repo), dirname(evidenceRoot)); } catch { /* unavailable */ }
    return sendScreen(response, 409, settingsViewScreen('Knowledge', {
      kind: 'settings-knowledge',
      mode: viewData ? 'main' : 'result',
      projects: consoleProjects().map(r => ({ repo: r, name: projectName(r) })),
      ...(viewData ? { view: viewData } : { result: { title: 'Knowledge', text: unavailable, backHref: `/settings/knowledge?repo=${encodeURIComponent(repo)}`, backLabel: 'Back to Knowledge' } }),
      draft: Object.fromEntries(Object.entries(draft).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
      errorMessage: error instanceof Error ? error.message : 'Save failed. Your draft is below.',
      said: null,
      problem: null,
    }, { chrome: chromeFor(repo, 'settings') }));
  }
  async function knowledgeRefresh(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.knowledgeRefresh);
    const repo = body.get('repo') ?? '';
    if (!visible(repo) || !store.accountCanAccess(who.name, repo) || !consoleProjects().includes(repo)) return refuse(response, who, 403, 'That project is outside your access.', '/settings/knowledge');
    const refreshed = await repositoryContext({ repo, project: repo, query: '', refresh: true, cacheRoot: join(dirname(evidenceRoot), 'repository-context') });
    return sendScreen(response, refreshed.index.status === 'ready' ? 200 : 503, settingsViewScreen('Project context', {
      kind: 'settings-knowledge',
      mode: 'result',
      projects: consoleProjects().map(r => ({ repo: r, name: projectName(r) })),
      result: {
        title: 'Project context',
        text: refreshed.index.status === 'ready' ? 'Code index refreshed.' : 'The index is unavailable. Source search still works.',
        backHref: `/settings/knowledge?repo=${encodeURIComponent(repo)}`,
        backLabel: 'Open knowledge',
      },
      said: null,
      problem: null,
    }, { chrome: chromeFor(repo, 'settings') }));
  }
  async function knowledgeProposal(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.knowledgeProposal);
    const repo = body.get('repo') ?? '', decision = body.get('decision') ?? '';
    if (!visible(repo) || !consoleProjects().includes(repo)) return refuse(response, who, 403, 'That project is outside your access.', '/settings/knowledge');
    if (!['accept', 'reject'].includes(decision) || !/^[0-9]{1,12}$/.test(body.get('proposal') ?? '')) return refuse(response, who, 400, 'Choose accept or reject for one proposal.', '/settings/knowledge');
    try { decideProposal(store, { repo, actor: who.name, id: Number(body.get('proposal')), decision: decision as 'accept' | 'reject' }, now); }
    catch (error) {
      return sendScreen(response, 409, settingsViewScreen('Knowledge', {
        kind: 'settings-knowledge',
        mode: 'result',
        projects: consoleProjects().map(r => ({ repo: r, name: projectName(r) })),
        result: { title: 'Knowledge', text: error instanceof Error ? error.message : 'That proposal could not be decided.', backHref: `/settings/knowledge?repo=${encodeURIComponent(repo)}`, backLabel: 'Back to knowledge' },
        said: null,
        problem: null,
      }, { chrome: chromeFor(repo, 'settings') }));
    }
    return redirect(response, `/settings/knowledge?repo=${encodeURIComponent(repo)}&saved=1`);
  }
  /** A lesson note: a person's own words, accepted as a decision through the one proposal writer, or rejected. */
  async function knowledgeNote(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.knowledgeNote);
    const repo = body.get('repo') ?? '', decision = body.get('decision') ?? '';
    if (!visible(repo) || !consoleProjects().includes(repo)) return refuse(response, who, 403, 'That project is outside your access.', '/settings/knowledge');
    if (!['accept', 'reject'].includes(decision) || !/^[0-9]{1,12}$/.test(body.get('proposal') ?? '')) return refuse(response, who, 400, 'Choose accept or reject for one note.', '/settings/knowledge');
    const id = Number(body.get('proposal'));
    try {
      if (lessonNoteOf(store, id) === null) throw Error('That note is unavailable.');
      decideProposal(store, { repo, actor: who.name, id, decision: decision as 'accept' | 'reject', claim: body.get('claim') ?? '' }, now);
    } catch (error) {
      return sendScreen(response, 409, settingsViewScreen('Knowledge', {
        kind: 'settings-knowledge',
        mode: 'result',
        projects: consoleProjects().map(r => ({ repo: r, name: projectName(r) })),
        result: { title: 'Knowledge', text: error instanceof Error ? error.message : 'That note could not be decided.', backHref: `/settings/knowledge?repo=${encodeURIComponent(repo)}`, backLabel: 'Back to Knowledge' },
        said: null,
        problem: null,
      }, { chrome: chromeFor(repo, 'settings') }));
    }
    return redirect(response, `/settings/knowledge?repo=${encodeURIComponent(repo)}&saved=1`);
  }
  /** Project memory's clean-up: a person's request, accepting or rejecting one proposal, and restores. Every writer
   * proves the person inside its own transaction. */
  async function knowledgeTidy(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.knowledgeTidy);
    const repo = body.get('repo') ?? '', action = body.get('action') ?? '', target = body.get('target') ?? '';
    if (!visible(repo) || !consoleProjects().includes(repo)) return refuse(response, who, 403, 'That project is outside your access.', '/settings/knowledge');
    const back = `/settings/knowledge?repo=${encodeURIComponent(repo)}`;
    const said = (id: string) => /^[0-9]{1,12}$/.test(id) ? Number(id) : null;
    // Only a browser session is a person's proof here; the writers refuse anything else.
    const proof = who.via === 'cookie' ? 'session' : 'remote-token';
    try {
      if (action === 'propose') await proposeTidy(store, { repo, actor: who.name, analyzer: defaultTidyAnalyzer(store, store.databaseFile() === null ? {} : { configDir: dirname(store.databaseFile()!) }) }, now);
      else if (action === 'accept' || action === 'reject') {
        const id = said(body.get('proposal') ?? '');
        if (id === null) throw Error('Choose one proposal.');
        const choice = body.get('choice'), claim = body.get('claim'), why = body.get('why');
        decideTidy(store, evidenceRoot, { repo, actor: who.name, id, decision: action, proof, ...(choice === null ? {} : { choice }), ...(claim === null ? {} : { claim }), ...(why === null ? {} : { why }) }, now);
      } else if (action === 'restore' && said(target) !== null) restoreDecision(store, { repo, actor: who.name, id: said(target)!, proof }, now);
      else if (action === 'unmerge' && said(target) !== null) unmergeDecisions(store, { repo, actor: who.name, merge: said(target)!, proof }, now);
      else if (action === 'readopt' && said(target) !== null) restoreLesson(store, evidenceRoot, { repo, actor: who.name, id: said(target)!, proof }, now);
      else if (action === 'reference' && /^[a-f0-9]{20}$/.test(target) && said(body.get('revision') ?? '') !== null) restoreReference(store, { repo, actor: who.name, id: target, fromRevision: said(body.get('revision') ?? '')!, proof }, now);
      else return refuse(response, who, 400, 'Choose one clean-up action.', back);
    } catch (error) {
      return sendScreen(response, 409, settingsViewScreen('Knowledge', {
        kind: 'settings-knowledge',
        mode: 'result',
        projects: consoleProjects().map(r => ({ repo: r, name: projectName(r) })),
        result: { title: 'Knowledge', text: error instanceof Error ? error.message : 'That could not be done.', backHref: back, backLabel: 'Back to Knowledge' },
        said: null,
        problem: null,
      }, { chrome: chromeFor(repo, 'settings') }));
    }
    return redirect(response, `${back}&saved=1`);
  }
  async function knowledgeDecision(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.knowledgeDecision);
    const repo = body.get('repo') ?? '', action = body.get('action') ?? '';
    if (!visible(repo) || !consoleProjects().includes(repo)) return refuse(response, who, 403, 'That project is outside your access.', '/settings/knowledge');
    if ((['repo', 'action', 'claim', 'why', 'decision', 'reason'] as const).some(k => body.getAll(k).length > 1) || !['record', 'retire'].includes(action)) return refuse(response, who, 400, 'Choose record or retire.', '/settings/knowledge');
    try {
      if (action === 'record') recordDecision(store, { repo, actor: who.name, draft: { claim: body.get('claim') ?? '', why: body.get('why') ?? '', sourceKind: 'manual' } }, now);
      else retireDecision(store, { repo, actor: who.name, id: Number(body.get('decision')), reason: body.get('reason') ?? '' }, now);
    } catch (error) {
      const draft = { claim: body.get('claim') ?? '', why: body.get('why') ?? '' };
      return knowledgeRefused(response, who.name, repo, draft, error, 'Project decisions are unavailable.');
    }
    return redirect(response, `/settings/knowledge?repo=${encodeURIComponent(repo)}&saved=1`);
  }
  async function knowledgeChange(ctx: HandlerContext): Promise<void> {
    const { response, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.knowledgeChange);
    const repo = body.get('repo') ?? '', action = body.get('action') ?? '';
    if (!visible(repo) || ![...(admissionList() ?? []),...managedRepos(),...store.knownRepos()].includes(repo)) return refuse(response,who,403,'That project is outside your access.','/settings/knowledge');
    if ((['repo','action','identity','revision','instructions','title','content','path','id','restore'] as const).some(k=>body.getAll(k).length>1) || !['instructions','save','remove','restore','apply'].includes(action) || !/^[0-9]+$/.test(body.get('revision')??'')) return refuse(response,who,400,'Invalid knowledge form.','/settings/knowledge');
    const draft:KnowledgeDraft = Object.fromEntries((['instructions','title','content','path','id'] as const).filter(k=>body.has(k)).map(k=>[k,body.get(k)!]));
    try {
      if (action === 'apply') applySavedKnowledge(store,repo,who.name,clock());
      else changeKnowledge(store,{repo,actor:who.name,identity:body.get('identity')??'',revision:Number(body.get('revision')),action:action as 'instructions'|'save'|'remove'|'restore',draft,restore:Number(body.get('restore'))},clock());
    } catch (error) {
      return knowledgeRefused(response, who.name, repo, draft, error, 'Project knowledge is unavailable.');
    }
    return redirect(response,`/settings/knowledge?repo=${encodeURIComponent(repo)}&saved=1`);
  }
  async function learningChange(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.learningChange);
    if (who.via !== "cookie") return refuse(response, who, 403, "Sign in to change learning.", "/settings/learning");
    const repo = body.get("repo") ?? "", action = body.get("action") ?? "";
    if (!visible(repo) || !consoleProjects().includes(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/learning");
    if ((["repo", "action", "identity", "revision", "lesson", "version", "sha", "family"] as const).some(k => body.getAll(k).length > 1) || !["adopt", "disable", "readopt", "drop-case", "reset", "enable", "pause"].includes(action) || !/^[0-9]+$/.test(body.get("revision") ?? "")) return refuse(response, who, 400, "Invalid learning form.", "/settings/learning");
    try {
      changeLearning(store, evidenceRoot, { repo, actor: who.name, identity: body.get("identity") ?? "", revision: Number(body.get("revision")), action: action as "adopt" | "disable" | "readopt" | "drop-case" | "reset" | "enable" | "pause", family: body.get("family") ?? "", lesson: Number(body.get("lesson")), version: Number(body.get("version")), sha: body.get("sha") ?? "" }, clock());
    } catch (error) {
      return sendScreen(response, 409, settingsViewScreen("Learning", {
        kind: "settings-learning",
        view: null,
        projects: consoleProjects().map(r => ({ repo: r, name: projectName(r) })),
        errorMessage: error instanceof Error ? error.message : "Learning could not be changed. Reload to retry.",
        reloadHref: `/settings/learning?repo=${encodeURIComponent(repo)}`,
        said: null,
        problem: null,
      }));
    }
    return redirect(response, `/settings/learning?repo=${encodeURIComponent(repo)}`);
  }
  const controlAct = (kind: "setup" | "instructions", step: "preview" | "approve") => async (ctx: HandlerContext): Promise<void> => {
    const { who, request, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectSetup);
    if (who.via !== "cookie") return refuse(response, who, 403, REMOTE_MESSAGES["step-up"]);
    const project = projectOf(who, request);
    if (project == null || body.get("repo") !== project || !visible(project)) return refuse(response, who, 409, "The selected project changed. Open project setup again.", "/control");
    if (kind === "instructions") {
      const preview = previewProjectInstructions(project);
      if (!preview.ok) return refuse(response, who, 400, preview.message, "/control");
      const nonceKey = `project-instructions:${project}`;
      if (step === "preview") {
        const nonce = mintApprovalNonce(who.name, nonceKey, preview.fingerprint);
        return sendScreen(response, 200, settingsViewScreen("Review agent instructions", {
          kind: "settings-control",
          sub: "instructions-preview",
          instructionsPreview: {
            repo: project,
            skillPath: preview.plan.skillPath,
            content: preview.content,
            fingerprint: preview.fingerprint,
            nonce,
          },
        }, { chrome: chromeFor(project, "settings"), sensitive: true }));
      }
      if (who.via === "cookie" && !consumeApprovalNonce(body.get("nonce") ?? "", who.name, nonceKey, body.get("fingerprint") ?? "")) return refuse(response, who, 409, "This instruction preview expired. Review it again.", "/control");
      if (!authenticateApprover(who, body.get("token") ?? "").ok) return refuse(response, who, 403, "Your operator credential is required.", "/control");
      const added = addProjectInstructions(project, body.get("fingerprint") ?? "");
      if (!added.ok) return refuse(response, who, 409, "The project instructions could not be installed. Review setup again.", "/control");
      return redirect(response, "/control");
    }
    const inputs: SetupInputs = { provider: body.get("provider") ?? "", model: body.get("model") ?? "", command: body.get("command") ?? "", seconds: body.get("seconds") ?? "" };
    const preview = previewSetup(store, project, inputs);
    if (!preview.ok) return refuse(response, who, 400, preview.message, "/control");
    const nonceKey = `project-setup:${project}`;
    if (step === "preview") {
      const nonce = mintApprovalNonce(who.name, nonceKey, preview.fingerprint);
      const models = preview.models === null ? null : { label: STARTER_ROUTES.claude.label, rows: preview.models.rows.map(row => ({ role: slotWords(row.slot), model: row.after?.model ?? (row.slot.phase === "repair" ? "same as the builder" : "not set") })) };
      return sendScreen(response, 200, settingsViewScreen("Approve project setup", {
        kind: "settings-control",
        sub: "setup-preview",
        setupPreview: {
          repo: project,
          inputs,
          fingerprint: preview.fingerprint,
          nonce,
          models,
        },
      }, { chrome: chromeFor(project, "settings"), sensitive: true }));
    }
    if (who.via === "cookie" && !consumeApprovalNonce(body.get("nonce") ?? "", who.name, nonceKey, body.get("fingerprint") ?? "")) return refuse(response, who, 409, "This setup preview expired. Review it again.", "/control");
    const approved = approveSetup(store, project, inputs, body.get("fingerprint") ?? "", who.name, body.get("token") ?? "", now);
    if (!approved.ok) return refuse(response, who, 409, approved.message, "/control");
    return redirect(response, "/control");
  };
  const slackAct = (action: ChatAppAction) => async (ctx: HandlerContext): Promise<void> => {
    const { request, response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.slack);
    if (!options.configDir) return refuse(response,who,403,"An installation approver can connect Slack.","/settings");
    const dir=options.configDir, state=new ChatState(store,"slack");
    const show=(problem:string,status=400)=>sendScreen(response,status,settingsViewScreen("Slack",{kind:"settings-chat-app",data:buildSlackViewData(store,dir,who.name),said:null,problem},{chrome:chromeFor(projectOf(who,request)??null,"settings"),sensitive:true}));
    if ((["password","app-token","bot-token"] as const).some(key=>body.getAll(key).length>1)) return show("Submit one value for each field.");
    const credentials=loadSlackCredentials(dir);
    if(action==="alerts") {
      if(!credentials || !state.bindings(credentials.installation).some(one=>state.live(one))) return show("Pair your Slack account first.",409);
      savePrimary(dir,"slack");return redirect(response,"/settings/slack");
    }
    // Connecting or pairing opens a way to act from Slack: a credential act. Unpairing or disconnecting only closes one.
    if(!authenticateCredential(who, body.get("password")??"").ok) return show("Enter your Toolroll password to change Slack access.",403);
    const generation=store.accountOf(who.name)!.generation;
    if(action==="connect") {
      try {
        const checked=await checkSlackCredentials((body.get("app-token")??"").trim(),(body.get("bot-token")??"").trim(),options.slackFetcher);
        const account=store.accountOf(who.name);
        if(account?.role!=="approver"||account.generation!==generation||account.revokedAt!==null) return show("Your access changed. Sign in again.",403);
        if(credentials || loadSlackCredentials(dir)) return show("Disconnect the current Slack app before connecting another.",409);
        saveSlackCredentials(dir,checked);
        // A fresh connection asks for the 👀 again at once (an app reinstalled with reactions:write).
        state.deleteMeta(checked.installation,ACK_REFUSED_META);
      } catch(error) {return show(error instanceof SlackError?error.message:"Slack could not be connected. Check the tokens and try again.");}
    } else if(action==="disconnect") {
      if(credentials) state.revoke(credentials.installation,now);
      clearSlackCredentials(dir);
    } else if(action==="unpair") {
      const mine=credentials?state.bindings(credentials.installation).find(one=>one.approver===who.name):undefined;
      if(mine) state.revokeBinding(mine,now);
    } else if(action==="pair") {
      if(!credentials) return show("Connect your Slack app first.",409);
      const mine=state.bindings(credentials.installation).find(one=>one.approver===who.name);
      if(mine&&state.live(mine)) return show("Your Slack account is already paired. Unpair it before pairing another.",409);
      if(mine) state.revokeBinding(mine,now);
      const code=state.pairing(credentials.installation,who.name,generation,now);
      return sendScreen(response,200,oneTimeChatPairScreen({
        chrome:chromeFor(projectOf(who,request)??null,"settings"),
        app:"slack",
        title:"Pair Slack",
        code,
        instruction:`In Slack, send /pair ${code} or message the bot: pair ${code}`,
        backHref:"/settings/slack",
        backLabel:"Back to Slack",
      }));
    }
    return redirect(response,"/settings/slack");
  };
  async function telegramRetry(ctx: HandlerContext): Promise<void> {
    const { who, response, now } = ctx;
    // The signed-in person's own unsent replies only: already written and fenced on the pairing; this sends them again now.
    store.retryTelegramReplies(who.name, now);
    return redirect(response, "/settings/telegram");
  }
  // Approving from chat, as the person's lasting setting (chat-approval.ts): for all their projects or one. Turning it
  // on or changing its limits is the mode's ceremony (the exact terms, a single-use nonce bound to them, the password
  // typed again); turning it off is one step, csrf only. Every change is a ledger line.
  const chatApprovalAct = (step: "confirm" | "save" | "off") => async (ctx: HandlerContext): Promise<void> => {
    const { request, response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.chatApproval);
    if ((["scope", "full-access", "cap-usd", "nonce", "digest", "token"] as const).some(key => body.getAll(key).length > 1)) return refuse(response, who, 400, "Submit one value for each field.", "/settings");
    const given = (body.get("scope") ?? "all").trim();
    const scope = given === "all" || given === "" ? CHAT_APPROVAL_ALL : identities.vouched(given, consoleProjects) ?? null;
    if (scope === null) return refuse(response, who, 403, "That isn't one of your projects.", "/settings");
    if (scope !== CHAT_APPROVAL_ALL && !(visible(scope) && store.accountCanAccess(who.name, scope))) return refuse(response, who, 403, "That isn't one of your projects.", "/settings");
    const where = scope === CHAT_APPROVAL_ALL ? "all your projects" : projectName(scope);
    if (step === "off") {
      const saved = setChatApproval(store, { approver: who.name, scope, enabled: false, via: "the console" }, now);
      return saved.ok ? redirect(response, `/settings?said=${encodeURIComponent(saved.said)}`) : refuse(response, who, 400, saved.message, "/settings");
    }
    const usd = (body.get("cap-usd") ?? "").trim();
    const cap = usd === "" ? null : Number(usd);
    if (cap !== null && !(Number.isFinite(cap) && cap >= 0 && cap <= 10_000)) return refuse(response, who, 400, "Give the attempt limit in dollars, like 5.", "/settings");
    const limits = { fullAccess: body.get("full-access") === "1", capMicrousd: cap === null ? null : Math.round(cap * 1_000_000) };
    const digest = createHash("sha256").update(JSON.stringify({ scope, ...limits })).digest("hex");
    if (step === "confirm") {
      const nonce = mintApprovalNonce(who.name, "chat-approval", digest);
      return sendScreen(response, 200, settingsViewScreen("Approve from chat", {
        kind: "settings-chat-approval",
        where,
        limitsWords: chatApprovalWords(limits),
        scope: scope === CHAT_APPROVAL_ALL ? "all" : scope,
        fullAccess: limits.fullAccess ? "1" : "",
        capUsd: usd,
        nonce,
        digest,
      }, { chrome: chromeFor(projectOf(who, request) ?? null, "settings"), sensitive: true }));
    }
    if (!consumeApprovalNonce(body.get("nonce") ?? "", who.name, "chat-approval", body.get("digest") ?? "") || body.get("digest") !== digest) return refuse(response, who, 409, "That form is stale. Read the terms again.", "/settings");
    const proved = authenticateAccount(store, who.name, body.get("token") ?? "");
    if (!proved.ok || proved.role !== "approver" || proved.generation !== who.session.generation) return refuse(response, who, 403, "Turning on approving from chat takes your password, typed again.", "/settings");
    const saved = setChatApproval(store, { approver: who.name, scope, enabled: true, limits, via: "the console" }, now);
    return saved.ok ? redirect(response, `/settings?said=${encodeURIComponent(saved.said)}`) : refuse(response, who, 400, saved.message, "/settings");
  };
  const telegramPairAct = (op: "pair" | "unpair") => async (ctx: HandlerContext): Promise<void> => {
    const { request, response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.telegramPair);
    const botId = options.telegramTokenFile === undefined ? null : loadBotToken(process.env, options.telegramTokenFile)?.botId ?? null;
    const show = (problem: string, status = 400) => sendScreen(response, status, settingsViewScreen("Telegram", { kind: "settings-chat-app", data: buildTelegramViewData(store, botId, who.name, now), said: null, problem }, { chrome: chromeFor(projectOf(who, request) ?? null, "settings"), sensitive: true }));
    if (body.getAll("password").length > 1) return show("Submit one value for each field.");
    if (botId === null) return show("Connect the Telegram bot first.", 409);
    const pairingIdentity = authenticateAccount(store, who.name, body.get("password") ?? "");
    if (!pairingIdentity.ok || pairingIdentity.role !== "approver" || pairingIdentity.generation !== who.session.generation) return show("Enter your Toolroll password to change your phone pairing.", 403);
    if (op === "unpair") {
      store.unpairTelegram(botId, who.name, now);
      return redirect(response, "/settings/telegram");
    }
    if (store.liveTelegramBindings(botId).some(binding => binding.approver === who.name)) return show("Your phone is already paired. Unpair it before pairing another.", 409);
    const code = mintPairingCode();
    store.createTelegramPairing({ codeHash: hashPairingCode(code), approver: who.name, by: who.name, ttlMs: PAIRING_TTL_MS }, now);
    return sendScreen(response, 200, oneTimeChatPairScreen({
      chrome: chromeFor(projectOf(who, request) ?? null, "settings"),
      app: "telegram",
      title: "Pair Telegram",
      code,
      instruction: `In Telegram, send /pair ${code} to your bot.`,
      backHref: "/settings/telegram",
      backLabel: "Back to Telegram",
    }));
  };
  const teamsAct = (action: ChatAppAction) => async (ctx: HandlerContext): Promise<void> => {
    const { request, response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.teams);
    if (!options.configDir) return refuse(response, who, 403, "An installation approver can connect Teams.", "/settings");
    const dir = options.configDir, state = new ChatState(store, "teams");
    const show = (problem: string, status = 400) => sendScreen(response, status, settingsViewScreen("Teams", { kind: "settings-chat-app", data: buildTeamsViewData(store, dir, who.name, options.publicUrl ?? null), said: null, problem }, { chrome: chromeFor(projectOf(who, request) ?? null, "settings"), sensitive: true }));
    if ((["password", "app-id", "tenant", "secret"] as const).some(key => body.getAll(key).length > 1)) return show("Submit one value for each field.");
    const credentials = loadTeamsCredentials(dir);
    if (action === "alerts") {
      if (!credentials || !state.bindings(credentials.installation).some(one => state.live(one))) return show("Pair your Teams account first.", 409);
      savePrimary(dir, "teams"); return redirect(response, "/settings/teams");
    }
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return show("Enter your Toolroll password to change Teams access.", 403);
    const generation = store.accountOf(who.name)!.generation;
    if (action === "connect") {
      try {
        const checked = await checkTeamsCredentials((body.get("app-id") ?? "").trim(), (body.get("tenant") ?? "").trim(), (body.get("secret") ?? "").trim(), options.teamsFetcher);
        const account = store.accountOf(who.name);
        if (account?.role !== "approver" || account.generation !== generation || account.revokedAt !== null) return show("Your access changed. Sign in again.", 403);
        if (credentials || loadTeamsCredentials(dir)) return show("Disconnect the current Teams app before connecting another.", 409);
        saveTeamsCredentials(dir, checked);
      } catch (error) { return show(error instanceof TeamsError ? error.message : "Teams could not be connected. Check the app id, tenant and secret."); }
    } else if (action === "disconnect") {
      if (credentials) state.revoke(credentials.installation, now);
      clearTeamsCredentials(dir);
    } else if (action === "unpair") {
      const mine = credentials ? state.bindings(credentials.installation).find(one => one.approver === who.name) : undefined;
      if (mine) state.revokeBinding(mine, now);
    } else if (action === "pair") {
      if (!credentials) return show("Connect your Teams app first.", 409);
      const mine = state.bindings(credentials.installation).find(one => one.approver === who.name);
      if (mine && state.live(mine)) return show("Your Teams account is already paired. Unpair it before pairing another.", 409);
      if (mine) state.revokeBinding(mine, now);
      const code = state.pairing(credentials.installation, who.name, generation, now);
      return sendScreen(response, 200, oneTimeChatPairScreen({
        chrome: chromeFor(projectOf(who, request) ?? null, "settings"),
        app: "teams",
        title: "Pair Teams",
        code,
        instruction: `In Microsoft Teams, send: pair ${code}`,
        backHref: "/settings/teams",
        backLabel: "Back to Teams",
      }));
    }
    return redirect(response, "/settings/teams");
  };
  const discordAct = (action: ChatAppAction) => async (ctx: HandlerContext): Promise<void> => {
    const { request, response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.discord);
    if (!options.configDir) return refuse(response,who,403,"An installation approver can connect Discord.","/settings");
    const dir=options.configDir, state=new ChatState(store,"discord");
    const show=(problem:string,status=400)=>sendScreen(response,status,settingsViewScreen("Discord",{kind:"settings-chat-app",data:buildDiscordViewData(store,dir,who.name),said:null,problem},{chrome:chromeFor(projectOf(who,request)??null,"settings"),sensitive:true}));
    if ((["password","bot-token"] as const).some(key=>body.getAll(key).length>1)) return show("Submit one value for each field.");
    const credentials=loadDiscordCredentials(dir);
    if(action==="alerts") {
      if(!credentials || !state.bindings(credentials.installation).some(one=>state.live(one))) return show("Pair your Discord account first.",409);
      savePrimary(dir,"discord");return redirect(response,"/settings/discord");
    }
    if(!authenticateCredential(who, body.get("password")??"").ok) return show("Enter your Toolroll password to change Discord access.",403);
    const generation=store.accountOf(who.name)!.generation;
    if(action==="connect") {
      try {
        const checked=await checkDiscordCredentials((body.get("bot-token")??"").trim(),options.discordFetcher);
        const account=store.accountOf(who.name);
        if(account?.role!=="approver"||account.generation!==generation||account.revokedAt!==null) return show("Your access changed. Sign in again.",403);
        if(credentials || loadDiscordCredentials(dir)) return show("Disconnect the current Discord app before connecting another.",409);
        saveDiscordCredentials(dir,checked);
      } catch(error) {return show(error instanceof DiscordError?error.message:"Discord could not be connected. Check the token and try again.");}
    } else if(action==="disconnect") {
      if(credentials) state.revoke(credentials.installation,now);
      clearDiscordCredentials(dir);
    } else if(action==="unpair") {
      const mine=credentials?state.bindings(credentials.installation).find(one=>one.approver===who.name):undefined;
      if(mine) state.revokeBinding(mine,now);
    } else if(action==="pair") {
      if(!credentials) return show("Connect your Discord app first.",409);
      const mine=state.bindings(credentials.installation).find(one=>one.approver===who.name);
      if(mine&&state.live(mine)) return show("Your Discord account is already paired. Unpair it before pairing another.",409);
      if(mine) state.revokeBinding(mine,now);
      const code=state.pairing(credentials.installation,who.name,generation,now);
      return sendScreen(response,200,oneTimeChatPairScreen({
        chrome:chromeFor(projectOf(who,request)??null,"settings"),
        app:"discord",
        title:"Pair Discord",
        code,
        instruction:`In Discord, send /pair ${code} (or DM the bot: pair ${code})`,
        backHref:"/settings/discord",
        backLabel:"Back to Discord",
      }));
    }
    return redirect(response,"/settings/discord");
  };
  async function messagingSave(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    if (options.configDir === undefined || options.telegramTokenFile === undefined) return refuse(response, who, 404, "There's no page at this address.", "/chat");
    const body = readForm(posted, CONSOLE_FORMS.messaging);
    const wanted = (body.get("primary") ?? "").trim();
    const facts = effectivePrimary(process.env, options.configDir, loadBotToken(process.env, options.telegramTokenFile) !== null);
    // Only a CONFIGURED service may page — choosing silence is not a
    // selection, and an unconfigured primary would page nobody.
    if (!isMessagingChannel(wanted) || !facts.configured.includes(wanted)) {
      return refuse(response, who, 400, "primary must be one of the configured services");
    }
    savePrimary(options.configDir, wanted);
    return redirect(response, `/settings/alerts?said=${encodeURIComponent("Alerts go through the chosen app now.")}#alert-service`);
  }
  async function permissionDefaultSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    if (options.telegramTokenFile === undefined) return refuse(response, who, 404, "There's no page at this address.", "/chat");
    const body = readForm(posted, CONSOLE_FORMS.permissionDefault);
    const wanted = body.get("permission-mode");
    if (wanted !== "auto" && wanted !== "bypassPermissions") {
      return refuse(response, who, 400, "permissions must be Auto or Full access", "/settings");
    }
    // Widening every new task to Full access widens where builds write: a credential act, a password typed now, never the
    // session (solo or Passwordless). Back to Auto narrows, and needs none.
    if (wanted === "bypassPermissions" && store.permissionDefault().mode !== "bypassPermissions" && !authenticateCredential(who, body.get("password") ?? "").ok) {
      return redirect(response, `/settings/approval?problem=${encodeURIComponent("Enter your Toolroll password to start new tasks with Full access. Nothing changed.")}#defaults`);
    }
    store.setPermissionDefault(wanted, who.name, now);
    return redirect(
      response,
      `/settings/approval?said=${encodeURIComponent(
        wanted === "bypassPermissions"
          ? "New tasks now start with Full access. Approved tasks keep their setting."
          : "New tasks now start with Auto. Approved tasks keep their setting.",
      )}`,
    );
  }
  async function qualityDefaultSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    if (options.telegramTokenFile === undefined) return refuse(response, who, 404, "There's no page at this address.", "/chat");
    const body = readForm(posted, CONSOLE_FORMS.qualityDefault);
    const wanted = body.get("quality-mode");
    if (!isQualityMode(wanted)) {
      return refuse(response, who, 400, "quality must be Default or Strict / release", "/settings");
    }
    store.setQualityDefault(wanted, who.name, now);
    return redirect(
      response,
      `/settings/approval?said=${encodeURIComponent(
        wanted === "strict"
          ? "New tasks now use Strict / release. Approved tasks keep their setting."
          : "New tasks now use Default quality. Approved tasks keep their setting.",
      )}`,
    );
  }
  async function notificationsSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.notifications);
    // Each person's own choice: a closed list of modes and a 24-hour HH:MM, or off.
    const mode = body.get("mode"), time = (body.get("digest") ?? "").trim(), shots = body.get("screenshots");
    if (mode !== null && mode !== "quiet" && mode !== "all") return refuse(response, who, 400, "choose Only when I'm needed or Every step", "/settings");
    if (time !== "" && time !== "off" && !isDigestTime(time)) return refuse(response, who, 400, "the evening digest time is HH:MM, or off", "/settings");
    if (shots !== null && !RESULT_SCREENSHOTS.includes(shots as ResultScreenshots)) return refuse(response, who, 400, "choose Off, First one or Up to 4", "/settings");
    const before = store.notificationPreference(who.name);
    const after = store.setNotificationPreference(who.name, { ...(mode === null ? {} : { mode }), ...(time === "" ? {} : { digestAt: time === "off" ? null : time }),
      ...(shots === null ? {} : { screenshots: shots as ResultScreenshots }) }, who.name, now);
    const said = after.mode !== before.mode
      ? after.mode === "quiet" ? "Chats now message you only when you're needed." : "Chats now message you at every step."
      : after.screenshots !== before.screenshots
      ? after.screenshots === "off" ? "Results arrive without screenshots." : `Results arrive with ${after.screenshots === "first" ? "their first screenshot" : "up to 4 screenshots"}.`
      : after.digestAt === null ? "Evening digest off." : `Evening digest at ${after.digestAt}.`;
    return redirect(response, `/settings/alerts?said=${encodeURIComponent(said)}#notifications`);
  }
  async function notificationsMute(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.notificationsMute);
    // Each person's own pings: a muted project stays in Work and the evening digest.
    const repo = body.get("repo") ?? "";
    const project = notificationProjects(store, who.name).find(one => one.repo === repo);
    if (project === undefined) return refuse(response, who, 400, "that project isn't one you can see", "/settings");
    const muted = body.get("pings") !== "on";
    store.setProjectMuted(who.name, repo, muted, now);
    return redirect(response, `/settings/alerts?said=${encodeURIComponent(muted ? `${project.name} muted. It still shows in Work and your evening digest.` : `${project.name} pings you again.`)}#notifications`);
  }
  async function telegramDigestSave(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    if (options.telegramTokenFile === undefined) return refuse(response, who, 404, "There's no page at this address.", "/chat");
    const body = readForm(posted, CONSOLE_FORMS.telegramDigest);
    // The cadence is a closed list of minutes — never a free number from
    // a form; "off" clears it. Any approver session may set it.
    const wanted = (body.get("every") ?? "").trim();
    const allowed: Record<string, number | null> = { off: null, "30": 30, "60": 60, "240": 240, "720": 720, "1440": 1440 };
    if (!(wanted in allowed)) return refuse(response, who, 400, "the digest cadence is one of the listed choices", "/settings");
    const minutes = allowed[wanted] ?? null;
    store.setTelegramDigest(minutes === null ? null : minutes * 60_000, who.name, now);
    return redirect(response, `/settings/alerts?said=${encodeURIComponent(minutes === null ? "Digest off: each update arrives as it happens." : `Digest every ${minutes >= 60 ? `${minutes / 60}h` : `${minutes}m`}. Anything that needs you still arrives at once.`)}`);
  }
  const providerKeyAct = (op: "save" | "clear") => async (ctx: HandlerContext): Promise<void> => {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.providerKey);
    // The central gate already required an ACTIVE approver; the value is
    // write-only from here — status pages say set/not-set, never bytes.
    const provider = body.get("provider") ?? "";
    if (!isProviderId(provider)) return refuse(response, who, 400, "unknown provider", "/settings");
    if (!isKeyedProvider(provider)) return refuse(response, who, 400, `${ownSignInOf(provider).name} signs in its own way — Toolroll keeps no key for it`, "/settings");
    if (op === "clear") {
      // OpenRouter's key is shared with the lead (openrouter-key.ts): both its copies go, so a restart can't bring one back.
      const forgotten = provider === "openrouter" ? forgetOpenRouterKey({ home: providerHome, configDir: options.configDir }) : null;
      const cleared = forgotten?.removed ?? clearProviderKey(provider, providerHome);
      if (provider === "openrouter") runtime.catalogCache = null;
      const clearedMode = readAuthMode(provider, providerHome);
      return redirect(response, `/settings/agents?said=${encodeURIComponent(
        forgotten?.warning ?? (!cleared
          ? "no stored key to remove"
          : clearedMode === "subscription"
            ? `the ${provider} key is removed — ${provider} uses its own login, so builds are unaffected`
            : `the ${provider} key is removed — an environment variable, if one exists, takes over`),
      )}#providers`);
    }
    // Validate EVERYTHING before mutating anything (Codex round 5,
    // finding 2): an invalid key must never persist a mode change it
    // then hides, a mode equal to the current one is not a "change",
    // and an unchanged blank form does nothing.
    // Saving a key (or how the provider is paid) is a credential act: a password typed now, never the session.
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return redirect(response, `/settings/agents?problem=${encodeURIComponent("Enter your Toolroll password to save a key. Nothing changed.")}#providers`);
    const wantedMode = body.get("auth-mode");
    const value = (body.get("value") ?? "").trim();
    const modeSelected = wantedMode === "subscription" || wantedMode === "api-key";
    const currentMode = readAuthMode(provider, providerHome);
    if (!modeSelected && value === "") {
      return refuse(response, who, 400, "nothing to change — paste a key or pick a sign-in", "/settings");
    }
    // A selected-but-inapplicable mode (openrouter subscription) refuses
    // before any write.
    if (modeSelected && wantedMode === "subscription" && !SUBSCRIPTION_CAPABLE[provider]) {
      return refuse(response, who, 409, `${provider} has no subscription login — it is API-key only`, "/settings");
    }
    // A present key must be plausible BEFORE the mode is touched.
    if (value !== "" && !plausibleKey(value)) {
      return refuse(response, who, 400, "that does not look like an API key — check the paste and try again", "/settings");
    }
    // Apply the mode only when it actually differs.
    const modeChanged = modeSelected && wantedMode !== currentMode;
    if (modeChanged) setAuthMode(provider, wantedMode, providerHome);
    const modeNote = modeChanged ? ` \u00b7 ${provider} now uses ${wantedMode === "api-key" ? "the API key" : "its own subscription / login"}` : "";
    if (value === "") {
      return redirect(response, `/settings/agents?said=${encodeURIComponent(modeChanged ? `${provider} now uses ${wantedMode === "api-key" ? "the API key" : "its own subscription / login"}` : `no change — ${provider} already uses ${currentMode === "api-key" ? "the API key" : "its own subscription / login"}`)}#providers`);
    }
    // known plausible; OpenRouter's is the one shared key (openrouter-key.ts), saved where the lead reads it too.
    if (provider === "openrouter") { saveOpenRouterKey(value, { home: providerHome, configDir: options.configDir }); runtime.catalogCache = null; }
    else saveProviderKey(provider, value, providerHome);
    // Verify right now, so a paste gets an immediate yes/no instead of a
    // failed build later. A stored-but-unreachable key still says so.
    // In API-key mode the account check tests the stored key, and remembers the answer until the key changes.
    const checked = readAuthMode(provider, providerHome) === "api-key" ? await connectionCheck(provider, true) : null;
    const verdict = checked?.verdict ?? await verifyProviderKey(provider, value);
    const stored = `the ${provider} key is stored`;
    return redirect(response, `/settings/agents?said=${encodeURIComponent((verdict.ok ? `${stored} and verified — it works` : `${stored}. ${verdictWords(provider, verdict)}`) + modeNote)}#providers`);
  };
  async function telegramTokenSave(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    if (options.telegramTokenFile === undefined) return refuse(response, who, 404, "There's no page at this address.", "/chat");
    const body = readForm(posted, CONSOLE_FORMS.telegramToken);
    // The bot's token is a credential: saving it takes a password typed now, never the session.
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return redirect(response, `/settings/alerts?problem=${encodeURIComponent("Enter your Toolroll password to save the bot token. Nothing changed.")}#telegram-token`);
    const value = body.get("token") ?? "";
    const saved = saveBotToken(options.telegramTokenFile, value);
    if (!saved.ok) return redirect(response, `/settings/alerts?problem=${encodeURIComponent(saved.message)}#telegram-token`);
    return redirect(response, `/settings/alerts?said=${encodeURIComponent("Bot token saved. Pair your phone on the Telegram page.")}#telegram-token`);
  }
  // v87: the mail server Send email steps use, and a test email to its own address.
  const emailAct = (op: "save" | "test" | "read-test") => async (ctx: HandlerContext): Promise<void> => {
    const { who, response, posted } = ctx;
    if (who.role !== "approver" || options.configDir === undefined) return refuse(response, who, 404, "There's no page at this address.", "/chat");
    const body = readForm(posted, CONSOLE_FORMS.email);
    const said = (words: string, key: "said" | "problem" = "said") => redirect(response, `/settings/alerts?${key}=${encodeURIComponent(words)}#email`);
    if (op === "save") {
      // The mail account's sign-in is a credential: a password typed now (the form's `token`), never the session.
      if (!authenticateCredential(who, body.get("token") ?? "").ok) return said("Enter your Toolroll password to save email. Nothing changed.", "problem");
      const saved = saveEmailSettings(options.configDir, { host: body.get("host"), port: body.get("port"), secure: body.get("secure"), user: body.get("user"), from: body.get("from"), password: body.get("password"), imapHost: body.get("imapHost"), imapPort: body.get("imapPort") });
      return saved.ok ? said(saved.said) : said(saved.message, "problem");
    }
    if (op === "read-test") {
      // Sign in and open the inbox read-only, as an Inbox trigger's first check does: nothing is read or changed.
      const signed = await mailboxAccess(options.configDir, options.googleFetch ?? fetch);
      if (!signed.ok) return said(signed.said);
      const opened = await (options.flowTriggerIo?.mail ?? readThroughImap)(signed.access, "INBOX", null, 1);
      return said(opened.ok ? `Reading works: signed in to the inbox of ${signed.address}.` : opened.said);
    }
    const account = await sendingAccount(options.configDir, options.googleFetch ?? fetch);
    if (!account.ok) return said(account.said === "Email isn't set up yet. Add your mail server in Settings → Email." ? "Set up email first." : account.said);
    const settings = account.settings;
    const sent = await (options.mailSender ?? sendThroughServer)(settings, { from: settings.from, to: [settings.from], subject: "Toolroll: test email", text: "This is a test from Toolroll. Send email steps in your flows will come from this address." });
    return said(sent.ok ? `Sent a test email to ${settings.from}.` : sent.said);
  };
  // v89: a Google account for email: save the OAuth client and go to Google's consent screen, or disconnect.
  const googleAct = (op: "connect" | "disconnect") => async (ctx: HandlerContext): Promise<void> => {
    const { who, request, response, posted } = ctx;
    if (who.role !== "approver" || options.configDir === undefined) return refuse(response, who, 404, "There's no page at this address.", "/chat");
    const body = readForm(posted, CONSOLE_FORMS.google);
    const said = (words: string) => redirect(response, `/settings/alerts?said=${encodeURIComponent(words)}#email`);
    if (op === "disconnect") {
      await disconnectGoogle(options.configDir, options.googleFetch ?? fetch);
      return said("Google disconnected. Email goes through the mail server again, if one is set up.");
    }
    // Connecting a Google account stores its client secret and, after consent, its sign-in: a credential act.
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return redirect(response, `/settings/alerts?problem=${encodeURIComponent("Enter your Toolroll password to connect Google. Nothing changed.")}#email`);
    const saved = saveGoogleClient(options.configDir, { clientId: body.get("clientId"), clientSecret: body.get("clientSecret") });
    if (!saved.ok) return said(saved.message);
    const origin = consoleOrigin(request.headers.host);
    if (origin === null) return said("Connect Google from this computer (localhost) or from your https address.");
    const consent = googleConsent(readGoogleMail(options.configDir)!, `${origin}${GOOGLE_CALLBACK}`, who.name);
    for (const [key, visit] of googleVisits) if (visit.expires < Date.now()) googleVisits.delete(key);
    googleVisits.set(consent.visit.state, consent.visit);
    return goOutside(response, consent.url, "Going to Google to sign in…", { state: consent.visit.state, path: GOOGLE_CALLBACK, secure: origin.startsWith("https:") });
  };
  const modeAct = (step: "confirm" | "sign") => async (ctx: HandlerContext): Promise<void> => {
    const { who, request, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.mode);
    if (who.via !== "cookie") return refuse(response, who, 403, "signing a mode is a browser ceremony");
    const project = projectOf(who, request);
    if (project === null || project === undefined) {
      return refuse(response, who, 409, "open a project first — a mode is signed per repository", "/mode");
    }
    const name: ModeName = body.get("name") === "hands-off" ? "hands-off" : "standard";
    const days = Math.max(1, Math.min(MODE_MAX_DAYS, Math.floor(Number(body.get("days") ?? "1")) || 1));
    const expiry = new Date(now.getTime() + days * 24 * 60 * 60_000).toISOString();
    const preset = presetTerms(name, expiry);
    const terms: ModeTerms = {
      ...preset,
      autoApproveFiling: body.get("auto-approve") === "" || body.get("auto-approve") === null ? preset.autoApproveFiling : body.get("auto-approve") === "1",
      planAuto: body.get("plan-auto") === "1",
      reviewAuto: false,
      reviewRetryAuto: false,
      // Repairing failed checks: only the explicit choice grants it, with the limit it signs (check-repair.ts).
      repairAuto: body.get("repair-auto") === "1",
      repairMaxAttempts: body.get("repair-auto") === "1" ? CHECK_REPAIR_LIMIT : 0,
      // Approving from the paired chat: only the explicit choice grants it, naming every chat app it covers (a grant
      // signed before it named them stays Telegram only).
      chatApprove: body.get("chat-approve") === "1",
      ...(body.get("chat-approve") === "1" ? { chatApproveChats: CHAT_APPROVE_ALL } : {}),
      publication: body.get("publication") === "automerge" ? "automerge" : "notify",
    };
    if ((["review-auto", "review-retry-auto"] as const).some(field => body.get(field) === "1")) {
      return refuse(response, who, 400, "Review scheduling is no longer available. Reload the mode form.", "/mode");
    }
    if (terms.planAuto && !terms.autoApproveFiling) {
      return refuse(response, who, 400, "Automatic planner approval requires automatic filing approval.", "/mode");
    }
    if (terms.publication === "automerge" && !store.hasMergeCapableGrant(project, now)) {
      return refuse(response, who, 409, "self-merging needs a merge-capable publication grant first — grant one, then sign", "/mode");
    }
    const digest = modeDigestOf(terms);

    if (step === "confirm") {
      // THE CEREMONY (M1): every resolved term in words, and the password
      // signs exactly this digest — a drifted form refuses at /mode/sign.
      const nonce = mintApprovalNonce(who.name, "mode-sign", `${project}:${digest}`);
      const signed = Object.fromEntries((["name", "days", "publication", "auto-approve", "plan-auto", "chat-approve", "repair-auto"] as const)
        .map(field => [field, body.get(field) ?? ""]));
      const proof = signed["repair-auto"] === "1" ? "mode-sign-repair" as const
        : signed["chat-approve"] === "1" ? "mode-sign-chat-approve" as const : "mode-sign" as const;
      return sendScreen(response, 200, settingsViewScreen("Sign the mode", {
        kind: "settings-mode-confirm",
        modeName: name,
        projectName: projectName(project),
        words: modeWords(terms),
        proof,
        hiddenFields: { nonce, digest, ...signed, expiry },
      }, { chrome: chromeFor(project, "mode"), sensitive: true }));
    }

    // /mode/sign: the fixed expiry rides the form; the digest is
    // RE-DERIVED from the posted fields — drift is a 409, never a guess.
    const fixedExpiry = body.get("expiry") ?? "";
    const signedTerms: ModeTerms = { ...terms, absoluteExpiry: fixedExpiry };
    const rederived = modeDigestOf(signedTerms);
    const nonce = body.get("nonce") ?? "";
    if (!consumeApprovalNonce(nonce, who.name, "mode-sign", `${project}:${body.get("digest") ?? ""}`)) {
      return refuse(response, who, 409, "that form is stale — read the terms again", "/mode");
    }
    if (rederived !== (body.get("digest") ?? "") || Date.parse(fixedExpiry) <= now.getTime()) {
      return refuse(response, who, 409, "the terms moved while you were reading — read them again", "/mode");
    }
    const token = body.get("token") ?? "";
    // A mode that lets a chat app approve, or repairs start by themselves, opens a way to act: a credential act. Any other mode is an ordinary one.
    const fastModeOk = body.get("chat-approve") !== "1" && body.get("repair-auto") !== "1"
      && fastOwnerMay("mode-sign", runtime.fastPrincipalOf(who, ctx.request), now);
    if (!fastModeOk) {
      if (!(body.get("chat-approve") === "1" || body.get("repair-auto") === "1" ? authenticateCredential(who, token) : authenticateApprover(who, token)).ok) {
        return refuse(response, who, 403, "signing a mode takes your password, typed again", "/mode");
      }
    }
    store.signMode(
      {
        repo: project,
        name: signedTerms.name,
        termsJson: modeTermsJson(signedTerms),
        digest: rederived,
        signedBy: who.name,
        absoluteExpiry: signedTerms.absoluteExpiry,
        publication: signedTerms.publication,
      },
      now,
    );
    return redirect(response, `/mode?said=${encodeURIComponent(`The ${signedTerms.name} mode is signed for ${projectName(project)}.`)}`);
  };
  async function modeRevoke(ctx: HandlerContext): Promise<void> {
    const { who, request, response, now } = ctx;
    if (who.via !== "cookie") return refuse(response, who, 403, "ending a mode is a browser act");
    const project = projectOf(who, request);
    if (project === null || project === undefined) return refuse(response, who, 409, "open a project first", "/mode");
    // LOWERING authority is ONE CLICK for any approver (the v4 ruling):
    // csrf only, no password — the fastest possible off-switch.
    const ended = store.revokeMode(project, who.name, "operator", now);
    return redirect(response, ended ? "/mode?said=the%20mode%20is%20ended%20—%20every%20act%20falls%20back%20to%20its%20own%20ceremony" : "/mode");
  }
  // Settings → Lead: the name and persona this person's lead speaks with.
  async function leadIdentity(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadIdentity);
    const checked = checkLeadIdentity(body.get("name") ?? "", body.get("persona") ?? "");
    if (!checked.ok) return redirect(response, chatReturnWithSaid("/settings/lead", checked.message));
    store.setLeadConfig(who.name, checked.identity.name, checked.identity.persona, now);
    return redirect(response, "/settings/lead?saved=1");
  }
  // Settings → Lead: what this person's lead knows about them, one line each.
  async function leadAbout(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadAbout);
    const checked = checkAboutYou(body.get("about") ?? "");
    if (!checked.ok) return redirect(response, chatReturnWithSaid("/settings/lead", checked.message));
    saveAboutYou(store, who.name, checked.lines, now);
    return redirect(response, "/settings/lead?saved=about");
  }
  // Settings → Lead: stop the lead following up on one of your promises.
  async function leadPromiseCancel(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadPromiseCancel);
    const id = Number(body.get("promise"));
    const done = Number.isSafeInteger(id) && cancelCommitment(store, who.name, id, who.name, "Cancelled in Settings.", now);
    // The promise leaving the list says it was cancelled; only a refusal needs words.
    return redirect(response, done ? "/settings/lead" : chatReturnWithSaid("/settings/lead", "That promise was already closed."));
  }
  // Turn the lead on with any ready coding agent provider (Claude Code, Codex, Gemini, Grok, OpenRouter, or Anthropic).
  async function leadOn(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadOn);
    const asked = body.get("agent");
    const requested = asked === null ? null : normalizeLeadProvider(asked);
    if (body.sent.getAll("agent").length > 1 || (asked !== null && requested === null)) {
      return refuse(response, who, 400, "Choose Claude Code, Codex, Gemini, Grok, OpenRouter, or Anthropic.", "/settings/lead");
    }
    const back = body.get("return") === "/welcome" ? "/welcome" : null;
    await checkLocalAgents(true);
    const available = availableLeadProviders();
    let provider: ChatProviderId | null = null;
    if (requested !== null) {
      const entry = available.find(one => one.provider === requested);
      if (entry?.ready) provider = requested;
    } else {
      provider = available.find(one => one.ready)?.provider ?? null;
    }
    if (provider === null) {
      const words = requested === null
        ? `No agent is signed in on this computer yet. Run ${agentSignInCommand()}, then try again.`
        : `${leadProviderLabel(requested)} isn't ready on this computer yet.`;
      return redirect(response, back ?? chatReturnWithSaid("/settings/lead", words));
    }
    const fromLeadChat = body.get("return") === "/chat";
    let switched: string | null = null;
    store.transact(() => {
      const current = store.getChatConfig();
      if (current?.provider !== provider) {
        if (isSubscriptionChatProvider(provider)) {
          store.setChatConfig({ provider, model: "default", dailyTurns: carriedChatDailyTurns(provider, fromLeadChat ? current : null), weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, who.name, now);
        } else {
          const defaultModel = provider === "openrouter-api" ? "anthropic/claude-sonnet-5" : "claude-sonnet-5";
          const price = livePin(store, provider, defaultModel) ?? priceOf(defaultModel);
          if (price === null) return;
          // A cap already set is kept (switching providers never raises it); a first paid lead starts at $25 a week.
          const ceiling = current !== null && current.weeklyCeilingMicrousd > 0 ? current.weeklyCeilingMicrousd : 25_000_000;
          store.setChatConfig({ provider, model: defaultModel, dailyTurns: carriedChatDailyTurns(provider, fromLeadChat ? current : null), weeklyCeilingMicrousd: ceiling, priceInMicrousd: price.inMicrousd, priceOutMicrousd: price.outMicrousd }, who.name, now);
          switched = leadSwitchWords(provider, defaultModel, ceiling, price);
        }
      } else if (!isSubscriptionChatProvider(provider)) {
        reconcileStaleChatPricePin(store, now);
      }
      const agent = defaultAgentOf(provider);
      if (!fromLeadChat && who.via === "cookie" && who.authority === "local-owner" && agent !== null) fillDefaultRouting(store, agent, who.name, { kind: "local-owner" }, now);
    });
    // A paid lead says what it costs and its weekly cap, in the words the page shows.
    return redirect(response, switched === null ? back ?? "/chat" : chatReturnWithSaid(back ?? "/chat", switched));
  }

  function modelScope(query: URLSearchParams) {
    const projects = consoleProjects();
    const asked = query.get("scope") ?? INSTALLATION_SCOPE;
    const scope = asked !== INSTALLATION_SCOPE && projects.includes(asked) ? asked : INSTALLATION_SCOPE;
    return { projects, scope, repo: scope === INSTALLATION_SCOPE ? null : scope };
  }

  /** Legacy role menus for the engine and paired phones. */
  function roleMenus(now: Date, query: URLSearchParams, catalog = leadCatalog(providerHome)) {
    const runtimes = runtimeStates(store);
    const installed = new Set(runtimes.map(one => one.tool));
    const openrouter = (readProviderKey("openrouter", providerHome) ?? process.env["OPENROUTER_API_KEY"] ?? "") !== "";
    // Every agent can be chosen, installed or not: one this computer doesn't have says so in the picker (the console's
    // own detection, else the CLI check), and a task routed to it says how to install it (dispatch.ts agent-not-installed).
    const detected = runtime.localAgents?.agents ?? null;
    const missing = (id: ProviderId): boolean => detected !== null
      ? detected.some(one => one.id === id && one.state === "not-installed")
      : (id === "antigravity" || Object.hasOwn(RUNTIME_TOOLS, id)) && runtimes.length > 0 &&
        !(installed as ReadonlySet<string>).has(id === "antigravity" ? "agy" : id);
    const makerLabel = (id: ProviderId): string => id === "gemini" ? "Gemini CLI" : ASSISTANTS[id]?.name ?? id;
    const makers: { label: string; provider: ProviderId; on: boolean }[] = PROVIDER_IDS.filter(provider => provider !== "gemini").map(provider => {
      const base = makerLabel(provider);
      return {
        provider,
        label: provider !== "openrouter" && missing(provider) ? `${base} (not installed)` : base,
        on: provider === "openrouter" ? openrouter : true,
      };
    });
    const { scope, repo } = modelScope(query);
    const said_ = (pair: { provider: string; model: string | null }) => `${ASSISTANTS[pair.provider as ProviderId]?.name ?? pair.provider} · ${modelWords(store, pair.provider, pair.model)}`;
    const build = resolvePhaseAgent(store, "build", repo, {});
    // One provider's options, read once for every role that offers it (and the agent check below).
    const optionsRead = new Map<ProviderId, ReturnType<typeof modelOptions>>();
    const optionsOf = (provider: ProviderId) => {
      const known = optionsRead.get(provider);
      if (known !== undefined) return known;
      const read = modelOptions(store, provider, now, providerHome, catalog.models);
      optionsRead.set(provider, read);
      return read;
    };
    const roles: RoleView[] = SLOTS.map(slot => {
      const own = migrateLegacyGeminiPair(rowAt(store, scope, slot), slot.phase);
      const inherited = repo === null ? null : migrateLegacyGeminiPair(rowAt(store, INSTALLATION_SCOPE, slot), slot.phase);
      const unset = repo !== null ? (inherited === null ? "Same as the installation (not set)" : `Same as the installation (${inherited.model ?? inherited.provider})`)
        : slot.phase === "repair" ? "Same as the builder" : slot.phase === "review" ? "Same as the planner"
        : slot.tier === "light" ? "Not set: small tasks use the routine builder" : slot.tier === "strong" ? "Not set: uses the routine one" : "Not set";
      const words = own !== null ? said_(own) : inherited !== null ? `Inherits the installation's: ${said_(inherited)}`
        : slot.phase === "repair" ? "Follows the builder" : slot.phase === "review" ? "Follows the planner" : slot.tier !== "routine" ? "Uses the routine one" : "Not set";
      const groups = makers.filter(one => one.on
        && !(slot.phase === "review" && one.provider === "gemini")
        && !((slot.phase === "plan" || slot.phase === "review") && buildsOnly(one.provider))
        && !(slot.phase === "repair" && build.ok && one.provider !== build.spec.provider))
        .map(one => ({ label: one.label, provider: one.provider, options: optionsOf(one.provider) }));
      const current = own === null ? "" : `${own.provider}|${own.model ?? ""}`;
      return { key: slotKey(slot), label: slotWords(slot), current, words, unset, groups, tier: slot.tier !== "routine" };
    });
    const { effortsFor } = catalog;
    const leadGroups = availableLeadProviders().flatMap(({ provider, agent, label }) => {
      if (!isSubscriptionChatProvider(provider)) return [];
      const fromAgent = optionsOf(agent as ProviderId);
      const extra = provider === "gemini-subscription"
        ? [
            ...optionsOf("antigravity"),
            ...GEMINI_AGY_MODELS.map(one => ({ value: one.id, label: one.label, name: one.label })),
          ]
        : [];
      const seenValues = new Set<string>(["default"]);
      const offered: { value: string; label: string; name?: string }[] = [{ value: "default", label: "Default" }];
      for (const one of [...extra, ...fromAgent]) {
        if (seenValues.has(one.value)) continue;
        seenValues.add(one.value);
        offered.push(one);
      }
      const earlier = earlierModels(offered);
      return [{ provider, logo: agent, label, roles: ["lead"],
        options: offered.map(({ value, label, name = label }) =>
          ({ value, label, name, efforts: effortsFor(provider, value), ...(earlier.has(value) ? { earlier: true } : {}) })) }];
    });
    return { roles, scope, leadGroups };
  }

  /** Settings → Models, read from the saved catalog and the role rows at the scope being edited (the installation,
   * or one project and what it inherits). */
  function modelsView(canManage: boolean, csrf: string, now: Date, said: string | null, problem: string | null, query: URLSearchParams = new URLSearchParams()) {
    const { scope, repo, projects } = modelScope(query);
    const recent = recentRuns(store);
    const changes = modelChanges(store, recent.map(run => run.runId));
    const { steps, marks, savedEfforts } = stepRows(store, scope);
    const checked = checkScope(store, repo);
    // A switch, previewed: the exact rows it moves, with what a change of provider brings along.
    const pairWords = (pair: { provider: string; model: string | null; effort?: string | null } | null, slot: (typeof SLOTS)[number]) => pair === null ? (repo !== null ? "same as the installation" : slot.phase === "repair" ? "same as the builder" : slot.phase === "review" ? "same as the planner" : slot.tier === "light" ? "routine builder" : slot.tier === "strong" ? "routine one" : "not set") : `${pair.model ?? `${pair.provider} default`} · ${pair.effort ?? "automatic"} effort`;
    const switchFrom = query.get("switch"), switchTo = query.get("to");
    // The rows, what they inherit, and both digests come from one snapshot (model-choices.ts previewModelChange).
    const previewOf = (title: string, change: ModelChange[], hidden: Record<string, string>) => {
      const snapshot = previewModelChange(store, scope, change);
      const rows = snapshot.rows.map(row => {
        const notes: string[] = [];
        const was = row.before?.provider ?? row.inherited?.provider ?? null;
        if (row.after !== null && was !== null && was !== row.after.provider && isProviderId(row.after.provider)) {
          const name = ASSISTANTS[row.after.provider].name;
          notes.push(`Billed the way ${name} is signed in on this computer.`);
          notes.push(MONEY_CAPABILITIES[row.after.provider].nativeDollarCapFlag === null ? `${name} can't hold a per-task dollar cap.` : `${name} can hold a per-task dollar cap.`);
          notes.push(`Builds reach ${name}'s hosts instead of ${ASSISTANTS[was as ProviderId]?.name ?? was}'s.`);
        }
        return { role: slotWords(row.slot), before: pairWords(row.before, row.slot), after: pairWords(row.after, row.slot), notes };
      });
      return { title, rows, hidden: { scope, digest: snapshot.state, change: snapshot.change, ...hidden } };
    };
    const preview = !canManage ? null
      : switchFrom !== null && switchTo !== null && exactModelId(switchFrom) && exactModelId(switchTo) ? previewOf(`Switch to ${switchTo}`, switchChange(store, scope, switchFrom, switchTo), { switch: switchFrom, to: switchTo })
      : null;
    const chat = leadConfigFor(store, repo);
    const chatName = chat === null ? "" : leadProviderLabel(chat.provider);
    const capital = (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
    const alsoSet = store.listPhaseTierAlternates(INSTALLATION_SCOPE).length + (repo === null ? 0 : store.listPhaseTierAlternates(repo).length) > 0;
    const reroutableTasks = canManage ? eligibleModelChangeTasks(store, scope, now) : [];
    const reroutable = canManage
      ? {
          count: reroutableTasks.length,
          replanCount: reroutableTasks.filter(one => one.wouldReplan).length,
          tasks: reroutableTasks.slice(0, 10).map(one => ({ taskId: one.taskId, title: one.title, replan: one.wouldReplan })),
          agentLabel: rerouteAgentLabel(reroutableTasks.map(one => ({ changedPhases: one.changedPhases, route: one.nextRoute }))),
          fast: ownerMode(store, now) === "fast",
        }
      : undefined;
    return {
      runtimes: runtimeStates(store), watch: watchState(store), steps, marks, savedEfforts, csrf, canManage, said, problem,
      singleProviders: customStepAgents().filter(agent => agent.steps.includes("review")).map(agent => agent.provider),
      chat: chat === null ? null : { words: `Leads and chat use ${chatName} · ${modelWords(store, chat.provider, chat.model)}` },
      fresh: (["claude", "codex", "gemini"] as const).flatMap(source => seenModels(store, source)).filter(model => isNewModel(model, now)).slice(0, 12),
      scope: { value: scope, label: repo === null ? "All projects" : projectName(repo), digest: stateDigest(store, scope),
        options: [{ value: INSTALLATION_SCOPE, label: "All projects" }, ...projects.map(one => ({ value: one, label: projectName(one) }))] },
      newer: newerModels(store, scope).map(one => ({ from: one.from, to: one.to.id, name: one.to.name, roles: one.slots.map(slotWords).join(", ").toLowerCase() })),
      preview, unresolved: checked.kind === "ok" ? null : checked.kind === "incomplete" ? "Choose a model for each missing step." : browserWords(checked.problem),
      sizing: { small: capital(SIZE_MEANS.small), routine: capital(SIZE_MEANS.medium), large: SIZE_MEANS.large, risky: RISKY_MEANS,
        classifier: readProviderKey("openrouter", providerHome) !== null ? "A quick AI check (Jev, through your OpenRouter key) reads its title and description." : `A quick AI check (${SIZING_CLAUDE_MODEL}, on this computer's Claude sign-in) reads its title and description.` },
      routing: `When a task is filed and Claude has used over ${HEADROOM_FIVE_HOUR_LIMIT}% of its 5-hour window or ${HEADROOM_WEEKLY_LIMIT}% of its week, ${alsoSet ? "the other provider you set for that size is preferred if it has more room" : "an alternate provider with more room would be preferred, but none is set"}; with no room anywhere, the first choice is kept. This is a preference at filing time, not a limit.`,
      recent: recent.map(one => ({ change: changes.get(one.runId)?.line, taskId: one.taskId, runId: one.runId, role: one.role,
        chosen: one.chosen === null ? "its default" : /^(opus|sonnet|haiku|fable)$/.test(one.chosen) ? `${one.chosen} (CLI default)` : one.chosen,
        ranOn: one.ranOn ?? "not reported" })),
      waiting: canManage ? store.scopesAwaitingApproval(null, 10, admissionList()).map(one => ({ taskId: one.taskId, title: one.title })) : [],
      ...(reroutable === undefined ? {} : { reroutable }),
      suggested: suggestedView(repo, projects, query.get("suggestion"), now),
      acpCheck: (() => {
        const activeRunners = store.listRunners().filter(one => one.retiredAt === null).map(one => one.name);
        const defaultRunner = runtime.options.localRunner ?? activeRunners[0] ?? "";
        const agents = ACP_PROVIDER_IDS.map(id => {
          const models = modelOptions(store, id, now, providerHome).map(o => o.value);
          const defaultModel = models[0] ?? (id === "antigravity" ? GEMINI_NEON : "");
          const billing: "subscription" | "metered" =
            defaultRunner !== "" && defaultModel !== "" && store.agentFor(id, defaultModel, defaultRunner).billing === "subscription"
              ? "subscription"
              : "metered";
          return { id, name: ACP_AGENTS[id].name, defaultModel, models, billing };
        });
        const recentChecks = (store.handle.prepare(
          `SELECT id, provider, runner, model, repo, state, result, requested_at
           FROM acp_check_request ORDER BY id DESC LIMIT 6`,
        ).all() as Record<string, unknown>[]).map(row => {
          const provider = String(row["provider"]);
          const state = String(row["state"]);
          const result = row["result"] == null ? null : String(row["result"]);
          return {
            id: Number(row["id"]),
            provider,
            name: isAcpProvider(provider) ? ACP_AGENTS[provider].name : provider,
            runner: String(row["runner"]),
            model: String(row["model"]),
            repo: row["repo"] == null ? null : String(row["repo"]),
            state,
            result,
            createdAt: String(row["requested_at"]),
            budgetRefusal: state === "failed" && result !== null && /budget|dollar cap|metered/i.test(result),
          };
        });
        return {
          agents,
          runners: activeRunners,
          projects: projects.map(one => ({ repo: one, name: projectName(one) })),
          recent: recentChecks,
          needsPassword: (() => {
            const facts = requestContext.getStore();
            if (facts?.fastActs !== undefined) return !facts.fastActs.includes("check-agent");
            return ownerMode(store, now) !== "fast";
          })(),
        };
      })(),
    };
  }
  /** Google's redirect back: the code becomes a saved refresh token, and a page sends the person back to Settings. */
  async function googleCallback(ctx: EdgeContext): Promise<void> {
    const { request, response, url } = ctx;
    const done = (said: string) => {
      const back = `/settings/alerts?said=${encodeURIComponent(said)}#email`;
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "set-cookie": signInSpent(GOOGLE_CALLBACK),
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'" });
      response.end(htmlString(html`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="0;url=${back}"><title>Toolroll</title>${HANDOFF_STYLE}<p>${said} <a href="${back}">Back to Settings</a></p>`));
    };
    const state = url.searchParams.get("state") ?? "";
    if (!startedHere(request, state)) return done("That Google sign-in was started in another browser. Connect again from this one.");
    const visit = googleVisits.get(state);
    googleVisits.delete(state);
    if (options.configDir === undefined || visit === undefined || visit.expires < Date.now() || store.accountOf(visit.by)?.role !== "approver") return done("That Google sign-in expired. Connect again from Settings.");
    if (url.searchParams.has("error")) return done(url.searchParams.get("error") === "access_denied" ? "Google wasn't connected: access was declined." : "Google wasn't connected.");
    const code = url.searchParams.get("code") ?? "";
    if (!/^[A-Za-z0-9/_.~-]{10,1024}$/.test(code)) return done("Google didn't send a sign-in code. Connect again.");
    if (!adapterPolicy({ caller: "service", capability: "none" }).ok) return respond(response, 403, "text/plain", "Forbidden");
    const finished = await finishGoogleConsent(options.configDir, visit, code, options.googleFetch ?? fetch);
    return done(finished.ok ? `Connected ${finished.address}. Send email steps and Email inbox triggers use it now.` : finished.message);
  }

  async function connectCallback(ctx: EdgeContext): Promise<void> {
    const { request, response, url } = ctx;
    const done = (back: string, key: "said" | "problem", words: string) => {
      const to = `${back}${back.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(words)}`;
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "set-cookie": signInSpent(CONNECT_CALLBACK),
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'" });
      response.end(htmlString(html`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="0;url=${to}"><title>Toolroll</title>${HANDOFF_STYLE}<p>${words} <a href="${to}">Back to Toolroll</a></p>`));
    };
    const state = url.searchParams.get("state") ?? "";
    // Every arrival is logged (never the code or state): a sign-in that never came back is then visible as an absence.
    logEvent("info", "connect.callback", { error: url.searchParams.get("error"), known: connectVisits.has(state) });
    if (!startedHere(request, state)) return done("/settings/tools", "problem", "That sign-in was started in another browser. Connect again from this one.");
    const visit = connectVisits.get(state);
    connectVisits.delete(state);
    // The signer as at Connect: still an approver, not revoked, the same generation, still in the project. Checked here,
    // before the connection changes, and again at the grant, after every wait.
    const standing = (): boolean => {
      const account = visit === undefined ? null : store.accountOf(visit.by);
      return visit !== undefined && account !== null && account.role === "approver" && account.revokedAt === null && visit.generation !== undefined
        && account.generation === visit.generation && store.accountCanAccess(visit.by, visit.repo);
    };
    if (visit === undefined || visit.expires < clock().getTime() || !standing()) return done("/settings/tools", "problem", "That sign-in expired. Connect again.");
    const service = oneClickOf(visit.service)!;
    const kit = visit.kit === null ? null : kitOf(visit.kit);
    // Started from a gallery template's page: back to it, for the same project.
    const template = visit.template === null ? null : galleryTemplateOf(visit.template);
    const back = template !== null ? `/flows/new/${template.id}?repo=${encodeURIComponent(visit.repo)}`
      : kit === null ? `/settings/tools?repo=${encodeURIComponent(visit.repo)}` : `/kits/${kit.id}?repo=${encodeURIComponent(visit.repo)}`;
    const to = projectName(visit.repo);
    if (url.searchParams.has("error")) return done(back, "problem", url.searchParams.get("error") === "access_denied" ? `${service.label} wasn't connected to ${to}: access was declined.` : `${service.label} wasn't connected to ${to}.`);
    const code = url.searchParams.get("code") ?? "";
    if (!/^[\x21-\x7e]{4,2048}$/.test(code)) return done(back, "problem", `${service.label} didn't send a sign-in code. Connect again.`);
    const now = clock();
    if (!adapterPolicy({ caller: "service", capability: "none" }).ok) return respond(response, 403, "text/plain", "Forbidden");
    const finished = await finishConnect(store, visit, code, now, { fetcher: options.connectFetch ?? fetch, home: toolHome, omitEnv: ALL_CREDENTIAL_ENV, stillStanding: standing });
    if (!finished.ok) return done(back, "problem", finished.said);
    // From a kit: its teammate may use the tool now (reading freely, the rest after a person approves each call).
    const set = kit === null || !kit.tools.some(one => one.tool === service.id) ? null : kitInstalled(store, kit, visit.repo);
    const bound = visit.grant ?? null;
    if (set !== null && bound !== null && bound.subagent === set.mate.id && bound.tool === service.id && bound.repo === visit.repo && set.mate.repo === visit.repo
      && store.subagentGrant(set.mate.id, service.id) === null && standing()) {
      // The password at Connect (toolsConnect) is this grant's proof, for exactly the grant the visit names, while the
      // signer still stands: re-checked after the tool's listing, in the step that saves the grant.
      const granted = await grantTool(store, set.mate, service.id, visit.by, now, { toolHome }, { widening: "proved", stillProved: standing });
      if (granted.ok) return done(back, "said", `${service.label} is connected to ${to}, and ${nameOf(set.mate)} can use it: reading freely, the rest after you approve each call.`);
    }
    return done(back, "said", finished.said);
  }
  const registrations = handlersOf("settings", {
    "spend": spendPage,
    "settings.spend": spendSettingsPage,
    "mode": modePage,
    "control": controlPage("setup"),
    "control.connection": controlPage("connection"),
    "settings.updates-check-send": updatesCheck,
    "settings.storage-check-send": storageCheck,
    "settings.storage-deep-check": checkAppFolders,
    "settings.pull-requests-check-send": pullRequestsCheck,
    "settings.connection-check": connectionCheckNow,
    "control.models-refresh": modelsRefresh,
    "settings.models": modelsPage,
    "settings.tools": toolsPage,
    "settings.project": projectPage,
    "settings.approval": approvalPage,
    "settings.policy": policyPage,
    "settings.integrations": integrationsPage,
    "settings.monitoring": monitoringPage,
    "settings.whats-new": whatsNew,
    "settings.updates": updatesPage,
    "settings.retention": retentionPage,
    "settings.storage": storagePage,
    "settings.pull-requests": pullRequestsPage,
    "settings.checks": checksPage,
    "settings.backups": backupsPage,
    "settings.data": dataPage,
    "settings.sign-in": signInPage,
    "settings.passwordless": passwordlessPage,
    "settings.passwordless-send": passwordlessSave,
    "settings.local-mode-off": localModeOff,
    "settings.just-me": justMe,
    "settings.owner-mode": ownerModeAct,
    "settings.release-approval-send": releaseApprovalSave,
    "settings.computer-stop": async ({ who, response, posted }) => {
      const status = who.via === "cookie" && who.authority === "full" && posted.getAll("launchId").length === 1
        ? await stopView(store, posted.get("launchId")!, who.name, () =>
          sessions.holds(who.session) && sessions.savedNow(who.session) &&
          store.accountOf(who.name)?.generation === who.session.generation) : null;
      return respond(response, status ? 200 : 403, "application/json", JSON.stringify({ status }));
    },
    "settings.computer-pair": async ({ who, request, response, posted }) => {
      const local = request.socket.localAddress === "127.0.0.1" && request.socket.remoteAddress === "127.0.0.1";
      const paired = local && process.platform === "darwin" && who.via === "cookie" &&
        pairComputer(store, who, posted, clock(), options.instanceSecret?.() ?? null, () =>
          sessions.holds(who.session) && sessions.savedNow(who.session) && runtime.browserKeys.terminalKeyed(who, request));
      return respond(response, paired ? 204 : 403, "application/json", "");
    },
    "settings.computer-use": computerUseSave,
    "settings.fast-approvals": fastApprovalsSave,
    "settings.auto-finish-send": autoFinishSave,
    "settings.project-flexible": projectFlexible,
    "settings.lead": leadPage,
    "settings.teams": teamsPage,
    "settings.discord": discordPage,
    "settings.slack": slackPage,
    "settings.slack/manifest": slackManifest,
    "settings.skills": skillsPage,
    "settings.flows": flowsPage,
    "settings.knowledge": knowledgePage,
    "settings.learning": learningPage,
    "settings.telegram": telegramPage,
    "settings.page": settingsHome,
    "settings.group-general": generalPage,
    "settings.group-computers": computersPage,
    "settings.group-agents": settingsHome.bind(null),
    "settings.group-alerts": settingsHome.bind(null),
    "settings.group-projects": settingsHome.bind(null),
    "settings.group-access": settingsHome.bind(null),
    "settings.group-system": settingsHome.bind(null),
    "settings.group-advanced": advancedRetired,
    ...changeDocumentHandlers(),
    "provider.resume": providerResume,
    "settings.updates-dismiss": updatesDismiss,
    "session.forget-password": forgetPassword,
    "settings.updates-checks": updatesChecks,
    "settings.skills-revise": skillsRevise,
    "settings.skills-import": skillsAct("import"),
    "settings.skills-change": skillsAct("change"),
    "settings.skills-library": skillsLibraryAct,
    "spend.budget": spendBudget,
    "settings.openrouter-key-keep": openRouterKeyKeep,
    "settings.project-concurrency": projectConcurrency,
    "settings.project-live-view": projectLiveView,
    "settings.project-network": projectNetwork,
    "settings.project-fallback": projectFallback,
    "settings.project-writes": projectWrites,
    "settings.project-check-access": projectCheckAccess,
    "settings.project-sandbox": projectSandbox,
    "settings.project-turbo": projectTurbo,
    "settings.project-lead-plans": projectLeadPlans,
    "settings.project-delete": projectDelete,
    "settings.policy-send": policySave,
    "settings.approval-send": approvalSave,
    "settings.request-limits-send": requestLimitsSave,
    "settings.sign-in-send": signInSave,
    "settings.updates-send": updatesAct("update"),
    "settings.updates-seen-send": updatesAct("seen"),
    "settings.updates-rollback-send": updatesAct("rollback"),
    "settings.updates-cancel-send": updatesAct("cancel"),
    "settings.retention-send": retentionSave,
    "settings.storage-send": storageAct("cleanup"),
    "settings.storage-clean-send": storageAct("clean"),
    "settings.storage-discard-send": storageAct("discard"),
    "settings.pull-requests-send": pullRequestsSave,
    "settings.checks-send": checksSave,
    "settings.backups-now-send": backupStart,
    "settings.backups-send": backupsSave,
    "settings.data-send": dataExport,
    "settings.integrations-test-send": integrationsTest,
    "settings.integrations-youiyoux": integrationsYouiyoux,
    "settings.1password-send": onePasswordSave,
    "settings.monitoring-send": monitoringSave,
    "settings.tools-connect-send": toolsConnect,
    "settings.tools-change-send": toolsChange,
    "settings.appearance-send": appearanceSave,
    "settings.flows-on": flowsOn,
    "settings.models-check": modelsAct("check"),
    "settings.models-watch": modelsAct("watch"),
    "settings.models-update": modelsAct("update"),
    "settings.models-agent": modelsSave,
    "engine.models": modelsRead,
    "settings.models-menus": modelsMenus,
    "settings.models-apply": modelsApply,
    "settings.models-act": modelsAct("other"),
    "settings.models-accept": modelsRuleAct("accept"),
    "settings.models-keep": modelsRuleAct("keep"),
    "settings.models-suggest-on": modelsRuleAct("suggest-on"),
    "settings.models-turn-off": modelsRuleAct("turn-off"),
    "settings.models-not-now": modelsRuleAct("not-now"),
    "settings.models-suggest-off": modelsRuleAct("suggest-off"),
    "settings.models-try": modelsRuleAct("try"),
    "settings.models-stop": modelsRuleAct("stop"),
    "settings.knowledge-refresh": knowledgeRefresh,
    "settings.knowledge-proposal": knowledgeProposal,
    "settings.knowledge-note": knowledgeNote,
    "settings.knowledge-tidy": knowledgeTidy,
    "settings.knowledge-decision": knowledgeDecision,
    "settings.knowledge-change": knowledgeChange,
    "settings.learning-change": learningChange,
    "control.setup-preview": controlAct("setup", "preview"),
    "control.setup-approve": controlAct("setup", "approve"),
    "control.instructions-preview": controlAct("instructions", "preview"),
    "control.instructions-approve": controlAct("instructions", "approve"),
    "settings.slack-connect": slackAct("connect"),
    "settings.slack-pair": slackAct("pair"),
    "settings.slack-unpair": slackAct("unpair"),
    "settings.slack-disconnect": slackAct("disconnect"),
    "settings.slack-alerts": slackAct("alerts"),
    "settings.teams-connect": teamsAct("connect"),
    "settings.teams-pair": teamsAct("pair"),
    "settings.teams-unpair": teamsAct("unpair"),
    "settings.teams-disconnect": teamsAct("disconnect"),
    "settings.teams-alerts": teamsAct("alerts"),
    "settings.discord-connect": discordAct("connect"),
    "settings.discord-pair": discordAct("pair"),
    "settings.discord-unpair": discordAct("unpair"),
    "settings.discord-disconnect": discordAct("disconnect"),
    "settings.discord-alerts": discordAct("alerts"),
    "settings.telegram-retry": telegramRetry,
    "settings.chat-approval-confirm": chatApprovalAct("confirm"),
    "settings.chat-approval-save": chatApprovalAct("save"),
    "settings.chat-approval-off": chatApprovalAct("off"),
    "settings.telegram-pair": telegramPairAct("pair"),
    "settings.telegram-unpair": telegramPairAct("unpair"),
    "settings.messaging-send": messagingSave,
    "settings.permission-default-send": permissionDefaultSave,
    "settings.quality-default-send": qualityDefaultSave,
    "settings.notifications-send": notificationsSave,
    "settings.notifications-mute-send": notificationsMute,
    "settings.telegram-digest-send": telegramDigestSave,
    "settings.provider-key-send": providerKeyAct("save"),
    "settings.provider-key-clear-send": providerKeyAct("clear"),
    "settings.telegram-token-send": telegramTokenSave,
    "settings.email-send": emailAct("save"),
    "settings.email-test-send": emailAct("test"),
    "settings.email-read-test-send": emailAct("read-test"),
    "settings.google-send": googleAct("connect"),
    "settings.google-disconnect-send": googleAct("disconnect"),
    "mode.confirm": modeAct("confirm"),
    "mode.sign": modeAct("sign"),
    "mode.revoke": modeRevoke,
    "settings.lead-identity": leadIdentity,
    "settings.lead-about": leadAbout,
    "settings.lead-quick": leadQuick,
    "settings.task-sizing": taskSizingAct,
    "settings.flexible": flexibleSwitchAct,
    "settings.flexible-sign-in": flexibleSignInAct,
    "settings.flexible-sign-in-check": flexibleSignInCheckAct,
    "settings.flexible-sign-in-clear": flexibleSignInClearAct,
    "settings.lead-promise-cancel": leadPromiseCancel,
    "settings.lead-on": leadOn,
    "engine.lead.provider": leadProvider,
    "settings.code-map": codeMapAct,
    "settings.advanced": advancedAct,
  }, {
    "edge.google-callback": googleCallback,
    "edge.connect-callback": connectCallback,
  });
  // Settings → Project → Where builds write (writes-mode.ts). An approver for the project changes it with their password
  // typed now; the ledger keeps before → after. New scopes use it; approved ones keep theirs.
  async function projectWrites(ctx: HandlerContext): Promise<void> {
    if (process.platform !== "win32") return refuse(ctx.response, ctx.who, 410, "Toolroll no longer uses this setting.", "/settings/project");
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectWrites);
    const repo = body.get("repo") ?? "";
    if (!consoleProjects().includes(repo) || !visible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    if (who.via !== "cookie" || who.role !== "approver" || store.isDemo() || !store.accountCanAccess(who.name, repo)) return refuse(response, who, 403, "An approver for this project changes where its builds may write.", "/settings/project");
    const back = sayTo(response, `/settings/project?repo=${encodeURIComponent(repo)}`, "#writes");
    const wanted = body.get("writes");
    if (!isWritesMode(wanted)) return back("problem", "Choose where builds may write. Nothing changed.");
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to change where builds may write.");
    const changed = store.setProjectWrites(repo, wanted, who.name, now);
    return back("said", changed.before === changed.after ? "Nothing changed." : "Saved. Tasks scoped from now on use it; tasks already approved keep what they were approved with.");
  }

  // Settings → Project → Check access (check-access.ts). Widening is an instance operator's act with a password typed now
  // (an identity-provider re-check doesn't count); any approver for the project narrows it. The level is compared again
  // inside the write, so a change made meanwhile can't turn a narrowing into a widening. The ledger keeps before → after.
  async function projectCheckAccess(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectCheckAccess);
    const repo = body.get("repo") ?? "";
    if (!consoleProjects().includes(repo) || !visible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    if (who.via !== "cookie" || who.role !== "approver" || store.isDemo() || !store.accountCanAccess(who.name, repo)) return refuse(response, who, 403, "An approver for this project changes how far its checks reach.", "/settings/project");
    const back = sayTo(response, `/settings/project?repo=${encodeURIComponent(repo)}`, "#check-access");
    const wanted = body.get("level");
    if (process.platform !== "win32" && wanted === "unsandboxed") return back("problem", "Toolroll no longer uses this setting.");
    if (!isCheckAccess(wanted)) return back("problem", "Choose how far checks reach. Nothing changed.");
    // Not available yet (check-access.ts signInsAvailable): refused before the password, whatever the form sent.
    const unavailable = wanted === "sign-ins" ? signInsUnavailableWords(options.platform ?? process.platform) : null;
    if (unavailable !== null) return back("problem", `${unavailable} Nothing changed.`);
    const widening = checkChangeNeedsOperator(wanted, store.projectCheckAccess(repo));
    // Easy-start C5: while local mode is on, this installation always confines; said before the password.
    if (wanted === "unsandboxed" && localModeOn(store)) return back("problem", `${LOCAL_MODE_CONFINES} Nothing changed.`);
    // Sign-ins with an open network: a second, explicit yes, said before the password.
    if (wanted === "sign-ins" && widening && store.projectNetwork(repo).mode === "open" && body.get("confirm-open") !== "yes") {
      return back("problem", "This project's network is open: confirm that its checks could send your sign-ins to any host. Nothing changed.");
    }
    const proved = authenticateCredential(who, body.get("password") ?? "");
    if (!proved.ok) return back("problem", "Enter your Toolroll password to change how far checks reach.");
    if (widening && (proved.method !== "password-now" || !store.isInstanceOperator(who.name))) {
      return back("problem", "Only an instance operator widens how far checks reach, with their password typed now. Nothing changed.");
    }
    const changed = store.setProjectCheckAccess(repo, wanted, who.name, now, { may: widening ? "widen" : "narrow" });
    if (changed === null) return back("problem", "Check access changed meanwhile, and this would now widen it. Nothing changed.");
    return back("said", changed.before === changed.after ? "Nothing changed." : "Saved. Tasks scoped from now on use it; tasks already approved keep what they were approved with.");
  }

  // Settings → Project → Home folder (project-sandbox.ts, sandbox parity C9): what the project's builds and checks may not
  // read, and the macOS services they may also use. An approver for the project changes it with
  // their password typed now; the ledger keeps before → after. New scopes seal it; approved ones keep theirs.
  async function projectSandbox(ctx: HandlerContext): Promise<void> {
    if (process.platform !== "win32") return refuse(ctx.response, ctx.who, 410, "Toolroll no longer uses this setting.", "/settings/project");
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectSandbox);
    const repo = body.get("repo") ?? "";
    if (!consoleProjects().includes(repo) || !visible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    if (who.via !== "cookie" || who.role !== "approver" || store.isDemo() || !store.accountCanAccess(who.name, repo)) return refuse(response, who, 403, "An approver for this project changes its sandbox.", "/settings/project");
    const back = sayTo(response, `/settings/project?repo=${encodeURIComponent(repo)}`, "#sandbox");
    const lines = (name: "read-deny" | "mach") => (body.get(name) ?? "").split(/\r?\n/);
    const parsed = { readDeny: parseReadDeny(lines("read-deny")), machLookup: parseMachLookup(lines("mach")) };
    for (const one of Object.values(parsed)) if (!one.ok) return back("problem", `${one.problem.charAt(0).toUpperCase()}${one.problem.slice(1)}. Nothing changed.`);
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "Enter your Toolroll password to change the project's sandbox.");
    const wanted = { readDeny: parsed.readDeny.ok ? parsed.readDeny.list : [], machLookup: parsed.machLookup.ok ? parsed.machLookup.list : [] };
    const changed = store.setProjectSandbox(repo, wanted, who.name, now);
    if (changed === null) return back("problem", "An approver for this project changes its sandbox. Nothing changed.");
    return back("said", JSON.stringify(changed.before) === JSON.stringify(changed.after) ? "Nothing changed." : "Saved. Tasks scoped from now on use it; tasks already approved keep what they were approved with.");
  }

  // Release approval (docs/plans/auto-approve-green.md): an approver of the project. Approving automatically is a
  // credential act (a password typed now, never a session); asking again is one click and takes back automatic seals.
  async function releaseApprovalSave(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.releaseApproval);
    const repo = body.get("repo") ?? "";
    if (!consoleProjects().includes(repo) || !visible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/approval");
    const back = sayTo(response, `/settings/approval?repo=${encodeURIComponent(repo)}`);
    if (who.role !== "approver" || store.isDemo() || !store.accountCanAccess(who.name, repo)) return back("problem", "An approver of this project sets how its releases are approved.");
    const action = body.get("action");
    if (action === "ask") {
      const changed = setReleaseApproval(store, repo, false, who.name, now);
      return back("said", !changed.changed ? "Saved." : `Releases ask you again.${changed.withdrawn.length === 0 ? "" : ` ${changed.withdrawn.length} automatic approval${changed.withdrawn.length === 1 ? " was" : "s were"} taken back.`}`);
    }
    if (action !== "auto") return back("problem", "Choose Ask me or Approve automatically when checks pass.");
    if (!authenticateCredential(who, body.get("password") ?? "", repo).ok) return back("problem", "Enter your Toolroll password to approve releases automatically.");
    const changed = setReleaseApproval(store, repo, true, who.name, now);
    return back("said", changed.changed ? "Releases approve themselves once CI and the release check pass." : "Saved.");
  }
  // Settings → Spend moved onto the Spend page (/spend), limits first; the old address keeps working.
  async function spendSettingsPage(ctx: HandlerContext): Promise<void> {
    const said = ctx.url.searchParams.get("said"), problem = ctx.url.searchParams.get("problem");
    return redirect(ctx.response, `/spend${problem !== null ? `?problem=${encodeURIComponent(problem)}` : said !== null ? `?said=${encodeURIComponent(said)}` : ""}`);
  }
  // Settings → Models (docs/plans/spend-dashboard.md, slice 3): the one editor. Both posts are an instance operator's,
  // browser-only step-ups: the password (or a Passwordless session, or an identity-provider re-check) is proved here,
  // and model-choices.ts re-proves the same session, credential generation and operator standing inside the one
  // transaction that checks the form against what is stored, validates the result and writes and ledgers every row.
  function modelsAuthority(who: Extract<HandlerContext["who"], { via: "cookie" }>, method: string): ModelAuthority {
    const session = who.session;
    return { actor: who.name, generation: session.generation, method, live: () => sessions.holds(session) && sessions.savedNow(session) && sessionWithinLifetime(session, clock().getTime()) };
  }
  function modelsBack(response: HandlerContext["response"], scope: string) {
    return sayTo(response, `/settings/models${scope === INSTALLATION_SCOPE ? "" : `?scope=${encodeURIComponent(scope)}`}`);
  }
  function modelsSaid(result: ReturnType<typeof applyModelChoices>, what: string): { key: "said" | "problem"; words: string } {
    if (!result.ok) return { key: "problem", words: browserWords(result.problem) };
    const count = result.diff.length;
    const done = count === 0 ? "Nothing changed." : `${what}: ${count} change${count === 1 ? "" : "s"} saved for tasks filed from now on.`;
    return { key: "said", words: result.unresolved === null ? done : `${done} Some roles have no model yet, so new tasks can't be filed here.` };
  }
  function leadSettings(scope: string, catalog?: ReturnType<typeof leadCatalog>) {
    const repo = scope === INSTALLATION_SCOPE ? null : scope;
    const current = leadConfigFor(store, repo);
    const override = projectLead(store, repo);
    const digest = createHash("sha256").update(JSON.stringify([scope, current, override])).digest("hex");
    return { scope, digest, provider: current?.provider, model: current?.model, ...catalog?.display(current), overridden: override !== null };
  }
  /** Keep the native /engine/models wire format. Native clients post starter routes to the same guarded save. */
  async function modelsRead(ctx: HandlerContext): Promise<void> {
    const { who, response, now } = ctx;
    if (who.via !== "cookie") return respond(response, 403, "application/json", JSON.stringify({ error: "session" }));
    const operator = store.isInstanceOperator(who.name) && !store.isDemo();
    const canChange = operator && (who.authority === "full" || ownerMode(store, now) === "fast");
    const wantsLead = canChange && ctx.url.searchParams.get("lead") === "1";
    const scope = ctx.url.searchParams.get("scope") ?? INSTALLATION_SCOPE;
    if (wantsLead && scope !== INSTALLATION_SCOPE && (!consoleProjects().includes(scope) || !store.accountCanAccess(who.name, scope))) {
      return respond(response, 404, "application/json", JSON.stringify({ error: "Project unavailable." }));
    }
    const catalog = leadCatalog(providerHome);
    const view = roleMenus(now, new URLSearchParams(), catalog);
    // Older terminal clients reject unknown fields, so a client asks for the names without their prices.
    const names = ctx.url.searchParams.get("names") === "1";
    // The builders for small and for large or risky tasks too: the terminal workbench adds a second builder here.
    const keys = ["plan", "build", "build-light", "build-strong", "review"] as const;
    const roles = keys.map(key => {
      const role = view.roles.find(one => one.key === key)!;
      return { key, label: role.label, current: role.current, words: role.words,
        choices: role.groups.map(group => ({ provider: group.provider, label: group.label, models: group.options.map(({ value, label, name = label }) =>
          ({ value, label, ...(names ? { name } : {}) })) })) };
    });
    const build = rowAt(store, INSTALLATION_SCOPE, { phase: "build", tier: "routine" });
    const presets = (["claude", "codex"] as const).map(agent => ({
      agent, name: agent === "claude" ? "Claude Code" : "Codex", words: STARTER_ROUTES[agent].words,
      fields: Object.fromEntries(SLOTS.map(slot => { const model = STARTER_ROUTES[agent].rows[slotKey(slot)]; return [slotKey(slot), model === null || model === undefined ? "clear" : `${agent}|${model}`]; })),
    }));
    const checked = checkScope(store, null);
    response.setHeader("cache-control", "no-store");
    return respond(response, 200, "application/json", JSON.stringify(checkEngineResponse("models", {
      version: ENGINE_API_VERSION, canChange, digest: stateDigest(store, INSTALLATION_SCOPE), problem: checked.kind === "ok" ? null : browserWords(checked.problem),
      roles, defaultAgent: build?.provider ?? null, presets,
      ...(wantsLead ? { lead: {
        ...leadSettings(scope, catalog), catalog: view.leadGroups,
        projects: consoleProjects().filter(repo => store.accountCanAccess(who.name, repo)).map(repo => ({ id: repo, name: projectName(repo) })),
      } } : {}),
      // Older terminal clients reject unknown fields.
      ...(canChange && ctx.url.searchParams.get("reviewSuggestion") === "1"
        ? { reviewSuggestion: reviewSuggestion(runtime, who.name, null, now) } : {}),
    })));
  }
  /** One save of the whole editor: every role at the scope, sets and clears, as one change. */
  async function modelsSave(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.modelsChange);
    const scope = body.get("scope") ?? INSTALLATION_SCOPE;
    const back = modelsBack(response, scope);
    if (["scope", "password", "digest", ...ALL_SLOTS.flatMap(slot => [slotKey(slot), `${slotKey(slot)}-effort`])].some(field => body.sent.getAll(field).length > 1)) return back("problem", "That form was sent twice over. Nothing changed.");
    const proved = authenticateApprover(who, body.get("password") ?? "");
    if (!proved.ok) return back("problem", "Enter your Toolroll password to change models.");
    if (body.has("new-task")) {
      if (body.getAll("new-task").length !== 1 || [...body.keys()].some(k => !["csrf", "toolroll-key", "scope", "password", "digest", "new-task"].includes(k)))
        return back("problem", "Save New task separately.");
      try {
        const change = JSON.parse(body.get("new-task")!);
        if (Object.keys(change).some(k => k !== "all" && k !== "starts" && k !== "setups")) return back("problem", "Check the workflow selection.");
        const { all, starts } = change;
        store.transact(() => {
          const person = runtime.leadPrincipal(who);
          if (!person || who.authority !== "full" || !verifyModelAuthority(store, modelsAuthority(who, proved.method), now) || !visible(scope))
            throw new EngineError("refused", "Sign in as a workspace operator.");
          saveTaskWorkflows(store, person, scope, all, body.get("digest"), starts, now, change.setups);
        });
        return back("said", "New task saved.");
      } catch (error) {
        return back("problem", error instanceof EngineError ? error.message : "Couldn’t save New task. Reload and try again.");
      }
    }
    if (body.has("lead") || body.has("lead-effort")) {
      const choice = body.get("lead");
      const level = body.get("lead-effort");
      if (!choice || body.getAll("lead").length !== 1 || body.getAll("lead-effort").length > 1 ||
          ALL_SLOTS.some(slot => body.sent.has(slotKey(slot)) || body.sent.has(slotKey(slot) + "-effort"))) {
        return back("problem", "Save one Lead choice at a time.");
      }
      const [raw, model, extra] = choice.split("|");
      const provider = normalizeLeadProvider(raw);
      const effort = level === "auto" ? null : leadCatalog(providerHome).effortsFor(provider ?? "", model ?? "").find(one => one === level);
      const problem = store.transact(() => {
        if (!verifyModelAuthority(store, modelsAuthority(who, proved.method), now) || store.isDemo()) return "Only a workspace operator can change the Lead.";
        const repo = scope === INSTALLATION_SCOPE ? null : scope;
        if (repo !== null && (!consoleProjects().includes(repo) || !store.accountCanAccess(who.name, repo))) return "Project unavailable.";
        if (leadSettings(scope).digest !== body.get("digest")) return "The Lead changed. Reload and try again.";
        if (choice === "clear" && repo !== null && level === null) saveSubscriptionLead(store, repo, null, who.name, now);
        else {
          if (!provider || raw !== provider || !isSubscriptionChatProvider(provider) || !model || !validModelId(model) || extra !== undefined) return "Choose a subscription and model.";
          if (repo !== null && !store.getChatConfig()) return "Choose a Lead for All projects first.";
          if (effort === undefined) return effortProblem;
          saveSubscriptionLead(store, repo, { provider, model, effort }, who.name, now);
        }
        store.recordAction({ at: now.toISOString(), actor: who.name, repo, taskId: null, runId: null, source: "policy",
          action: "Set Lead model", outcome: "changed", detail: [choice, level].filter(Boolean).join(" · ") });
        return null;
      });
      return problem ? back("problem", problem) : back("said", "Lead saved.");
    }
    const change: ModelChange[] = [];
    for (const slot of ALL_SLOTS) {
      const value = body.sent.get(slotKey(slot));
      const effort = body.sent.get(`${slotKey(slot)}-effort`);
      if (effort !== null && effort !== "auto" && !isEffortLevel(effort)) return back("problem", "Choose an effort from the list or Automatic.");
      if (value === null || value === "clear") {
        if (effort !== null && (value === null || effort !== "auto")) return back("problem", "Choose a model before setting effort.");
        if (value === "clear") change.push({ slot, to: null });
        continue;
      }
      const split = value.indexOf("|");
      if (split < 1) return back("problem", "Choose a model from the list. Nothing changed.");
      const model = value.slice(split + 1).trim();
      if (model === "" || model === "__custom__") return back("problem", "Enter a model id, or choose one from the list. Nothing changed.");
      change.push({ slot, to: { provider: value.slice(0, split), model, ...(effort === null ? {} : { effort: effort === "auto" ? null : effort }) } });
    }
    // Repairs resume the builder's session: moving routine or strong build to another provider brings routine repair
    // and repair-strong along in the same transaction.
    const result = applyModelChoices(store, { scope, change, expected: { state: body.get("digest") ?? "" }, strict: true, knownProject: repo => consoleProjects().includes(repo), followRepair: true }, modelsAuthority(who, proved.method), now);
    const said = modelsSaid(result, scope === INSTALLATION_SCOPE ? "All projects" : projectName(scope));
    const parts = [said.words];
    if (result.ok && (result.repairFollowed?.length ?? 0) > 0) parts.push("Repairs now follow the builder.");
    if (result.ok && result.diff.length > 0) {
      const changedSlots = result.diff.map(one => one.slot);
      if (ownerMode(store, now) === "fast") {
        const movedWords = rerouteReplyWords(rerouteWaitingTasks(store, scope, now, { changedSlots }));
        if (movedWords !== null) parts.push(movedWords);
      } else {
        const waitingCount = eligibleModelChangeTasks(store, scope, now, { changedSlots }).length;
        if (waitingCount > 0) parts.push(`Re-route ${waitingCount} task${waitingCount === 1 ? "" : "s"} below to match.`);
      }
    }
    return back(said.key, parts.join(" "));
  }
  /** A switch, applied exactly as previewed: the change's own digest rides the form. */
  async function modelsApply(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.modelsChange);
    const scope = body.get("scope") ?? INSTALLATION_SCOPE;
    const back = modelsBack(response, scope);
    if (["scope", "password", "digest", "switch", "to", "change", "reroute"].some(field => body.sent.getAll(field).length > 1)) return back("problem", "That form was sent twice over. Nothing changed.");
    const proved = authenticateApprover(who, body.get("password") ?? "");
    if (!proved.ok) return back("problem", "Enter your Toolroll password to change models.");
    if (body.get("reroute") === "1") {
      const rerouted = store.transact(() => {
        if (!verifyModelAuthority(store, modelsAuthority(who, proved.method))) return "authority" as const;
        if (scope !== INSTALLATION_SCOPE && !consoleProjects().includes(scope)) return "unknown-project" as const;
        return rerouteWaitingTasks(store, scope, now);
      });
      if (rerouted === "authority") return back("problem", "Only an instance operator, signed in now, can re-route waiting tasks.");
      if (rerouted === "unknown-project") return back("problem", "That isn't a project here.");
      return back("said", rerouteReplyWords(rerouted) ?? "No waiting tasks needed re-routing.");
    }
    const from = body.get("switch"), to = body.get("to");
    const change = from !== null && to !== null && exactModelId(from) && exactModelId(to) ? switchChange(store, scope, from, to) : null;
    if (change === null) return back("problem", "Choose a newer model. Nothing changed.");
    const result = applyModelChoices(store, { scope, change, expected: { state: body.get("digest") ?? "", change: body.get("change") ?? "" }, strict: true, knownProject: repo => consoleProjects().includes(repo) }, modelsAuthority(who, proved.method), now);
    const said = modelsSaid(result, `Switched to ${to}`);
    const parts = [said.words];
    if (result.ok && result.diff.length > 0) {
      const changedSlots = result.diff.map(one => one.slot);
      if (ownerMode(store, now) === "fast") {
        const movedWords = rerouteReplyWords(rerouteWaitingTasks(store, scope, now, { changedSlots }));
        if (movedWords !== null) parts.push(movedWords);
      } else {
        const waitingCount = eligibleModelChangeTasks(store, scope, now, { changedSlots }).length;
        if (waitingCount > 0) parts.push(`Re-route ${waitingCount} task${waitingCount === 1 ? "" : "s"} below to match.`);
      }
    }
    return back(said.key, parts.join(" "));
  }
  // Easy-start C5: turning local mode off (Settings → People and sign-in), from a full session only: an instance
  // operator's step-up, proved and written in one transaction. It bumps local mode's generation, so every local-owner
  // session, link and approval bound to the old one stops standing. It is never turned back on here.
  async function localModeOff(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.localModeOff);
    // Settings plan v2 §2.6: done goes to General's Local mode section; a refusal back to its change document.
    const done = sayTo(response, "/settings/general?section=local-mode");
    const back = sayTo(response, "/settings/change/local-mode");
    if (body.sent.getAll("password").length > 1) return back("problem", "That form was sent twice over. Nothing changed.");
    if (who.authority !== "full") return back("problem", "Sign in with your password to turn off local mode.");
    const turned = store.transact(() => {
      if (!authenticateApprover(who, body.get("password") ?? "").ok) return null;
      return setLocalModeOff(store, { name: who.name, authority: who.authority }, now);
    });
    if (turned === null) return back("problem", "Enter your Toolroll password to turn off local mode.");
    if (!turned.ok) return back("problem", turned.reason === "not-on" ? "Local mode is already off." : "Only an instance operator can turn off local mode.");
    return done("said", "Local mode is off. This computer's browser signs in with your password now.");
  }
  // Settings → General: task sizing by a quick model call, on or off. An instance operator's step-up (a solo session
  // stands in, a team needs the password), or the laptop owner's own `task-sizing-switch` act, proved and written in one
  // transaction; the choice is one strict on or off.
  async function taskSizingAct(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.taskSizing);
    const done = sayTo(response, "/settings/general?section=task-sizing");
    const back = sayTo(response, "/settings/change/task-sizing");
    if (["password", "enabled", "sizer"].some(field => body.sent.getAll(field).length > 1)) return back("problem", "That form was sent twice over. Nothing changed.");
    const wanted = body.get("enabled");
    if (wanted !== "on" && wanted !== "off") return back("problem", "Choose on or off.");
    const shown = body.get("sizer");
    const saved = store.transact((): "ok" | "proof" | "moved" => {
      if (!store.isInstanceOperator(who.name)) return "proof";
      if (who.authority !== "full" && localActNow(store, "task-sizing-switch") === null) return "proof";
      if (!authenticateApprover(who, body.get("password") ?? "").ok) return "proof";
      // On is consent to exactly the classifier the page showed, and it must still be the one available now.
      const available = taskSizingSetting(store).available;
      if (wanted === "on" && shown !== available) return "moved";
      setTaskSizing(store, wanted === "on" ? available : false, who.name, now);
      return "ok";
    });
    if (saved === "proof") return back("problem", "Enter your Toolroll password to change task sizing.");
    if (saved === "moved") return back("problem", "Which model would size your tasks changed since you looked. Nothing changed; look again.");
    const read = taskSizingSetting(store);
    return done("said", wanted === "on" ? `Task sizing is on. Each new task is sized by ${read.available === "jev" ? "Jev through your OpenRouter key" : "a quick call to Claude Haiku on your plan"} before you approve.` : "Task sizing is off. No model call before you approve; uncertain tasks get a plan first.");
  }
  // Settings → General: interactive agent threads (beta), on or off, by an instance operator from a browser sign-in (a
  // token never reaches this route), proved and written in one transaction with its ledger row. On relays the person's
  // Claude sign-in to agents: a credential act, a password typed now on every install (solo included; never a session
  // standing in, the laptop owner's act or Passwordless). Off only narrows: the ordinary step-up (a solo session stands
  // in, a team needs the password) or the laptop owner's own `flexible-switch` act. Turned off, the console's upkeep tick
  // stops any thread still running (engine-api.ts), and the sign-in relay refuses its next model call at once.
  async function flexibleSwitchAct(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.flexibleSwitch);
    const done = sayTo(response, "/settings/general?section=flexible");
    const back = sayTo(response, "/settings/change/flexible");
    if (["password", "enabled"].some(field => body.sent.getAll(field).length > 1)) return back("problem", "That form was sent twice over. Nothing changed.");
    const wanted = body.get("enabled");
    if (wanted !== "on" && wanted !== "off") return back("problem", "Choose on or off.");
    const saved = store.transact((): boolean => {
      if (!store.isInstanceOperator(who.name)) return false;
      if (wanted === "on") {
        if (!authenticateCredential(who, body.get("password") ?? "").ok) return false;
      } else {
        // Off only narrows: the local owner's own act (no password), or anyone else's ordinary step-up.
        if (who.authority === "local-owner") { if (localActNow(store, "flexible-switch") === null) return false; }
        else if (who.authority !== "full" || !authenticateApprover(who, body.get("password") ?? "").ok) return false;
      }
      setFlexibleSetting(store, wanted === "on", who.name, now);
      return true;
    });
    if (!saved) return back("problem", wanted === "on" ? "Turning interactive agent threads on needs your Toolroll password, typed now." : "Enter your Toolroll password to change interactive agent threads.");
    // On: the next step is each person's own Claude sign-in, so the answer lands on it.
    if (wanted === "on") return sayTo(response, "/settings/general?section=flexible-sign-in")("said", "Threads are on. Next, add your Claude sign-in.");
    return done("said", "Interactive agent threads are off. Any thread still running is stopped.");
  }
  // Solo or team (install-mode.ts): "It's just me". A credential act (a password typed now, or a one-use provider
  // re-check; never a session) from a full session, proved and written in one transaction that re-reads every fact: a
  // second person, a token for someone else or a chat-app user added meanwhile refuses it.
  async function justMe(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.justMe);
    const done = sayTo(response, "/settings/general?section=install-mode");
    const back = sayTo(response, "/settings/change/just-me");
    if (body.sent.getAll("password").length > 1) return back("problem", "That form was sent twice over. Nothing changed.");
    if (who.authority !== "full") return back("problem", "Sign in with your password to do this.");
    const said = store.transact(() => {
      if (!authenticateCredential(who, body.get("password") ?? "").ok) return null;
      return declareJustMe(store, who.name, now);
    });
    if (said === null) return back("problem", "Enter your Toolroll password to say it's just you.");
    if (!said.ok) return back("problem", said.reason === "already-solo" ? "This install is already solo." : said.reason === "not-owner" ? "Only an instance operator can say this." : said.facts.map(fact => TEAM_FACT_WORDS[fact]).join(" "));
    return done("said", "This install is solo now.");
  }
  /** Settings → Models → Suggested: one project's offers, rules and switch; on the installation scope, every
   * project's offers and rules, each reviewed on its own project's page. */
  function suggestedView(repo: string | null, projects: readonly string[], asked: string | null, now: Date): SuggestedView {
    const repos = repo === null ? projects : [repo];
    const offers = repos.flatMap(one => suggestionsFor(store, one, now));
    const sizeTitle = (size: "small" | "medium", name: string) => `${name} for ${size === "small" ? "small" : "routine"} tasks`;
    const reviewed = asked === null || repo === null ? null : offers.find(one => one.id === asked && one.repo === repo) ?? null;
    return {
      repo,
      offers: offers.map(one => ({ id: one.id, repo: one.repo, project: projectName(one.repo), title: sizeTitle(one.cohortSize, one.name), words: suggestionWords(one) })),
      review: asked === null || repo === null ? null : reviewed === null ? { stale: true as const, repo } : {
        id: reviewed.id, repo: reviewed.repo, title: `${sizeTitle(reviewed.cohortSize, reviewed.name)} instead of ${reviewed.configured.name}`,
        evidence: [suggestionWords(reviewed), reviewed.configuredEvidence.decided === 0 ? `${reviewed.configured.name}: no decided similar tasks here in the last 90 days.` : `${reviewed.configured.name}: ${reviewed.configuredEvidence.mature} of its last ${reviewed.configuredEvidence.decided} decided similar tasks accepted with checks passing.`],
        prices: `${reviewed.name} $${reviewed.prices.model.in} / $${reviewed.prices.model.out}, ${reviewed.configured.name} $${reviewed.prices.configured.in} / $${reviewed.prices.configured.out} per 1M tokens (listed now)`,
        terms: grantWords(reviewed.grant), save: `Use ${reviewed.name} for ${reviewed.cohortSize === "small" ? "small" : "routine"} tasks`,
      },
      rules: repos.flatMap(one => rulesOf(store, one, now)).map(one => ({ id: one.id, repo: one.repo, project: projectName(one.repo), title: sizeTitle(one.cohortSize, modelName(store, one.model)), words: ruleWords(store, one),
        state: one.state === "active" ? "active" as const : one.state === "paused" ? "paused" as const : "ended" as const })),
      suggest: repo === null ? null : { on: suggestModelsOn(store, repo) },
      trialOffers: repos.flatMap(one => trialOffersFor(store, one, now)).map(one => ({ id: one.id, repo: one.repo, project: projectName(one.repo),
        title: `Try ${sizeTitle(one.cohortSize, one.name)}`, words: trialOfferWords(one), save: `Try it on the next ${one.places}` })),
      trials: repos.flatMap(one => trialsOf(store, one, now)).map(one => ({ id: one.id, repo: one.repo, project: projectName(one.repo),
        title: `Trying ${sizeTitle(one.cohortSize, modelName(store, one.model))}`, words: trialWords(store, one), live: one.state === "trialling" || one.state === "paused" })),
    };
  }

  /**
   * Settings → Models → Suggested (results routing, slice 2): the earned-rule doors (route-rules.ts), re-proved inside
   * their own transaction. Accepting, keeping a paused rule and switching suggestions on are an instance operator's
   * step-up (the password, or a Passwordless session); turning a rule off or dropping it, Not now, and switching
   * suggestions off only take authority away, so a signed-in session does — or this computer's local owner, whose
   * route row narrows it to exactly that act.
   */
  function modelsRuleAct(kind: "accept" | "keep" | "suggest-on" | "turn-off" | "not-now" | "suggest-off" | "try" | "stop") { return async (ctx: HandlerContext): Promise<void> => {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.modelsRules);
    const repo = body.get("scope") ?? "";
    const back = (key: "said" | "problem", words: string) => redirect(response, `/settings/models?scope=${encodeURIComponent(repo)}&${key}=${encodeURIComponent(words)}#models-suggested`);
    if (["scope", "password", "id", "rule"].some(field => body.sent.getAll(field).length > 1)) return back("problem", "That form was sent twice over. Nothing changed.");
    if (kind === "not-now" && body.get("id") === "review-default" && !repo) {
      const door: RuleDoor = who.authority === "local-owner" ? { kind: "local-owner", actor: who.name } : { kind: "person", person: modelsAuthority(who, "session") };
      const done = dismissReviewSuggestion(store, door);
      return modelsBack(response, INSTALLATION_SCOPE)(done ? "said" : "problem", done ? "Suggestion dismissed." : "Couldn’t dismiss the suggestion. Reload and try again.");
    }
    if (!consoleProjects().includes(repo) || !store.accountCanAccess(who.name, repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/models");
    let door: RuleDoor;
    if (kind === "accept" || kind === "keep" || kind === "suggest-on" || kind === "try") {
      const proved = authenticateApprover(who, body.get("password") ?? "");
      if (!proved.ok) return back("problem", "Enter your Toolroll password to change which models run.");
      door = { kind: "person", person: modelsAuthority(who, proved.method) };
    } else {
      door = who.authority === "local-owner" ? { kind: "local-owner", actor: who.name } : { kind: "person", person: modelsAuthority(who, "session") };
    }
    const ruleId = /^[1-9][0-9]{0,9}$/.test(body.get("rule") ?? "") ? Number(body.get("rule")) : -1;
    const id = body.get("id") ?? "";
    const result = kind === "accept" ? acceptSuggestion(store, { repo, id }, door, now)
      : kind === "try" ? startTrial(store, { repo, id }, door, now)
      : kind === "stop" ? stopTrial(store, ruleId, door, now)
      : kind === "keep" ? keepRule(store, ruleId, door, now)
      : kind === "turn-off" ? turnOffRule(store, ruleId, door, now)
      : kind === "not-now" ? dismissSuggestion(store, { repo, id }, door, now)
      : setSuggestModels(store, repo, kind === "suggest-on", door);
    if (!result.ok) return back("problem", result.problem);
    return back("said", kind === "try" ? "Trial started. The next tasks of that size try the cheaper model; each waits for your approval."
      : kind === "stop" ? "Trial stopped. New tasks build on the configured model; tasks already approved keep their model."
      : kind === "accept" ? "Saved. New tasks of that size build on the suggested model; each is still approved by a person."
      : kind === "keep" ? "Kept. The rule is on again with its original terms."
      : kind === "turn-off" ? "Turned off. New tasks build on the configured model; tasks already approved keep their model."
      : kind === "not-now" ? "Not now. This suggestion stays quiet for 30 days."
      : kind === "suggest-on" ? "Suggestions are on for this project." : "Suggestions are off for this project.");
  }; }
  // Settings → Project → Fallback agents (fallback.ts): who takes over when an agent runs out of its plan. An approver for
  // the project, with their password typed now; the ledger keeps every change. New tasks seal it; approved ones keep theirs.
  async function projectFallback(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.projectFallback);
    const repo = body.get("repo") ?? "";
    if (!consoleProjects().includes(repo) || !visible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    if (who.via !== "cookie" || who.role !== "approver" || store.isDemo() || !store.accountCanAccess(who.name, repo)) return refuse(response, who, 403, "An approver for this project changes its fallback agents.", "/settings/project");
    const back = sayTo(response, `/settings/project?repo=${encodeURIComponent(repo)}`, "#fallback");
    const parsed = (body.get("agents") ?? "").split(/[\n,]+/).map(one => one.trim()).filter(Boolean).map(parseEntry);
    const bad = parsed.find((one): one is string => typeof one === "string");
    if (bad !== undefined) return back("problem", `Nothing changed: ${bad}.`);
    const paid = body.get("paid") === "on";
    // One transaction: the proof decision and the write it allows. In Fast mode the owner's session covers the agents,
    // clearing them and paid fallback off or kept on; turning paid fallback on (the stored grant is off now) still takes
    // the password typed now (the owner's paid-keeps-password decision), on every mode.
    const done = store.transact((): { ok: true } | { ok: false; problem: string; password?: true } => {
      const fastOk = fastOwnerMay("project-fallback", runtime.fastPrincipalOf(who, ctx.request), now);
      const turnsPaidOn = parsed.length > 0 && paid && (fallbackSettingOf(store, repo)?.paidGrant ?? null) === null;
      if ((!fastOk || turnsPaidOn) && !authenticateCredential(who, body.get("password") ?? "").ok) {
        return { ok: false, password: true, problem: fastOk ? "Enter your Toolroll password to turn on paid fallback." : "Enter your Toolroll password to change fallback agents." };
      }
      const set = parsed.length === 0 ? clearFallbackChain(store, repo, who.name, now) : setFallbackChain(store, repo, parsed as FallbackEntry[], who.name, now);
      if (!set.ok || parsed.length === 0) return set;
      return setPaidGrant(store, repo, paid, who.name, now);
    });
    if (!done.ok && done.password) return back("problem", done.problem);
    return done.ok ? back("said", "Saved. Tasks scoped from now on use it; tasks already approved keep the chain they were approved with.") : back("problem", `Nothing changed: ${done.problem}`);
  }
  // Settings → Lead: quick answers on or off (installation-wide; the route admits an instance operator only).
  async function leadQuick(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.leadQuick);
    setLeadQuickAnswers(store, body.get("enabled") === "on", who.name, now);
    return redirect(response, "/settings/lead?saved=quick");
  }
  // Settings → Advanced: "Show advanced features", the caller's own view. The route admits a browser sign-in only (a
  // viewer, a project-limited person and the local owner too); the account is the session's, never a posted field; one
  // strict on/off; and advanced.ts proves the session (or the local owner's exact act) again inside the write.
  async function advancedAct(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.advancedView);
    const back = sayTo(response, "/settings/general?section=advanced");
    if (who.via !== "cookie") return refuse(response, who, 403, "This address needs a browser sign-in.", "/settings");
    const values = body.getAll("advanced");
    if (values.length !== 1 || (values[0] !== "on" && values[0] !== "off")) return refuse(response, who, 400, "Choose on or off.", "/settings/general?section=advanced");
    const on = values[0] === "on";
    const session = who.session;
    const door: AdvancedDoor = who.authority === "full"
      ? { kind: "person", actor: who.name, generation: session.generation, live: () => sessions.holds(session) && sessions.savedNow(session) && sessionWithinLifetime(session, clock().getTime()) }
      : { kind: "local-owner", actor: who.name };
    const done = setAdvancedPreference(store, door, on, now);
    if (!done.ok) return refuse(response, who, 403, done.problem, "/settings/general?section=advanced");
    return back("said", on ? "Advanced features show in your menus." : "Advanced features are out of your menus. They still open from here.");
  }
  // Settings → Project → How work starts (flexible.ts, the Flexible plan v2 slice F1). Turning it on is refused while
  // interactive agent threads are off (flexible-available.ts); lowering and turning off never are: turning something
  // down is never blocked by the switch. Turning it on is an approver's credential act over
  // exactly the terms the page showed (flexible.ts rebuilds them and compares the digest inside its write); lowering
  // and turning off are one click for an approver of the project.
  async function projectFlexible(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.projectFlexible);
    const repo = body.get("repo") ?? "";
    if (!consoleProjects().includes(repo) || !visible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    const back = sayTo(response, `/settings/project?repo=${encodeURIComponent(repo)}`, "#flexible");
    if (who.role !== "approver" || store.isDemo() || !store.accountCanAccess(who.name, repo)) return back("problem", "An approver for this project changes how its work starts.");
    const action = body.get("action");
    if (action === "off") {
      const done = turnFlexibleOff(store, { repo, by: who.name, now });
      return back(done.ok ? "said" : "problem", done.ok ? "Secure again. No new Flexible threads start." : done.message);
    }
    if (action === "lower") {
      const max = body.get("max");
      if (!isFlexibleLevel(max)) return back("problem", "Choose Supervised, Auto or Full access. Nothing changed.");
      const done = lowerFlexible(store, { repo, by: who.name, max, now });
      return back(done.ok ? "said" : "problem", !done.ok ? done.message : done.changed ? `Lowered to ${FLEXIBLE_LEVEL_WORDS[done.terms.max]}. New threads start under these terms only.` : "Nothing changed.");
    }
    if (action !== "enable") return back("problem", "Choose to turn Flexible on, lower it or turn it off. Nothing changed.");
    if (!flexibleAvailable(store)) return refuse(response, who, 403, FLEXIBLE_UNAVAILABLE, "/settings/project");
    const proved = authenticateCredential(who, body.get("password") ?? "", repo);
    if (!proved.ok) return back("problem", "Enter your Toolroll password to turn on Flexible.");
    const done = enableFlexible(store, { repo, by: who.name, proof: proved.method, shownDigest: body.get("digest") ?? "", now });
    return back(done.ok ? "said" : "problem", done.ok ? "Flexible is on." : done.message);
  }
  // ---- the section table's pages (settings plan v2 §2; F0: General and its change documents) ----------------------

  /** The person a section is admitted for, as the console proved them: no request, no cookie. */
  function sectionPersonOf(who: Who): SectionPerson {
    return { name: who.name, via: who.via, role: who.role, authority: authorityOfWho(who), operator: store.isInstanceOperator(who.name),
      restricted: restricted(), installation: options.telegramTokenFile !== undefined && !restricted(), passwordSet: store.accountOf(who.name)?.passwordSet === true,
      // The same principal serve.ts hands evaluateRoutePolicy for this request.
      principal: routePrincipalOf(who),
      unscopedConsole: runtime.unscopedMode, demo: store.isDemo() };
  }
  /** What General's sections read, none of it from the request. */
  const generalImpls = generalSections({
    passwordless: () => sessionStandsIn(store),
    localModeOn: () => localModeOf(store)?.enabled === true,
    savedLogin: savedLoginOf.bind(null, store),
    installMode: () => installModeNow(store),
    ownerMode: ownerModeSetting.bind(null, store),
    taskSizing: () => taskSizingSetting(store),
    flexible: () => flexibleSetting(store),
    flexibleSignIn: name => flexibleSignInStatus(store, name),
    passwordFree: () => passwordFreeOwner(store),
  });
  /** What Computers' sections read (settings plan F2), none of it from the request. */
  const computersDeps = {
    computers: (now: Date, manage: boolean) => computersOf(store, now, visible, manage),
    connected: (repo: string, now: Date, runner: string | null) => buildersFor(store, repo, now, runner).alive.length > 0,
    projectName,
    registerNonce: (name: string) => mintApprovalNonce(name, RUNNER_REGISTER, ""),
    ago: (iso: string, now: Date) => now.getTime() - Date.parse(iso) < 60_000 ? "just now" : relativeAge(iso, now),
  };
  /** Every area's sections for one request: Computers' are made with that page's own resolved keys. */
  const sectionImplsFor = (subject: ComputersSubject): SectionImpls => ({ ...generalImpls, ...computersSections(computersDeps, subject) });
  const NO_SUBJECT: ComputersSubject = { task: null, computer: null, drafts: {} };
  /**
   * Settings → Computers' own keys, resolved before any section loads: ?task= names a task whose saved project the
   * person may see (else the same 404 for unknown and unseen), ?computer= one short name, and a change document's safe
   * drafts after a refusal (name, capacity and the field that was wrong; never a password).
   */
  function computersSubjectOf(url: URL): { ok: true; subject: ComputersSubject } | { ok: false; status: 400 | 404; message: string } {
    const one = (key: string): string | null | undefined => { const all = url.searchParams.getAll(key); return all.length === 0 ? null : all.length === 1 ? all[0]! : undefined; };
    const taskId = one("task"), computer = one("computer");
    if (taskId === undefined || computer === undefined) return { ok: false, status: 400, message: "Name one task and one computer at most." };
    let task: ComputersSubject["task"] = null;
    if (taskId !== null) {
      const ref = taskId.length <= 200 ? store.lookupRef(taskId) : null;
      if (ref === null || ref.repo === null || !visible(ref.repo)) return { ok: false, status: 404, message: "That task is not available." };
      task = { id: taskId, repo: ref.repo, runner: ref.assignedRunner ?? null };
    }
    const drafts: Record<string, string> = {};
    for (const key of ["name", "capacity", "field"]) { const value = one(key); if (typeof value === "string" && value.length <= 60) drafts[key] = value; }
    return { ok: true, subject: { task, computer: computer !== null && computer.length <= 60 ? computer : null, drafts } };
  }
  /** The last backup in the words the overview and the section nav use. */
  function backupFacts(last: ReturnType<typeof store.backupRuns>[number] | null): SettingsFacts["backup"] {
    return last === null ? null : last.ok === false
      ? { failed: true, words: `Failed ${when(last.startedAt)}${last.error === null ? "" : `: ${last.error}`}` }
      : { failed: false, words: last.finishedAt === null ? "Backing up now" : `Backed up ${when(last.finishedAt)}` };
  }
  function sectionBase(who: Who, project: string | null, now: Date): SectionBase {
    const facts = requestContext.getStore();
    const theme = facts?.theme === "light" || facts?.theme === "dark" ? facts.theme : "system";
    return { person: sectionPersonOf(who), project, now, prefs: { look: facts?.appearance ?? defaults, theme, accent: facts?.accent ?? DEFAULT_ACCENT, advanced: facts?.advanced !== false, swipeDecide: facts?.swipeDecide === true } };
  }
  // Settings → General: the project is resolved once (a foreign one is the same 404 as an unknown one), each section is
  // admitted before any of its readers runs, and only an asked section's detail is read (?section=<id>&open=1).
  async function generalPage(ctx: HandlerContext): Promise<void> {
    if (ctx.url.searchParams.get("appearance") === "1") {
      if (ctx.who.via === "bearer" && (ctx.url.search !== "?appearance=1"
        || !admitRemoteTerminalRequest(ctx.request, store, ctx.who.principal, clock).ok)) {
        return respond(ctx.response, 403, "application/json", "{}");
      }
      const saved = savedAppearance(store, ctx.who.name);
      const value = saved ?? requestContext.getStore()?.appearance ?? defaults;
      const palette = ctx.url.searchParams.get("palette") ?? value.theme;
      if (!Object.hasOwn(paletteCSS, palette)) return respond(ctx.response, 400, "application/json", "{}");
      return respond(ctx.response, 200, "application/json", JSON.stringify({ ...value, saved: saved !== null, css: paletteCSS[palette] }));
    }
    const { url, who, response, now, project } = ctx;
    const resolved = resolveSettingsProject(url, project, { projects: consoleProjects, canOpen: repo => visible(repo) });
    if (!resolved.ok) return refuse(response, who, resolved.status, resolved.message, "/settings");
    const asked = askedSection(url);
    const state = who.via === "cookie" ? commandSettings(store, who.name, now) : null;
    const commands = state && { ...state, nonce: state.canEnable ? mintApprovalNonce(who.name, LIVE_VIEW_CONSENT, liveViewConsentDigest(null)) : "" };
    if (url.searchParams.get("commands") === "1") return respond(response, 200, "application/json", JSON.stringify({ commands }));
    const drawn = renderAreaData("general", sectionImplsFor(NO_SUBJECT), sectionBase(who, resolved.project, now), asked);
    if (commands) {
      const title = "Show agents' commands";
      const items: SettingsBlockItem[] = [];
      if (commands.notice) items.push(
        { type: "notice", text: "Toolroll turned off the default because someone else gained access. Projects keep their own choices." },
        { type: "form", form: { action: "/settings/project/live-view", hidden: { repo: "", act: "dismiss", nonce: commands.notice },
          fields: [], save: { label: "Dismiss", variant: "ghost" } } });
      if (!commands.canEnable) {
        if (!commands.notice) items.push({ type: "note", text: "Commands are off by default while others have access." });
      } else items.push({ type: "form", form: {
        id: "command-default", proof: "project-live-view", action: "/settings/project/live-view", native: true,
        hidden: { repo: "", nonce: commands.nonce }, proofWhen: ["act", "all-on"],
        fields: [{ kind: "switch", name: "act", label: title, switchLabel: "All projects", on: commands.on, value: "all-on",
          hint: "Commands and output can include secrets. Applies to new runs unless a project has its own setting." }],
        confirm: "Show commands and output by default in all projects", gate: true,
      } });
      const install = drawn.sections.find(section => section.id === "install-mode");
      if (install && !commands.canEnable && !commands.notice) {
        install.items = [...install.items, ...items];
      } else {
        drawn.jump.push({ id: "commands", title });
        drawn.sections.push({ id: "commands", title: commands.canEnable ? "Live output" : title, items });
      }
    }
    return areaScreen(ctx, "General", { group: "general", lead: "How Toolroll looks and behaves.", back: null, jump: drawn.jump, askedSection: asked.section, sections: drawn.sections }, "settings", false);
  }
  async function computersPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, now, project } = ctx;
    const resolved = resolveSettingsProject(url, project, { projects: consoleProjects, canOpen: repo => visible(repo) });
    if (!resolved.ok) return refuse(response, who, resolved.status, resolved.message, "/settings");
    const subject = computersSubjectOf(url);
    if (!subject.ok) return refuse(response, who, subject.status, subject.message, "/settings/computers");
    const asked = askedSection(url);
    const drawn = renderAreaData("computers", sectionImplsFor(subject.subject), sectionBase(who, resolved.project, now), asked);
    return areaScreen(ctx, "Computers", { group: "computers", lead: "The computers that build approved work.", back: null, jump: drawn.jump, askedSection: asked.section, sections: drawn.sections }, "settings", false);
  }
  // Settings → Advanced is General's Advanced section now: a permanent redirect (retired-routes.ts SETTINGS_RETIRED).
  async function advancedRetired(ctx: HandlerContext): Promise<void> {
    return retiredRedirect("settings.group-advanced", ctx.url, ctx.response);
  }
  /** One handler per change document row (route-table.ts makes the rows from the same table). */
  function changeDocumentHandlers(): Record<string, (ctx: HandlerContext) => Promise<void>> {
    return Object.fromEntries(CHANGE_DOCUMENTS.map(one => [`settings.change.${one.id}`, changePage(one.id)]));
  }
  // A section's change document (settings plan v2 §2.2): always its own sensitive document (never in place, no script),
  // admitted as its section is, its form shown only to a person who may make the change. The form posts to its own
  // route, which proves everything again.
  function changePage(id: string) {
    return async (ctx: HandlerContext): Promise<void> => {
      const { url, who, response, now, project } = ctx;
      const resolved = resolveSettingsProject(url, project, { projects: consoleProjects, canOpen: repo => visible(repo) });
      if (!resolved.ok) return refuse(response, who, resolved.status, resolved.message, "/settings");
      const subject = computersSubjectOf(url);
      if (!subject.ok) return refuse(response, who, subject.status, subject.message, "/settings/computers");
      const answer = changeDocumentData(id, sectionImplsFor(subject.subject), sectionBase(who, resolved.project, now), url.searchParams.get("problem"));
      if (!answer.ok) return refuse(response, who, answer.status, answer.message, "/settings");
      return sendScreen(response, 200, oneTimeChangeDocScreen({ ...answer.doc, chrome: chromeFor(project, "settings") }));
    };
  }
  /** Toolroll's state folder (beside the database), where people's sign-ins rest. */
  const signInState = (): string | null => {
    const file = store.databaseFile();
    if (file === null || file === "" || file === ":memory:") return null;
    try { return dirname(realpathSync(file)); } catch { return null; }
  };
  // Settings → General: your own Claude sign-in for threads (flexible-sign-in.ts). A credential act for yourself only,
  // from a full browser session (a token never reaches this route; never the laptop owner's act, a session standing in or
  // Passwordless): the token from `claude setup-token`, shape-checked, then transaction A proves the person (a password
  // typed now, or a one-use identity-provider re-check), the live check runs, and transaction B proves it again. The
  // token is never echoed: every answer is Toolroll's own words. A `person` field (someone else's) is refused.
  async function flexibleSignInAct(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.flexibleSignIn);
    const done = sayTo(response, "/settings/general?section=flexible-sign-in");
    const back = sayTo(response, "/settings/change/flexible-sign-in");
    if (["token", "password"].some(field => body.sent.getAll(field).length > 1)) return back("problem", "That form was sent twice over. Nothing was saved.");
    if (body.sent.has("person")) return back("problem", "Your Claude sign-in is always your own. Nothing was saved.");
    // A local owner's session (the workbench's `w` link) may save with a password typed into this form now (scope.ts
    // LOCAL_PASSWORD_ACTS: checked as a password, never the act itself standing in); with no password set, it says how.
    if (who.authority !== "full") {
      if (who.authority !== "local-owner" || localActNow(store, "flexible-sign-in-save") === null) return back("problem", "Saving your Claude sign-in needs your Toolroll password, typed now. Nothing was saved.");
      if (store.accountOf(who.name)?.passwordSet !== true) return back("problem", "Set a password first: run `toolroll password set`, then save your sign-in here with it. Nothing was saved.");
    }
    const paste = setupTokenFromPaste(body.get("token") ?? "");
    if (!paste.ok) return back("problem", paste.message);
    const state = signInState();
    if (state === null) return back("problem", "Toolroll's state folder can't be found. Nothing was saved.");
    const saved = await saveFlexibleSignIn(store, { state, person: who.name, password: body.get("password") ?? "", token: paste.token, check: true, clock: () => now });
    if (!saved.ok) return back("problem", saved.message);
    return done("said", `${saved.replaced ? "Replaced" : "Saved"}. ${signInCheckWords(saved.check ?? { outcome: "not-checked" })}`);
  }
  // Check your own sign-in again: the ordinary step-up, then the live check on the generation that is yours now.
  // Informational: it never clears a sign-in Claude didn't accept.
  async function flexibleSignInCheckAct(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.flexibleSignInCheck);
    const done = sayTo(response, "/settings/general?section=flexible-sign-in");
    const back = sayTo(response, "/settings/change/flexible-sign-in-check");
    if (body.sent.getAll("password").length > 1) return back("problem", "That form was sent twice over. Nothing was checked.");
    const proved = store.transact((): boolean => authenticateApprover(who, body.get("password") ?? "").ok);
    if (!proved) return back("problem", "Enter your Toolroll password to check your Claude sign-in.");
    const state = signInState();
    const again = state === null ? null : await recheckFlexibleSignIn(store, state, { person: who.name, clock: () => now });
    if (again === null || !again.ok) return back("problem", "You have no Claude sign-in for threads saved. Add one first.");
    return done("said", signInCheckWords(again.check));
  }
  // Remove a Claude sign-in for threads: your own (the ordinary step-up; a solo session stands in), or, for an instance
  // operator, someone else's (People). It only narrows: one transaction retires that person's rows; it never reads,
  // shows or sets anyone's sign-in, and never waits on a keychain or the network.
  async function flexibleSignInClearAct(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.flexibleSignInClear);
    const person = (body.get("person") ?? "").trim() || who.name;
    const self = person === who.name;
    const done = sayTo(response, self ? "/settings/general?section=flexible-sign-in" : "/people");
    const back = sayTo(response, self ? "/settings/change/flexible-sign-in-clear" : "/people");
    if (["person", "password"].some(field => body.sent.getAll(field).length > 1)) return back("problem", "That form was sent twice over. Nothing changed.");
    const removed = store.transact(() => {
      if (!self && !store.isInstanceOperator(who.name)) return null;
      if (!authenticateApprover(who, body.get("password") ?? "").ok) return null;
      return removeFlexibleSignIn(store, { person, by: who.name, now });
    });
    if (removed === null) return back("problem", self ? "Enter your Toolroll password to remove your Claude sign-in." : "An instance operator removes someone's Claude sign-in for threads, with their password.");
    const state = signInState();
    if (state !== null) void detachedWork(() => tidyFlexibleSignIns(store, state, { now, person })).catch(() => { /* the upkeep deletes it */ });
    // Their running threads were stopped on the record in the removal's own transaction; each console stops the agents it
    // holds on its next upkeep tick (a few seconds) and keeps trying until each exit is verified.
    const stopping = removed.ended.threads.length;
    const stopWords = stopping === 0 ? "" : ` Toolroll is stopping ${stopping === 1 ? "1 running thread" : `${stopping} running threads`}.`;
    return done("said", !removed.removed ? (self ? `You had no Claude sign-in for threads saved.${stopWords}` : `${person} had no Claude sign-in for threads saved.${stopWords}`)
      : self ? `Removed.${stopWords} Your threads can't reach Claude until you add one again. The token still works at Claude until you revoke it in your Claude account.`
        : `Removed ${person}'s Claude sign-in for threads.${stopWords} Their threads can't reach Claude until they add one again.`);
  }
  /**
   * The project a per-project settings page shows (everyday-8 #4): the one its address names (an unknown or hidden one is
   * refused, never swapped for another), else the console's current project, else the only one this person can see.
   * With several and none chosen it answers with a picker; with none, an empty state. Null: it answered already.
   */
  function projectForPage(ctx: HandlerContext, path: string, title: string, known: readonly string[]): string | null {
    const { url, who, response, project } = ctx;
    const named = url.searchParams.get("repo");
    if (who.via !== "cookie") { refuse(response, who, 404, "No such project.", "/projects"); return null; }
    if (named !== null) {
      if (!known.includes(named) || !visible(named)) { refuse(response, who, 404, "No such project.", "/projects"); return null; }
      return named;
    }
    const mine = known.filter(repo => visible(repo));
    if (project != null && mine.includes(project)) return project;
    if (mine.length === 1) return mine[0]!;
    sendScreen(response, 200, settingsViewScreen(title, {
      kind: "settings-project-picker",
      title,
      lead: mine.length === 0 ? "No projects yet. Add one on Projects." : "Pick a project.",
      action: path,
      projects: mine.map(repo => ({ repo, name: projectName(repo) })),
    }, { chrome: chromeFor(project, "projects") }));
    return null;
  }
  async function skillsLibraryAct(ctx: HandlerContext): Promise<void> {
    const { response, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.skillsLibrary);
    const repo = body.get("repo") ?? "";
    const backBase = repo ? `/settings/skills?repo=${encodeURIComponent(repo)}` : "/settings/skills";
    const backWith = (key: "said" | "problem", msg: string) =>
      redirect(response, `${backBase}${backBase.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(msg)}`);
    if (repo && (!visible(repo) || !consoleProjects().includes(repo))) {
      return refuse(response, who, 403, "That project is outside your access.", "/projects");
    }
    const action = body.get("action") ?? "";
    const now = clock();
    try {
      const authorize = () => {
        const account = store.accountOf(who.name);
        if (!sessions.holds(who.session) || !sessions.savedNow(who.session) || !sessionWithinLifetime(who.session, clock().getTime())) throw Error("Your session ended. Reconnect to manage plug-ins.");
        if (who.authority === "local-owner" ? localActNow(store, "skill-library") === null
          : !account || account.revokedAt !== null || account.generation !== who.session.generation || account.role !== "approver") throw Error("Your sign-in changed. Reconnect to manage plug-ins.");
        if (action === "project-opt-out") {
          if (!repo || !store.accountCanAccess(who.name, repo)) throw Error("That project is outside your access.");
        } else if (account?.projects !== null) throw Error("Managing plug-ins needs access to every project.");
      };
      authorize();
      const target = body.get("bundle");
      const expectedPin = body.get("pin") ?? "";
      const authorizeBundle = () => {
        authorize();
        const bundle = listSkillBundles(store).find(one => one.id === target);
        if (!expectedPin || !bundle || bundle.pinnedCommit !== expectedPin) throw Error("This plug-in changed. Reload before trying again.");
        if (action === "apply-held" && (!body.get("held") || bundle.heldCommit !== body.get("held"))) throw Error("The held update changed. Review it again.");
      };
      let said = "Saved.";
      if (action === "import-bundle") {
        const source = (body.get("url") ?? "").trim();
        const fastPluginOk = fastOwnerMay("local-plugin-install", runtime.fastPrincipalOf(who, ctx.request), now);
        if (!/^https?:/i.test(source) && !runtime.fromThisComputer(ctx.request) && !fastPluginOk) throw Error("Install a local folder at this computer’s terminal with toolroll plugin install <folder>.");
        const res = await installSkillBundle(store, {
          url: body.get("url") ?? "",
          actor: who.name,
          authorize,
          autoUpdate: body.get("autoUpdate") === "1",
        }, now);
        said = res.bundle.heldCommit ? "Update held for review." : [`Installed ${res.importedCount} skills from ${res.bundle.metadata?.name ?? res.bundle.repoName}.`,
          ...pluginLeftOutLines(res.skipped, res.bundle.metadata?.ignoredParts ?? [])].join(" ");
      } else if (action === "import-skill") {
        const method = body.get("method") ?? "paste";
        let files: SkillFile[], source: string;
        if (method === "paste") {
          files = [{ path: "SKILL.md", base64: Buffer.from(body.get("content") ?? "").toString("base64") }];
          source = "Global library (pasted SKILL.md)";
        } else if (method === "folder") {
          files = JSON.parse(body.get("files") ?? "[]") as SkillFile[];
          source = "Global library (uploaded folder)";
        } else if (method === "github") {
          const imported = await githubSkill(body.get("url") ?? "");
          files = imported.files;
          source = imported.source;
        } else {
          throw Error("Choose how to add the skill.");
        }
        const saved = importLibrarySkill(store, { actor: who.name, files, source, enable: true }, now);
        said = `Added ${saved.skill.name} to the global skill library.`;
      } else if (action === "enable-skill" || action === "disable-skill") {
        const revRaw = body.get("revision");
        const revision = revRaw !== null && revRaw !== "" ? Number(revRaw) : currentLibrary(store).revision;
        changeLibrarySkill(store, {
          actor: who.name,
          revision,
          action: action === "enable-skill" ? "enable" : "disable",
          sha: body.get("sha") ?? "",
        }, now);
        said = action === "enable-skill" ? "Skill enabled across all projects." : "Skill disabled globally.";
      } else if (action === "project-opt-out") {
        if (!repo) throw Error("Choose a project first.");
        const skillName = body.get("skill") ?? "*";
        const optOut = body.get("optedOut") === "1";
        store.transact(() => { authorize(); setProjectSkillOptOut(store, { repo, skillName, optOut, actor: who.name }, now); });
        said = skillName === "*"
          ? (optOut ? "This project opted out of the global skill library." : "Global skill library re-enabled for this project.")
          : (optOut ? `Opted this project out of ${skillName}.` : `Included ${skillName} in this project.`);
      } else if (action === "sweep-bundle") {
        const bundleId = body.get("bundle") ?? "";
        const results = await sweepSkillBundleUpdates(store, { actor: who.name, authorize: bundleId ? authorizeBundle : authorize, ...(bundleId ? { onlyBundleId: bundleId, expectedPin } : {}), force: true, now });
        const hit = results[0];
        if (!hit) said = "No matching bundle found.";
        else if (hit.status === "updated") {
          said = `Updated bundle to ${hit.commit?.slice(0, 12) ?? "latest"}.`;
        } else if (hit.status === "held") {
          said = `Held update (${hit.commit?.slice(0, 12) ?? "latest"}) for review: ${(hit.reasons ?? []).join(" ")}`;
        } else if (hit.status === "up-to-date" || hit.status === "skipped-recent") {
          said = "Bundle is already up to date.";
        } else {
          throw Error(hit.error ?? "Bundle update check failed.");
        }
      } else if (action === "apply-held") {
        const bundleId = body.get("bundle") ?? "";
        const results = await sweepSkillBundleUpdates(store, { actor: who.name, authorize: authorizeBundle, expectedPin, allowHeldPin: body.get("held") ?? "", onlyBundleId: bundleId, allowSuspiciousForId: bundleId, force: true, now });
        const hit = results[0];
        if (hit?.status === "error") throw Error(hit.error ?? "Could not apply held update.");
        said = hit?.status === "updated" ? `Applied held update (${hit.commit?.slice(0, 12) ?? ""}).` : "No held update to apply.";
      } else if (action === "dismiss-held") {
        store.transact(() => { authorizeBundle(); dismissHeldBundleUpdate(store, body.get("bundle") ?? ""); });
        said = "Dismissed held update.";
      } else if (action === "bundle-auto-update") {
        const autoUpdate = body.get("autoUpdate") === "1";
        store.transact(() => { authorizeBundle(); setBundleAutoUpdate(store, body.get("bundle") ?? "", autoUpdate); });
        said = autoUpdate ? "Daily automatic updates enabled." : "Daily automatic updates paused.";
      } else if (action === "remove-bundle") {
        removeSkillBundle(store, { id: body.get("bundle") ?? "", actor: who.name, authorize: authorizeBundle, expectedPin }, now);
        said = "Plug-in removed.";
      } else if (action === "rollback-bundle") {
        const rolled = rollbackSkillBundle(store, { id: body.get("bundle") ?? "", actor: who.name, authorize: authorizeBundle, expectedPin }, now);
        said = `Rolled back ${rolled.bundle.owner}/${rolled.bundle.repoName} to ${rolled.bundle.pinnedCommit.slice(0, 12)}.`;
      } else if (action === "local-sync") {
        const tool = body.get("tool") ?? "";
        if (!LOCAL_SKILL_TOOLS.includes(tool as LocalSkillTool)) throw Error("Unknown local tool.");
        const enabled = body.get("enabled") === "1";
        const lib = enabledLibrarySkills(store);
        const res = setLocalSkillSync(store, { tool: tool as LocalSkillTool, enabled, actor: who.name, skills: lib.packages, libraryRevision: lib.revision }, now);
        said = enabled && res
          ? `Synced ${res.written.length} skill${res.written.length === 1 ? "" : "s"} to ${LOCAL_TOOL_LABELS[tool as LocalSkillTool]}${res.skippedForeign.length ? ` (left ${res.skippedForeign.length} of your own skills untouched)` : ""}.`
          : `Turned off local sync for ${LOCAL_TOOL_LABELS[tool as LocalSkillTool]} and removed Toolroll-managed skills.`;
      } else if (action === "local-sync-now") {
        const lib = enabledLibrarySkills(store);
        const synced = syncEnabledLocalTools(store, { actor: who.name, skills: lib.packages, libraryRevision: lib.revision }, now);
        said = synced.length ? "Local tool skill folders synced." : "No local tools have sync enabled.";
      } else {
        throw Error("Choose a supported skill library action.");
      }
      return backWith("said", said);
    } catch (error) {
      const why = error instanceof Error ? error.message : "Could not update the skill library.";
      // A bundle that couldn't be imported: the page again, its address still typed, and what happened.
      if (action === "import-bundle") return skillsScreen(ctx, repo, { problem: `${why.replace(/\.?$/, ".")} Nothing was imported.`, bundleUrl: (body.get("url") ?? "").slice(0, 2000) }, 409);
      return backWith("problem", why);
    }
  }
  // Kept last in createSettingsHandlers: password-freshness.test.ts pins the functions above by position.
  /** The Skills page for one project, named (its picker first, even with one project, since the global library's
   * per-project controls below act on it), each skill with the one status new tasks there get. A failed bundle import
   * draws it again with the typed address kept in its field (never put in a redirect's address). */
  function skillsScreen(ctx: HandlerContext, chosen: string, extra: { said?: string | null; problem?: string | null; bundleUrl?: string; pasteDraft?: string }, status: number): void {
    const { url, response, project } = ctx;
    const projects = consoleProjects();
    let libraryData: SkillLibraryViewData;
    try {
      const libView = skillLibraryView(store, { repo: chosen || null });
      libraryData = buildSkillLibraryViewData(libView, chosen || null, chosen ? projectName(chosen) : null);
    } catch (error) {
      return sendScreen(response, status, settingsViewScreen("Plug-ins", {
        kind: "settings-skills",
        mode: "error",
        repo: chosen || null,
        projectName: chosen ? projectName(chosen) : null,
        projects: projects.map(repo => ({ repo, name: projectName(repo) })),
        errorText: error instanceof Error ? error.message : "Global skill library is unavailable.",
        said: null,
        problem: null,
      }, { chrome: chromeFor(chosen || project, "settings") }));
    }
    // This project's own skills (project-skills.ts): its library, each skill's one status for new tasks here, its
    // tests and its selection history. A project that can't be read says so in its place.
    let projectSkills: ProjectSkillsData | null = null;
    if (chosen) {
      try {
        const agent = resolvePhaseAgent(store, "build", chosen, {});
        projectSkills = projectSkillsDataOf(skillsView(store, chosen, ctx.who.name), {
          canManage: ctx.who.role === "approver" && ctx.who.via === "cookie",
          focus: url.searchParams.get("skill") ?? "",
          effective: effectiveSkillsForRepo(store, chosen).packages,
          agent: agent.ok ? `Report agent: ${agent.spec.provider} · ${agent.spec.model ?? "default"}. Change it on the test task before approval` : "Choose a report agent on the test task before approval",
          ...(extra.pasteDraft !== undefined ? { draft: { method: "paste", content: extra.pasteDraft } } : {}),
        });
      } catch (error) {
        projectSkills = { problem: error instanceof Error ? error.message : "Skills are unavailable. Reload to retry." };
      }
    }
    const title = chosen ? `Plug-ins for ${projectName(chosen)}` : "Plug-ins";
    return sendScreen(response, status, settingsViewScreen(title, {
      kind: "settings-skills",
      mode: "main",
      canManageLibrary: ctx.who.role === "approver" && ctx.who.via === "cookie" && store.accountOf(ctx.who.name)?.projects === null,
      projectSkills,
      repo: chosen || null,
      projectName: chosen ? projectName(chosen) : null,
      projects: projects.map(repo => ({ repo, name: projectName(repo) })),
      library: libraryData,
      ...((extra.bundleUrl ?? url.searchParams.get("install")) ? { bundleUrl: extra.bundleUrl ?? url.searchParams.get("install")! } : {}),
      ...(extra.pasteDraft !== undefined ? { pasteDraft: extra.pasteDraft } : {}),
      said: url.searchParams.get("saved") === "1" ? "Saved." : (extra.said ?? null),
      problem: extra.problem ?? null,
    }, { chrome: chromeFor(chosen || project, "settings") }));
  }
  // Last in this function on purpose: the password-freshness pins count the functions above by position.
  /** The console runs as the service: the `toolroll` command on PATH running another build is drift, said with its
   * fix. Only for installs `toolroll update` switches. */
  function runtimeDriftNow(): string | null { return runtimeDriftHere(options.updates?.current ?? PACKAGE_VERSION, options.updates?.method ?? installMethod()); }
  function runtimeDriftHere(current: string, method: { kind: string }): string | null {
    if (["npx", "source", "desktop"].includes(method.kind)) return null;
    try { return consoleDriftWords({ version: current, dist: options.updates?.dist ?? currentRuntime(current).dist }, (options.updates?.command ?? commandRuntime)()); } catch { return null; }
  }
  // ---- Lead coordinator providers (TUI / CLI / Engine). Kept last: src/password-freshness.test.ts pins this
  // closure's functions by position.

  function normalizeLeadProvider(raw: string | null | undefined): ChatProviderId | null {
    if (typeof raw !== "string") return null;
    const key = raw.trim().toLowerCase();
    if (key === "claude" || key === "claude-subscription") return "claude-subscription";
    if (key === "codex" || key === "codex-subscription") return "codex-subscription";
    if (key === "gemini" || key === "neon" || key === "gemini-neon" || key === "gemini-subscription") return "gemini-subscription";
    if (key === "grok" || key === "grok-subscription") return "grok-subscription";
    if (key === "openrouter" || key === "openrouter-api") return "openrouter-api";
    if (key === "anthropic" || key === "anthropic-api") return "anthropic-api";
    return null;
  }

  /** "The lead now uses OpenRouter (anthropic/claude-sonnet-5): $2 in / $10 out per million tokens, up to $25 a week." */
  function leadSwitchWords(provider: ChatProviderId, model: string, ceilingMicrousd: number, price: { inMicrousd: number; outMicrousd: number }): string {
    const dollars = (micro: number) => `$${(micro / 1_000_000).toFixed(micro % 1_000_000 === 0 ? 0 : 2)}`;
    return `The lead now uses ${leadProviderLabel(provider)} (${model}): $${price.inMicrousd} in / $${price.outMicrousd} out per million tokens, up to ${dollars(ceilingMicrousd)} a week. Change the cap in Settings → Lead.`;
  }

  function leadProviderLabel(provider: ChatProviderId): string {
    switch (provider) {
      case "claude-subscription": return "Claude Code";
      case "codex-subscription": return "Codex";
      case "gemini-subscription": return "Gemini";
      case "grok-subscription": return "Grok";
      case "openrouter-api": return "OpenRouter";
      case "anthropic-api": return "Anthropic API";
    }
  }

  function availableLeadProviders(): Array<{ provider: ChatProviderId; agent: string; label: string; billing: "subscription" | "metered"; ready: boolean }> {
    const states = runtime.localSignIn?.states;
    const detected = runtime.localAgents?.agents ?? [];
    const detectedReady = (id: string) => detected.some(a => a.id === id && a.state === "signed-in");
    return [
      { provider: "claude-subscription", agent: "claude", label: "Claude Code", billing: "subscription", ready: states?.claude === "connected" || (states?.claude !== "unverified" && detectedReady("claude")) },
      { provider: "codex-subscription", agent: "codex", label: "Codex", billing: "subscription", ready: states?.codex === "connected" || (states?.codex !== "unverified" && detectedReady("codex")) },
      { provider: "gemini-subscription", agent: "antigravity", label: "Gemini", billing: "subscription", ready: detectedReady("antigravity") },
      { provider: "grok-subscription", agent: "grok", label: "Grok", billing: "subscription", ready: detectedReady("grok") },
      { provider: "openrouter-api", agent: "openrouter", label: "OpenRouter", billing: "metered", ready: chatKeyFor("openrouter-api") !== null },
      { provider: "anthropic-api", agent: "anthropic", label: "Anthropic API", billing: "metered", ready: chatKeyFor("anthropic-api") !== null },
    ];
  }

  /** POST /engine/lead/provider: switch Lead's coordinator provider/model cleanly via JSON (TUI / CLI / Web). */
  async function leadProvider(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted } = ctx;
    if (store.isDemo()) {
      return respond(response, 403, "application/json", JSON.stringify({ ok: false, error: "Lead provider cannot be changed in demo mode." }));
    }
    const rawProvider = posted.get("provider") ?? posted.get("agent") ?? "";
    const provider = normalizeLeadProvider(rawProvider);
    if (provider === null) {
      return respond(response, 400, "application/json", JSON.stringify({
        ok: false,
        error: `Unsupported coordinator provider "${rawProvider}". Choose claude, codex, gemini, grok, openrouter, or anthropic.`,
        available: availableLeadProviders(),
      }));
    }
    const requestedModel = (posted.get("model") ?? "").trim();
    const subscription = isSubscriptionChatProvider(provider);
    const model = requestedModel !== ""
      ? requestedModel
      : subscription
        ? "default"
        : provider === "openrouter-api"
          ? "anthropic/claude-sonnet-5"
          : "claude-sonnet-5";
    if (!validModelId(model)) {
      return respond(response, 400, "application/json", JSON.stringify({ ok: false, error: "Invalid model id." }));
    }
    if (!subscription) {
      const apiProvider = provider as DirectChatProviderId;
      if (chatKeyFor(apiProvider) === null) {
        return respond(response, 409, "application/json", JSON.stringify({
          ok: false,
          error: `No API key configured for ${leadProviderLabel(provider)} (set ${CHAT_KEY_ENV[apiProvider]} or save a key in Settings → Lead).`,
          available: availableLeadProviders(),
        }));
      }
      const price = livePin(store, provider, model) ?? priceOf(model);
      if (price === null) {
        return respond(response, 400, "application/json", JSON.stringify({ ok: false, error: `Model "${model}" has no pinned price for ${leadProviderLabel(provider)}.` }));
      }
      store.transact(() => {
        const current = store.getChatConfig();
        store.setChatConfig({
          provider,
          model,
          dailyTurns: carriedChatDailyTurns(provider, current),
          weeklyCeilingMicrousd: current && current.weeklyCeilingMicrousd > 0 ? current.weeklyCeilingMicrousd : 25_000_000,
          priceInMicrousd: price.inMicrousd,
          priceOutMicrousd: price.outMicrousd,
        }, who.name, now);
      });
    } else {
      store.transact(() => saveSubscriptionLead(store, null, { provider, model }, who.name, now));
    }
    const saved = store.getChatConfig();
    const savedProvider = saved?.provider ?? provider;
    const message = subscription
      ? `The lead now uses ${leadProviderLabel(savedProvider)}, on your subscription.`
      : leadSwitchWords(savedProvider, saved?.model ?? model, saved?.weeklyCeilingMicrousd ?? 0, { inMicrousd: saved?.priceInMicrousd ?? 0, outMicrousd: saved?.priceOutMicrousd ?? 0 });
    return respond(response, 200, "application/json", JSON.stringify({
      ok: true,
      message,
      provider: saved?.provider ?? provider,
      agent: coordinatorAgentOf(saved?.provider ?? provider) ?? rawProvider,
      model: saved?.model ?? model,
      label: leadProviderLabel(saved?.provider ?? provider),
      billing: subscription ? "subscription" : "metered",
      available: availableLeadProviders(),
    }));
  }
  // Two different OpenRouter keys saved (openrouter-key.ts): a person with authority picks which one Toolroll keeps.
  async function openRouterKeyKeep(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.openRouterKeyKeep);
    const back = (key: "said" | "problem", words: string) => redirect(response, `/settings/lead?${key}=${encodeURIComponent(words)}`);
    const keep = body.get("keep");
    if (keep !== "stored" && keep !== "lead") return back("problem", "Choose which key to keep. Nothing changed.");
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return back("problem", "That password didn't match. Nothing changed.");
    const kept = keepOpenRouterKey(store, keep, { ...(options.configDir === undefined ? {} : { configDir: options.configDir }), home: providerHome });
    if (!kept.ok) return back("problem", kept.problem);
    runtime.catalogCache = null;
    return back("said", keep === "stored" ? "Kept the OpenRouter key from Settings → Agents. The lead uses it too." : "Kept the lead's OpenRouter key. Builders and Direct Chat use it too.");
  }
  // Settings → General: Fast or Secure owner mode (plan-v2 §Slice B #1). Switching to Secure is one tap (CSRF + operator
  // full session); switching to Fast requires a typed password (credential proof) or live passkey assertion once, proved
  // inside the same write transaction. Kept last so existing handler positions stay pinned.
  async function ownerModeAct(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.ownerMode);
    const done = sayTo(response, "/settings/general?section=owner-mode");
    const back = sayTo(response, "/settings/change/owner-mode");
    if (["mode", "password", "passkey"].some(field => body.sent.getAll(field).length > 1)) return back("problem", "That form was sent twice over. Nothing changed.");
    const wanted = body.get("mode");
    if (wanted !== "fast" && wanted !== "secure") return back("problem", "Choose Fast or Secure mode.");
    if (who.authority !== "full" || !store.isInstanceOperator(who.name)) return refuse(response, who, 403, "An instance operator signed in with a password changes Fast or Secure mode.", "/settings/general");
    const passkeyRaw = body.get("passkey") ?? "";
    let parsedPasskey: PasskeyAssertionProof | null = null;
    if (wanted === "fast" && passkeyRaw.trim() !== "") {
      try {
        const value = JSON.parse(passkeyRaw) as Record<string, unknown>;
        if (value && typeof value.deviceId === "string" && typeof value.challenge === "string" && value.assertion && typeof value.assertion === "object") {
          parsedPasskey = value as unknown as PasskeyAssertionProof;
        }
      } catch {
        return back("problem", "That passkey proof couldn't be read. Nothing changed.");
      }
    }
    const saved = store.transact((): { ok: true; changed: boolean } | { ok: false; message: string } => {
      if (!store.isInstanceOperator(who.name)) return { ok: false, message: "An instance operator changes Fast or Secure mode." };
      if (wanted === "fast") {
        const ownerLive = liveInstallOwner(store, now);
        if (!ownerLive.ok || ownerLive.owner !== who.name) {
          return { ok: false, message: `${OWNER_MODE_OTHER_ACCESS_WORDS}.` };
        }
        if (parsedPasskey !== null) {
          const checked = checkPasskeyAction(store, { accountName: who.name, repo: null, verb: "policy", expectedBinding: { verb: "policy", ownerMode: "fast" }, proof: parsedPasskey, now });
          if (!checked.ok) return { ok: false, message: checked.message };
          const consumed = consumePasskeyAction(store, checked, { repo: null, now });
          if (!consumed.ok) return { ok: false, message: consumed.message };
        } else if (!authenticateCredential(who, body.get("password") ?? "").ok) {
          return { ok: false, message: "Enter your Toolroll password or confirm with your passkey to switch to Fast mode." };
        }
      }
      const changed = setOwnerMode(store, wanted, who.name, now);
      if (wanted === "fast") migrateFastModeNetworks(store, who.name, now);
      return { ok: true, changed: changed.changed };
    });
    if (!saved.ok) return back("problem", saved.message);
    return done("said", wanted === "fast" ? "Fast mode is on." : "Secure mode is on. Setup and approvals ask for your password.");
  }

  async function projectTurbo(ctx: HandlerContext): Promise<void> {
    const { response, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.projectTurbo);
    const repo = body.get("repo") ?? "", action = body.get("action"), version = body.get("version") ?? "";
    if (!consoleProjects().includes(repo) || !visible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    const back = sayTo(response, `/settings/project?repo=${encodeURIComponent(repo)}`, "#turbo");
    if ((action !== "on" && action !== "off" && action !== "scopes" && action !== "resume") || !/^\d+$/.test(version) ||
        (["repo","action","version","password"] as const).some(k => body.getAll(k).length > 1))
      return back("problem", "Check your Turbo mode settings and try again.");
    const password = body.get("password") ?? "";
    // A one-use sign-in check is spent only on a change that needs it.
    const needsProof = action === "on" || action === "off" || (action === "scopes" && body.getAll("scope").some(id => !turboProject(store, repo).selected.some(one => one === id)));
    const proved = needsProof && authenticateCredential(who, password, repo).ok;
    const result = store.transact(() => {
      const current = ctx.who.via === "cookie" ? rereadBrowser(runtime, ctx.request, ctx.who) : null;
      if (current?.role !== "approver" || current.name !== who.name || store.isDemo() || !store.accountCanAccess(current.name,repo)) return null;
      return changeTurbo(store,repo,current.name,clock(),action === "resume" ? { action,version:Number(version) } : { action,version:Number(version),selected:body.getAll("scope"),proved });
    });
    if (!result) return back("problem", "An approver for this project changes Turbo mode.");
    return result.ok ? back("said",result.said) : back("problem",result.error);
  }

  // Settings → Project → Build plans (lead-plan-approval.ts): off takes one click and withdraws unstarted
  // lead-for-owner seals; on takes a live credential proof.
  async function projectLeadPlans(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.projectLeadPlans);
    const repo = body.get("repo") ?? "";
    if (!consoleProjects().includes(repo) || !visible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/project");
    const back = sayTo(response, `/settings/project?repo=${encodeURIComponent(repo)}`, "#lead-plans");
    if (who.role !== "approver" || store.isDemo() || !store.accountCanAccess(who.name, repo)) {
      return back("problem", "An approver for this project changes whether the lead approves build plans.");
    }
    const action = body.get("action");
    if (action === "off") {
      const changed = setLeadPlanApproval(store, repo, false, who.name, now);
      return back(
        "said",
        !changed.changed
          ? "Saved."
          : `Build plans wait for your approval.${changed.withdrawn.length === 0 ? "" : ` ${changed.withdrawn.length} unstarted plan approval${changed.withdrawn.length === 1 ? " was" : "s were"} taken back.`}`,
      );
    }
    if (action !== "on") return back("problem", "Choose on or off. Nothing changed.");
    if (!authenticateCredential(who, body.get("password") ?? "", repo).ok) {
      return back("problem", "Enter your Toolroll password to let the lead approve build plans.");
    }
    const changed = setLeadPlanApproval(store, repo, true, who.name, now);
    if (!changed.changed) return back("said", "Saved.");
    return back(
      "said",
      ownerMode(store, now) === "fast"
        ? "The lead approves routine build plans in this project."
        : "Saved. Takes effect in Fast mode.",
    );
  }

  /** GET /settings/models/menus reads the picker catalogue only when opened. */
  async function modelsMenus(ctx: HandlerContext): Promise<void> {
    const { who, response, url } = ctx;
    if (who.via !== "cookie") return respond(response, 403, "application/json", JSON.stringify({ error: "session" }));
    const { scope } = modelScope(url.searchParams);
    const models = stepModels(store, scope);
    response.setHeader("cache-control", "no-store");
    return respond(response, 200, "application/json", JSON.stringify({ scope, models, custom: customStepAgents() }));
  }

  async function computerUseSave(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.computerUse);
    const repo = body.get("repo") ?? "";
    const back = "/settings/approval?repo=" + encodeURIComponent(repo);
    if (who.authority !== "full" || (repo && !consoleProjects().includes(repo))) return refuse(ctx.response, who, 403, "Sign in as an operator.", back);
    if (["repo","action","app"].some(key => ctx.posted.getAll(key).length !== 1)) return refuse(ctx.response, who, 400, "Choose one change.", back);
    const problem = changeComputerPolicy(store, who.name, repo, body.get("app")!, body.get("action")!, ctx.now,
      () => authenticateCredential(who, body.get("password") ?? "").ok);
    return redirect(ctx.response, back + (problem ? "&computerProblem=" + encodeURIComponent(problem) : "") + "#computer-use");
  }

  async function fastApprovalsSave(ctx: HandlerContext): Promise<void> {
    const { who, posted, response, now } = ctx;
    if (who.via !== "cookie" || who.authority !== "full") return refuse(response, who, 403, "Sign in with your password to change Fast.", "/settings/approval");
    const body = readForm(posted, CONSOLE_FORMS.fastApprovals);
    if (["on", "password", "digest"].some(key => body.sent.getAll(key).length > 1)) {
      return refuse(response, who, 400, "Choose Fast once and try again.", "/settings/approval");
    }
    const context = { by: who.name, now, projects: consoleProjects, visible };
    const on = body.get("on");
    const proof = () => {
      const checked = authenticateCredential(who, body.get("password") ?? "");
      return checked.ok && (checked.method === "password-now" || checked.method === "sso-now") ? checked.method : null;
    };
    const problem = on !== null && on !== "0" && on !== "1" ? "Choose on or off."
      : changeFastApprovals(store, context, on === "1", body.get("digest") ?? "", proof);
    if (body.get("quiet") === "1") {
      response.setHeader("Cache-Control", "no-store");
      return respond(response, 200, "application/json", JSON.stringify({ fast: fastApprovalView(store, context), problem }));
    }
    const message = problem ?? (on === "1" ? "Fast is on." : "Previous approval settings restored.");
    return redirect(response, `/settings/approval?${problem ? "fastProblem" : "fastResult"}=${encodeURIComponent(message)}#fast-approvals`);
  }

  // Finish green results automatically (auto-finish.ts): an approver of the project. Turning it on is a credential act
  // (a password typed now, never a session); off is one click. It only ever acts in Fast mode.
  async function autoFinishSave(ctx: HandlerContext): Promise<void> {
    const { response, now, posted } = ctx;
    const who = browserCaller(ctx.who);
    const body = readForm(posted, CONSOLE_FORMS.autoFinish);
    const repo = body.get("repo") ?? "";
    if (!consoleProjects().includes(repo) || !visible(repo)) return refuse(response, who, 403, "That project is outside your access.", "/settings/approval");
    const back = sayTo(response, `/settings/approval?repo=${encodeURIComponent(repo)}`);
    if (who.role !== "approver" || store.isDemo() || !store.accountCanAccess(who.name, repo)) return back("problem", "An approver of this project sets this.");
    const on = body.get("on") === "1";
    if (!on) {
      setAutoFinish(store, repo, false, who.name, now);
      return back("said", "Green results wait for you.");
    }
    if (!authenticateCredential(who, body.get("password") ?? "", repo).ok) return back("problem", "Enter your Toolroll password to finish green results automatically.");
    setAutoFinish(store, repo, true, who.name, now);
    return back("said", "Green results finish automatically in Fast mode.");
  }
  return { registrations, modelsView, roleMenus, availableLeadProviders };
}

/** Where `toolroll up` saved this install's first password, as it reads on the computer running Toolroll (login-help.ts
 * loginHelpOf); null when none is saved. Kept last, outside createSettingsHandlers: password-freshness.test.ts pins the
 * functions inside it by position. */
function savedLoginOf(store: Store): string | null {
  const help = loginHelpOf(store, { here: true });
  return help.kind === "password" ? help.savedAt : null;
}

const waitingWords = (count: number): string => count === 0 ? "" : ` ${count === 1 ? "1 task waits" : `${count} tasks wait`} for your Approve to use it.`;

const pluralize = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const tildeHome = (path: string): string => { const home = homedir(); return home !== "" && home !== "/" && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path; };
const utcWhen = (iso: string): string => iso.slice(0, 16).replace("T", " ") + " UTC";

export function buildPolicySections(policy: SavedPolicy, history: readonly LedgerEntry[], canChange: boolean, toolNames: readonly string[]): SettingsSectionBlock[] {
  const parts = policyParts(policy);
  const changed = policy.updatedBy === null ? "" : ` · changed by ${policy.updatedBy} on ${(policy.updatedAt ?? "").slice(0, 10)}`;
  const toolHint = toolNames.length === 0 ? "" : ` Tools here: ${toolNames.slice(0, 12).join(", ")}${toolNames.length > 12 ? "…" : ""}.`;
  const mainItems: SettingsBlockItem[] = !canChange
    ? [
        { type: "facts", rows: [{ label: "Providers", value: parts.providers === "any" ? "Any" : parts.providers }, { label: "Models", value: parts.models === "any" ? "Any" : parts.models }, { label: "Tools", value: parts.tools === "any" ? "Any" : parts.tools }, { label: "Ceiling", value: parts.ceiling }] },
        { type: "note", text: "An instance operator sets the policy." },
      ]
    : [{
        type: "form",
        form: {
          id: "policy-form",
          proof: "policy",
          action: "/settings/policy",
          gate: true,
          save: { label: "Save policy" },
          confirm: "Change the policy",
          fields: [
            { kind: "checkboxes", name: "provider", label: "Providers", hint: "Work runs only on the ticked ones. All of them allows any.", layout: "wide",
              items: POLICY_PROVIDERS.map(one => ({ value: one, label: PROVIDER_NAMES[one], checked: policy.providers === null || policy.providers.includes(one) })) },
            { kind: "textarea", id: "policy-models", name: "models", label: "Models", hint: "One per line; end with * to allow a family. Blank allows any.", value: (policy.models ?? []).join("\n"), rows: 3, placeholder: "Any model", mono: true, layout: "wide" },
            { kind: "textarea", id: "policy-tools", name: "tools", label: "Project tools", hint: `One per line. Blank allows any.${toolHint}`, value: (policy.tools ?? []).join("\n"), rows: 3, placeholder: "Any tool", mono: true, layout: "wide" },
            { kind: "radios", name: "ceiling", legend: "Permission ceiling", hint: "The most any task may be allowed to do.", current: policy.ceiling, layout: "wide",
              items: [...PERMISSION_LEVELS].reverse().map(level => ({ value: level, label: POLICY_LEVEL_NAMES[level], text: POLICY_LEVEL_HINTS[level] })) },
          ],
        },
      }];
  const sections: SettingsSectionBlock[] = [{ id: "policy", title: "Organisation policy", state: changed, lead: "What every task may use, in every project.", items: mainItems }];
  if (history.length > 0) {
    sections.push({
      id: "policy-history",
      title: "History",
      items: [{
        type: "disclose",
        label: `${history.length} ${history.length === 1 ? "change" : "changes"}`,
        items: [{
          type: "records",
          records: history.map(entry => {
            const what = entry.action.replace(/^organisation policy: /, "");
            const [before, after] = (entry.detail ?? "").split(" → ");
            return { title: `${what.charAt(0).toUpperCase() + what.slice(1)}: ${before ?? ""} → ${after ?? ""}`, sub: entry.actor, when: utcWhen(entry.at) };
          }),
        }],
      }],
    });
  }
  return sections;
}

export function buildIntegrationsSections(list: readonly Integration[], checking: boolean, secrets?: SecretsKept): SettingsSectionBlock[] {
  const groups: readonly [IntegrationGroup, string][] = [["chat", "Chat"], ["code", "Code and issues"], ["mail", "Email"], ["tools", "MCP tools"], ["monitoring", "Monitoring"], ["agents", "Agents"]];
  const broken = list.filter(one => integrationSummary(one.state) === "broken").length;
  const kept = secretsNote(list, secrets);
  const summaryItems: SettingsBlockItem[] = [];
  if (broken > 0) summaryItems.push({ type: "notice", text: `${broken} need${broken === 1 ? "s" : ""} attention.` });
  else if (checking) summaryItems.push({ type: "info", text: "Checking in the background. Refresh in a few seconds." });
  if (kept !== null) summaryItems.push({ type: kept.problem ? "notice" : "note", text: kept.words });
  const sections: SettingsSectionBlock[] = summaryItems.length > 0 ? [{ id: "integrations-summary", title: "Status", items: summaryItems }] : [];
  const needs = new Set(list.filter(one => one.state === "sign-in").map(one => one.group));
  for (const [group, title] of [...groups].sort(([a], [b]) => Number(needs.has(b)) - Number(needs.has(a)))) {
    const rows = list.filter(one => one.group === group);
    if (rows.length === 0) continue;
    sections.push({
      id: `integrations-${group}`,
      title,
      items: [{
        type: "records",
        records: rows.map(one => {
          const facts = [one.account, one.detail, one.credentials].filter(Boolean).join(" · ");
          const seen = [one.lastSuccessAt === null ? null : `Last success ${utcWhen(one.lastSuccessAt)}`, one.usedBy.length === 0 ? null : `Used by ${one.usedBy.join(", ")}`].filter(Boolean).join(" · ");
          const sub = [facts, seen, one.lastError ? `Last error: ${one.lastError}` : null].filter(Boolean).join(" · ");
          const badge = STATE_WORDS[one.state];
          const badgeTone = one.state === "connected" ? "ok" as const : one.state === "broken" ? "bad" as const : "neutral" as const;
          const a = one.action;
          if (a.kind === "fix" && a.reconnect) {
            const { repo, service } = a.reconnect;
            return { title: one.name, sub: one.account ?? "", badgeTone: "needs" as const,
              ...(one.state === "not-connected" ? { badge } : {}),
              form: { id: `renew-${service}-${rows.indexOf(one)}`, proof: "tools-connect", native: true, action: "/settings/tools/connect",
                hidden: { repo, shown: repo, service }, save: { label: a.label, sm: true },
                confirm: `Sign in to ${one.name} again for ${one.account}`, fields: [] } };
          }
          const form = a.kind === "test"
            ? { action: "/settings/integrations/test", hidden: { key: one.key }, save: { label: a.label, sm: true }, fields: [] as SettingsFieldSpec[] }
            : a.kind === "switch"
              ? { action: "/settings/integrations/youiyoux", hidden: { repo: a.repo, on: a.on ? "1" : "0" }, save: { label: a.label, sm: true }, fields: [] as SettingsFieldSpec[] }
              : undefined;
          const links = a.kind !== "test" && a.kind !== "switch" && a.href !== null
            ? [{ label: a.label, href: a.href, variant: a.kind === "setup" ? "ghost" as const : "tinted" as const }]
            : undefined;
          return { title: one.name, sub, badge, badgeTone, ...(form ? { form } : {}), ...(links ? { links } : {}) };
        }),
      }],
    });
  }
  return sections;
}

function onePasswordSection(here: boolean, saved: boolean): SettingsSectionBlock {
  const form = { proof: "onepassword", action: "/settings/1password" };
  return { id: "integrations-1password", title: "1Password", items: [
    { type: "note", text: !here ? "1Password’s command-line tool isn’t on this computer."
      : saved ? "A service account answers for this computer." : "1Password may ask for approval on this computer. A service account works without anyone there." },
    { type: "form", form: saved ? { ...form, id: "onepassword-remove", hidden: { remove: "1" }, save: { label: "Remove service account", variant: "ghost" }, fields: [] }
      : { ...form, id: "onepassword-form", gate: true, save: { label: "Save token" }, fields: [{ kind: "secret", id: "onepassword-token", name: "token", label: "Service account token" }] } },
  ] };
}

function buildMonitoringSections(s: MonitoringSettings, statusList: readonly MonitoringStatus[], head: number, origin: string | null): SettingsSectionBlock[] {
  // How a destination is doing, in one line, under its field. An empty field already says it's off; a status for another
  // address (it just changed) says nothing about this one yet.
  const statusOf = (sink: string, address: string | null): SettingsFieldSpec[] => {
    if (address === null) return [];
    const one = statusList.find(row => row.sink === sink && row.target === targetOf(address));
    if (one === undefined || (one.lastOkAt === null && one.lastError === null)) return [{ kind: "status", sink, state: "starting", text: "Starting: the first delivery goes out within a few seconds." }];
    if (one.failures > 0 && one.lastError !== null) {
      return [{ kind: "status", sink, state: "failing", text: `Failing: ${one.lastError}${one.nextTryAt === null ? "" : ` · trying again ${utcWhen(one.nextTryAt)}`}` }];
    }
    const behind = Math.max(0, head - one.through);
    return [{ kind: "status", sink, state: "ok", text: `${sink === "traces" ? "Sending" : `Sent through entry #${one.through}`}${one.lastOkAt === null ? "" : ` · last ${utcWhen(one.lastOkAt)}`}${behind > 0 && sink !== "traces" ? ` · ${behind} to go` : ""}` }];
  };
  const metrics = origin === null ? "/metrics" : `${origin}/metrics`;
  return [
    {
      id: "monitoring-config",
      title: "Audit stream and traces",
      lead: "Every ledger entry with its seal, and each run as an OpenTelemetry span.",
      items: [
        {
          type: "form",
          form: {
            id: "monitoring-form",
            proof: "monitoring",
            action: "/settings/monitoring",
            gate: true,
            native: true,
            fields: [
              { kind: "input", id: "monitoring-webhook", name: "webhook", type: "url", label: "Webhook", hint: "Blank: off.", value: s.webhook?.url ?? "", placeholder: "https://logs.example.com/toolroll" },
              ...statusOf("webhook", s.webhook?.url ?? null),
              ...(s.webhook !== null ? [{ kind: "switch", id: "monitoring-rotate", name: "rotate", label: "Signing secret", hint: "Make a new one. It is shown once, after Save.", switchLabel: "Make a new signing secret", on: false, value: "1", layout: "inline" } satisfies SettingsFieldSpec] : []),
              { kind: "input", id: "monitoring-folder", name: "folder", label: "Folder", hint: "JSON Lines, a file per day. Blank: off.", value: s.folder?.path ?? "", placeholder: "/var/log/toolroll" },
              ...statusOf("folder", s.folder?.path ?? null),
              { kind: "input", id: "monitoring-traces", name: "traces", type: "url", label: "Collector", hint: "OTLP over HTTP. Blank: off.", value: s.traces?.endpoint ?? "", placeholder: "https://otel.example.com:4318" },
              ...statusOf("traces", s.traces?.endpoint ?? null),
              { kind: "input", id: "monitoring-header-name", name: "header-name", label: "Header name", hint: "Optional.", value: s.traces?.header?.name ?? "", placeholder: "x-honeycomb-team" },
              { kind: "secret", id: "monitoring-header-value", name: "header-value", label: "Header value", hint: s.traces?.header ? "Saved. Leave blank to keep it." : null, placeholder: s.traces?.header ? "Saved; leave blank to keep" : "API key" },
            ],
          },
        },
      ],
    },
    {
      id: "metrics",
      title: "Metrics",
      lead: `Prometheus reads ${metrics} with an instance operator's API token (/settings/sessions).`,
      items: [{ type: "disclose", label: "Example", items: [{ type: "code", code: `curl -H "Authorization: Bearer so_…" ${metrics}` }] }],
    },
  ];
}

function buildRetentionSections(periods: RetentionPeriods, chosen: readonly RetentionKind[], next: readonly RetentionCount[], lastSweep: string | null): SettingsSectionBlock[] {
  const listWords = (parts: string[]) => parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  let nextText: string;
  if (RETENTION_KINDS.every(({ kind }) => periods[kind] === null)) {
    nextText = "Only settled progress updates and undeliverable old delivery records go (after 30 days); everything else is kept forever.";
  } else {
    const due = next.filter(one => one.count > 0);
    if (due.length === 0) nextText = "Nothing is old enough to remove yet.";
    else {
      const bytes = due.reduce((sum, one) => sum + one.bytes, 0);
      nextText = `The next daily sweep removes ${listWords(due.map(retentionCountWords))} (about ${bytesWords(bytes)}).`;
    }
  }
  const last = lastSweep === null ? "" : ` Last sweep ${lastSweep.slice(0, 10)}.`;
  return [{
    id: "retention",
    title: "How long data is kept",
    lead: `${nextText}${last}`,
    items: [
      {
        type: "form",
        form: {
          id: "retention-form",
          proof: "retention",
          action: "/settings/retention",
          gate: true,
          fields: RETENTION_KINDS.map(({ kind, label, detail }): SettingsFieldSpec => {
            const current = periods[kind];
            const picked = chosen.includes(kind);
            return {
              kind: "select",
              id: `keep-${kind}`,
              name: kind,
              label,
              hint: detail,
              current: current === null ? "forever" : String(current),
              items: periodChoices(kind, current).map(days => [days === null ? "forever" : String(days), periodLabel(kind, days, picked || days !== current)] as const),
              layout: "inline",
            };
          }),
        },
      },
      { type: "note", text: "Never removed: the action ledger, and anything a task still needs (unfinished tasks, results Ready, anything on hold)." },
    ],
  }];
}

export function buildStorageSections(
  plan: CheckoutPlan & { cleanup: string; idle: string; lowDiskGb?: number },
  sweep: { last: SweepRecord | null; off: boolean; schedule?: SweepSchedule },
  landed: LandedSummary,
  measuredTime: string,
): SettingsSectionBlock[] {
  const previewId = (path: string) => path.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(-48) || "checkout";
  const facts = [pluralize(plan.count, "task folder"), `${plan.waitingReview} waiting for review`, `${plan.withChanges} with uncommitted changes`].join(" · ");
  const frees = plan.go.length === 0 ? "Nothing to clean up now." : `Cleaning up now frees about ${bytesWords(plan.freeBytes)}.`;
  const schedNote = sweep.schedule === undefined
    ? (sweep.off ? "Automatic sweep: off." : null)
    : `Automatic sweep: ${sweepScheduleWords(sweep.schedule, utcWhen)}.`;
  const lastSweepItems: SettingsBlockItem[] = sweep.last === null
    ? [{ type: "note", text: "Not swept yet." }]
    : (() => {
        const who = sweep.last.source === "manual" ? `Cleaned up by ${sweep.last.actor}` : "Swept";
        const problem = sweep.last.parts.some(one => one.failed > 0 || one.problem !== undefined);
        const line = `${who} ${utcWhen(sweep.last.at)}. ${storageSweepWords(sweep.last.parts)}`;
        const details = sweepDetails(sweep.last.parts);
        return [
          { type: problem ? "notice" : "note", text: line },
          ...(details.length > 0 ? [{ type: "disclose", label: "Details", items: details.map(d => ({ type: "code", code: d }) as SettingsBlockItem) } satisfies SettingsBlockItem] : []),
        ];
      })();
  const landedDone = landed.completed + landed.checkouts + landed.branches === 0
    ? "No landed work cleaned up yet."
    : `${pluralize(landed.completed, "task")} marked complete; ${pluralize(landed.checkouts, "task folder")} and ${pluralize(landed.branches, "local branch", "local branches")} removed.`;
  const toRecord = (one: CheckoutItem) => {
    const why = one.why === null || one.why === "has changes" ? "" : `${whyWords(one)[0]!.toUpperCase()}${whyWords(one).slice(1)}`;
    return {
      title: one.taskId ?? basename(one.path),
      sub: `${tildeHome(one.path)}${why === "" ? "" : ` · ${why}`}`,
      when: bytesWords(one.bytes),
      ...(one.why === "has changes" ? {
        form: {
          id: `discard-${previewId(one.path)}`,
          proof: "storage-discard",
          action: "/settings/storage/discard",
          hidden: { path: one.path },
          save: { label: "Discard changes", variant: "danger" as const, sm: true },
          note: "Throws away this folder and its uncommitted changes. Its branch stays.",
          fields: [] as SettingsFieldSpec[],
        },
      } : {}),
    };
  };
  const changed = plan.stay.filter(one => one.why === "has changes");
  const others = plan.stay.filter(one => one.why !== "has changes");
  const sections: SettingsSectionBlock[] = [{
    id: "checkouts",
    title: `Task folders use ${bytesWords(plan.totalBytes)}`,
    lead: `Measured at ${measuredTime}.`,
    items: [
      { type: "note", text: facts },
      { type: "form", form: { action: "/settings/storage/check", save: { label: "Check now", sm: true, variant: "tinted" }, fields: [] } },
      { type: "note", text: frees },
      { type: "note", text: idleCleanupWords(plan) },
      ...lastSweepItems,
      ...(schedNote ? [{ type: "note", text: schedNote } satisfies SettingsBlockItem] : []),
      {
        type: "disclose",
        label: "Landed work",
        items: [
          { type: "note", text: landedDone },
          ...(landed.waiting.length > 0 ? [{ type: "records", records: landed.waiting.map(w => ({ title: tildeHome(w.target), sub: w.why ?? "", mono: true })) } satisfies SettingsBlockItem] : []),
          { type: "note", text: "For work that landed before this: toolroll storage clean --landed shows what would go; add --yes to do it." },
        ],
      },
    ],
  }];
  if (changed.length > 0) {
    sections.push({
      id: "uncommitted",
      title: `Uncommitted changes (${changed.length})`,
      lead: `${changed.length === 1 ? "This folder has" : "These folders have"} work that isn't on any branch, about ${bytesWords(changed.reduce((sum, one) => sum + one.bytes, 0))}. Toolroll never removes ${changed.length === 1 ? "it" : "them"} by itself.`,
      items: [{ type: "records", records: changed.map(toRecord) }],
    });
  }
  sections.push({
    id: "clean-up",
    title: "Clean up now",
    lead: plan.go.length === 0 ? "Nothing to remove now." : `Removes ${pluralize(plan.go.length, "task folder")}, about ${bytesWords(plan.freeBytes)}. Their branches stay, so nothing committed is lost.`,
    items: [
      ...(plan.go.length === 0 ? [{ type: "note", text: "Nothing to remove now." } satisfies SettingsBlockItem] : [
        { type: "records", records: plan.go.map(toRecord) } satisfies SettingsBlockItem,
        { type: "form", form: { id: "clean-form", proof: "storage-clean", action: "/settings/storage/clean", hidden: { preview: previewDigest(plan) }, save: { label: `Remove ${pluralize(plan.go.length, "task folder")}`, variant: "danger" }, fields: [] } } satisfies SettingsBlockItem,
      ]),
      ...(others.length > 0 ? [{ type: "disclose", label: `Stays (${others.length})`, items: [{ type: "records", records: others.map(toRecord) }] } satisfies SettingsBlockItem] : []),
    ],
  });
  const lowDiskGb = plan.lowDiskGb ?? DEFAULT_LOW_DISK_GB;
  const lowDiskItems: readonly (readonly [string, string])[] = LOW_DISK_CHOICES.some(one => one.value === lowDiskGb)
    ? LOW_DISK_CHOICES.map(one => [String(one.value), one.label] as const)
    : [...LOW_DISK_CHOICES.map(one => [String(one.value), one.label] as const), [String(lowDiskGb), `${lowDiskGb} GB`] as const];
  sections.push({
    id: "automatic-cleanup",
    title: "Automatic cleanup",
    lead: "Branches stay, so a later run, revision or retry makes a new folder. Folders with uncommitted changes, commits on no branch, or in use are kept. When a task's work is already in main, Toolroll marks it complete and removes its folder and local branches.",
    items: [{
      type: "form",
      form: {
        id: "cleanup-form",
        proof: "storage-cleanup",
        action: "/settings/storage",
        gate: true,
        fields: [
          { kind: "select", id: "storage-cleanup", name: "cleanup", label: "Remove a finished task's clean folder", current: plan.cleanup, items: CLEANUP_CHOICES.map(one => [one.value, one.label] as const), layout: "inline" },
          { kind: "select", id: "storage-idle", name: "idle", label: "Remove an idle task's clean folder", hint: "Even with its result waiting for review or the task unfinished. Idle means no run, no one acting on it and no open lease.", current: plan.idle, items: IDLE_CHOICES.map(one => [one.value, one.label] as const), layout: "inline" },
          { kind: "select", id: "storage-low-disk", name: "low_disk_gb", label: "Clean up when free disk space drops below", hint: "Removes eligible clean, saved folders oldest first until free space is back above this floor.", current: String(lowDiskGb), items: lowDiskItems, layout: "inline" },
        ],
      },
    }],
  });
  return sections;
}

function buildPullRequestsSections(
  repo: string,
  name: string,
  canChange: boolean,
  publishing: Publishing,
  check: Awaited<ReturnType<typeof checkPublishing>> | "unchecked" | null,
): SettingsSectionBlock[] {
  const methodWords: Record<MergeMethod, string> = { squash: "Squash and merge", merge: "Merge commit", rebase: "Rebase and merge" };
  const headSection: SettingsSectionBlock = { id: "pr-project", title: name, lead: repo, items: [] };
  if (publishing.on) {
    const status: SettingsSectionBlock = {
      id: "pull-requests",
      title: "Pull requests",
      state: " · On",
      lead: `${publishing.githubRepo} into ${publishing.base}`,
      items: [{ type: "note", text: `${publishing.legacy ? "Every finished build opens a pull request (set up with publish grant)." : "Complete offers “Complete and open a pull request”."} Set up by ${publishing.grantedBy}.` }],
    };
    if (!canChange) return [headSection, status];
    return [
      headSection,
      status,
      {
        id: "merging",
        title: "Merging",
        items: [{
          type: "form",
          form: {
            id: "merging-form",
            proof: "pull-requests",
            action: "/settings/pull-requests",
            gate: true,
            hidden: { repo, act: "settings" },
            fields: [
              { kind: "select", id: "pr-method", name: "method", label: "Merge method", current: publishing.mergeMethod, items: (["squash", "merge", "rebase"] as const).map(m => [m, `${methodWords[m]}${m === "squash" ? " (default)" : ""}`] as const) },
              { kind: "switch", id: "pr-when-green", name: "when-green", label: "Merge when checks pass", hint: "Off by default. When on, a pull request merges by itself once its checks pass on the completed commit. Branches are deleted after merging.", switchLabel: publishing.mergeWhenGreen ? "On" : "Off", on: publishing.mergeWhenGreen, value: "1", layout: "inline" },
            ],
          },
        }],
      },
      {
        id: "pr-off",
        title: "Turn off",
        items: [{
          type: "disclose",
          label: "Turn off pull requests",
          items: [{ type: "form", form: { id: "pr-off-form", proof: "pull-requests", action: "/settings/pull-requests", hidden: { repo, act: "off" }, save: { label: "Turn off", variant: "danger" }, confirm: "Turn off pull requests", note: "Nothing more is pushed. Open pull requests stay on GitHub.", fields: [] } }],
        }],
      },
    ];
  }
  if (check === null) return [headSection, { id: "pull-requests", title: "Pull requests", state: " · Off", items: [{ type: "note", text: "An approver can turn on pull requests." }] }];
  const checkForm = (label: string, variant: "primary" | "tinted"): SettingsBlockItem => ({
    type: "form",
    form: { action: "/settings/pull-requests/check", hidden: { repo }, save: { label, variant, sm: true }, fields: [] },
  });
  if (check === "unchecked") {
    return [headSection, { id: "pull-requests", title: "Pull requests", state: " · Off", lead: "Check this project's GitHub setup to see what turning on would do.", items: [checkForm("Check setup", "primary")] }];
  }
  if (!check.ok) {
    return [headSection, { id: "pull-requests", title: "Pull requests", state: " · Can’t turn on yet", items: [{ type: "notice", text: check.message }, checkForm("Check again", "tinted")] }];
  }
  const plan = check.plan;
  return [headSection, {
    id: "pull-requests",
    title: "Pull requests",
    state: " · Ready to turn on",
    items: [
      {
        type: "bullets",
        items: [
          `Pull requests open on ${plan.githubRepo} into ${plan.base}${plan.account === null ? "" : `, as ${plan.account}`}.`,
          "Complete offers “Complete and open a pull request”, from the exact completed commit. A flow's Pull request zone can open one too.",
          "Merging squashes and deletes the branch. A person merges with their password; a flow merges only when its zone says so, after a person approved the card.",
        ],
      },
      {
        type: "form",
        form: {
          id: "pr-on-form",
          proof: "pull-requests-on",
          action: "/settings/pull-requests",
          hidden: { repo, act: "on", github: plan.githubRepo, base: plan.base },
          save: { label: "Turn on pull requests" },
          confirm: "Turn on pull requests",
          fields: [],
        },
      },
    ],
  }];
}

export function buildChecksSections(
  repo: string,
  canChange: boolean,
  level: CheckLevel,
  full: VerifyCommand | null,
  quick: VerifyCommand | null,
  suggestions: readonly QuickSuggestion[] | null,
  reviewOn: boolean,
  batch: boolean,
  fast: boolean,
  needsPassword: boolean,
  reviewChecks: readonly ProjectReviewCheck[] = [],
): SettingsSectionBlock[] {
  const shellWord = (value: string) => /^[A-Za-z0-9_./~@%+=:,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
  const cmdItems = (one: VerifyCommand): SettingsBlockItem[] => [{ type: "code", code: one.command }, { type: "note", text: `Up to ${Math.round(one.timeoutMs / 1000)}s · approved by ${one.approvedBy}` }];
  const fallsBack = level === "quick" && quick === null;
  const levelItems: SettingsBlockItem[] = [
    ...(fallsBack ? [{ type: "note", text: full ? "No quick command yet, so builds run the full check." : "No check is set." } satisfies SettingsBlockItem] : []),
    ...(level !== "full" && full !== null ? [{ type: "note", text: "The full check still runs when a pull request opens, and Merge waits for it." } satisfies SettingsBlockItem] : []),
    ...(!canChange ? [] : [{
      type: "form",
      form: {
        id: "check-level-form",
        proof: "checks",
        action: "/settings/checks",
        gate: true,
        hidden: { repo, act: "level" },
        confirm: "Change checks",
        fields: [{
          kind: "radios",
          name: "level",
          legend: "After each build",
          hint: "A task can choose its own checks when it's filed. With Quick or Off, the full check runs when a pull request opens, and Merge waits for it unless you merge anyway.",
          current: level,
          layout: "wide",
          items: CHECK_LEVELS.map(one => ({ value: one, label: CHECK_LEVEL_WORDS[one], text: CHECK_LEVEL_HINTS[one] })),
        }],
      },
    } satisfies SettingsBlockItem]),
  ];
  const choices = suggestions?.map(one => one.command) ?? [];
  const quickForm = (id: string, value: string, submit: string): SettingsBlockItem => ({
    type: "form",
    form: {
      id,
      proof: "checks",
      action: "/settings/checks",
      hidden: { repo, act: "quick" },
      save: { label: submit, variant: "tinted" },
      note: "Runs automatically in the build folder after each Quick build, without credentials.",
      fields: [
        { kind: "textarea", id: `${id}-command`, name: "command", label: "Command", value, ...(choices.length && quick === null ? { suggestions: choices } : {}), rows: 2, required: true, mono: true, layout: "wide" },
        { kind: "input", id: `${id}-timeout`, name: "timeout", type: "number", label: "Time limit", hint: "Seconds, up to 3600.", value: String(quick === null ? 180 : Math.round(quick.timeoutMs / 1000)), min: 1, max: 3600, required: true, layout: "inline" },
      ],
    },
  });
  return [
    { id: "check-level", title: "After each build", state: ` · ${CHECK_LEVEL_WORDS[level]}`, lead: CHECK_LEVEL_HINTS[level], items: levelItems },
    {
      id: "small-tasks",
      title: "Small tasks start right away",
      state: ` · ${fast ? "On" : "Off"}`,
      lead: "New task shows the exact terms and Build approves them, with no plan step. It takes a person, and only small, ordinary changes.",
      items: canChange ? [{ type: "disclose", label: fast ? "Turn off" : "Turn on", items: [{ type: "form", form: { id: "small-tasks-form", proof: "checks", action: "/settings/checks", hidden: { repo, act: "small-tasks", on: fast ? "0" : "1" }, save: { label: fast ? "Turn off" : "Turn on", variant: "tinted" }, fields: [] } }] }] : [],
    },
    {
      id: "batch-checks",
      title: "Batch checks",
      state: ` · ${batch ? "On" : "Off"}`,
      lead: BATCH_HINT,
      items: [
        ...(batch && level !== "full" ? [{ type: "note", text: "Only Full checks are batched." } satisfies SettingsBlockItem] : []),
        ...(canChange ? [{
          type: "disclose",
          label: batch ? "Turn off" : "Turn on",
          items: [
            { type: "note", text: batch ? "Each result runs its own full check again. Results already waiting are checked now." : "Results finishing within 10 minutes are merged in a temporary checkout and checked together once." },
            { type: "form", form: { id: "batch-form", proof: "checks", action: "/settings/checks", hidden: { repo, act: "batch", on: batch ? "0" : "1" }, save: { label: batch ? "Turn off" : "Turn on", variant: "tinted" }, fields: [] } },
          ],
        } satisfies SettingsBlockItem] : []),
      ],
    },
    {
      id: "automatic-review",
      title: "Automatic review",
      state: ` · ${reviewOn ? "On" : "Off"}`,
      lead: "One read-only review after each build passes its checks. Only high findings send it back, once.",
      items: canChange ? [{ type: "disclose", label: reviewOn ? "Turn off" : "Turn on", items: [{ type: "form", form: { id: "review-form", proof: "checks", action: "/settings/checks", hidden: { repo, act: "review", on: reviewOn ? "0" : "1" }, save: { label: reviewOn ? "Turn off" : "Turn on", variant: "tinted" }, fields: [] } }] }] : [],
    },
    {
      id: "quick-check",
      title: "Quick check",
      state: quick === null ? " · None yet" : "",
      ...(quick === null && canChange ? { lead: choices.length ? "Review the project scripts before approving a command." : "Typecheck and the tests near the change, ideally under 2 minutes." } : {}),
      items: quick === null
        ? (canChange ? [quickForm("quick-form", "", "Approve quick check")] : [])
        : [
            ...cmdItems(quick),
            ...(canChange ? [
              { type: "disclose", label: "Change quick check", items: [quickForm("quick-change-form", quick.command, "Approve change")] } satisfies SettingsBlockItem,
              { type: "disclose", label: "Remove quick check", items: [{ type: "form", form: { id: "quick-clear-form", proof: "checks", action: "/settings/checks", hidden: { repo, act: "quick-clear" }, note: "Quick builds run the full check instead.", save: { label: "Remove", variant: "danger" }, fields: [] } }] } satisfies SettingsBlockItem,
            ] : []),
          ],
    },
    {
      id: "full-check",
      title: "Full check",
      state: full === null ? " · None yet" : "",
      items: full === null
        ? [
            { type: "note", text: "Set the command that tests this project from the command line, for example npm test:" },
            { type: "code", code: `toolroll verify set --repo ${shellWord(repo)} --command "npm test"` },
            ...(needsPassword ? [{ type: "note", text: "Setting a check needs a password. Run toolroll password set first." } satisfies SettingsBlockItem] : []),
          ]
        : cmdItems(full),
    },
    {
      id: "review-checks",
      title: "Review checks",
      state: reviewChecks.length === 0 ? " · None yet" : ` · ${reviewChecks.length} approved`,
      lead: "Reviewers can run approved commands on a read-only copy of the project.",
      items: [
        ...reviewChecks.flatMap((one): SettingsBlockItem[] => [
          {
            type: "code",
            code: one.kind === "shell"
              ? `${one.commandId} (shell): ${one.command}`
              : `${one.commandId} (files): ${[one.binary, ...one.baseArgs].join(" ")} [${one.targetGlobs.join(", ")}, max ${one.maxFiles}]`,
          },
          { type: "note", text: `Up to ${Math.round(one.timeoutMs / 1000)}s · ${one.setupPolicy} · approved by ${one.approvedBy}` },
          ...(canChange ? [{
            type: "disclose" as const,
            label: `Revoke ${one.commandId}`,
            items: [{
              type: "form" as const,
              form: {
                id: `review-check-revoke-${one.commandId}`,
                proof: "checks",
                action: "/settings/checks",
                hidden: { repo, act: "review-check-revoke", command_id: one.commandId },
                save: { label: "Revoke", variant: "danger" as const },
                fields: [],
              },
            }],
          }] : []),
        ]),
        ...(canChange ? [{
          type: "disclose" as const,
          label: "Approve review check",
          items: [{
            type: "form" as const,
            form: {
              id: "review-check-approve-form",
              proof: "checks",
              action: "/settings/checks",
              hidden: { repo, act: "review-check-approve", kind: "shell" },
              save: { label: "Approve review check", variant: "tinted" as const },
              note: "Runs offline on a read-only copy of the project, without your home folder.",
              fields: [
                { kind: "input" as const, id: "rc-id", name: "command_id", label: "Suite ID", value: "quick", required: true, layout: "inline" as const },
                { kind: "textarea" as const, id: "rc-cmd", name: "command", label: "Command", value: "", rows: 2, required: true, mono: true, layout: "wide" as const },
                { kind: "input" as const, id: "rc-timeout", name: "timeout", type: "number" as const, label: "Time limit", hint: "Seconds, up to 90.", value: "90", min: 1, max: 90, required: true, layout: "inline" as const },
              ],
            },
          }],
        }] : []),
      ],
    },
  ];
}

function buildBackupSections(
  settings: BackupSettings,
  folder: string,
  defaultFolder: string,
  runs: readonly BackupRun[],
  live: LiveBackupState,
  liveFolder: string,
  newestName: string | null,
  _now: Date,
): SettingsSectionBlock[] {
  const everyWords = (hours: number) => hours === 1 ? "Every hour" : hours === 24 ? "Every day" : `Every ${hours} hours`;
  const last = runs[0];
  const good = runs.find(one => one.ok === true);
  const nextText = !settings.enabled ? "Scheduled backups are off."
    : good === undefined ? "The first scheduled backup runs within a minute or two of the console starting."
    : `Next one about ${utcWhen(new Date(Date.parse(good.startedAt) + settings.everyHours * 3_600_000).toISOString())}.`;
  const statusRecord = last === undefined
    ? { title: "No backups yet", sub: nextText }
    : last.ok === null
      ? { title: "Backing up", badge: "Running", badgeTone: "neutral" as const, sub: `Started ${utcWhen(last.startedAt)}.` }
      : last.ok === false
        ? { title: "Last backup failed", badge: "Failed", badgeTone: "bad" as const, backupState: "failed" as const, sub: `${good === undefined ? "No backup has succeeded yet." : `Last good backup ${utcWhen(good.startedAt)}.`} ${nextText} — ${last.error ?? "no reason recorded"}` }
        : { title: `Backed up ${utcWhen(last.startedAt)}`, backupState: "ok" as const, sub: `${last.bytes === null ? "" : `${bytesWords(last.bytes)} · `}${nextText}` };
  const liveNote: SettingsBlockItem = !live.settings.enabled
    ? { type: "note", text: "Continuous copy is off." }
    : live.problem !== null
      ? { type: "notice", text: `The continuous copy failed: ${live.problem}` }
      : live.latest === null && newestName === null
        ? { type: "note", text: "The first continuous copy is made within a few minutes of Toolroll starting." }
        : { type: "note", text: `Latest continuous copy ${newestName ?? (live.latest ? utcWhen(live.latest.madeAt) : "")}. Checks every ${live.settings.everyMinutes === 1 ? "minute" : `${live.settings.everyMinutes} minutes`}.` };
  return [
    {
      id: "backup-now",
      title: "Last backup",
      items: [
        { type: "records", records: [{ ...statusRecord, form: { action: "/settings/backups/now", save: { label: "Back up now", sm: true }, fields: [] } }] },
        liveNote,
      ],
    },
    {
      id: "backup-schedule",
      title: "Schedule",
      lead: "Only the database is copied: provider keys and sign-in files stay out.",
      items: [{
        type: "form",
        form: {
          id: "backup-form",
          proof: "backups",
          action: "/settings/backups",
          gate: true,
          fields: [
            { kind: "select", id: "backup-every", name: "every", label: "Back up", current: settings.enabled ? String(settings.everyHours) : "off", items: [["off", "Off"], ...BACKUP_EVERY_HOURS.map(h => [String(h), everyWords(h)] as const)], layout: "inline" },
            { kind: "input", id: "backup-keep", name: "keep", type: "number", label: "Keep the newest", hint: "How many backups to keep. Older ones are removed.", value: String(settings.keep), min: 1, max: MAX_KEEP, step: "1", required: true, layout: "inline" },
            { kind: "input", id: "backup-folder", name: "folder", label: "Folder", hint: "Blank: the default folder.", value: settings.folder ?? "", placeholder: defaultFolder },
            { kind: "select", id: "backup-live-every", name: "live_every", label: "Copy continuously", hint: "Between backups, a checked copy of the database whenever it changed.", current: live.settings.enabled ? String(live.settings.everyMinutes) : "off", items: [["off", "Off"], ...LIVE_EVERY.map(m => [String(m), m === 1 ? "Every minute" : `Every ${m} minutes`] as const)], layout: "inline" },
            { kind: "input", id: "backup-live-folder", name: "live_folder", label: "Copy folder", hint: "Blank: beside the database.", value: live.settings.folder ?? "", placeholder: liveFolder },
          ],
        },
      }],
    },
    {
      id: "backup-history",
      title: "Past backups",
      state: runs.length === 0 ? "" : ` · ${runs.length}`,
      lead: `In ${folder}.`,
      items: runs.length === 0
        ? [{ type: "note", text: "None yet." }]
        : [{
            type: "records",
            records: runs.map(run => {
              const how = run.trigger === "manual" ? "By hand" : "Scheduled";
              if (run.ok === true) return { title: utcWhen(run.startedAt), badge: "Finished", badgeTone: "ok" as const, sub: `${how}${run.bytes === null ? "" : ` · ${bytesWords(run.bytes)}`}${run.file === null ? "" : ` · ${run.file.slice(run.file.lastIndexOf("/") + 1)}`}` };
              if (run.ok === false) return { title: utcWhen(run.startedAt), badge: "Failed", badgeTone: "bad" as const, sub: `${how} · ${run.error ?? "no reason recorded"}` };
              return { title: utcWhen(run.startedAt), badge: "Running", badgeTone: "neutral" as const, sub: how };
            }),
          }],
    },
    {
      id: "backup-restore",
      title: "Restore a backup",
      lead: "Stop Toolroll, then run:",
      items: [
        { type: "code", code: "toolroll restore <file> --dry-run" },
        { type: "note", text: `The dry run checks the backup and changes nothing. Run it again without --dry-run to restore. Continuous copies are in ${liveFolder}.` },
      ],
    },
  ];
}

function buildSsoSections(settings: OidcSettings | null, redirectUrl: string | null, projects: ReadonlyArray<{ path: string; name: string }>, linked: boolean): SettingsSectionBlock[] {
  const rowCount = Math.max(3, (settings?.rules.length ?? 0) + 1);
  const ruleFields: SettingsFieldSpec[] = [];
  for (let index = 0; index < rowCount; index++) {
    const rule = settings?.rules[index] ?? null;
    const chosen = rule === null ? [] : rule.projects === "all" ? ["all"] : rule.projects;
    ruleFields.push(
      { kind: "input", id: `sso-rule-${index}-group`, name: `group-${index}`, label: `Rule ${index + 1} group`, hint: index === 0 ? "The first rule that matches a person decides." : null, value: rule?.group ?? "", placeholder: index === 0 ? "Group, for example: engineering" : "Group" },
      { kind: "select", id: `sso-rule-${index}-role`, name: `role-${index}`, label: `Rule ${index + 1} role`, current: rule?.role ?? "operator", items: [["operator", "Can manage and approve"], ["viewer", "Can view"]] },
      { kind: "checkboxes", name: `projects-${index}`, label: `Rule ${index + 1} projects`, items: [{ value: "all", label: "All projects", checked: chosen.includes("all") }, ...projects.map(one => ({ value: one.path, label: one.name, checked: chosen.includes(one.path) }))] },
    );
  }
  const redirectItems: SettingsBlockItem[] = redirectUrl === null
    ? [{ type: "note", text: "Open this page from the address people use (your https address) to see the redirect address to register." }]
    : [
        { type: "code-line", label: "Redirect address", hint: "Register this with the provider as the sign-in redirect.", code: redirectUrl },
        ...(loopbackAddress(redirectUrl) ? [{ type: "info", text: "This page is open on a local address, which only this computer can reach, so a provider can’t send people back to it. Open this page from the address people use (your https address) and register that one instead." } satisfies SettingsBlockItem] : []),
      ];
  const sections: SettingsSectionBlock[] = [{
    id: "provider",
    title: "Provider",
    state: settings === null ? " · off" : ` · ${settings.label}`,
    lead: "People sign in with your organisation’s identity provider (Okta, Microsoft Entra, Google, anything that speaks OpenID Connect), and its groups decide what they may do.",
    items: [
      ...redirectItems,
      {
        type: "form",
        form: {
          id: "sign-in-form",
          proof: "sign-in",
          action: "/settings/sign-in",
          gate: settings !== null,
          hidden: { action: "save" },
          save: { label: settings === null ? "Turn on sign-in with the provider" : "Save" },
          confirm: settings === null ? "Turn on sign-in with the provider" : "Change sign-in with the provider",
          fields: [
            { kind: "input", id: "sso-issuer", name: "issuer", type: "url", label: "Provider address (issuer)", value: settings?.issuer ?? "", placeholder: "https://acme.okta.com/oauth2/default", required: true },
            { kind: "input", id: "sso-client-id", name: "client-id", label: "Client ID", value: settings?.clientId ?? "", required: true },
            { kind: "secret", id: "sso-client-secret", name: "client-secret", label: "Client secret", hint: settings?.clientSecret ? "Saved. Leave blank to keep it." : "Leave blank for a public client." },
            { kind: "disclose", label: "More", fields: [
              { kind: "input", id: "sso-label", name: "label", label: "Button says “Sign in with …”", value: settings?.label ?? "", placeholder: "Okta" },
              { kind: "input", id: "sso-scopes", name: "scopes", label: "Scopes", value: settings?.scopes ?? "openid email profile" },
              { kind: "input", id: "sso-groups-claim", name: "groups-claim", label: "Groups claim", value: settings?.groupsClaim ?? "groups" },
            ] },
            { kind: "row", label: "Who may sign in", hint: "A person’s first matching group sets their role and projects, again at every sign-in. No match, no entry. Use * for everyone.", layout: "wide" },
            ...ruleFields,
            { kind: "radios", name: "passwords", legend: "Passwords", current: settings?.passwords === "operators" ? "operators" : "everyone", layout: "wide",
              items: [{ value: "everyone", label: "Everyone may still use a password" }, { value: "operators", label: "Only instance operators", text: "A way in if the provider is down." }] },
          ],
        },
      },
      ...(settings === null ? [] : [{ type: "form", form: { action: "/settings/sign-in", hidden: { action: "test" }, save: { label: "Check the provider", sm: true, variant: "tinted" }, fields: [] } } satisfies SettingsBlockItem]),
    ],
  }];
  if (settings !== null) {
    sections.push({
      id: "your-account",
      title: "Your account",
      items: linked
        ? [{ type: "note", text: `You sign in with ${settings.label}.` }]
        : [{ type: "note", text: `Sign in with ${settings.label} as this account from now on.` }, { type: "actions", actions: [{ label: `Link to ${settings.label}`, href: "/login/sso?link=1", sm: true }] }],
    });
    sections.push({
      id: "turn-off",
      title: "Turn off",
      items: [{
        type: "form",
        form: {
          id: "sign-in-off",
          proof: "sign-in",
          action: "/settings/sign-in",
          hidden: { action: "remove" },
          save: { label: `Turn off sign-in with ${settings.label}`, variant: "danger" },
          confirm: `Turn off sign-in with ${settings.label}`,
          note: `People who signed in with ${settings.label} can’t sign in until it’s on again, unless they have a password.`,
          fields: [],
        },
      }],
    });
  }
  return sections;
}

function buildKnowledgeViewData(
  store: Store,
  repo: string,
  actor: string,
  repoName: string,
  cacheRoot: string,
  query = "",
  mode: "search" | "impact" = "search",
): KnowledgeViewData {
  const view = knowledgeView(store, repo, actor);
  const proposals = listProposals(store, repo);
  const decisions = listDecisions(store, repo, actor, { status: "all", limit: 100 });
  const tidy = listTidy(store, repo);
  const retired = decisions.filter(d => d.status !== "active");
  const merges = undoableMerges(store, repo);
  const lessons = disabledLessons(store, repo);
  let indexStatus = "ready";
  let indexDetail: string | null = null;
  let searchResult: KnowledgeViewData["searchResult"] = null;
  if (query.trim() !== "") {
    try {
      const ctx = repositoryContextRead({
        repo,
        project: repo,
        cacheRoot: join(cacheRoot, "repository-context"),
        query,
        mode,
      });
      indexStatus = ctx.index.status;
      indexDetail = ctx.warnings[0] ?? (ctx.index.engine ? `Engine: ${ctx.index.engine}` : null);
      searchResult = {
        engine: ctx.index.engine,
        mode: ctx.mode,
        excerpts: ctx.excerpts.map(e => ({ file: e.file, line: e.line, symbol: e.symbol, reason: e.reason, text: e.text })),
        relationships: ctx.relationships.map(r => ({ from: r.from, to: r.to, kind: r.kind })),
        status: ctx.index.status,
        head: ctx.checkout?.head ?? null,
        warnings: ctx.warnings,
      };
    } catch { /* index optional */ }
  }
  return {
    repo,
    repoName,
    identity: view.identity,
    revision: view.revision,
    instructions: view.knowledge.instructions,
    entries: view.knowledge.references.map(ref => ({
      id: ref.id,
      title: ref.title,
      path: ref.path ?? "",
      content: ref.content,
      updatedAt: ref.sourceRevision ?? "",
    })),
    proposals: proposals.map(p => ({
      id: p.id,
      kind: p.surface === NOTE_SURFACE ? "lesson-note" : "decision",
      title: p.title,
      claim: p.afterText,
      why: p.rationale,
      askedAt: p.createdAt,
    })),
    decisions: decisions.map(d => ({
      id: d.id,
      claim: d.claim,
      why: d.why,
      source: d.sourceKind,
      at: d.decidedAt,
      retiredAt: d.status === "active" ? null : d.decidedAt,
    })),
    tidy: {
      proposals: tidy.map(t => ({
        id: t.id,
        kind: t.kind,
        summary: t.rationale,
        ...(t.afterText ? { claim: t.afterText } : {}),
      })),
      restorable: [
        ...merges.map(m => ({ id: String(m.merge), action: "unmerge" as const, label: `Merge #${m.merge}`, detail: `Merged into #${m.successor}` })),
        ...retired.map(d => ({ id: String(d.id), action: "restore" as const, label: d.claim, detail: `Decision #${d.id} (${d.status})` })),
        ...lessons.map(l => ({ id: String(l.id), action: "readopt" as const, label: l.observation, detail: `Disabled lesson #${l.id}` })),
      ],
    },
    indexStatus,
    indexDetail,
    versionsCount: view.history.length,
    stale: view.stale === null ? null : { instructions: view.stale.knowledge.instructions, referencesCount: view.stale.knowledge.references.length },
    searchQuery: query,
    searchMode: mode,
    searchResult,
  };
}

function buildLearningViewData(store: Store, evidenceRoot: string, repo: string, actor: string, repoName: string, before: number, now: Date): LearningViewData {
  const view = learningView(store, evidenceRoot, repo, actor, before);
  return {
    repo,
    repoName,
    identity: view.identity,
    revision: view.revision,
    paused: !view.enabled,
    learned: learnedLessons(store, repo, view.accepted, now, true, actor).map(one => ({
      id: one.id, version: one.version, sha: one.sha, rule: one.rule, state: one.state,
      cases: one.cases.map(at => ({ family: at.family, title: at.title, href: taskHref(at.task), state: at.state })),
    })),
    lessons: view.lessons.map(l => ({
      id: l.id,
      version: l.version,
      sha: l.sha,
      kind: l.payload.kind,
      title: l.payload.observation,
      rule: l.payload.action,
      state: l.status === "adopted" ? "active" : l.status === "disabled" ? "disabled" : "pending",
      evidence: `${l.payload.evidence.length} ${l.payload.evidence.length === 1 ? "run" : "runs"}`,
    })),
  };
}

function buildChatAppViewData(
  store: Store,
  dir: string,
  app: "telegram" | "teams" | "discord" | "slack",
  title: string,
  lead: string,
  whoName: string,
  now: Date,
  config: {
    credentials: ReturnType<typeof loadSlackCredentials> | ReturnType<typeof loadTeamsCredentials> | ReturnType<typeof loadDiscordCredentials> | { installation: string; app: string; bot: string; workspace: string } | null;
    setupInstructions: string[];
    setupForm: ChatAppViewData["setupForm"];
    manifestHref?: string | null;
    webhookUrl?: string | null;
    webhookInstructions?: string[];
    pairProof?: string;
    unpairProof?: string;
    retryForm?: ChatAppViewData["retryForm"];
    notes?: string[];
  },
): ChatAppViewData {
  const state = new ChatState(store, app);
  const credentials = config.credentials;
  const bindings = credentials ? state.bindings(credentials.installation).filter(one => state.live(one)) : [];
  const binding = bindings.find(one => one.approver === whoName) ?? null;
  const runtime = credentials ? state.runtime(credentials.installation) : null;
  const live = runtime !== null && runtime.leaseUntil !== null && runtime.leaseUntil > now.toISOString() && runtime.connected;
  const primary = dir === "" ? null : loadPrimary(process.env, dir);
  return {
    app,
    title,
    lead,
    connected: Boolean(credentials !== null && live),
    statusLine: credentials === null ? "Not connected" : live ? "Connected" : "Waiting for connection",
    credentialsSummary: credentials ? `${credentials.workspace}${runtime?.problem ? ` · ${String(runtime.problem)}` : ""}` : null,
    setupForm: credentials === null ? config.setupForm : null,
    setupInstructions: credentials === null ? config.setupInstructions : [],
    disconnectForm: credentials === null || app === "telegram" ? null : {
      id: "disconnect-form",
      proof: `${app}-close`,
      action: `/settings/${app}/disconnect`,
      save: { label: `Disconnect ${title}`, variant: "danger" },
      confirm: `Disconnect ${title}`,
      fields: [],
    },
    manifestHref: config.manifestHref ?? null,
    webhookUrl: config.webhookUrl ?? null,
    webhookInstructions: config.webhookInstructions ?? [],
    paired: bindings.map(b => ({ label: b.approver, when: utcWhen(b.created) })),
    pairForm: credentials === null || binding !== null ? null : {
      id: "pair-form",
      proof: config.pairProof ?? `${app}-open`,
      action: `/settings/${app}/pair`,
      native: true,
      save: { label: app === "telegram" ? "Pair my phone" : "Create pairing code" },
      confirm: app === "telegram" ? "Pair your phone with Telegram" : `Pair your ${title} account`,
      note: app === "telegram" ? "You get a one-time code to send to the bot." : "You get a one-time message to send to the app.",
      fields: [],
    },
    unpairForm: binding === null ? null : {
      id: "unpair-form",
      proof: config.unpairProof ?? `${app}-close`,
      action: `/settings/${app}/unpair`,
      save: { label: app === "telegram" ? "Unpair my phone" : "Unpair my account", variant: "danger" },
      confirm: app === "telegram" ? "Unpair your phone from Telegram" : `Unpair your ${title} account`,
      fields: [],
    },
    alertsForm: binding === null || app === "telegram" ? null : {
      id: "alerts-form",
      proof: `${app}-alerts`,
      action: `/settings/${app}/alerts`,
      save: { label: "Send task updates here", variant: "tinted" },
      note: `Task updates aren't sent to ${title} now.`,
      fields: [],
    },
    isPrimary: primary === app,
    retryForm: config.retryForm ?? null,
    notes: config.notes ?? [],
  };
}

function buildTelegramViewData(store: Store, botId: string | null, whoName: string, now: Date): ChatAppViewData {
  const unsent = botId === null ? [] : store.unsentTelegramReplies(botId, whoName, new Date(now.getTime() - UNSENT_REPLY_MS));
  return buildChatAppViewData(store, "", "telegram", "Telegram", "Pair your phone with your Telegram bot.", whoName, now, {
    credentials: botId === null ? null : { installation: botId, app: botId, bot: botId, workspace: "Telegram" },
    setupInstructions: ["No Telegram bot is connected yet. Save the bot token on Chat apps and alerts (/settings/alerts#telegram-token)."],
    setupForm: null,
    pairProof: "telegram-pair",
    unpairProof: "telegram-unpair",
    retryForm: unsent.length > 0 ? { action: "/settings/telegram/retry", pendingCount: unsent.length, details: unsent.map(u => u.error ?? "").filter(Boolean) } : null,
    notes: ["Each teammate pairs their own private chat. Send /status in your private chat to check connection."],
  });
}

function buildTeamsViewData(store: Store, dir: string, whoName: string, publicUrl: string | null): ChatAppViewData {
  const endpoint = publicUrl ? `${publicUrl.replace(/\/$/, "")}${TEAMS_MESSAGES_PATH}` : null;
  return buildChatAppViewData(store, dir, "teams", "Teams", "Manage projects and review results in a Teams chat.", whoName, new Date(), {
    credentials: loadTeamsCredentials(dir),
    setupInstructions: [
      "Create an Azure Bot in Azure with a new single-tenant app registration and copy the App ID, Directory (tenant) ID, and client secret.",
      `Set the messaging endpoint to ${endpoint ?? `https://your-public-address${TEAMS_MESSAGES_PATH}`}.`,
      "Enable the Microsoft Teams channel on the bot.",
    ],
    setupForm: {
      id: "connect-form",
      proof: "teams-open",
      action: "/settings/teams/connect",
      save: { label: "Connect Teams" },
      confirm: "Connect Teams",
      note: "The secret stays on this installation. Next, pair your own Teams account.",
      fields: [
        { kind: "input", id: "teams-app-id", name: "app-id", label: "App (client) id", required: true },
        { kind: "input", id: "teams-tenant", name: "tenant", label: "Directory (tenant) id", required: true },
        { kind: "secret", id: "teams-secret", name: "secret", label: "Client secret", required: true },
      ],
    },
    webhookUrl: endpoint,
    webhookInstructions: endpoint ? ["Register this public messaging endpoint in Azure Bot Channels."] : [],
  });
}

export function buildDiscordViewData(store: Store, dir: string, whoName: string): ChatAppViewData {
  return buildChatAppViewData(store, dir, "discord", "Discord", "Manage projects and review results in a private Discord conversation.", whoName, new Date(), {
    credentials: loadDiscordCredentials(dir),
    setupInstructions: [
      "Create an application at discord.com/developers/applications and copy its Bot token.",
      "Keep Interactions Endpoint URL empty and privileged intents off.",
      "Enable Guild Install with the bot scope, add it to your server, and open a DM to the bot.",
    ],
    setupForm: {
      id: "connect-form",
      proof: "discord-open",
      action: "/settings/discord/connect",
      save: { label: "Connect Discord" },
      confirm: "Connect Discord",
      note: "The token stays on this installation. Next, pair your own Discord account.",
      fields: [{ kind: "secret", id: "discord-bot-token", name: "bot-token", label: "Bot token", required: true }],
    },
    notes: ["Toolroll connects out to Discord. It does not need a public webhook."],
  });
}

export function buildSlackViewData(store: Store, dir: string, whoName: string): ChatAppViewData {
  return buildChatAppViewData(store, dir, "slack", "Slack", "Manage projects and review results in a private Slack conversation.", whoName, new Date(), {
    credentials: loadSlackCredentials(dir),
    manifestHref: "/settings/slack/manifest",
    setupInstructions: [
      "Download the Slack app manifest, then create an app in your workspace at api.slack.com/apps using that manifest.",
      "Under Basic Information, create an app-level token with connections:write.",
      "Under OAuth & Permissions, install the app and copy its bot token.",
    ],
    setupForm: {
      id: "connect-form",
      proof: "slack-open",
      action: "/settings/slack/connect",
      save: { label: "Connect Slack" },
      confirm: "Connect Slack",
      note: "Tokens stay on this installation. Next, pair your own Slack account.",
      fields: [
        { kind: "secret", id: "slack-app-token", name: "app-token", label: "App token", placeholder: "xapp-…", required: true },
        { kind: "secret", id: "slack-bot-token", name: "bot-token", label: "Bot token", placeholder: "xoxb-…", required: true },
      ],
    },
    notes: ["Socket Mode connects out to Slack. It does not need a public webhook."],
  });
}

/** A saved skill as the Skills page shows it: where it came from, its size, its SKILL.md and its files. */
function skillCardOf(skill: SavedSkill): SkillCardData {
  const bytes = skill.files.reduce((n, f) => n + Buffer.from(f.base64, "base64").length, 0);
  const md = skill.files.find(f => f.path === "SKILL.md");
  return {
    name: skill.name, sha: skill.sha, description: skill.description, requirements: skill.requirements ?? null, warnings: skill.warnings,
    source: skill.source, size: `${skill.files.length} ${skill.files.length === 1 ? "file" : "files"} · ${Math.ceil(bytes / 1024)} KB`,
    skillMd: md === undefined ? "" : Buffer.from(md.base64, "base64").toString("utf8"), files: skill.files.map(f => f.path),
  };
}

/** A project's own skills for the Skills page (skills-ui.ts before M3): each name's primary version (the focused one,
 * else the selected one, else the newest) with its others, each with the one status new tasks here get. */
export function projectSkillsDataOf(view: SkillsView, options: { canManage: boolean; focus: string; effective: readonly { name: string; sha: string }[]; agent: string; draft?: Record<string, string> }): ProjectSkillsData {
  const reaches = new Set(options.effective.map(one => one.sha));
  const card = (skill: SavedSkill): ProjectSkillCard => {
    const chosen = view.selection[skill.name];
    const enabled = chosen?.sha === skill.sha && chosen.enabled === true;
    return {
      ...skillCardOf(skill), enabled, replaced: chosen?.enabled === true && chosen.sha !== skill.sha, nonce: randomUUID(),
      status: enabled ? { word: "Enabled here", tone: "done" } : chosen?.enabled === false ? { word: "Off in this project", tone: "" }
        : reaches.has(skill.sha) ? { word: "Active from the global library", tone: "done" } : { word: "In library", tone: "" },
    };
  };
  const names = [...new Set(view.library.map(one => one.name))];
  return {
    problem: null,
    repo: view.repo, identity: view.identity, revision: view.revision,
    canManage: options.canManage, focus: options.focus, agent: options.agent, draft: options.draft ?? {},
    active: options.effective.length,
    groups: names.map(name => {
      const versions = view.library.filter(one => one.name === name);
      const primary = versions.find(one => one.sha === options.focus) ?? versions.find(one => one.sha === view.selection[name]?.sha) ?? versions.at(-1)!;
      return { name, query: `${name} ${primary.description}`, primary: card(primary), older: versions.filter(one => one !== primary).map(card) };
    }),
    history: view.history.map(one => ({
      revision: one.revision, actor: one.actor, at: utcWhen(one.at), current: one.revision === view.revision,
      enabled: one.enabled.length ? one.enabled.map(skill => `${skill.name} · ${skill.version}`).join(", ") : "No skills enabled",
    })),
  };
}

export function buildSkillLibraryViewData(libView: SkillLibraryView, repo: string | null, repoName: string | null): SkillLibraryViewData {
  const optOutNames = new Set(libView.projectOptOut?.names ?? []);
  return {
    revision: libView.revision,
    repo,
    repoName,
    projectOptedOutAll: libView.projectOptOut?.all ?? false,
    skills: libView.skills.map(sk => ({
      name: sk.name,
      sha: sk.sha,
      description: sk.description,
      source: sk.source,
      enabled: libView.selection[sk.name]?.enabled ?? true,
      projectOptedOut: optOutNames.has(sk.name),
      content: (() => { const f = sk.files.find(file => file.path === "SKILL.md"); return f ? Buffer.from(f.base64, "base64").toString("utf8") : ""; })(),
    })),
    bundles: libView.bundles.map(b => ({
      id: b.id,
      repoLabel: b.metadata?.name ?? b.repoName,
      version: b.metadata?.version ?? null,
      description: b.metadata?.description ?? null,
      sourceKind: b.sourceKind,
      ignoredParts: b.metadata?.ignoredParts ?? [],
      url: b.repoUrl,
      pinnedCommit: b.pinnedCommit,
      previousCommit: b.previousCommit,
      autoUpdate: b.autoUpdate,
      skillCount: b.skillNames.length,
      heldUpdate: b.heldCommit ? { commit: b.heldCommit, reasons: b.heldReason ? [b.heldReason] : [] } : null,
    })),
    localSync: libView.localSync.map(ls => ({
      tool: ls.tool,
      label: ls.label,
      enabled: ls.enabled,
      targetDir: ls.skillsDir ?? ls.toolHome,
      lastSynced: ls.syncedAt,
    })),
  };
}

function restartCarryWords(expectedRestartSeconds: number, carryingOver: number, completed: boolean): string {
  const restart = `Expected restart: about ${expectedRestartSeconds}s`;
  if (carryingOver <= 0) return `${restart}.`;
  return `${restart} · ${carryingOver} running ${carryingOver === 1 ? "agent" : "agents"} ${completed ? "carried over" : "will carry over"}.`;
}

function buildUpdateJournalView(j: RuntimeUpdateJournal, expectedRestartSeconds: number, carryingOver: number): {
  id: string;
  kind: string;
  phase: string;
  targetVersion: string;
  startedAt: string;
  steps: { name: string; state: "done" | "now" | "failed" | "waiting"; detail: string | null }[];
  error: string | null;
  detail: string | null;
  when: string;
  cancellable: boolean;
  expectedRestartSeconds: number;
  carryingOver: number;
} {
  const finished = runtimeUpdateTerminal(j.phase);
  const failed = ["restored", "refused", "needs-attention", "rolling-back"].includes(j.phase);
  const cancellable = ["scheduled", "verifying"].includes(j.phase);
  const last = UPDATE_STEPS.indexOf([...j.steps].reverse().find(s => (UPDATE_STEPS as readonly string[]).includes(s.phase))?.phase as UpdateStep);
  const steps = UPDATE_STEPS.map((step: UpdateStep, i) => {
    const state: "done" | "now" | "failed" | "waiting" =
      j.phase === "complete" || i < last ? "done"
        : i > last ? "waiting"
          : failed ? "failed"
            : finished ? "waiting"
              : "now";
    const name = STEP_WORDS[step];
    const detail = state === "now" && j.detail
      ? j.detail
      : state === "failed" && j.phase === "rolling-back"
        ? (j.detail || null)
        : null;
    return { name, state, detail };
  });
  return {
    id: j.id,
    kind: j.kind,
    phase: j.phase,
    targetVersion: j.to.version,
    startedAt: j.at ?? j.startedAt,
    steps,
    error: failed ? (j.error ?? j.detail ?? null) : null,
    detail: j.detail || null,
    when: j.when,
    cancellable,
    expectedRestartSeconds,
    carryingOver,
  };
}

function updateStepsFragment(j: RuntimeUpdateJournal, running: boolean, summary: string | null = null): Html {
  const finished = runtimeUpdateTerminal(j.phase);
  const failed = ["restored", "refused", "needs-attention", "rolling-back"].includes(j.phase);
  const last = UPDATE_STEPS.indexOf([...j.steps].reverse().find(s => (UPDATE_STEPS as readonly string[]).includes(s.phase))?.phase as UpdateStep);
  const chipWords = { done: "Finished", now: "Running", failed: "Failed", waiting: "Queued" } as const;
  const chipTone = { done: "done", now: "live", failed: "failed", waiting: "" } as const;
  const items = UPDATE_STEPS.map((step: UpdateStep, i) => {
    const state = j.phase === "complete" || i < last ? "done" : i > last ? "waiting" : failed ? "failed" : finished ? "waiting" : "now";
    const detail = (state === "now" && j.detail) || (state === "failed" && j.phase === "rolling-back") ? html`${j.detail}` : "";
    const chip = html`<span class="k-chip"${chipTone[state] ? html` data-tone="${chipTone[state]}"` : ""}>${chipWords[state]}</span>`;
    return html`<div class="k-srow" data-step="${step}" data-state="${state}"><div class="k-srow-l"><div class="k-srow-t">${STEP_WORDS[step]}</div>${detail === "" ? "" : html`<div class="k-srow-sub">${detail}</div>`}</div><div class="k-srow-r">${chip}</div></div>`;
  });
  const d = new Date(j.at ?? j.startedAt);
  const clockStr = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const title = j.phase === "scheduled" ? `Update to ${j.to.version} scheduled for ${clockStr}`
    : j.phase === "rolling-back" ? `Restoring ${j.from.version}`
    : j.kind === "rollback" ? `Rolling back to ${j.to.version}` : `Updating to ${j.to.version}`;
  const stalled = !running && !finished ? html`<div class="k-notice" role="status">The updater stopped. Run <code class="k-mono">toolroll update --resume</code> to continue it.</div>` : "";
  return html`<div id="update-live" data-phase="${j.phase}" data-done="${finished ? 1 : 0}"><p><b>${title}</b></p>${summary ? html`<p class="k-note">${summary}</p>` : ""}${
    j.phase === "scheduled" ? html`<p class="k-note">You can close this page.</p>` : html`<div aria-label="Update steps">${joinHtml(items)}</div>`}${stalled}</div>`;
}
