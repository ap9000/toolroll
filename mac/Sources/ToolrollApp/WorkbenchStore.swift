import struct ToolrollShared.LeadPin
import enum ToolrollShared.SharedDemoFixtures
import enum ToolrollShared.HomeSample
import struct ToolrollShared.TaskRecovery
import struct ToolrollShared.LeadModel
import struct ToolrollShared.DemoProposal
import enum ToolrollShared.SendSetup
import struct ToolrollShared.LeadMessageCrew
import AppKit
import Combine
import CryptoKit
import Foundation
import Observation
import os
import SwiftUI
import ToolrollCore
import class ToolrollShared.LeadSettingsCache
#if DEBUG
import enum ToolrollShared.CrewSample
#endif
import enum ToolrollShared.CanvasNote
import class ToolrollShared.CanvasPageDraftStore
import class ToolrollShared.ChatSecrets
import struct ToolrollShared.FeedbackNote
import struct ToolrollShared.ForYouFolds
import struct ToolrollShared.LeadPage
import struct ToolrollShared.LeadSelection
import struct ToolrollShared.HelperShelf
import class ToolrollShared.LiveShelfFeed
import struct ToolrollShared.NotificationChannelSettings
import struct ToolrollShared.NotificationStatePreferences
import struct ToolrollShared.PastedSecret
import struct ToolrollShared.ReviewSuggestion
import enum ToolrollShared.ThreadBucket
import struct ToolrollShared.WorkActivity
import struct ToolrollShared.WorkflowPresetSummary
import enum ToolrollShared.SecretText
import struct ToolrollShared.TurboStep
import enum ToolrollShared.WorkStatusKind
import UniformTypeIdentifiers

public enum SidebarGrouping: String, CaseIterable, Identifiable, Sendable {
    case status = "Status"
    case project = "Project"
    public var id: String { rawValue }
}

public enum TeamFilter: String, CaseIterable, Identifiable, Sendable {
    case everyone = "Everyone"
    case mine = "Mine"
    case team = "Team"
    case unassigned = "Unassigned"
    public var id: String { rawValue }
}

public enum InspectorTab: String, CaseIterable, Identifiable, Sendable {
    case launcher = "Surfaces"
    case browser = "Browser"
    case artifact = "Artifact"
    case diff = "Diff"
    case terminal = "Terminal"
    case lead = "Lead"
    case session = "Session"
    public var id: String { rawValue }
}

public enum WorkspaceMode: String, CaseIterable, Identifiable, Sendable {
    case workbench = "Workbench"
    case roadmap = "Roadmap"
    case decide = "Decide"
    case fleet = "Fleet"
    case canvas = "Canvas"
    case automations = "Automations"
    case archive = "Archive"
    public var id: String { rawValue }
}

public enum TaskViewMode: String, CaseIterable, Identifiable, Sendable {
    case activity = "Activity"
    case terminal = "Terminal"
    case split = "Split"
    public var id: String { rawValue }
}

public enum ChatThreadViewMode: String, CaseIterable, Identifiable, Sendable {
    case chat = "Chat"
    case terminal = "Terminal"
    case split = "Split"
    public var id: String { rawValue }
}

public struct WorkbenchNotice: Equatable, Sendable {
    public enum Kind: Equatable, Sendable {
        case info
        case refusal
    }
    public let kind: Kind
    public let message: String
    public var action: NoticeAction? = nil
}

struct ChatShip: Identifiable {
    let id = UUID()
    let threadId: String
    let client: ToolrollClient?
}

public struct ModelPick: Equatable, Sendable, Identifiable {
    public var id: String { taskId }
    public let taskId: String
    public let phase: String
    public let value: String
    public let label: String
    public let sawDigest: String
}

public enum NoticeAction: Equatable, Sendable {
    case restore(taskId: String)
    case restoreAll(taskIds: [String])
    case signIn
}

public struct PendingTerminalStart: Equatable, Sendable, Identifiable {
    public let id = UUID()
    let pressed: Pressed
    public let taskId: String?
    public let project: String?
    public let runId: Int?
    public let program: String
    public let openDrawer: Bool
    public let reuseExisting: Bool
    public let threadKey: String?
    public let inSplitPane: Bool
    public let selectAsStandalone: Bool
    public let message: String
    public let connectionGeneration: UInt64
    public let origin: String
    public let account: String
    public let agentSetupKind: String?
    public let agentId: String?
    public let agentName: String?
    public let agentConfirmCommand: String?
    public let directChatThreadId: String?
    public let directChatTargetMode: ChatThreadViewMode?

    init(
        pressed: Pressed,
        taskId: String?,
        project: String?,
        runId: Int?,
        program: String,
        openDrawer: Bool,
        reuseExisting: Bool,
        threadKey: String?,
        inSplitPane: Bool,
        selectAsStandalone: Bool,
        message: String,
        connectionGeneration: UInt64,
        origin: String,
        account: String,
        agentSetupKind: String? = nil,
        agentId: String? = nil,
        agentName: String? = nil,
        agentConfirmCommand: String? = nil,
        directChatThreadId: String? = nil,
        directChatTargetMode: ChatThreadViewMode? = nil
    ) {
        self.pressed = pressed
        self.taskId = taskId
        self.project = project
        self.runId = runId
        self.program = program
        self.openDrawer = openDrawer
        self.reuseExisting = reuseExisting
        self.threadKey = threadKey
        self.inSplitPane = inSplitPane
        self.selectAsStandalone = selectAsStandalone
        self.message = message
        self.connectionGeneration = connectionGeneration
        self.origin = origin
        self.account = account
        self.agentSetupKind = agentSetupKind
        self.agentId = agentId
        self.agentName = agentName
        self.agentConfirmCommand = agentConfirmCommand
        self.directChatThreadId = directChatThreadId
        self.directChatTargetMode = directChatTargetMode
    }
}

public struct PendingCancel: Equatable, Sendable, Identifiable {
    public var id: String { taskId }
    public let taskId: String
    public let title: String
    public let state: String
    public let shownRun: Int?
    public let alsoArchive: Bool
    public let stopLiveRun: Bool

    public init(
        taskId: String,
        title: String,
        state: String,
        shownRun: Int?,
        alsoArchive: Bool,
        stopLiveRun: Bool = false
    ) {
        self.taskId = taskId
        self.title = title
        self.state = state
        self.shownRun = shownRun
        self.alsoArchive = alsoArchive
        self.stopLiveRun = stopLiveRun
    }
}

public struct DirectChatAlert: Identifiable, Equatable, Sendable {
    public let id: String
    public let threadId: String
    public let title: String
    public let projectName: String
    public let provider: AgentChatProvider
    public let status: String
    public let subtitle: String
    public let changedFilesCount: Int
    public let timestamp: Date
    public var isRead: Bool

    public var relativeAge: String {
        let secs = max(0, Int(Date().timeIntervalSince(timestamp)))
        if secs < 60 { return "now" }
        if secs < 3600 { return "\(secs / 60)m" }
        if secs < 86400 { return "\(secs / 3600)h" }
        return "\(secs / 86400)d"
    }
}

@MainActor
@Observable
public final class WorkbenchStore {
    public private(set) var profiles: [ConnectionProfile] = []
    public internal(set) var activeProfile: ConnectionProfile {
        didSet {
            if oldValue != activeProfile {
                savedLogin.clear()
                resetSessionInfo()
            }
            if oldValue.isDemo != activeProfile.isDemo {
                notifier.discardTap()
                approvalSecuritySettings = activeProfile.isDemo ? .default : ApprovalSecuritySettingsStore.load()
                if !activeProfile.isDemo { loadChatPreferences() }
            }
            guard oldValue.origin != activeProfile.origin || oldValue.account != activeProfile.account else { return }
            showLeadConversation = false
            projectsRead = nil
            canvasDraftProblem = nil
            resetCanvasProject()
            isTouchIDEnabled = false
            usesSavedLogin = false
            hasKeychainPassword = nil
        }
    }
    public internal(set) var isLocalSession: Bool = false
    private(set) var hasFullLocalSession = false
    public private(set) var sseConnected: Bool = false {
        didSet {
            if sseConnected != oldValue {
                sessionInfo.connectionChanged(sseConnected)
                ensureDirectChatPolling()
            }
        }
    }
    let sessionInfo = SessionInfoController()
    var supportsSessionInfo: Bool?
    private(set) var sessionConnection = UUID()
    @ObservationIgnored private weak var sessionFocus: NSView?

    private func resetSessionInfo() {
        sessionInfo.close()
        sessionFocus = nil
        supportsSessionInfo = nil
        sessionConnection = UUID()
    }

    public private(set) var isLoading: Bool = false
    public internal(set) var busyLabel: String?
    public var notice: WorkbenchNotice?
    public var pendingCancel: PendingCancel?
    public var modelPickerTaskId: String?
    public var modelPickerSteps: StepCardsResponse?
    public var pendingModelPick: ModelPick?

    private var openingTaskNotification = false
    public var workspaceMode: WorkspaceMode = .workbench {
        didSet {
            if !openingTaskNotification { notifier.discardTap() }
            if !activeProfile.isDemo { preferences.set(workspaceMode.rawValue, forKey: "toolroll.workspaceMode") }
            if workspaceMode != oldValue {
                liveDiffVisibilityChanged()
                restartSSE()
                detachHiddenTerminals()
                if workspaceMode == .fleet {
                    Task { await refreshLiveFleet() }
                }
            }
        }
    }
    public var selectedProject: String? = nil {
        didSet { if selectedProject != oldValue { notifier.discardTap(); pickerProjectChanged() } }
    }
    public var activeProject: String? = nil {
        didSet { if activeProject != oldValue { pickerProjectChanged() } }
    }
    var composerProject: String? { activeProject ?? selectedProject ?? allProjects.first }
    var leadProjectPath: String? { resolvedProjectPath(for: composerProject) }
    var pickerProject: String? { selectedChatThread?.projectName ?? composerProject }
    private func pickerProjectChanged(pushed: Bool = false) {
        guard !activeProfile.isDemo, let project = pickerProject, client != nil, isLocalSession else { return }
        if pickerReadProject != project {
            pickerReads.reset()
            pickerReadProject = project
        }
        pickerReads.request(pushed: pushed) { [weak self] in
            try? await self?.refreshDirectChatPicker(project: project)
        }
    }
    public var sidebarGrouping: SidebarGrouping = SidebarGrouping(
        rawValue: UserDefaults.standard.string(forKey: "toolroll.sidebarGrouping") ?? ""
    ) ?? .status {
        didSet { UserDefaults.standard.set(sidebarGrouping.rawValue, forKey: "toolroll.sidebarGrouping") }
    }
    public var needsOrder: NeedsOrder = NeedsOrder(rawValue: UserDefaults.standard.string(forKey: "toolroll.needsOrder") ?? "") ?? .newest {
        didSet {
            UserDefaults.standard.set(needsOrder.rawValue, forKey: "toolroll.needsOrder")
            guard needsOrder != oldValue, let client else { return }
            Task { if let rows = await rowsInOrder(client) { workRowsResponse = rows } }
        }
    }
    public var teamFilter: TeamFilter = .everyone
    public var sidebarSearch: String = ""
    public var isSidebarVisible: Bool = true {
        didSet { if !activeProfile.isDemo { preferences.set(isSidebarVisible, forKey: "toolroll.sidebarVisible") } }
    }
    public var isBottomTerminalOpen: Bool = false
    public var isInspectorVisible: Bool = false {
        didSet {
            if !activeProfile.isDemo { preferences.set(isInspectorVisible, forKey: "toolroll.inspectorVisible") }
            roadmapController.isInspectorVisible = isInspectorVisible
            if oldValue != isInspectorVisible { liveDiffVisibilityChanged() }
            if isInspectorVisible && !oldValue && inspectorTab == .session {
                let responder = NSApp?.keyWindow?.firstResponder
                if let editor = responder as? NSTextView, editor.isFieldEditor {
                    sessionFocus = editor.delegate as? NSView
                } else {
                    sessionFocus = responder as? NSView
                }
            }
            if isInspectorVisible && !oldValue && inspectorTab == .terminal && !suppressInspectorTerminalAutoEnsure {
                drawerFocused = true
                openInspectorTerminalForCurrentContext()
            }
            if !isInspectorVisible {
                drawerFocused = false
                isPreparingDrawerTerminal = false
                detachHiddenTerminals()
                sessionInfo.close()
                if let view = sessionFocus, let window = view.window, window.isKeyWindow,
                   !view.isHiddenOrHasHiddenAncestor, !(window.firstResponder is NSTextView) {
                    window.makeFirstResponder(view)
                }
                sessionFocus = nil
            }
        }
    }
    public var inspectorTab: InspectorTab = .diff {
        didSet {
            if inspectorTab != oldValue { liveDiffVisibilityChanged() }
            if inspectorTab != oldValue && inspectorTab != .terminal {
                drawerFocused = false
                detachHiddenTerminals()
            }
            if inspectorTab != .session {
                sessionInfo.close()
                sessionFocus = nil
            }
        }
    }
    public var isCommandPaletteOpen: Bool = false { didSet { if isCommandPaletteOpen { notifier.discardTap() } } }
    public var isNotificationBellOpen: Bool = false { didSet { if isNotificationBellOpen { notifier.discardTap() } } }
    var isActivityOpen = false { didSet { if isActivityOpen { notifier.discardTap() } } }

    var activityRows: [WorkActivity] {
        workRowsResponse.rows.compactMap { row in
            WorkActivity(task: row.id, title: row.title, project: row.project, tone: row.displayTone.workTone,
                         waiting: row.rank == 0 || row.need != nil)
        }
    }
    public var isPairSheetOpen: Bool = false { didSet { if isPairSheetOpen { notifier.discardTap() } } }
    public var isNewTaskSheetOpen: Bool = false { didSet { if isNewTaskSheetOpen { notifier.discardTap() } } }
    var isWorkflowListOpen = false { didSet { if isWorkflowListOpen { notifier.discardTap() } } }
    public var isAddProjectSheetOpen: Bool = false { didSet { if isAddProjectSheetOpen { notifier.discardTap() } } }
    public private(set) var isAutoConnectingLocal: Bool = false
    public private(set) var queuedChatSwitchByThread: [String: (provider: AgentChatProvider, modelId: String, effort: String)] = [:]
    private var localReconnectTask: Task<Void, Never>? = nil
    private var returnToLeadAfterProjectAdd: Bool = false
    public var isForkSheetOpen: Bool = false
    public var flowDecision: FlowDecisionSession?
    public var isPhonePairSheetOpen: Bool = false { didSet { if isPhonePairSheetOpen { notifier.discardTap() } } }
    var shortcutRevision = 0
    var settingsPane: SettingsPane = .general {
        didSet {
            if !activeProfile.isDemo { preferences.set(settingsPane.rawValue, forKey: "toolroll.settingsPane") }
        }
    }
    public var isSignInSheetOpen: Bool = false
    public var signInProblem: String? = nil
    public var signInBusy: Bool = false
    public private(set) var pendingLocalConsole: LocalConsoleDescriptor? = nil
    public var isProjectSettingsOpen: Bool = false
    public var projectSettingsTargetName: String? = nil
    public private(set) var projectSettingsSnapshot: ToolrollClient.ProjectSettingsSnapshot? = nil
    public private(set) var directionScopes: [String] = []
    public private(set) var standingDirections: [ToolrollClient.StandingDirectionDTO] = []
    public var isSharedBrowserSheetOpen: Bool = false {
        didSet {
            sharedBrowserSender = isSharedBrowserSheetOpen ? sender : nil
            if isSharedBrowserSheetOpen { notifier.discardTap() }
        }
    }
    @ObservationIgnored private var sharedBrowserSender: Sender?
    public internal(set) var sharedBrowserState: ToolrollClient.SharedBrowserStateDTO? = nil
    public private(set) var sharedBrowserFrameData: Data? = nil
    public private(set) var sharedBrowserCredentials: ToolrollClient.SharedBrowserCredentialsDTO? = nil
    public private(set) var sharedBrowserBusy: Bool = false
    public private(set) var sharedBrowserStatus: String? = nil
    public private(set) var sharedBrowserError: String? = nil
    public var taskViewMode: TaskViewMode = .activity
    public var chatThreadViewMode: ChatThreadViewMode = .chat
    public var selectedTerminalId: String? {
        didSet {
            terminalDraftProject = nil
            if oldValue != selectedTerminalId {
                isTerminalSplitOpen = false
                terminalStore.splitTerminalId = nil
                secondaryTerminalFocused = false
            }
        }
    }
    private(set) var terminalDraftProject: String?
    var showingStandaloneTerminal: Bool { selectedTerminalId != nil || terminalDraftProject != nil }
    private enum TerminalOrigin {
        case chat(String), task(String), history(String), home(Bool), workspace(WorkspaceMode)
    }
    private var terminalOrigin: TerminalOrigin?
    var secondaryTerminalFocused = false
    var drawerFocused = false
    var drawerTerminalId: String?
    var drawerTaskId: String?
    var drawerProgram = "shell"
    var pendingEndTerminalId: String?
    var terminalDragScope = UUID()
    private var otherChatModes: [String: ChatThreadViewMode] = [:]
    private var reattaching = Set<String>()
    private(set) var isPreparingDrawerTerminal: Bool = false
    @ObservationIgnored private var suppressInspectorTerminalAutoEnsure = false
    var supportsProjectTerminals: Bool { activeProfile.isDemo || isLocalSession }
    var terminalProject: String? {
        selectedChatThread?.projectName ?? selectedRow?.project ?? activeProject ?? selectedProject
    }

    func isReattachingTerminal(_ id: String) -> Bool {
        reattaching.contains(id)
    }

    func isStartingTerminal(threadKey: String?, inSplitPane: Bool = false) -> Bool {
        let placement = threadKey ?? (inSplitPane ? "split" : "standalone")
        return terminalStartInFlight.contains(placement)
    }

    func terminalProjects(matching project: String?) -> [String] {
        if activeProfile.isDemo { return [project.flatMap { $0.isEmpty ? nil : $0 } ?? "toolroll"] }
        let projects = terminalsResponse?.projects ?? []
        guard let project, !project.isEmpty else { return projects.map(\.path) }
        if project.hasPrefix("/") { return projects.filter { $0.path == project }.map(\.path) }
        return projects.filter { $0.name == project }.map(\.path)
    }

    public var isTerminalSplitOpen: Bool = false
    public var terminalIsScratch: Bool = false
    private var terminalStartInFlight = Set<String>()
    private var lastKnownTaskStatuses: [String: TaskStatusTone] = [:]
    private var deletingChatThreadIds: Set<String> = []
    public var isComposingNewWork: Bool = false
    var expandAgentSetup = false
    func addProvider() {
        expandAgentSetup = true
        showSettings(.agents)
    }

    public var isSetupOpen: Bool = false {
        didSet { if oldValue != isSetupOpen { liveDiffVisibilityChanged() } }
    }
    public var isNeedsExpanded: Bool = ThreadBucket.needsYou.defaultExpanded
    public var isRunningExpanded: Bool = ThreadBucket.running.defaultExpanded
    public var isWaitingExpanded: Bool = ThreadBucket.waiting.defaultExpanded
    public var isSettledExpanded: Bool = ThreadBucket.settled.defaultExpanded

    public var defaultHostName: String {
        if activeProfile.isDemo { return "Local Mac" }
        let title = activeProfile.displayTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if !title.isEmpty { return title }
        return Host.current().localizedName ?? "Local Mac"
    }
    var forYouFolds = ForYouFolds()
    var isQueueOpen = false
    private(set) var openingTaskId: String?
    @ObservationIgnored private var rowsIdentity: WorkspaceIdentity?
    public private(set) var archivedRows: [WorkRow] = []
    public var isArchivedExpanded: Bool = false
    public var bulkSelection: Set<String> = []
    var bulkAnchorId: String?
    public var settledDisplayLimit: Int = 10
    public var isCliThreadsExpanded: Bool = false
    public var cliThreadsDisplayLimit: Int = 10
    public private(set) var discoveredGitRepos: [DiscoveredGitRepo] = []
    public internal(set) var projectsRead: ProjectsResponse?
    public private(set) var localCliThreads: [LocalCliThread] = []
    public var selectedCliThreadId: String? = nil
    public var pendingComposerDraft: String? = nil
    public var workDraft: ComposerDraft {
        get { chats.home }
        _modify { yield &chats.home }
    }
    public var workDraftText: String {
        get { workDraft.text }
        set { workDraft.text = newValue }
    }
    public var leadDraft: String {
        get { workDraftText }
        set { workDraftText = newValue }
    }
    public var workDraftPlanFirst: Bool = true
    public var workDraftAttachments: [ComposerAttachment] {
        get { workDraft.attachments }
        set { workDraft.attachments = newValue }
    }
    public var pendingDroppedFolderURL: URL? = nil
    public private(set) var isTakingBackLeadMessage: Bool = false
    public var liveLeadTurn: LiveLeadTurn? = nil {
        didSet { menuBarTranscript.updateLive(liveLeadTurn, messages: leadChat.messages) }
    }
    var menuBarTranscript: LeadMenuBarTranscript { chats.menuBarTranscript }
    public var leadTurnStartedAt: Date? = nil
    public var lastNotifiedTaskId: String? = nil
    private(set) var chats = AccountChats() {
        didSet { menuBarTranscript.updateLive(liveLeadTurn, messages: leadChat.messages) }
    }
    private var awaited: AccountChats?
    @ObservationIgnored private var neverClaimed = true
    var homeDraft: Binding<ComposerDraft> { draft(\.home) }
    var newWorkDraft: Binding<ComposerDraft> { draft(\.newWork) }
    var leadTabDraft: Binding<ComposerDraft> { draft(\.leadTab) }
    private func draft(_ box: ReferenceWritableKeyPath<AccountChats, ComposerDraft>) -> Binding<ComposerDraft> {
        let chats = chats
        return Binding(get: { chats[keyPath: box] }, set: { chats[keyPath: box] = $0 })
    }
    public var chatReplyDrafts: [String: ComposerDraft] {
        get { chats.drafts }
        _modify { yield &chats.drafts }
    }
    private var preZenSidebar: Bool = true
    private var preZenInspector: Bool = false

    public private(set) var canvasTarget: CanvasStaticCapture?
    private(set) var canvasServer: CanvasServerCapture?
    var canvasServerProgress: String?
    private(set) var canvasApprovalDigest: String?
    public private(set) var canvasArtboards: [CanvasArtboard] = []
    public private(set) var discoveredCanvasRoutes: [YouiScreenEntry] = []
    public private(set) var canvasSession = UUID()
    public private(set) var canvasPins: [CanvasPin] = []
    public private(set) var filingCanvasPins = false
    var canvasDraftProblem: String?
    private var interruptedCanvasDrafts: [CanvasProject: [CanvasPin]] = [:]
    public private(set) var canvasProjectName: String = ""
    public private(set) var canvasProjectRoot: String? = nil
    public private(set) var canvasStateKey: String = "latest"
    public private(set) var canvasBaselineKey: String = "baseline"
    public private(set) var canvasViewport: CanvasViewportPreset = .desktop
    public private(set) var hydratingBoardIds: Set<String> = []
    public internal(set) var canvasAppSections: [CanvasAppSection] = []
    public internal(set) var canvasAppArtboards: [CanvasArtboard] = []
    public internal(set) var canvasAppCaptureRuns: [String: AppCaptureRunState] = [:]
    public internal(set) var canvasHeadCommit: String = ""
    public internal(set) var canvasCaptureConfirmation: CanvasAppTarget? = nil
    public private(set) var activeAgentSetupTitle: String? = nil
    public private(set) var activeAgentSetupTerminalId: String? = nil
    public var pendingTerminalStart: PendingTerminalStart? = nil
    public var directChatSessionViews: [String: SessionView] = [:]
    public var waitingToOpenChatTerminal: [String: ChatThreadViewMode] = [:]
    public private(set) var missingRuntimeInstallCommand: String? = nil
    private var attemptedAutoBootstrap: Bool = false
    public private(set) var localSessionCookie: (name: String, value: String, origin: String)? = nil

    private var backStack: [String?] = []
    private var forwardStack: [String?] = []
    public var canGoBack: Bool { !backStack.isEmpty }
    public var canGoForward: Bool { !forwardStack.isEmpty }

    public internal(set) var workRowsResponse: WorkRowsResponse = WorkRowsResponse()
    public private(set) var presence: PresenceSnapshot = PresenceSnapshot()
    public private(set) var agentsRead: AgentsReadResponse = AgentsReadResponse()
    public private(set) var modelsRead: ModelsReadResponse = ModelsReadResponse()
    var leadRecord: TaskResultResponse?
    var taskChat = TaskChatSession()
    var selectedTaskRequest: String?
    public internal(set) var selectedTaskId: String? {
        didSet {
            if oldValue != selectedTaskId {
                taskChat = TaskChatSession()
                if let task = selectedTaskId, drawerTaskId != nil || drawerVisible {
                    if canUseTaskBuildTerminal(task) {
                        drawerTaskId = task
                        drawerTerminalId = reusableDrawerTaskTerminalId(for: task)
                    } else {
                        drawerTaskId = nil
                        drawerTerminalId = reusableDrawerProjectTerminalId(for: currentTerminalContextProjectPath)
                    }
                    if drawerVisible {
                        if drawerTerminalId == nil { isPreparingDrawerTerminal = canPrepareDrawerTerminal }
                        Task { await ensureDrawerTerminalForCurrentContext() }
                    }
                } else if selectedTaskId == nil, drawerTaskId != nil {
                    drawerTaskId = nil
                    if drawerVisible {
                        drawerTerminalId = reusableDrawerProjectTerminalId(for: currentTerminalContextProjectPath)
                        if drawerTerminalId == nil { isPreparingDrawerTerminal = canPrepareDrawerTerminal }
                        Task { await ensureDrawerTerminalForCurrentContext() }
                    } else {
                        drawerTerminalId = nil
                    }
                }
                chats.diffNote = DiffNoteDraft()
            }
            if selectedTaskId == nil {
                selectedTaskRequest = nil
                openingTaskId = nil
                leadRecord = nil
            }
        }
    }
    public internal(set) var stepCards: StepCardsResponse? {
        didSet {
            if oldValue?.review?.receipt != stepCards?.review?.receipt || oldValue?.liveRun != stepCards?.liveRun {
                chats.diffNote = DiffNoteDraft()
            }
        }
    }
    public private(set) var taskResult: TaskResultResponse? = nil
    private var detailRead: UUID?
    var loadingResult: Bool { detailRead != nil }
    private(set) var isApproving = false
    public var taskOverview: TaskOverviewResponse? = nil
    public var pendingSendBackPrefill: String? = nil
    public private(set) var taskEvidenceImages: [String: Data] = [:]
    private(set) var endedLiveRuns = Set<Int>()
    public internal(set) var selectedLiveRunId: Int? = nil
    public internal(set) var liveRunRecords: [LiveAgentRecord] = []
    public private(set) var liveRunRecordsById: [Int: [LiveAgentRecord]] = [:]
    public private(set) var liveRunSubRecords: [LiveAgentRecord] = []
    public private(set) var liveRunSubRecordsById: [Int: [LiveAgentRecord]] = [:]
    @ObservationIgnored private var runReads: [Int: LiveShelfFeed] = [:]
    private var liveRunMainCursorById: [Int: String] = [:]
    private var liveRunSubCursorById: [Int: String] = [:]
    let shelfFeed = LiveShelfFeed()
    private let directReads = LiveShelfFeed()
    private let pickerReads = LiveShelfFeed()
    @ObservationIgnored private var pickerReadProject: String?
    @ObservationIgnored private var chatReadOrder = 0
    @ObservationIgnored private var appliedChatRead: [String: Int] = [:]
    @ObservationIgnored private(set) var usageTiles: [LiveFleetTile] = []
    var mountedShelves = 0
    var demoShelfSeen = false
    #if DEBUG
    @ObservationIgnored var crewSample: String?
    @ObservationIgnored var demoChangedAnswer: String?
    #endif
    func makeShelfPane() -> MacShelfPane {
        MacShelfPane(preferences: preferences, demo: activeProfile.isDemo)
    }

    let primaryShelf: MacShelfPane
    var focusedShelf: MacShelfPane?
    public private(set) var liveFleetTiles: [LiveFleetTile] = []
    public private(set) var isLoadingLiveFleet: Bool = false
    public private(set) var liveFleetUnavailable = false
    public private(set) var liveRunDiff: ResultDiffResponse? = nil
    public private(set) var pausedRunIds: Set<Int> = []
    private var lastLiveDiffFetchAt: [Int: Date] = [:]
    @ObservationIgnored private var liveDiffRead: UUID?
    @ObservationIgnored private var liveDiffRevision: [String?] = []
    public private(set) var isLoadingLiveRun: Bool = false
    public private(set) var approvalCard: ApprovalCard?
    public var approvalSecuritySettings: ApprovalSecuritySettings = .default
    public var requireApprovalConfirmation: Bool { approvalSecuritySettings.requireConfirmation }
    public private(set) var passwordSet: Bool? = nil
    public var isSetPasswordOpen: Bool = false
    public private(set) var setPasswordBusy: Bool = false
    public var setPasswordProblem: String? = nil
    public internal(set) var localDatabasePath: String? = nil {
        didSet { if localDatabasePath != oldValue { resetSessionInfo() } }
    }
    public private(set) var pendingAgentRequests: [AgentRequest] = []
    public private(set) var resolvingAgentRequestId: String? = nil
    public private(set) var isTouchIDAvailable: Bool = false
    public private(set) var touchIDLabel: String = "your Mac password"
    public private(set) var touchIDSystemImage: String = "lock.shield"
    public private(set) var isTouchIDEnabled: Bool = false
    private(set) var usesSavedLogin = false
    private(set) var hasKeychainPassword: Bool?
    private var promptedAtLaunch = false
    struct ApprovalKeychain {
        var available: (() -> Bool)? = nil
        var contains = TouchIDVault.hasStoredPassword
        var save = TouchIDVault.savePassword
        var remove = TouchIDVault.deletePassword
    }
    @ObservationIgnored var approvalKeychain = ApprovalKeychain()
    private let savedLogin: SavedLogin
    private var loginTarget: LocalConsoleDescriptor? {
        guard isLocalSession, !activeProfile.isDemo, activeProfile.name == "local",
              activeProfile.token.isEmpty, let db = localDatabasePath else { return nil }
        return .init(origin: activeProfile.origin, databasePath: db, account: activeProfile.account)
    }

    var canPrompt: Bool {
        loginTarget != nil && NSApp?.isActive == true && Bundle.main.bundleURL.pathExtension == "app"
            && ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil
    }

    func promptForLocalSignIn() async {
        guard canPrompt, !promptedAtLaunch, !signInBusy, pendingLocalConsole != nil,
              usesSavedLogin, isTouchIDEnabled, !isSignInSheetOpen else { return }
        promptedAtLaunch = true
        _ = await signInWithTouchID()
    }
    public private(set) var backgroundServiceStatus: BackgroundServiceStatus? = nil
    public private(set) var isUpdatingBackgroundService: Bool = false
    public private(set) var geminiSubscription: GeminiSubscriptionStatus? = nil
    public private(set) var isRefreshingUsage: Bool = false
    public private(set) var lastUsageRefreshAt: Date? = nil
    private var didAutoRefreshUsage: Bool = false
    public internal(set) var chatThreads: [AgentChatThread] {
        get { chats.threads }
        _modify { yield &chats.threads }
    }
    public var selectedChatThreadId: String? {
        get { chats.selected }
        _modify { yield &chats.selected }
    }
    public private(set) var runningChatThreadIds: Set<String> {
        get { chats.running }
        _modify { yield &chats.running }
    }
    var turboSending: Set<String> = []
    var demoStepHistory: [String: [TurboStep]] = [:]
    @ObservationIgnored private var detailVersions: [String: Int] = [:]
    public private(set) var chatThreadDiffs: [String: AgentChatGitDiff] = [:]
    public private(set) var chatTurnDiffs: [String: AgentChatGitDiff] = [:]
    public var chatDiffScope: DiffScopeMode = .branch
    public private(set) var chatArtifactImages: [String: Data] = [:]
    public private(set) var chatGitBindingErrors: [String: String] = [:]
    public private(set) var directChatAvailable: Bool = true
    public private(set) var directChatProblem: String? = nil
    public private(set) var directChatBackgroundOn: Bool = false
    public var isChatDiffDrawerOpen: Bool = false
    public var isChatThreadsExpanded: Bool = true
    public var chatDeleteConfirmationThread: AgentChatThread? = nil
    public var isChatShipSheetOpen: Bool = false
    private(set) var chatShip: ChatShip?
    public var chatShipThreadId: String? { chatShip?.threadId }
    public private(set) var chatShipPreview: DirectChatShipPreview? = nil
    public private(set) var isLoadingChatShipPreview: Bool = false
    public private(set) var isExecutingChatShip: Bool = false
    public var chatShipError: String? = nil
    public var showBackgroundServiceBanner: Bool = false
    public var composerFocusTick: Int = 0
    public var preferredOrchestrationMode: String = "lead" {
        didSet { if !activeProfile.isDemo && !loadingChatPreferences { preferences.set(preferredOrchestrationMode, forKey: "toolroll.orchestrationMode") } }
    }
    public var defaultChatProvider: AgentChatProvider = .claude {
        didSet { if !activeProfile.isDemo && !loadingChatPreferences { preferences.set(defaultChatProvider.rawValue, forKey: "toolroll.chatProvider") } }
    }
    public var defaultChatModelId: String = AgentChatProvider.claude.defaultModelId {
        didSet { if !activeProfile.isDemo && !loadingChatPreferences { preferences.set(defaultChatModelId, forKey: "toolroll.chatModelId") } }
    }
    public var defaultChatEffort: String = "high" {
        didSet { if !activeProfile.isDemo && !loadingChatPreferences { preferences.set(defaultChatEffort, forKey: "toolroll.chatEffort") } }
    }
    public private(set) var directChatModels: [DirectChatModelOption] = AgentChatProvider.fallbackCatalogModels
    public var useLeadForNextChat: Bool = false
    private var managedLocalEngineProcess: Process? = nil
    private var localEngineStartTask: Task<Void, Never>? = nil
    private var localAutoStartFailures: Int = 0
    private var localAutoStartNextAllowedAt: Date? = nil
    private static let maxSilentAutoStartFailures = 5
    private var transientRefreshNotice: String? = nil
    private var directChatPollTask: Task<Void, Never>? = nil
    private var knownAgentRequestIds: Set<String> = []
    private var agentRequestPollTask: Task<Void, Never>?
    private static let passwordNudgeKey = "toolroll.passwordNudgeSnoozedUntil"
    private static let passwordNudgeSnooze: TimeInterval = 7 * 24 * 60 * 60
    public private(set) var passwordNudgeSnoozedUntil: Date? = UserDefaults.standard.object(forKey: WorkbenchStore.passwordNudgeKey) as? Date
    public var modelPasswordPrompt: String?
    public var modelChangeError: String?
    public var isCheckingModelCatalog: Bool = false
    var changingLead = false
    var sampleLeadEffort: String?
    let leadSettings = LeadSettingsCache<LeadSettings>()
    var leadSettingsRevision = 0 {
        didSet { leadSettings.clear() }
    }
    private(set) var crewRefresh = 0
    private var pendingModelFields: (id: UUID, fields: [String: String], digest: String?, pressed: Pressed)?
    public private(set) var candidatesResponse: CandidatesListResponse?
    public private(set) var diffResponse: ResultDiffResponse?
    public private(set) var selectedDiffPath: String?
    public private(set) var selectedDiffFile: ResultDiffFileResponse? {
        didSet { if oldValue != selectedDiffFile { chats.diffNote = DiffNoteDraft() } }
    }
    private(set) var diffFileFailed = false
    private var fileRead: UUID?
    private var runRead: UUID?
    public private(set) var selectedDiffRunId: Int? = nil {
        didSet { if oldValue != selectedDiffRunId { chats.diffNote = DiffNoteDraft() } }
    }
    public private(set) var terminalsResponse: TermStateResponse? {
        didSet {
            if let sessions = terminalsResponse?.sessions {
                terminalStore.syncSummaries(sessions)
            }
        }
    }
    public internal(set) var leadChat: LeadChatResponse {
        get { chats.leadChat }
        _modify { yield &chats.leadChat }
    }

    public private(set) var openArtifacts: [WorkbenchArtifact] = []
    public var activeArtifactId: String? = nil

    public let terminalStore = TerminalSessionStore(surfaceFactory: { WorkbenchSurfaces.make() })
    private(set) var terminalsAwaitingReconnect: Set<String> = []

    func terminalEngineChanged() {
        terminalsAwaitingReconnect = Set(terminalStore.sessions.keys.filter {
            $0 != activeAgentSetupTerminalId && terminalStore.session(for: $0)?.isExited != true
        })
    }

    func reconnectTerminals() async {
        let generation = terminalStore.sessionGeneration
        for id in terminalsAwaitingReconnect.intersection(visibleTerminalIds) {
            guard generation == terminalStore.sessionGeneration else { return }
            guard id != activeAgentSetupTerminalId, visibleTerminalIds.contains(id),
                  terminalStore.session(for: id)?.isExited != true else { continue }
            detachTerminal(id: id)
            await reattachTerminal(id: id, makeActive: terminalStore.activeTerminalId == id)
        }
    }

    let computerUse = ComputerUseSession()
    @ObservationIgnored private let viewPanel = ComputerUsePanel()
    @ObservationIgnored private var computerEvents = Set<AnyCancellable>()
    public let roadmapController: RoadmapController
    public let decideController = DecideDeckController()

    public var activeTerminalSession: LiveTerminalSession? {
        terminalStore.activeSession
    }

    public var activeAgentSetupSession: LiveTerminalSession? {
        activeAgentSetupTerminalId.flatMap { terminalStore.session(for: $0) }
    }

    var drawerVisible: Bool { (isBottomTerminalOpen || (isInspectorVisible && inspectorTab == .terminal)) && !isSetupOpen }
    var drawerSessionId: String? {
        guard let id = drawerTerminalId, id != activeAgentSetupTerminalId,
              !canvasTerminalIds.contains(id), !terminalStore.paneOwnedTerminalIds.contains(id),
              terminalStore.terminalState(forTerminalId: id) != nil else { return nil }
        return id
    }

    public var visibleTerminalIds: Set<String> {
        var ids = canvasTerminalIds
        if let id = activeAgentSetupTerminalId { ids.insert(id) }
        if drawerVisible, let id = drawerSessionId { ids.insert(id) }
        return ids
    }

    private var canvasTerminalIds: Set<String> {
        var ids = Set<String>()
        guard workspaceMode == .workbench, !isSetupOpen else { return ids }
        if paneWorkspace.zoomedPane == nil || paneWorkspace.zoomedPane?.content == .activeWork {
            if let selectedTerm = selectedTerminalId {
                ids.insert(selectedTerm)
                if isTerminalSplitOpen, let split = terminalStore.splitTerminalId, split != selectedTerm {
                    ids.insert(split)
                }
            } else if let chatId = selectedChatThreadId {
                if chatThreadViewMode != .chat, let bound = terminalStore.terminalId(forChatThreadId: chatId) {
                    ids.insert(bound)
                } else if let sv = sessionView(for: chatId), let openId = sv.activeTerminalId {
                    ids.insert(openId)
                }
            } else if selectedChatThreadId == nil, let taskId = selectedTaskId, taskViewMode != .activity {
                if let bound = taskTerminalId(taskId) {
                    ids.insert(bound)
                }
            }
        }
        for pane in paneWorkspace.allLeaves where paneWorkspace.zoomedPaneId == nil || paneWorkspace.zoomedPaneId == pane.id {
            if case .terminal = pane.content, let id = terminalStore.terminalId(forPane: pane.id, project: paneTerminalProject(pane)) {
                ids.insert(id)
            }
            if case .agentChat(let chat) = pane.content, chat != selectedChatThreadId,
               chatMode(for: chat) != .chat, let id = terminalStore.terminalId(forChatThreadId: chat) {
                ids.insert(id)
            }
        }
        return ids
    }

    public func detachHiddenTerminals() {
        if drawerVisible, let id = drawerTerminalId, canvasTerminalIds.contains(id) {
            isInspectorVisible = false
            return
        }
        terminalStore.detachAll(except: visibleTerminalIds)
    }

    var drawerCandidates: [TerminalSummary] {
        let excluded = canvasTerminalIds.union(terminalStore.paneOwnedTerminalIds)
        return terminalStore.summaries.filter { !excluded.contains($0.id) && $0.id != activeAgentSetupTerminalId }
    }

    public var standaloneTerminalRows: [TerminalSummary] {
        var items: [TerminalSummary] = []
        var seen = Set<String>()
        let activeTaskIds = Set(workRowsResponse.rows.compactMap { taskTerminalId($0.id) })
        let boundToChatIds = Set(chatThreads.compactMap { terminalStore.terminalId(forChatThreadId: $0.id) })
            .union(terminalStore.paneOwnedTerminalIds)

        for summary in terminalStore.summaries {
            if summary.threadId != nil {
                continue
            }
            if activeTaskIds.contains(summary.id) || summary.id == activeAgentSetupTerminalId {
                continue
            }
            if boundToChatIds.contains(summary.id) {
                continue
            }
            if matchesSidebarFilter(project: summary.project, queryTarget: "\(summary.program) \(summary.project) \(summary.branch)") {
                items.append(summary)
                seen.insert(summary.id)
            }
        }

        if activeProfile.isDemo {
            for (id, session) in terminalStore.sessions where !seen.contains(id) {
                if activeTaskIds.contains(id) { continue }
                if boundToChatIds.contains(id) { continue }
                let project = session.project.isEmpty ? "toolroll" : session.project
                if matchesSidebarFilter(project: project, queryTarget: "\(session.program) \(project) \(session.branch)") {
                    items.append(TerminalSummary(
                        id: id,
                        repo: "/demo/\(project)",
                        project: project,
                        program: session.program,
                        branch: session.branch.isEmpty ? "main" : session.branch,
                        startedAt: ISO8601DateFormatter().string(from: session.lastAttachedAt ?? Date()),
                        endedAt: session.isExited ? ISO8601DateFormatter().string(from: Date()) : nil,
                        exit: session.isExited ? TermExit(code: 0, signal: nil) : nil,
                        cleanup: nil,
                        task: session.taskId,
                        run: nil
                    ))
                }
            }
        }

        return items.sorted { lhs, rhs in
            let lLive = lhs.endedAt == nil
            let rLive = rhs.endedAt == nil
            if lLive != rLive { return lLive }
            return lhs.startedAt > rhs.startedAt
        }
    }

    private func matchesSidebarFilter(project: String, queryTarget: String) -> Bool {
        if let selected = selectedProject, !selected.isEmpty {
            guard project.caseInsensitiveCompare(selected) == .orderedSame else { return false }
        }
        let trimmed = sidebarSearch.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            return queryTarget.lowercased().contains(trimmed.lowercased())
        }
        return true
    }

    func taskBuildRun(_ taskId: String) -> Int? {
        guard let cards = stepCards, cards.task.id == taskId || cards.task.root == taskId else { return nil }
        let builds = cards.cards.filter { $0.label.localizedCaseInsensitiveContains("build") }.flatMap(\.runs)
        if let selectedLiveRunId, builds.contains(selectedLiveRunId) { return selectedLiveRunId }
        return cards.review?.run ?? builds.max()
    }

    func canUseTaskBuildTerminal(_ taskId: String) -> Bool {
        !isLocalSession || taskBuildRun(taskId) != nil
    }

    func taskTerminalId(_ taskId: String) -> String? {
        let run = taskBuildRun(taskId)
        let owned = terminalStore.paneOwnedTerminalIds
        let key = TerminalSessionStore.taskThreadKey(taskId)
        if let id = terminalStore.boundTerminalId(forThreadKey: key), !owned.contains(id) {
            guard let summary = terminalStore.summariesById[id] else { return id }
            if summary.run == run || run == nil || !isLocalSession { return id }
        }
        let matches = terminalStore.summaries.filter {
            $0.task == taskId && !owned.contains($0.id) && (run == nil || $0.run == run || !isLocalSession)
        }
        let live = matches.filter { $0.endedAt == nil }
        return live.count == 1 ? live.first?.id : (matches.count == 1 ? matches.first?.id : nil)
    }

    public func terminalSession(forTaskId taskId: String) -> LiveTerminalSession? {
        taskTerminalId(taskId).flatMap { terminalStore.session(for: $0) }
    }

    public var commandTerminalSession: LiveTerminalSession? {
        if drawerFocused && drawerVisible { return drawerSessionId.flatMap { terminalStore.session(for: $0) } }
        if let focused = paneWorkspace.focusedPane, case .agentChat(let id) = focused.content {
            return chatMode(for: id) == .chat ? nil : terminalSession(forChatThreadId: id)
        }
        if let focused = paneWorkspace.focusedPane, case .terminal = focused.content, paneWorkspace.isSplit {
            return paneTerminalSession(for: focused)
        }
        guard paneWorkspace.isPrimaryWorkFocused else { return nil }
        if secondaryTerminalFocused && isTerminalSplitOpen { return terminalStore.splitSession }
        if let terminalId = selectedTerminalId { return terminalStore.session(for: terminalId) }
        if let chatId = selectedChatThreadId, chatThreadViewMode != .chat { return terminalSession(forChatThreadId: chatId) }
        if let taskId = selectedTaskId, taskViewMode != .activity { return terminalSession(forTaskId: taskId) }
        return nil
    }

    public func terminalSession(forChatThreadId threadId: String) -> LiveTerminalSession? {
        if let id = terminalStore.terminalId(forChatThreadId: threadId) {
            return terminalStore.session(for: id)
        }
        return nil
    }

    public func terminalSummary(forChatThreadId threadId: String) -> TerminalSummary? {
        guard let id = terminalStore.terminalId(forChatThreadId: threadId) else { return nil }
        return terminalStore.summariesById[id]
    }

    public func terminalSummary(forId terminalId: String?) -> TerminalSummary? {
        guard let terminalId else { return nil }
        if let summary = terminalStore.summariesById[terminalId] {
            return summary
        }
        return standaloneTerminalRows.first(where: { $0.id == terminalId })
    }

    private let profileStore: ProfileStore
    private let preferences: UserDefaults
    private let pageDraftDirectory: URL
    private var pageDraftIdentity: WorkspaceIdentity?
    private(set) var pageDrafts: CanvasPageDraftStore?
    private(set) var pageSessionID = UUID()
    @ObservationIgnored var pageReturnPosition: (key: String, offset: CGFloat)?

    func resetPageDrafts(session: String? = nil) {
        pageSessionID = UUID()
        taskEvidenceImages.removeAll()
        chatArtifactImages.removeAll()
        pageReturnPosition = nil
        pageDraftIdentity = nil
        pageDrafts?.endSession()
        pageDrafts = session.flatMap { key in
            guard !key.isEmpty else { return nil }
            return CanvasPageDraftStore(directory: pageDraftDirectory, session: key)
        }
    }

    private(set) var accountMark = UUID()
    var client: ToolrollClient? {
        didSet {
            if oldValue !== client {
                pinnedLeads = []
                pendingAdviceCount = 0
                domainLead = nil
                domainDrafts = [:]
                isNewLeadSheetOpen = false
                runtimeInventory = []
                versionsUnavailable = false
                teamUnavailable = false
                pinsUnavailable = false
                teamLeads = TeamLeadsRead()
                taskChat = TaskChatSession()
                resetSessionInfo()
                notificationReady = false
                openedNotification = false
                if client != nil && !isLocalSession { isAutoConnectingLocal = false }
                sseTask?.cancel()
                sseTask = nil
                sseConnected = false
                directChatPollTask?.cancel()
                directChatPollTask = nil
                hasFullLocalSession = false
                if changingLead { cancelModelChange() }
                shelfFeed.reset()
                resetRunReads()
                directReads.reset()
                liveInvalidations.reset()
                disconnectReads.reset()
                pickerReads.reset()
                pickerReadProject = nil
                appliedChatRead.removeAll()
                chatThreadDiffs.removeAll()
                chatTurnDiffs.removeAll()
                directChatSessionViews.removeAll()
                projectSettingsSnapshot = nil
                directChatModels = AgentChatProvider.fallbackCatalogModels
                agentsRead = AgentsReadResponse()
                candidatesResponse = nil
                detailRead = nil
                usageTiles = []
                liveFleetTiles = []
                primaryShelf.selection = .init(expanded: primaryShelf.selection.expanded)
                focusedShelf = nil
                if oldValue != nil { savedLogin.clear() }
                pendingTerminalStart = nil
                turboSending.removeAll()
                detailVersions.removeAll()
                leadSettings.clear()
                resetPageDrafts(session: client == nil ? nil : activeProfile.token)
                forgetRowsOfAnotherWorkspace()
                computerUse.reset()
                cancelQueuedReplies()
                claimChats()
            }
        }
    }
    @ObservationIgnored private var sseTask: Task<Void, Never>?

    deinit { sseTask?.cancel() }
    private var sseRooms: [String] = []
    private let liveInvalidations = LiveInvalidations()
    private let disconnectReads = LiveShelfFeed()
    private let liveClock: @Sendable () -> Date
    private var demoApprovedTasks: Set<String> = []

    public init(profileStore: ProfileStore = ProfileStore(), demoMode: Bool = CommandLine.arguments.contains("--demo"),
                preferences: UserDefaults = .standard,
                liveClock: @escaping @Sendable () -> Date = Date.init,
                pageDraftDirectory: URL = URL.applicationSupportDirectory.appending(path: "Toolroll/CanvasPageDrafts")) {
        self.primaryShelf = MacShelfPane(preferences: preferences, demo: demoMode)
        self.liveClock = liveClock
        self.pageDraftDirectory = pageDraftDirectory
        self.savedLogin = SavedLogin(preferences: preferences)
        self.profileStore = profileStore
        self.preferences = preferences
        roadmapController = RoadmapController(defaults: preferences)
        self.onlyWhenNeeded = preferences.bool(forKey: "toolroll.onlyWhenNeeded")
        self.notificationPreferences = NotificationStatePreferences.load(from: preferences)
        self.isSetupOpen = !preferences.bool(forKey: "toolroll.setupCompletedV1")
        let loaded = demoMode ? nil : profileStore.load()
        if demoMode {
            let demo = ProfileStore.demoProfile()
            self.profiles = [demo]
            self.activeProfile = demo
            self.client = nil
        } else if let loaded, let active = loaded.active {
            self.profiles = loaded.profiles
            self.activeProfile = active
            self.client = ToolrollClient(profile: active)
        } else {
            let local = ProfileStore.disconnectedLocalProfile()
            self.profiles = [local]
            self.activeProfile = local
            self.client = nil
            self.isAutoConnectingLocal = true
        }
        if client != nil {
            rowsIdentity = workspaceIdentity
            resetPageDrafts(session: activeProfile.token)
            claimChats()
        }
        self.terminalStore.bindClient(self.client)
        let launch = ProfileStore.disconnectedLocalProfile()
        ComposerDraft.deleteOld(and: Self.draftHistoryStart(launch.origin, launch.account))
        NotificationCenter.default.publisher(for: ToolrollClient.adviceChanged)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] change in
                guard let self, let source = change.object as? ToolrollClient, self.client === source,
                      let count = change.userInfo?["count"] as? Int else { return }
                self.pendingAdviceCount = count
            }.store(in: &computerEvents)
        NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)
            .sink { _ in ComposerDraft.deleteOld() }.store(in: &computerEvents)
        computerUse.view.present = { [weak self] in
            guard let self else { return }
            viewPanel.update(self.computerUse.view, store: self)
        }
        let events = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willPowerOffNotification,
                     NSWorkspace.sessionDidBecomeActiveNotification, NSWorkspace.willSleepNotification,
                     NSWorkspace.screensDidSleepNotification] {
            events.publisher(for: name).receive(on: DispatchQueue.main).sink { [weak computerUse] _ in
                switch name {
                case NSWorkspace.sessionDidBecomeActiveNotification: computerUse?.becameActive()
                case NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification: computerUse?.view.sleep()
                default: computerUse?.resigned()
                }
            }.store(in: &computerEvents)
        }
        if demoMode {
            useSampleWorkspace()
            #if DEBUG
            _ = applyDemoScreen(CommandLine.arguments)
            #endif
        } else {
            if let saved = preferences.string(forKey: "toolroll.settingsPane"), let pane = SettingsPane(rawValue: saved) {
                settingsPane = pane
            }
            if preferences.object(forKey: "toolroll.sidebarVisible") != nil {
                self.isSidebarVisible = preferences.bool(forKey: "toolroll.sidebarVisible")
            }
            if preferences.object(forKey: "toolroll.inspectorVisible") != nil {
                self.isInspectorVisible = preferences.bool(forKey: "toolroll.inspectorVisible")
            }
            if let savedMode = preferences.string(forKey: "toolroll.workspaceMode"),
               let parsed = WorkspaceMode(rawValue: savedMode) {
                self.workspaceMode = parsed
            }
            approvalSecuritySettings = ApprovalSecuritySettingsStore.load()
            loadChatPreferences()
        }
        wireRoadmapAndDecideControllers()
    }

    private var loadingChatPreferences = false

    private func loadChatPreferences() {
        loadingChatPreferences = true
        defer { loadingChatPreferences = false }
        preferredOrchestrationMode = preferences.string(forKey: "toolroll.orchestrationMode") ?? "lead"
        defaultChatProvider = AgentChatProvider(rawValue: preferences.string(forKey: "toolroll.chatProvider") ?? "claude")
        defaultChatModelId = preferences.string(forKey: "toolroll.chatModelId") ?? defaultChatProvider.defaultModelId
        defaultChatEffort = preferences.string(forKey: "toolroll.chatEffort") ?? "high"
    }

    private func useSampleWorkspace() {
        notifier.discardTap()
        sampleLeadEffort = nil
        leadSettings.clear()
        preferredOrchestrationMode = "lead"
        cancelModelChange()
        localReconnectTask?.cancel()
        localReconnectTask = nil
        agentRequestPollTask?.cancel()
        directChatPollTask?.cancel()
        localSessionCookie = nil
        pendingDroppedFolderURL = nil
        localCliThreads = []
        selectedCliThreadId = nil
        selectedChatThreadId = nil
        chats.directChatAlerts = []
        openArtifacts = []
        activeArtifactId = nil
        directionScopes = []
        standingDirections = []
        defaultChatProvider = .claude
        defaultChatModelId = AgentChatProvider.claude.defaultModelId
        defaultChatEffort = "high"
        discoveredGitRepos = []
        projectsRead = nil
        selectedProject = nil
        activeProject = nil
        terminalsResponse = nil
        archivedRows = []
        automations = nil
        activeAgentSetupTitle = nil
        modelPickerSteps = nil
        modelPickerTaskId = nil
        pendingModelPick = nil
        demoStepHistory = [:]
        workRowsResponse = Self.demoHome
        agentsRead = DemoFixtures.agents
        modelsRead = DemoFixtures.models
        directChatModels = AgentChatProvider.fallbackCatalogModels
        chatThreads = DemoFixtures.directChatThreads + DemoFixtures.turboChats + DemoFixtures.shelfChats
        chatThreadDiffs = DemoFixtures.directChatDiffs
        leadChat = DemoFixtures.leadChat
        projectSettingsSnapshot = nil
        geminiSubscription = nil
        backgroundServiceStatus = nil
    }

    private func wireRoadmapAndDecideControllers() {
        roadmapController.copyHandler = { text in
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        }
        roadmapController.onPromotedTask = { [weak self] taskId in
            guard let self else { return }
            Task {
                self.workspaceMode = .workbench
                await self.refreshWorkList()
                await self.selectTask(taskId)
            }
        }
        decideController.requiresResultConfirmation = { [weak self] in self?.requireApprovalConfirmation ?? true }
        decideController.onOpenCard = { [weak self] card in
            guard let self else { return }
            if let itemId = card.roadmapItemId {
                self.openRoadmap(itemId: itemId)
            } else if flowCardRef(href: card.href) != nil {
                Task { await self.openFlowDecision(href: card.href) }
            } else if let taskId = card.taskId {
                self.workspaceMode = .workbench
                if card.mainChoice?.actKind == "approve-plan" || card.mainChoice?.actKind == "accept-result" {
                    let row = self.workRowsResponse.rows.first { card.id == "task:\($0.id)" }
                    Task { await self.reviewFromCard(row?.id ?? taskId) }
                } else {
                    Task { await self.selectTask(taskId) }
                }
            }
        }
        decideController.onMutated = { [weak self] in
            guard let self else { return }
            await self.refreshWorkList()
            await self.roadmapController.reloadBoard()
        }
        roadmapController.isInspectorVisible = isInspectorVisible
        syncRoadmapAndDecideClient()
    }

    public func syncRoadmapAndDecideClient() {
        let workspaceId = isLocalSession ? localDatabasePath : activeProfile.workspaceId
        roadmapController.configure(
            client: client,
            isDemo: activeProfile.isDemo,
            viewerName: activeProfile.account,
            originURL: activeProfile.origin,
            workspaceId: workspaceId
        )
        decideController.configure(
            client: client,
            isDemo: activeProfile.isDemo,
            viewerName: activeProfile.account,
            originURL: activeProfile.origin,
            workspaceId: workspaceId
        )
    }

    public func openRoadmap(itemId: String? = nil) {
        isComposingNewWork = false
        selectedCliThreadId = nil
        selectedChatThreadId = nil
        selectedTerminalId = nil
        workspaceMode = .roadmap
        syncRoadmapAndDecideClient()
        restartSSE()
        Task {
            await roadmapController.reloadBoard(alsoLoadViews: true)
            if let itemId {
                await roadmapController.openItem(itemId)
                isInspectorVisible = true
            }
        }
    }

    public func openDecideDeck() {
        isComposingNewWork = false
        selectedCliThreadId = nil
        selectedChatThreadId = nil
        selectedTerminalId = nil
        workspaceMode = .decide
        syncRoadmapAndDecideClient()
        restartSSE()
        Task { await decideController.reload() }
    }

    public func openArchive() {
        isComposingNewWork = false
        selectedCliThreadId = nil
        selectedChatThreadId = nil
        workspaceMode = .archive
        Task { await refreshAll() }
    }

    public func toggleZenFocus() {
        if isSidebarVisible || isInspectorVisible {
            preZenSidebar = isSidebarVisible
            preZenInspector = isInspectorVisible
            isSidebarVisible = false
            isInspectorVisible = false
        } else {
            isSidebarVisible = preZenSidebar
            isInspectorVisible = preZenInspector
        }
    }

    public func setLayoutPreset(sidebar: Bool, inspector: Bool) {
        isSidebarVisible = sidebar
        isInspectorVisible = inspector
    }

    func leavePreviewForLocalWorkspace() {
        guard activeProfile.isDemo else { return }
        activeProfile = ProfileStore.disconnectedLocalProfile()
        profiles = [activeProfile]
        selectedProject = nil
        activeProject = nil
        selectedTaskId = nil
        useChats(of: nil)
        neverClaimed = true
        workRowsResponse = WorkRowsResponse()
        leadChat = LeadChatResponse()
        agentsRead = AgentsReadResponse()
        modelsRead = ModelsReadResponse()
        chatThreadDiffs = [:]
        resetTerminalWorkspaceState(for: nil)
    }

    public func startLocalEngine(silent: Bool = false, allowNpxFallback: Bool = true) async {
        if silent && activeProfile.isDemo { return }
        if !silent {
            localAutoStartFailures = 0
            localAutoStartNextAllowedAt = nil
        }
        if let existing = localEngineStartTask {
            await existing.value
            return
        }
        let task = Task { @MainActor in
            leavePreviewForLocalWorkspace()
            busyLabel = silent ? "Connecting to Local Toolroll…" : "Starting Local Toolroll Engine…"
            defer { busyLabel = nil }

            let generation = terminalStore.sessionGeneration
            let result = await LocalDaemonBootstrapper.startAndConnect(
                allowNpxFallback: allowNpxFallback,
                timeoutSeconds: silent ? 8.0 : 12.0
            )
            guard !activeProfile.isDemo, generation == terminalStore.sessionGeneration, !Task.isCancelled else { return }
            if let proc = result.process {
                managedLocalEngineProcess = proc
            }
            missingRuntimeInstallCommand = result.installCommand

            if let creds = result.credentials {
                missingRuntimeInstallCommand = nil
                localAutoStartFailures = 0
                localAutoStartNextAllowedAt = nil
                await adoptConnectedLocalSession(creds, silent: silent)
                await refreshSetupState()
                return
            }
            if let descriptor = result.passwordProtected {
                missingRuntimeInstallCommand = nil
                localAutoStartFailures = 0
                localAutoStartNextAllowedAt = nil
                let capabilities = await TouchIDVault.readCapabilities()
                guard !activeProfile.isDemo, generation == terminalStore.sessionGeneration, !Task.isCancelled else { return }
                resetWorkspaceForPendingLocalSignIn(descriptor, capabilities: capabilities)
                await promptForLocalSignIn()
                return
            }
            if !silent {
                let kind: WorkbenchNotice.Kind = result.process != nil ? .info : .refusal
                notice = WorkbenchNotice(kind: kind, message: result.message)
            }
        }
        localEngineStartTask = task
        defer {
            if localEngineStartTask == task {
                localEngineStartTask = nil
            }
        }
        await task.value
    }

    public func runAgentSetup(kind: String, agent: AgentRow, password: String? = nil) async {
        guard let boundClient = client, isLocalSession else {
            let action = kind == "install" ? "install \(agent.name)" : "sign in to \(agent.name)"
            notice = WorkbenchNotice(kind: .refusal, message: "Connect to Toolroll on this Mac to \(action).")
            return
        }
        notice = nil
        let generation = terminalStore.sessionGeneration
        let bound = connectionBinding
        busyLabel = kind == "install" ? "Installing \(agent.name)…" : "Signing in to \(agent.name)…"
        defer { busyLabel = nil }

        let confirm = (kind == "install") ? agent.setup.install : nil
        do {
            let termId = try await boundClient.startAgentTerminal(
                kind: kind,
                agentId: agent.id,
                confirmCommand: confirm,
                password: password
            )
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            let session = try await terminalStore.attach(
                client: boundClient,
                terminalId: termId,
                taskId: nil,
                project: "",
                program: agent.id,
                branch: "setup",
                makeActive: false,
                expectedGeneration: generation
            )
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            activeAgentSetupTitle = "\(kind == "install" ? "Installing" : "Signing in to") \(agent.name)"
            activeAgentSetupTerminalId = termId
            _ = session.requestTakeControl()
        } catch TerminalSessionStoreError.staleSession {
            return
        } catch ToolrollClientError.passwordRequired(let msg) {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            pendingTerminalStart = PendingTerminalStart(
                pressed: Pressed(client: boundClient),
                taskId: nil,
                project: nil,
                runId: nil,
                program: agent.id,
                openDrawer: false,
                reuseExisting: false,
                threadKey: nil,
                inSplitPane: false,
                selectAsStandalone: false,
                message: msg,
                connectionGeneration: generation,
                origin: bound.origin,
                account: bound.account,
                agentSetupKind: kind,
                agentId: agent.id,
                agentName: agent.name,
                agentConfirmCommand: confirm
            )
        } catch ToolrollClientError.fullSignInNeeded {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            isSignInSheetOpen = true
        } catch ToolrollClientError.passwordNotSet {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            isSetPasswordOpen = true
        } catch {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func finishAgentSetupAndRecheck() async {
        let signedIntoGemini = activeAgentSetupSession?.program == "antigravity"
        activeAgentSetupTitle = nil
        if let setupId = activeAgentSetupTerminalId {
            terminalStore.remove(terminalId: setupId)
            activeAgentSetupTerminalId = nil
        }
        guard let client else { return }
        busyLabel = "Rechecking agents…"
        defer { busyLabel = nil }
        if signedIntoGemini { await refreshGeminiAccount() }
        guard self.client === client else { return }
        await refreshAgentChoices()
    }

    private func refreshAgentChoices() async {
        guard let client else { return }
        let project = pickerProject
        let updated = try? await client.checkAgents(project: project)
        guard self.client === client, pickerProject == project else { return }
        if let updated { agentsRead = updated }
        leadSettingsRevision += 1
        await refreshSetupState()
        if let project, self.client === client { try? await refreshDirectChatPicker(project: project) }
    }

    private var canvasTargetProject: String {
        selectedProject ?? activeProject ?? selectedRow?.project ?? allProjects.first ?? "toolroll"
    }

    private var canvasIsCurrent: Bool {
        canvasProjectName.isEmpty ? selectedProject == nil : canvasProjectName == canvasTargetProject
    }

    public var draftCanvasPins: [CanvasPin] {
        guard canvasIsCurrent else { return [] }
        return canvasPins.filter { $0.isDraft && !$0.awaitingOptions }
    }

    private func resetCanvasProject() {
        canvasSession = UUID()
        canvasPins = []
        canvasArtboards = []
        canvasAppArtboards = []
        canvasAppSections = []
        discoveredCanvasRoutes = []
        canvasProjectName = ""
        canvasProjectRoot = nil
        clearCanvasTarget()
        canvasApprovalDigest = nil
        canvasCaptureConfirmation = nil
    }

    private func bindPin(_ pin: CanvasPin) -> CanvasPin {
        var bound = pin
        bound.canvasSession = canvasSession
        bound.projectRoot = canvasProjectRoot
        return bound
    }

    public var remainingDiscoveredRoutes: [YouiScreenEntry] {
        let activePaths = Set(canvasArtboards.map(\.path))
        return discoveredCanvasRoutes.filter { !activePaths.contains($0.path) }
    }

    public func loadCanvasForCurrentProject(captureDigest: String? = nil, reloadTiles: Bool = false) async {
        let targetProject = canvasTargetProject
        let root = resolveLocalProjectRoot(for: targetProject)

        let projectChanged = (canvasProjectRoot != root) || (canvasProjectName != targetProject)
        if projectChanged { resetCanvasProject() }
        canvasProjectName = targetProject
        canvasProjectRoot = root
        let session = canvasSession

        let facts = await Task.detached(priority: .userInitiated) { () -> (git: String, baseline: String, routes: [YouiScreenEntry]?, pins: [CanvasPin], app: [CanvasAppSection], head: String) in
            guard let root else { return ("latest", "baseline", nil, [], [], "") }
            let app = Self.readAppSections(projectRoot: root)
            let appPaths = app.flatMap(\.surface.paths)
            return (YouiCanvasStorage.gitStateKey(projectRoot: root, excluding: appPaths), YouiCanvasStorage.mainBranchKey(projectRoot: root),
                    YouiCanvasStorage.discoverRoutes(projectRoot: root), YouiCanvasStorage.loadPins(projectRoot: root), app,
                    HardenedGit.refusal(in: root) == nil ? (HardenedGit.text(["rev-parse", "--short=10", "HEAD"], in: root) ?? "") : "")
        }.value
        guard session == canvasSession, canvasProjectRoot == root, canvasIsCurrent, !Task.isCancelled else { return }
        let oldDigest = canvasServer?.digest ?? canvasTarget?.digest
        canvasApprovalDigest = captureRoot.flatMap { CanvasStaticCapture.savedDigest(project: $0) }
        canvasTarget = captureRoot.flatMap { CanvasStaticCapture.load(project: $0, matching: captureDigest) }
        canvasServer = captureRoot.flatMap { CanvasServerCapture.load(project: $0, consolePort: canvasConsolePort ?? 0) }
        let activeDigest = canvasServer?.digest ?? canvasTarget?.digest
        if let captureDigest, activeDigest != captureDigest {
            clearCanvasTarget()
            notice = WorkbenchNotice(kind: .refusal, message: "Capture settings or files changed. Set up capture again.")
            return
        }
        if let activeDigest, let root {
            UserDefaults.standard.set(canvasServer?.routes ?? canvasTarget?.pages.map(\.path), forKey: "toolroll.canvasSavedPaths|" + root)
            UserDefaults.standard.set(String(activeDigest.prefix(12)), forKey: "toolroll.canvasSavedTag|" + root)
        }
        canvasHeadCommit = facts.head
        canvasAppSections = facts.app
        let stateKey = facts.git + canvasOriginTag(for: root)
        let baselineKey = facts.baseline
        canvasStateKey = stateKey
        canvasBaselineKey = baselineKey

        if projectChanged || canvasArtboards.isEmpty || captureDigest != nil || reloadTiles || oldDigest != activeDigest {
            hydratingBoardIds.removeAll()
            let rawDiscovered = facts.routes ?? [YouiScreenEntry(route: "/", path: "/")]
            let saved = root.flatMap { UserDefaults.standard.stringArray(forKey: "toolroll.canvasSavedPaths|" + $0) } ?? []
            let routes = resolveDynamicTaskRoutes(rawDiscovered)
            let selected = saved.map { path in
                YouiScreenEntry(route: path, path: path, sourceFile: routes.first { $0.path == path }?.sourceFile)
            }
            let discovered = selected + routes.filter { !saved.contains($0.path) }
            discoveredCanvasRoutes = discovered
            let initial = Array(discovered.prefix(max(8, saved.count)))
            canvasArtboards = YouiCanvasStorage.layoutArtboards(
                from: initial,
                projectRoot: root,
                stateKey: stateKey,
                baselineKey: baselineKey,
                columns: initial.count <= 2 ? max(1, initial.count) : 3,
                viewport: canvasViewport,
                originY: webOriginY
            )
            canvasPins = facts.pins.map(bindPin)
            for draft in interruptedCanvasDrafts[canvasProject] ?? [] where !canvasPins.contains(where: { $0.id == draft.id }) {
                canvasPins.append(bindPin(draft))
            }
        } else {
            updateOptionsReceipts(facts.pins)
        }
        layoutCanvasAppArtboards()

        if captureDigest != nil {
            if let canvasServer { await captureRunningApp(canvasServer) }
            else { captureApprovedPages() }
        }
    }

    private func updateOptionsReceipts(_ saved: [CanvasPin]) {
        for index in canvasPins.indices where canvasPins[index].awaitingOptions {
            if let accepted = saved.first(where: { $0.id == canvasPins[index].id && $0.kind == .options && !$0.isDraft && $0.linkedTaskId != nil }) {
                canvasPins[index] = bindPin(accepted)
            }
        }
    }

    private func loadOptionsReceipts() async {
        guard canvasPins.contains(where: \.awaitingOptions), let root = canvasProjectRoot else { return }
        let session = canvasSession
        let saved = await Task.detached { YouiCanvasStorage.loadPins(projectRoot: root) }.value
        guard session == canvasSession else { return }
        updateOptionsReceipts(saved)
    }

    private static let canvasOriginKeyPrefix = "toolroll.canvasOrigin|"

    func canvasOriginTag(for root: String?) -> String {
        if let root, let tag = UserDefaults.standard.string(forKey: "toolroll.canvasSavedTag|" + root),
           tag.range(of: #"^[0-9a-f]{12}\z"#, options: .regularExpression) != nil { return "-o" + tag }
        guard let root, let origin = UserDefaults.standard.string(forKey: Self.canvasOriginKeyPrefix + root) else { return "-o0" }
        var hash: UInt32 = 2_166_136_261
        for byte in origin.utf8 { hash = (hash ^ UInt32(byte)) &* 16_777_619 }
        return "-o" + String(hash, radix: 16)
    }

    var captureRoot: String? {
        guard isLocalSession, let root = canvasProjectRoot,
              projectsRead?.projects.contains(where: { $0.path == root }) == true else { return nil }
        return root
    }

    func chooseCanvasFiles() {
        guard let root = captureRoot else {
            notice = WorkbenchNotice(kind: .refusal, message: "Open a local project to choose HTML files.")
            return
        }
        let panel = NSOpenPanel()
        panel.directoryURL = URL(fileURLWithPath: root)
        panel.allowedContentTypes = [.html]
        panel.allowsMultipleSelection = true
        panel.resolvesAliases = false
        panel.message = "Choose up to 10 self-contained HTML files in this project."
        guard panel.runModal() == .OK, captureRoot == root else { return }
        do {
            let target = try CanvasStaticCapture(project: root, files: panel.urls)
            let alert = NSAlert()
            alert.messageText = "Allow static captures?"
            let paths = target.pages.map { "\($0.path)  →  \($0.file)" }.joined(separator: "\n")
            alert.accessoryView = Self.captureDetails(root + "\n" + paths)
            alert.informativeText = """
            Canvas renders these files offline. Project approvers on web and iPhone can capture both sizes (1440 × 900 and 390 × 844) in Chrome on this Mac. Changed files need approval again.

            This replaces any previous capture target.
            """
            alert.addButton(withTitle: "Allow and capture")
            alert.addButton(withTitle: "Cancel")
            guard alert.runModal() == .alertFirstButtonReturn, captureRoot == root else { return }
            try target.approve()
            Task { await loadCanvasForCurrentProject(captureDigest: target.digest) }
        } catch {
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func revokeCanvasFiles() {
        guard let root = captureRoot, let digest = canvasApprovalDigest else { return }
        do {
            try CanvasStaticCapture.revoke(project: root, digest: digest)
            canvasApprovalDigest = nil
        } catch {
            notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t remove access. Reopen Canvas and try again.")
        }
        clearCanvasTarget()
    }

    private func clearCanvasTarget() {
        canvasTarget = nil
        canvasServer = nil
        hydratingBoardIds.removeAll()
        for idx in canvasArtboards.indices {
            canvasArtboards[idx].isHydrating = false
            canvasArtboards[idx].isLiveInteractive = false
        }
    }

    func captureApprovedPages() {
        guard let target = canvasTarget, captureRoot == target.project,
              CanvasStaticCapture.load(project: target.project)?.digest == target.digest else {
            clearCanvasTarget()
            notice = WorkbenchNotice(kind: .refusal, message: "Choose static HTML files to capture.")
            return
        }
        for idx in canvasArtboards.indices where canvasPage(canvasArtboards[idx]) != nil {
            canvasArtboards[idx].cachedStateKey = nil
        }
        pumpHydrationPool()
    }

    func canvasPage(_ board: CanvasArtboard) -> CanvasStaticCapture.Page? {
        guard !board.isAppScreen, let target = canvasTarget, target.project == captureRoot else { return nil }
        return target.pages.first { $0.path == board.path && $0.path == board.route }
    }

    public func pumpHydrationPool() {
        guard canvasTarget != nil else { return }
        let maxPool = 2
        while hydratingBoardIds.count < maxPool {
            guard let nextIdx = canvasArtboards.firstIndex(where: {
                canvasPage($0) != nil && !hydratingBoardIds.contains($0.id)
                    && ($0.latestImagePath == nil || $0.cachedStateKey != canvasStateKey)
            }) else { break }
            let id = canvasArtboards[nextIdx].id
            hydratingBoardIds.insert(id)
            canvasArtboards[nextIdx].isHydrating = true
        }
    }

    public func arrangeCanvasArtboards(viewport: CanvasViewportPreset) {
        let viewportChanged = canvasViewport != viewport
        canvasViewport = viewport
        let screens = canvasArtboards.map { YouiScreenEntry(route: $0.route, path: $0.path, sourceFile: $0.sourceFile) }
        let updated = YouiCanvasStorage.layoutArtboards(
            from: screens,
            projectRoot: canvasProjectRoot,
            stateKey: canvasStateKey,
            baselineKey: canvasBaselineKey,
            columns: screens.count <= 2 ? max(1, screens.count) : 3,
            viewport: viewport,
            originY: webOriginY
        )
        canvasArtboards = zip(canvasArtboards, updated).map { old, next in
            var merged = next
            if !viewportChanged {
                merged.baselineImagePath = old.baselineImagePath ?? next.baselineImagePath
                merged.latestImagePath = old.latestImagePath ?? next.latestImagePath
                merged.cachedStateKey = old.cachedStateKey ?? next.cachedStateKey
            }
            merged.isLiveInteractive = old.isLiveInteractive
            merged.compareSplit = old.compareSplit
            return merged
        }
        layoutCanvasAppArtboards()
        if viewportChanged {
            hydratingBoardIds.removeAll()
            pumpHydrationPool()
        }
    }

    public func addCanvasArtboard(route: String, path: String, sourceFile: String? = nil, viewport: CanvasViewportPreset) {
        let count = canvasArtboards.count
        let col = count % 3
        let row = count / 3
        var board = CanvasArtboard(
            route: route,
            path: path,
            sourceFile: sourceFile,
            x: 60 + Double(col) * (viewport.width + 44),
            y: webOriginY + Double(row) * (viewport.height + 60),
            width: viewport.width,
            height: viewport.height
        )
        if let root = canvasProjectRoot {
            let cached = YouiCanvasStorage.cachedTilePath(projectRoot: root, stateKey: canvasStateKey, slug: board.slug, viewport: viewport).path
            if FileManager.default.fileExists(atPath: cached) {
                board.latestImagePath = cached
                board.baselineImagePath = cached
                board.cachedStateKey = canvasStateKey
            }
        }
        canvasArtboards.append(board)
        layoutCanvasAppArtboards()
        if board.latestImagePath == nil {
            pumpHydrationPool()
        }
    }

    public func moveCanvasArtboard(id: String, dx: Double, dy: Double) {
        guard let idx = canvasArtboards.firstIndex(where: { $0.id == id }) else { return }
        canvasArtboards[idx].x += dx
        canvasArtboards[idx].y += dy
    }

    public func removeCanvasArtboard(id: String) {
        hydratingBoardIds.remove(id)
        canvasArtboards.removeAll { $0.id == id }
    }

    public func updateCanvasArtboardPath(id: String, newPath: String) {
        guard let idx = canvasArtboards.firstIndex(where: { $0.id == id }) else { return }
        let clean = newPath.hasPrefix("/") ? newPath : "/\(newPath)"
        canvasArtboards[idx].path = clean
        canvasArtboards[idx].route = clean
        canvasArtboards[idx].cachedStateKey = nil
        canvasArtboards[idx].latestImagePath = nil
        pumpHydrationPool()
    }

    public func toggleArtboardLive(id: String) {
        guard let idx = canvasArtboards.firstIndex(where: { $0.id == id }) else { return }
        guard canvasPage(canvasArtboards[idx]) != nil else { return }
        let turningOn = !canvasArtboards[idx].isLiveInteractive
        for i in canvasArtboards.indices {
            canvasArtboards[i].isLiveInteractive = false
        }
        canvasArtboards[idx].isLiveInteractive = turningOn
    }

    public func setArtboardCompareSplit(id: String, split: Double) {
        guard let idx = canvasArtboards.firstIndex(where: { $0.id == id }) else { return }
        canvasArtboards[idx].compareSplit = split
    }

    func saveArtboardSnapshot(boardId: String, digest: String, state: String, viewport: CanvasViewportPreset, pngData: Data?) {
        guard let root = captureRoot, let idx = canvasArtboards.firstIndex(where: { $0.id == boardId }),
              canvasPage(canvasArtboards[idx]) != nil, canvasTarget?.digest == digest,
              state == canvasStateKey, viewport == canvasViewport else { return }
        guard let pngData, CanvasStaticCapture.load(project: root)?.digest == digest else {
            clearCanvasTarget()
            notice = WorkbenchNotice(kind: .refusal, message: "Capture stopped. Check the selected HTML files.")
            return
        }
        let slug = canvasArtboards[idx].slug
        guard let saved = YouiCanvasStorage.saveTilePNG(
            pngData,
            projectRoot: root,
            stateKey: canvasStateKey,
            baselineKey: canvasBaselineKey,
            slug: slug,
            viewport: canvasViewport
        ) else {
            clearCanvasTarget()
            notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t save this screen. Check available disk space and try again.")
            return
        }
        canvasArtboards[idx].baselineImagePath = saved.baseline
        canvasArtboards[idx].latestImagePath = saved.latest
        canvasArtboards[idx].cachedStateKey = canvasStateKey
        canvasArtboards[idx].isHydrating = false
        hydratingBoardIds.remove(boardId)
        pumpHydrationPool()
    }

    @discardableResult
    public func setArtboardBaselineCheckpoint(boardId: String) -> Bool {
        guard let root = canvasProjectRoot else { return false }
        if let idx = canvasArtboards.firstIndex(where: { $0.id == boardId }),
           let latest = canvasArtboards[idx].latestImagePath {
            if let savedPath = YouiCanvasStorage.saveBaselineCheckpoint(
                fromImagePath: latest,
                projectRoot: root,
                slug: canvasArtboards[idx].slug,
                viewport: canvasViewport
            ) {
                canvasArtboards[idx].baselineImagePath = savedPath
                return true
            }
            return false
        }
        if let idx = canvasAppArtboards.firstIndex(where: { $0.id == boardId }),
           let latest = canvasAppArtboards[idx].latestImagePath,
           let appearance = canvasAppArtboards[idx].appearance {
            let screen = canvasAppArtboards[idx].route.split(separator: "/").last.map(String.init) ?? canvasAppArtboards[idx].slug
            if let savedPath = AppSurfaceStorage.saveBaselineCheckpoint(
                fromImagePath: latest,
                projectRoot: root,
                surface: canvasAppArtboards[idx].surface,
                screen: screen,
                appearance: appearance
            ) {
                canvasAppArtboards[idx].baselineImagePath = savedPath
                return true
            }
        }
        return false
    }

    public func setRequireApprovalConfirmation(_ enabled: Bool) {
        let next = ApprovalSecuritySettings(requireConfirmation: enabled)
        approvalSecuritySettings = next
        if !activeProfile.isDemo { ApprovalSecuritySettingsStore.save(next) }
    }

    public func openCanvas(for project: String?) {
        if let project, !project.isEmpty {
            selectedProject = project
        }
        workspaceMode = .canvas
    }

    public func linkedCanvasPins(forTaskId taskId: String, projectName: String?) -> [CanvasPin] {
        guard let projectName, !projectName.isEmpty else { return [] }
        if let row = taskRowForCanvas(taskId), row.project != projectName { return [] }
        let root = localFolderPath(for: projectName)
        if canvasProjectName == projectName && canvasProjectRoot == root {
            let cached = canvasPins.filter { !$0.isDraft && $0.linkedTaskId == taskId }
            if !cached.isEmpty { return cached }
        }
        guard let root else { return [] }
        return YouiCanvasStorage.loadPins(projectRoot: root).filter { !$0.isDraft && $0.linkedTaskId == taskId }
    }

    public func linkedCanvasArtboard(for pin: CanvasPin, projectName: String?) -> CanvasArtboard? {
        guard let projectName, let root = localFolderPath(for: projectName), pin.projectRoot == root else { return nil }
        if canvasProjectName == projectName && canvasProjectRoot == root {
            let boards = pin.isAppPin ? canvasAppArtboards : canvasArtboards
            if let board = boards.first(where: { pin.shows(on: $0, viewport: canvasViewport) }) { return board }
        }
        if pin.isAppPin, let surfaceId = pin.surface, let appearance = pin.appearance {
            let screen = pin.artboardPath.split(separator: "/").last.map(String.init) ?? pin.artboardRoute
            let baseline = AppSurfaceStorage.baselineCheckpointPath(projectRoot: root, surface: surfaceId, screen: screen, appearance: appearance).path
            if let manifest = AppSurfaceStorage.loadManifest(projectRoot: root),
               let surface = manifest.surfaces.first(where: { $0.id == surfaceId }) {
                let key = AppSurfaceStorage.surfaceStateKey(projectRoot: root, pathspecs: AppSurfaceStorage.pathspecs(including: surface.paths))
                let captures = AppSurfaceStorage.latestCaptures(projectRoot: root, surface: surfaceId, stateKey: key)
                let latest = captures?.imagePath(screen: screen, appearance: appearance)
                let resolvedBase = FileManager.default.fileExists(atPath: baseline) ? baseline : latest
                if latest != nil || resolvedBase != nil {
                    var board = CanvasArtboard(
                        id: "\(pin.artboardPath)#\(appearance)",
                        route: pin.artboardRoute,
                        path: pin.artboardPath,
                        x: 0,
                        y: 0,
                        baselineImagePath: resolvedBase,
                        latestImagePath: latest
                    )
                    board.surface = surfaceId
                    board.appearance = appearance
                    return pin.shows(on: board, viewport: canvasViewport) ? board : nil
                }
            }
        } else if !pin.isAppPin, let viewport = CanvasViewportPreset.allCases.first(where: { $0.rawValue.lowercased() == pin.viewport }) {
            var stub = CanvasArtboard(route: pin.artboardRoute, path: pin.artboardPath, x: 0, y: 0)
            let stateKey = YouiCanvasStorage.gitStateKey(projectRoot: root) + canvasOriginTag(for: root)
            let baselineKey = YouiCanvasStorage.mainBranchKey(projectRoot: root)
            let latest = YouiCanvasStorage.cachedTilePath(projectRoot: root, stateKey: stateKey, slug: stub.slug, viewport: viewport).path
            let checkpoint = YouiCanvasStorage.baselineCheckpointPath(projectRoot: root, slug: stub.slug, viewport: viewport).path
            let base = YouiCanvasStorage.cachedTilePath(projectRoot: root, stateKey: baselineKey, slug: stub.slug, viewport: viewport).path
            if FileManager.default.fileExists(atPath: latest) {
                stub.latestImagePath = latest
            }
            if FileManager.default.fileExists(atPath: checkpoint) {
                stub.baselineImagePath = checkpoint
            } else if FileManager.default.fileExists(atPath: base) {
                stub.baselineImagePath = base
            } else {
                stub.baselineImagePath = stub.latestImagePath
            }
            if stub.latestImagePath != nil || stub.baselineImagePath != nil {
                return pin.shows(on: stub, viewport: viewport) ? stub : nil
            }
        }
        return nil
    }

    public func resolvedPinScreenshotPath(_ pin: CanvasPin, projectName: String?) -> String? {
        guard let rel = pin.screenshotPath, !rel.isEmpty, let projectName,
              let root = localFolderPath(for: projectName), pin.projectRoot == root else { return nil }
        let folder = URL(fileURLWithPath: root).resolvingSymlinksInPath()
        let full = URL(fileURLWithPath: rel, relativeTo: folder).resolvingSymlinksInPath().path
        guard full.hasPrefix(folder.path + "/") else { return nil }
        return FileManager.default.fileExists(atPath: full) ? full : nil
    }

    private func resolveDynamicTaskRoutes(_ entries: [YouiScreenEntry]) -> [YouiScreenEntry] {
        let rows = workRowsResponse.rows
        guard !rows.isEmpty else { return entries }
        let knownIds = Set(rows.map(\.id))
        return entries.map { entry in
            guard entry.path.hasPrefix("/t/") else { return entry }
            let slugPart = String(entry.path.dropFirst(3)).split(separator: "/").first.map(String.init) ?? ""
            if knownIds.contains(slugPart) { return entry }
            let lower = entry.route.lowercased()
            let matched: WorkRow?
            if lower.contains("decision") || lower.contains("needs") {
                matched = rows.first(where: { $0.status == .needs }) ?? rows.first
            } else if lower.contains("running") {
                matched = rows.first(where: { $0.status == .running }) ?? rows.first
            } else if lower.contains("done") || lower.contains("finished") {
                matched = rows.first(where: { $0.status == .finished }) ?? rows.first
            } else if lower.contains("failed") {
                matched = rows.first(where: { $0.status == .failed }) ?? rows.first
            } else {
                matched = rows.first
            }
            guard let task = matched else { return entry }
            return YouiScreenEntry(route: entry.route, path: "/t/\(task.id)", sourceFile: entry.sourceFile)
        }
    }

    fileprivate struct CanvasProject: Hashable {
        let workspace: String
        let account: String
        let name: String
        let root: String?
    }

    private var canvasProject: CanvasProject {
        CanvasProject(workspace: localDatabasePath ?? activeProfile.workspaceId ?? activeProfile.origin,
                      account: activeProfile.account, name: canvasProjectName, root: canvasProjectRoot)
    }

    struct CanvasDraft {
        fileprivate let project: CanvasProject
        fileprivate let pin: CanvasPin
        fileprivate let screenshot: Data?
    }

    public func createCanvasPin(
        session: UUID,
        route: String,
        path: String,
        xFrac: Double,
        yFrac: Double,
        kind: CanvasPinKind,
        body: String,
        elementName: String? = nil,
        elementSelector: String? = nil,
        elementFile: String? = nil,
        elementLine: Int? = nil,
        screenshotPNG: Data? = nil,
        appBoardId: String? = nil,
        fileImmediately: Bool,
        planFirst: Bool = true
    ) async {
        guard let draft = prepareCanvasPin(session: session, route: route, path: path, xFrac: xFrac, yFrac: yFrac,
                                           kind: kind, body: body, elementName: elementName, elementSelector: elementSelector,
                                           elementFile: elementFile, elementLine: elementLine, appBoardId: appBoardId) else { return }
        await saveCanvasPin(draft, screenshotPNG: screenshotPNG, fileImmediately: fileImmediately, planFirst: planFirst)
    }

    func prepareCanvasPin(
        session: UUID, route: String, path: String, xFrac: Double, yFrac: Double, kind: CanvasPinKind, body: String,
        elementName: String? = nil, elementSelector: String? = nil, elementFile: String? = nil,
        elementLine: Int? = nil, appBoardId: String? = nil
    ) -> CanvasDraft? {
        guard session == canvasSession, canvasIsCurrent else {
            notice = WorkbenchNotice(kind: .refusal, message: "The project changed. Reopen the original screen to add this pin.")
            return nil
        }
        if CanvasNote.tooLong(body) {
            notice = WorkbenchNotice(kind: .refusal, message: CanvasNote.overLimit)
            return nil
        }
        let appBoard = appBoardId.flatMap { id in canvasAppArtboards.first(where: { $0.id == id }) }
        let appSection = appBoard.flatMap { board in canvasAppSections.first(where: { $0.id == board.surface }) }
        let fallbackFile = elementFile ?? canvasArtboards.first(where: { $0.path == path })?.sourceFile ?? appBoard?.sourceFile
        let pin = bindPin(CanvasPin(
            artboardRoute: route,
            artboardPath: path,
            xFrac: xFrac,
            yFrac: yFrac,
            kind: kind,
            body: body,
            author: CanvasPin.authorName(account: activeProfile.account.isEmpty ? presence.me : activeProfile.account),
            authorKind: "person",
            elementName: elementName,
            elementSelector: elementSelector,
            elementFile: fallbackFile,
            elementLine: elementLine,
            isDraft: true,
            surface: appBoard?.surface,
            appearance: appBoard?.appearance,
            device: appSection?.surface.device,
            captureStateKey: appBoard?.cachedStateKey,
            viewport: appBoard == nil ? canvasViewport.rawValue.lowercased() : nil,
            captureKey: appBoard?.captureKey
        ))
        return CanvasDraft(project: canvasProject, pin: pin, screenshot: appBoard.flatMap { appCaptureImage($0) })
    }

    func saveCanvasPin(_ draft: CanvasDraft, screenshotPNG: Data? = nil, requiresScreenshot: Bool = false,
                       fileImmediately: Bool, planFirst: Bool = true, onSaved: () -> Void = {}) async {
        var pin = draft.pin
        let project = draft.project
        guard pin.canvasSession == canvasSession, canvasIsCurrent, project == canvasProject else {
            let sameAccount = project.workspace == canvasProject.workspace && project.account == canvasProject.account
            let saved = project.root.map { root in
                sameAccount && resolveLocalProjectRoot(for: project.name) == root
                    && YouiCanvasStorage.writeYouiRequest(projectRoot: root, projectName: project.name, pin: pin) != nil
            } ?? false
            if !saved { interruptedCanvasDrafts[project, default: []].append(pin) }
            if project == canvasProject && canvasIsCurrent { canvasPins.append(bindPin(pin)) }
            let original = sameAccount ? project.name : "the original workspace"
            let message = saved
                ? "Project changed. Your feedback is an unsent draft in \(original)."
                : "Feedback wasn’t sent. Return to \(original) before quitting to recover your draft."
            canvasDraftProblem = message
            notice = WorkbenchNotice(kind: .refusal, message: message)
            return
        }
        let png = screenshotPNG ?? draft.screenshot
        if requiresScreenshot || png != nil {
            guard let png, let root = project.root,
                  let path = YouiCanvasStorage.savePinScreenshot(png, projectRoot: root, pinId: pin.id) else {
                notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t save the screenshot. Try again.")
                return
            }
            pin.screenshotPath = path
        }
        if let root = project.root,
           YouiCanvasStorage.writeYouiRequest(projectRoot: root, projectName: project.name, pin: pin) == nil {
            notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t save the draft. Try again.")
            return
        }
        canvasPins.append(pin)
        canvasDraftProblem = nil
        onSaved()
        if fileImmediately {
            await submitPins([pin], grouping: .perPin, planFirst: planFirst, from: sender)
        } else {
            notice = WorkbenchNotice(kind: .info, message: "Draft saved on \(pin.artboardRoute).")
        }
    }

    public func deleteCanvasPin(id: String) {
        guard !filingCanvasPins else { return }
        canvasDraftProblem = nil
        interruptedCanvasDrafts[canvasProject]?.removeAll { $0.id == id }
        canvasPins.removeAll { $0.id == id }
    }

    public func submitDraftPins(grouping: PinBatchGrouping) async {
        let drafts = draftCanvasPins
        guard !drafts.isEmpty else { return }
        await submitPins(drafts, grouping: grouping, from: sender)
    }

    private struct CanvasFiling: Codable {
        let feedbackDigest: Data
        let title: String
        let body: String
        let planFirst: Bool
    }

    private func pendingCanvasFiling(project: String, batch: [CanvasPin], label: String,
                                     surfaces: [AppSurface], planFirst: Bool) throws -> (CanvasFiling, URL) {
        let scope = [canvasProject.workspace, activeProfile.account, canvasProjectRoot ?? "", project].joined(separator: "\0")
        let name = CanvasPinTaskText.filingKey(project: scope, batch: batch)
        let notes = batch.sorted { $0.id < $1.id }.map { [$0.id, $0.artboardRoute, $0.artboardPath, $0.body] }
        let digest = Data(SHA256.hash(data: try JSONEncoder().encode(notes)))
        let folder = profileStore.fileURL.deletingLastPathComponent().appendingPathComponent("canvas-filings", isDirectory: true)
        let file = folder.appendingPathComponent(name + ".json")
        if FileManager.default.fileExists(atPath: file.path) {
            let filing = try JSONDecoder().decode(CanvasFiling.self, from: Data(contentsOf: file))
            guard filing.feedbackDigest == digest else {
                throw ToolrollClientError.refused("The feedback changed. Review it and create a new pin.")
            }
            return (filing, file)
        }
        let filing = CanvasFiling(feedbackDigest: digest, title: CanvasPinTaskText.title(label: label, batch: batch, surfaces: surfaces),
                                  body: CanvasPinTaskText.body(batch: batch, surfaces: surfaces), planFirst: planFirst)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try JSONEncoder().encode(filing).write(to: file, options: .withoutOverwriting)
        return (filing, file)
    }

    func submitPins(_ pins: [CanvasPin], grouping: PinBatchGrouping, planFirst: Bool = true, from sender: Sender) async {
        guard still(sender) != nil, !filingCanvasPins, canvasIsCurrent, !canvasProjectName.isEmpty else { return }
        let session = canvasSession
        guard pins.allSatisfy({ $0.canvasSession == session && $0.projectRoot == canvasProjectRoot && canvasPins.contains($0) }) else { return }
        let pending = canvasPins.filter { $0.canSubmit && pins.contains($0) }
        guard !pending.isEmpty else { return }
        canvasDraftProblem = nil
        filingCanvasPins = true
        defer { filingCanvasPins = false }
        let root = canvasProjectRoot
        let name = canvasProjectName
        let project = isLocalSession ? root ?? name : name
        let surfaces = canvasAppSections.map(\.surface)

        let owner = canvasProject
        let optionPins = pending.filter { $0.kind == .options }
        for var pin in optionPins {
            pin.optionsRequested = true
            guard let root, YouiCanvasStorage.writeYouiRequest(projectRoot: root, projectName: name, pin: pin) != nil else {
                notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t send the options request. The pin is still a draft.")
                return
            }
            interruptedCanvasDrafts[owner]?.removeAll { $0.id == pin.id }
            if let i = canvasPins.firstIndex(where: { $0.id == pin.id }) { canvasPins[i] = pin }
        }
        if !optionPins.isEmpty {
            notice = WorkbenchNotice(kind: .info, message: optionPins.count == 1
                ? "Options requested. Waiting for a task."
                : "\(optionPins.count) options requests sent. Waiting for tasks.")
        }
        let changePins = pending.filter { $0.kind != .options }

        let groups: [(String, [CanvasPin])]
        switch grouping {
        case .perScreen:
            let byScreen = Dictionary(grouping: changePins, by: CanvasPinTaskText.screenLabel)
            groups = byScreen.keys.sorted().map { ($0, byScreen[$0] ?? []) }
        case .singleTask:
            groups = [("UI Review (\(changePins.count) pins)", changePins)]
        case .perPin:
            groups = changePins.map { (CanvasPinTaskText.screenLabel($0), [$0]) }
        }

        for (label, batch) in groups where !batch.isEmpty {
            guard canvasSession == session, canvasIsCurrent else { return }
            let (filing, file): (CanvasFiling, URL)
            do {
                (filing, file) = try pendingCanvasFiling(project: project, batch: batch, label: label,
                                                        surfaces: surfaces, planFirst: planFirst)
            } catch {
                let message = (error as? ToolrollClientError)?.errorDescription ?? "Couldn’t save or read the task details. Check your disk and try again."
                canvasDraftProblem = message
                notice = WorkbenchNotice(kind: .refusal, message: message)
                return
            }
            let key = CanvasPinTaskText.filingKey(project: project, batch: batch)
            guard let taskId = await createTask(title: filing.title, project: project, body: filing.body,
                                                planFirst: filing.planFirst, canvasKey: key, from: sender) else { return }

            var saved = true
            for var pin in batch {
                interruptedCanvasDrafts[owner]?.removeAll { $0.id == pin.id }
                pin.isDraft = false
                pin.linkedTaskId = taskId
                if let root, YouiCanvasStorage.writeYouiRequest(projectRoot: root, projectName: name, pin: pin) == nil {
                    saved = false
                }
                if canvasSession == session, let i = canvasPins.firstIndex(where: { $0.id == pin.id }) {
                    canvasPins[i] = pin
                }
            }
            if !saved {
                notice = WorkbenchNotice(kind: .refusal, message: "Task \(taskId) was created, but its pin link couldn’t be saved.")
                return
            }
            try? FileManager.default.removeItem(at: file)
            guard canvasSession == session, canvasIsCurrent else { return }
            for board in canvasArtboards where batch.contains(where: { $0.shows(on: board, viewport: canvasViewport) }) {
                setArtboardBaselineCheckpoint(boardId: board.id)
            }
        }
    }

    private func taskRowForCanvas(_ id: String) -> WorkRow? {
        workRowsResponse.rows.first { $0.id == id } ?? archivedRows.first { $0.id == id }
    }

    func canvasTask(for pin: CanvasPin) -> WorkRow? {
        guard !pin.isDraft, pin.canvasSession == canvasSession, let id = pin.linkedTaskId,
              let row = taskRowForCanvas(id), row.project == canvasProjectName else { return nil }
        return row
    }

    func canvasPinLabel(_ pin: CanvasPin) -> String? {
        if pin.awaitingOptions { return "Waiting for task" }
        if pin.isDraft { return "Draft" }
        if pin.linkedTaskId == nil { return "Open" }
        return canvasTask(for: pin) == nil ? "Task unavailable" : nil
    }

    public func statusTone(forPin pin: CanvasPin) -> TaskStatusTone {
        canvasTask(for: pin)?.status ?? .queued
    }

    private func resolveLocalProjectRoot(for projectName: String) -> String? {
        guard !activeProfile.isDemo else { return nil }
        return CanvasProjectRoot.resolve(projectName: projectName, recorded: projectsRead?.projects ?? [])
    }

    func takePermissionsIntroduction() -> Bool {
        let key = "toolroll.permissionsShownV1"
        guard !activeProfile.isDemo, !isSetupOpen, preferences.bool(forKey: "toolroll.setupCompletedV1"),
              !preferences.bool(forKey: key) else { return false }
        preferences.set(true, forKey: key)
        return true
    }

    public func completeSetup() {
        if !activeProfile.isDemo { preferences.set(true, forKey: "toolroll.setupCompletedV1") }
        isSetupOpen = false
    }

    public func refreshSetupState() async {
        guard !activeProfile.isDemo else { return }
        refreshLocalDiscovery()
        guard let client else { return }
        async let aReq = client.fetchAgents(project: pickerProject)
        async let mReq = client.fetchModels()
        async let pReq = client.fetchProjects()
        let (agents, models, projects) = await (try? aReq, try? mReq, try? pReq)
        guard !activeProfile.isDemo, self.client === client, !Task.isCancelled else { return }
        if let agents { agentsRead = agents }
        if let models { modelsRead = models }
        if let projects { projectsRead = projects }
    }

    public func startFirstChatFromSetup(in projectName: String) {
        activeProject = projectName
        preferredOrchestrationMode = "chat"
        completeSetup()
        openWorkHome()
    }

    public var isTeamWorkspace: Bool {
        presence.accounts.count > 1
    }

    public var canApproveInApp: Bool {
        isLocalSession || activeProfile.isDemo
    }

    public var allProjects: [String] {
        let fromTasks = workRowsResponse.rows.compactMap(\.project).filter { !$0.isEmpty }
        let fromConsole = activeProfile.isDemo ? [] : (projectsRead?.projects.map(\.name) ?? [])
        return Set(fromTasks + fromConsole).sorted()
    }

    public var filteredRows: [WorkRow] {
        let above = forYou.map { Set(waitingRows.map(\.id)).union($0.grouped) } ?? []
        return workRowsResponse.rows.filter { row in
            if above.contains(row.id) { return false }
            if let proj = selectedProject, row.project != proj {
                return false
            }
            switch teamFilter {
            case .everyone:
                break
            case .mine:
                if owner(of: row) != presence.me { return false }
            case .team:
                if owner(of: row) == nil || owner(of: row) == presence.me { return false }
            case .unassigned:
                if owner(of: row) != nil { return false }
            }
            return matchesSearch(row)
        }
    }

    private func owner(of row: WorkRow) -> String? { presence.owners[row.id] ?? nil }

    private func matchesSearch(_ row: WorkRow) -> Bool {
        let q = sidebarSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return q.isEmpty || "\(row.title) \(row.id) \(row.project ?? "") \(owner(of: row) ?? "")".lowercased().contains(q)
    }

    public var waitingRows: [WorkRow] {
        workRowsResponse.rows.filter { $0.isWaiting && matchesSearch($0) }
    }

    func rowsInOrder(_ client: ToolrollClient) async -> WorkRowsResponse? {
        let order = needsOrder
        guard let rows = try? await client.fetchWorkRows(order: order), self.client === client, order == needsOrder else { return nil }
        return rows
    }

    public var needsRows: [WorkRow] {
        guard let forYou else { return needsOrder.sorted(waitingRows) { $0.need?.at } }
        return forYou.groups.map(headRow) + otherWaitingRows
    }
    public var runningRows: [WorkRow] { filteredRows.filter { !$0.isWaiting && $0.status == .running } }
    public var queuedRows: [WorkRow] { filteredRows.filter { !$0.isWaiting && $0.status == .queued } }
    var visibleRows: [WorkRow] {
        needsRows + runningRows + (isWaitingExpanded ? queuedRows : []) + (isSettledExpanded ? settledRows : [])
    }
    public var failedRows: [WorkRow] { filteredRows.filter { $0.status == .failed } }
    public var finishedRows: [WorkRow] { filteredRows.filter { $0.status == .finished || $0.status == .unknown } }

    public var settledRows: [WorkRow] {
        filteredRows.filter { !$0.isWaiting && ($0.status == .finished || $0.status == .failed || $0.status == .unknown) }
    }

    public var selectedCliThread: LocalCliThread? {
        guard let id = selectedCliThreadId else { return nil }
        return localCliThreads.first(where: { $0.id == id })
    }

    public var filteredCliThreads: [LocalCliThread] {
        localCliThreads.filter { thread in
            if let proj = selectedProject, !proj.isEmpty {
                let matchName = thread.projectName.caseInsensitiveCompare(proj) == .orderedSame
                let matchPath = thread.projectPath?.localizedCaseInsensitiveContains(proj) == true
                if !matchName && !matchPath { return false }
            }
            let q = sidebarSearch.trimmingCharacters(in: .whitespacesAndNewlines)
            if !q.isEmpty {
                let hay = "\(thread.title) \(thread.projectName) \(thread.provider.displayName) \(thread.branch ?? "")"
                if !hay.localizedCaseInsensitiveContains(q) { return false }
            }
            return true
        }
    }

    public var unconnectedGitRepos: [DiscoveredGitRepo] {
        guard !activeProfile.isDemo else { return [] }
        let connectedNames = Set(allProjects.map { $0.lowercased() })
        let connectedPaths = Set((projectsRead?.projects ?? []).map { URL(fileURLWithPath: $0.path).standardizedFileURL.path.lowercased() })

        var merged: [DiscoveredGitRepo] = []
        var seenPaths: Set<String> = []

        if let read = projectsRead, read.canAdd {
            for item in read.found {
                let normPath = URL(fileURLWithPath: item.path).standardizedFileURL.path.lowercased()
                guard !connectedPaths.contains(normPath),
                      !connectedNames.contains(item.name.lowercased()),
                      !seenPaths.contains(normPath)
                else { continue }
                seenPaths.insert(normPath)
                let localMatch = discoveredGitRepos.first {
                    URL(fileURLWithPath: $0.path).standardizedFileURL.path.lowercased() == normPath
                }
                merged.append(DiscoveredGitRepo(
                    name: item.name,
                    path: item.path,
                    branch: localMatch?.branch,
                    suggestedSetupCommand: localMatch?.suggestedSetupCommand,
                    lastModified: localMatch?.lastModified ?? .distantPast
                ))
            }
        }

        if isLocalSession || projectsRead == nil {
            for repo in discoveredGitRepos {
                let normPath = URL(fileURLWithPath: repo.path).standardizedFileURL.path.lowercased()
                guard !connectedPaths.contains(normPath),
                      !connectedNames.contains(repo.name.lowercased()),
                      !seenPaths.contains(normPath)
                else { continue }
                seenPaths.insert(normPath)
                merged.append(repo)
            }
        }

        return merged
    }

    public var isShowingWorkHome: Bool { !isComposingNewWork && selectedTaskId == nil && selectedCliThreadId == nil && selectedChatThreadId == nil && !showingStandaloneTerminal }

    public var selectedChatThread: AgentChatThread? {
        guard let id = selectedChatThreadId else { return nil }
        return chats.indexedThread(id)
    }

    public var filteredChatThreads: [AgentChatThread] {
        chatThreads.filter { thread in
            if let proj = selectedProject, !proj.isEmpty {
                guard thread.projectName.caseInsensitiveCompare(proj) == .orderedSame else { return false }
            }
            let trimmed = sidebarSearch.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                let q = trimmed.lowercased()
                return thread.title.lowercased().contains(q)
                    || thread.projectName.lowercased().contains(q)
                    || thread.agentName.lowercased().contains(q)
            }
            return true
        }
    }

    private(set) var showLeadConversation = false

    public func openWorkHome() {
        showLeadConversation = false
        pastLeadChat = nil
        if let current = selectedTaskId { backStack.append(current); forwardStack.removeAll() }
        workspaceMode = .workbench
        drawerFocused = false
        paneWorkspace.focusPrimaryWork()
        isComposingNewWork = false
        selectedCliThreadId = nil
        selectedChatThreadId = nil
        selectedTerminalId = nil
        selectedTaskId = nil
        detachHiddenTerminals()
        stepCards = nil
        liveRunDiff = nil
        isChatDiffDrawerOpen = false
        composerFocusTick &+= 1
        pickerProjectChanged()
        restartSSE()
    }

    public func openLiveFleet() {
        isComposingNewWork = false
        selectedCliThreadId = nil
        selectedChatThreadId = nil
        selectedTerminalId = nil
        workspaceMode = .fleet
        restartSSE()
        Task { await refreshLiveFleet() }
    }

    public var isShowingLiveRunDiff: Bool {
        guard selectedDiffRunId == nil else { return false }
        guard let live = liveRunDiff, !live.files.isEmpty else { return false }
        if stepCards?.liveRun != nil || selectedRow?.status == .running {
            return true
        }
        return diffResponse?.files.isEmpty ?? true
    }

    public var effectiveDiffResponse: ResultDiffResponse? {
        if isShowingLiveRunDiff {
            return liveRunDiff
        }
        return diffResponse
    }

    public func liveTile(forTaskId taskId: String) -> LiveFleetTile? {
        if let active = liveFleetTiles.first(where: { $0.taskId == taskId && $0.isActive }) {
            return active
        }
        return liveFleetTiles.first(where: { $0.taskId == taskId })
    }

    public func isRunPaused(runId: Int) -> Bool {
        if pausedRunIds.contains(runId) { return true }
        return liveFleetTiles.first(where: { $0.runId == runId })?.isPaused ?? false
    }

    public func openNewTask() {
        ToolrollWindowCoordinator.shared.showMainWindow()
        isSetupOpen = false
        isNewTaskSheetOpen = true
    }

    public func toggleOrchestrationMode() {
        switch preferredOrchestrationMode {
        case "lead": preferredOrchestrationMode = "chat"
        case "chat": preferredOrchestrationMode = "task"
        default: preferredOrchestrationMode = "lead"
        }
    }

    public func selectChatThread(_ id: String) {
        focusChatThread(id)
        if !id.hasPrefix("pending-") {
            act { [weak self] in _ = await self?.refreshDirectChatDetail(threadId: id) }
        }
    }

    private func focusChatThread(_ id: String) {
        workspaceMode = .workbench
        drawerFocused = false
        paneWorkspace.focusPrimaryWork()
        isComposingNewWork = false
        selectedCliThreadId = nil
        selectedTaskId = nil
        selectedTerminalId = nil
        if selectedChatThreadId != id {
            isChatDiffDrawerOpen = false
            chatThreadViewMode = .chat
        }
        selectedChatThreadId = id
        detachHiddenTerminals()
        if let thread = chats.indexedThread(id) {
            if activeProject == thread.projectName { pickerProjectChanged() }
            else { activeProject = thread.projectName }
        }
        restartSSE()
    }

    private func refreshDirectChatPicker(project: String) async throws {
        guard let client, !Task.isCancelled, pickerProject == project else { return }
        async let list = client.fetchDirectChats(project: project)
        async let inventory = client.fetchAgents(project: project)
        let (models, agents) = try await (list, inventory)
        guard !Task.isCancelled, self.client === client, pickerProject == project else { return }
        directChatModels = models.models
        agentsRead = agents
        reconcileDefaultChatModel()
    }

    private func reconcileDefaultChatModel() {
        guard selectedChatThreadId == nil, !useLeadForNextChat else { return }
        let offered = directChatModels.filter { $0.provider == defaultChatProvider }
        guard !offered.isEmpty, !offered.contains(where: { $0.modelId == defaultChatModelId }), let first = offered.first else { return }
        defaultChatModelId = first.modelId
        let allowed = directChatAvailableEfforts(provider: defaultChatProvider, modelId: first.modelId)
        if !allowed.contains(defaultChatEffort) {
            defaultChatEffort = (first.defaultEffort.flatMap { allowed.contains($0) ? $0 : nil }) ?? allowed.first ?? "high"
        }
    }

    public func directChatModels(for provider: AgentChatProvider) -> [DirectChatModelOption] {
        let filtered = directChatModels.filter { $0.provider == provider }
        let options = filtered.isEmpty ? AgentChatProvider.fallbackCatalogModels.filter { $0.provider == provider } : filtered
        let titles = LeadModel.titles(options.map { LeadModel(label: $0.label, value: $0.modelId) })
        return zip(options, titles).map { option, title in
            guard title != option.label else { return option }
            return DirectChatModelOption(provider: provider, id: option.modelId, label: title, efforts: option.efforts,
                                         defaultEffort: option.defaultEffort, contextWindow: option.contextWindow)
        }
    }

    public func directChatModelOption(provider: AgentChatProvider, modelId: String) -> DirectChatModelOption? {
        let options = directChatModels(for: provider)
        if let exact = options.first(where: { $0.modelId == modelId }) { return exact }
        let stripped = modelId
            .replacingOccurrences(of: "-xhigh", with: "")
            .replacingOccurrences(of: "-high", with: "")
            .replacingOccurrences(of: "-medium", with: "")
            .replacingOccurrences(of: "-low", with: "")
            .replacingOccurrences(of: "-max", with: "")
        return options.first(where: { $0.modelId == stripped })
    }

    public func directChatModelLabel(provider: AgentChatProvider, modelId: String) -> String {
        directChatModelOption(provider: provider, modelId: modelId)?.label ?? provider.label(for: modelId)
    }

    public func directChatAvailableEfforts(provider: AgentChatProvider, modelId: String) -> [String] {
        if let option = directChatModelOption(provider: provider, modelId: modelId), !option.efforts.isEmpty {
            return option.efforts
        }
        switch provider {
        case .claude: return ["low", "medium", "high", "xhigh", "max"]
        case .codex: return ["low", "medium", "high", "xhigh", "max", "ultra"]
        case .gemini: return ["low", "medium", "high", "xhigh"]
        case .pi: return ["low", "medium", "high", "xhigh"]
        default: return ["low", "medium", "high"]
        }
    }

    public func setDefaultChatModel(provider: AgentChatProvider, modelId: String, effort: String? = nil) {
        useLeadForNextChat = false
        defaultChatProvider = provider
        defaultChatModelId = modelId
        let allowed = directChatAvailableEfforts(provider: provider, modelId: modelId)
        if let effort, allowed.contains(effort) {
            defaultChatEffort = effort
        } else if !allowed.contains(defaultChatEffort) {
            let fallback = directChatModelOption(provider: provider, modelId: modelId)?.defaultEffort
            defaultChatEffort = (fallback.flatMap { allowed.contains($0) ? $0 : nil }) ?? allowed.first ?? "high"
        }
    }

    public func setDefaultChatEffort(_ effort: String) {
        defaultChatEffort = effort
    }

    var paneRatios: [UUID: CGFloat] = [:]

    public var paneWorkspace = PaneWorkspaceState() {
        didSet {
            let terminalPanes = Set(paneWorkspace.allLeaves.compactMap { leaf -> UUID? in
                if case .terminal = leaf.content { return leaf.id }
                return nil
            })
            terminalStore.releasePaneTerminals(keeping: terminalPanes)
            if oldValue.root != paneWorkspace.root, !paneRatios.isEmpty {
                let keys = paneWorkspace.root.splitIDs.union(paneWorkspace.allLeaves.filter { $0.content == .activeWork }.map(\.id))
                paneRatios = paneRatios.filter { keys.contains($0.key) }
            }
            if oldValue.zoomedPaneId != paneWorkspace.zoomedPaneId || oldValue.allLeaves != paneWorkspace.allLeaves {
                detachHiddenTerminals()
            }
        }
    }

    public func paneTerminalProject(_ pane: WorkbenchPane) -> String? {
        guard case .terminal(_, let project) = pane.content else { return nil }
        return project
    }

    public func paneTerminalSession(for pane: WorkbenchPane) -> LiveTerminalSession? {
        terminalStore.terminalId(forPane: pane.id, project: paneTerminalProject(pane))
            .flatMap { terminalStore.session(for: $0) }
    }

    public func paneTerminalSummary(for pane: WorkbenchPane) -> TerminalSummary? {
        terminalStore.terminalId(forPane: pane.id, project: paneTerminalProject(pane))
            .flatMap { terminalStore.summariesById[$0] }
    }

    public func startPaneTerminal(paneId: UUID, program: String? = nil, force: Bool = false) async {
        guard let pane = paneWorkspace.allLeaves.first(where: { $0.id == paneId }),
              case .terminal(let paneProgram, let paneProject) = pane.content else { return }
        let key = TerminalSessionStore.paneThreadKey(paneId)
        let program = program ?? paneProgram
        let project = paneTerminalProject(pane)
        if let existing = terminalStore.terminalId(forPane: paneId, project: project),
           let state = terminalStore.terminalState(forTerminalId: existing) {
            if state.isRunning && (!force || state.program == program) {
                if state.phase != .liveAttached {
                    await reattachTerminal(id: existing, makeActive: false)
                }
                return
            }
            if !force && !state.isRunning { return }
        }
        guard !terminalStartInFlight.contains(key) else { return }
        terminalStartInFlight.insert(key)
        defer { terminalStartInFlight.remove(key) }
        await startProjectTerminal(
            project: paneProject ?? project,
            program: program,
            openDrawer: false,
            threadKey: key,
            inSplitPane: false,
            selectAsStandalone: false
        )
    }

    public func splitPaneRight() {
        splitPane(id: nil, axis: .horizontal)
    }

    public func splitPaneDown() {
        splitPane(id: nil, axis: .vertical)
    }

    public func splitPane(id: UUID? = nil, axis: PaneSplitAxis, content: PaneContentKind? = nil) {
        guard !isSetupOpen else { return }
        if workspaceMode != .workbench {
            workspaceMode = .workbench
        }
        let project = selectedChatThread?.projectName ?? selectedRow?.project ?? activeProject ?? selectedProject
        let requested = content.flatMap { PaneWorkspaceState.splittable($0) ? $0 : nil }
        let nextContent = requested ?? PaneWorkspaceState.defaultSplitContent(
            existing: paneWorkspace.allLeaves.map(\.content),
            chatThreadIds: chatThreads.map(\.id).filter { $0 != selectedChatThread?.id },
            cliThreadIds: localCliThreads.map(\.id),
            terminalProject: supportsProjectTerminals ? .some(project) : nil
        )
        if case .terminal = nextContent, !supportsProjectTerminals { return }
        drawerFocused = false
        paneWorkspace.split(paneId: id, axis: axis, newContent: nextContent)
    }

    public func toggleZoomPane(id: UUID? = nil) {
        paneWorkspace.toggleZoom(paneId: id)
    }

    public func closeFocusedPane() {
        paneWorkspace.close(paneId: nil)
    }

    public func closePane(id: UUID) {
        paneWorkspace.close(paneId: id)
    }

    public func focusPane(id: UUID) {
        drawerFocused = false
        paneWorkspace.focus(paneId: id)
    }

    public func focusNextPane() {
        drawerFocused = false
        paneWorkspace.focusAdjacent(step: 1)
    }

    public func focusPreviousPane() {
        drawerFocused = false
        paneWorkspace.focusAdjacent(step: -1)
    }

    public func movePaneNext() {
        paneWorkspace.moveFocused(step: 1)
    }

    public func movePanePrevious() {
        paneWorkspace.moveFocused(step: -1)
    }

    public func copyActiveArtifactMarkdown() {
        let active = activeArtifactId.flatMap { id in openArtifacts.first(where: { $0.id == id }) } ?? openArtifacts.first
        guard let doc = active else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(doc.markdown, forType: .string)
        notice = WorkbenchNotice(kind: .info, message: "Copied Markdown from \(doc.title).")
    }

    public func openActiveArtifactInEditor() {
        let active = activeArtifactId.flatMap { id in openArtifacts.first(where: { $0.id == id }) } ?? openArtifacts.first
        guard let path = active?.filePath else { return }
        NSWorkspace.shared.open(URL(fileURLWithPath: path))
    }

    var onlyWhenNeeded = false {
        didSet { preferences.set(onlyWhenNeeded, forKey: "toolroll.onlyWhenNeeded") }
    }

    var notificationPreferences: NotificationStatePreferences = .default {
        didSet {
            notificationPreferences.save(to: preferences)
            updateDockBadge(for: workRowsResponse.rows)
        }
    }


    var taskOpening: String? {
        guard let selectedTaskId, let steps = stepCards,
              steps.task.id == selectedTaskId || steps.task.root == selectedTaskId else { return nil }
        return steps.opening
    }

    private var quietTasks = Set<String>()

    var bannerScope: String {
        let scope = [activeProfile.origin, activeProfile.account, isLocalSession ? "local" : "remote",
                     rowsIdentity?.install ?? accountMark.uuidString].joined(separator: "\0")
        return Data(SHA256.hash(data: Data(scope.utf8))).base64EncodedString()
    }

    func quietDirectChats(_ ids: Set<String>, before cutoff: Date) {
        for index in chats.directChatAlerts.indices where ids.contains(chats.directChatAlerts[index].threadId) && chats.directChatAlerts[index].timestamp <= cutoff {
            chats.directChatAlerts[index].isRead = true
        }
        DesktopNotifier.shared.clear(scope: bannerScope, before: cutoff, chats: ids)
        updateDockBadge(for: workRowsResponse.rows)
    }

    private var quietPermissions: Int {
        let opened = Set(chatThreads.filter { $0.seen == true }.map(\.id))
        return turboNeeds.filter { opened.contains($0.turboThreadId ?? "") }.count
    }

    private var unreadNeeds: Int {
        workRowsResponse.alertBadge ?? max(0, needsCount - waitingEverywhere.filter { $0.seen == true }.count - quietPermissions)
    }

    private var unreadChats: Int { chats.directChatAlerts.filter { !$0.isRead }.count }

    func dockBadgeCount(for rows: [WorkRow]) -> Int {
        let errors = waitingEverywhere.filter { $0.displayTone == .failed && $0.seen != true }.count
        let failed = min(errors, unreadNeeds)
        var total = 0
        if notificationPreferences.needsYou.appBadge { total += unreadNeeds - failed + pendingAgentRequests.count + unreadChats }
        if notificationPreferences.error.appBadge { total += failed }
        if notificationPreferences.done.appBadge {
            total += rows.filter { $0.isUnread && $0.displayTone == .finished }.count
        }
        if notificationPreferences.working.appBadge {
            total += rows.filter { $0.seen != true && $0.displayTone == .running }.count
        }
        return total
    }

    private func updateDockBadge(for rows: [WorkRow]) {
        DesktopNotifier.shared.updateDockBadge(count: dockBadgeCount(for: rows))
    }

    public var notificationBellBadgeCount: Int {
        unreadNeeds + pendingAgentRequests.count + unreadChats
    }

    public func markDirectChatAlertRead(_ id: String) {
        if let idx = chats.directChatAlerts.firstIndex(where: { $0.id == id }) {
            chats.directChatAlerts[idx].isRead = true
            updateDockBadge(for: workRowsResponse.rows)
        }
    }

    public func markAllDirectChatAlertsRead() {
        for idx in chats.directChatAlerts.indices {
            chats.directChatAlerts[idx].isRead = true
        }
        updateDockBadge(for: workRowsResponse.rows)
    }

    @ObservationIgnored var legacyChatVisible: (String) -> Bool = { _ in false }

    func recordDirectChatCompletion(thread: AgentChatThread, visible: Bool) {
        let lastAssistant = thread.messages.last(where: { $0.role == .assistant })
        let status = lastAssistant?.isError == true ? "failed" : "completed"
        let changedCount = chatThreadDiffs[thread.id]?.changedFiles.count ?? 0
        let subtitle: String
        if status == "failed" {
            let errText = lastAssistant?.text.trimmingCharacters(in: .whitespacesAndNewlines) ?? "Turn ended with an error."
            subtitle = "\(thread.agentName) · \(thread.projectName) — \(String(errText.prefix(100)))"
        } else if changedCount > 0 {
            subtitle = "\(thread.agentName) · \(thread.projectName) — \(changedCount) file\(changedCount == 1 ? "" : "s") changed · ready to ship"
        } else {
            subtitle = "\(thread.agentName) · \(thread.projectName) — finished replying"
        }
        let alert = DirectChatAlert(
            id: "\(thread.id)-\(Int(Date().timeIntervalSince1970))",
            threadId: thread.id,
            title: thread.title,
            projectName: thread.projectName,
            provider: thread.provider,
            status: status,
            subtitle: subtitle,
            changedFilesCount: changedCount,
            timestamp: Date(),
            isRead: thread.seen ?? visible
        )
        chats.directChatAlerts.removeAll { $0.threadId == thread.id }
        chats.directChatAlerts.insert(alert, at: 0)
        if chats.directChatAlerts.count > 25 {
            chats.directChatAlerts = Array(chats.directChatAlerts.prefix(25))
        }
        updateDockBadge(for: workRowsResponse.rows)
        let chatState: WorkStatusKind = status == "failed" ? .error : .done
        let chatChannels = notificationPreferences[chatState]
        if chatChannels.systemNotification && (!onlyWhenNeeded || status == "failed") && !alert.isRead {
            DesktopNotifier.shared.notifyDirectChat(
                threadId: thread.id,
                title: status == "failed" ? "Direct Chat failed" : "Direct Chat finished",
                subtitle: "\(thread.title) (\(thread.projectName))",
                body: subtitle,
                playSound: chatChannels.sound, scope: bannerScope
            )
        }
        Task { await refreshLeadChat() }
    }

    public func refreshDirectChats(pushed: Bool = false) async {
        await directReads.request(pushed: pushed) { [weak self] in await self?.readDirectChats() }.value
    }

    private func readDirectChats() async {
        if activeProfile.isDemo {
            directChatAvailable = true
            directChatProblem = nil
            directChatBackgroundOn = true
            if chatThreads.isEmpty {
                chatThreads = DemoFixtures.directChatThreads + DemoFixtures.turboChats + DemoFixtures.shelfChats
                chatThreadDiffs = DemoFixtures.directChatDiffs
            }
            runningChatThreadIds = Set(chatThreads.filter(\.running).map(\.id))
            return
        }
        guard let client, isLocalSession else {
            directChatAvailable = false
            directChatProblem = "Direct chat is only available when connected to your local Toolroll install."
            return
        }
        do {
            let previousRunning = runningChatThreadIds
            let cutoff = Date.now
            let beforeList = chatReadOrder
            let list = try await client.fetchDirectChats()
            guard self.client === client else { return }
            directChatAvailable = list.available
            directChatProblem = list.problem
            directChatBackgroundOn = list.backgroundOn
            if !list.models.isEmpty {
                directChatModels = list.models
            }
            let existingById = Dictionary(uniqueKeysWithValues: chatThreads.map { ($0.id, $0) })
            let pendingThreads = chatThreads.filter { $0.id.hasPrefix("pending-") && !deletingChatThreadIds.contains($0.id) }
            let serverThreads = list.threads
                .filter { !deletingChatThreadIds.contains($0.id) }
                .map { summary in
                    let existing = existingById[summary.id]
                    if appliedChatRead[summary.id, default: 0] > beforeList, let existing { return existing }
                    return AgentChatThread(summary: summary, preserving: existing)
                }
            chatThreads = pendingThreads + serverThreads
            pickerProjectChanged(pushed: true)
            quietDirectChats(Set(serverThreads.filter { $0.seen == true }.map(\.id)), before: cutoff)
            for summary in list.threads where !deletingChatThreadIds.contains(summary.id) {
                guard appliedChatRead[summary.id, default: 0] <= beforeList else { continue }
                if let sv = summary.sessionView {
                    directChatSessionViews[summary.id] = sv
                    if let openId = sv.activeTerminalId {
                        _ = terminalStore.bind(terminalId: openId, toThreadKey: TerminalSessionStore.chatThreadKey(summary.id), project: nil)
                    } else if !sv.open {
                        chats.queuedTerminalMessagesByThread.removeValue(forKey: summary.id)
                    }
                }
            }
            let nextRunning = Set(chatThreads.filter(\.running).map(\.id))
            runningChatThreadIds = nextRunning
            let newlyFinished = previousRunning.subtracting(nextRunning)
            for finishedId in newlyFinished where !deletingChatThreadIds.contains(finishedId) {
                await enqueueLiveRead(.directChat(finishedId)).value
                guard self.client === client else { return }
                if let thread = chats.indexedThread(finishedId), !thread.running {
                    recordDirectChatCompletion(thread: thread, visible: legacyChatVisible(thread.id))
                }
            }
            if let sel = selectedChatThreadId, !sel.hasPrefix("pending-"), !newlyFinished.contains(sel),
               !deletingChatThreadIds.contains(sel), appliedChatRead[sel, default: 0] <= beforeList,
               let summary = list.threads.first(where: { $0.id == sel }),
               existingById[sel]?.matchesDetail(summary) != true {
                await reconcileDirectChat(sel)
            }
        } catch {
            guard self.client === client else { return }
        }
        if self.client === client { ensureDirectChatPolling() }
    }

    public func sessionView(for chatThreadId: String) -> SessionView? {
        directChatSessionViews[chatThreadId] ?? chats.indexedThread(chatThreadId)?.sessionView
    }

    public func isWaitingToOpenDirectChatTerminal(_ threadId: String) -> Bool {
        waitingToOpenChatTerminal[threadId] != nil || sessionView(for: threadId)?.isWaitingToSwitch == true
    }

    public func cancelWaitingToOpenDirectChatTerminal(_ threadId: String) {
        let serverWaiting = sessionView(for: threadId)?.isWaitingToSwitch == true
        waitingToOpenChatTerminal.removeValue(forKey: threadId)
        if serverWaiting, let boundClient = client, isLocalSession {
            Task {
                try? await boundClient.cancelDirectChatTerminalSwitch(threadId: threadId)
                await self.refreshDirectChatDetail(threadId: threadId)
            }
        }
        ensureDirectChatPolling()
    }

    @discardableResult
    public func refreshDirectChatDetail(threadId: String) async -> Bool {
        (try? await readDirectChatDetail(threadId: threadId, openIfCurrent: nil)) ?? false
    }

    func readDirectChatDetail(threadId: String, openIfCurrent: (@MainActor () -> Bool)?) async throws -> Bool {
        if activeProfile.isDemo {
            if let demoDiff = DemoFixtures.directChatDiffs[threadId], chatThreadDiffs[threadId] == nil {
                chatThreadDiffs[threadId] = demoDiff
            }
            return false
        }
        guard let client, isLocalSession else { return false }
        let cutoff = Date.now
        let queued = chatReplyDrafts[threadId]?.queueID
        let version = detailVersions[threadId, default: 0]
        chatReadOrder += 1
        let order = chatReadOrder
        do {
            let detail = try await client.fetchDirectChatDetail(threadId: threadId)
            guard self.client === client else { return false }
            let updated = await AccountChats.render(detail, preserving: chats.indexedThread(threadId))
            guard self.client === client, !deletingChatThreadIds.contains(threadId),
                  version == detailVersions[threadId, default: 0], openIfCurrent?() != false else { return false }
            guard detail.thread.id == threadId else { throw ToolrollClientError.decoding("Wrong chat.") }
            guard order > appliedChatRead[threadId, default: 0] else {
                guard openIfCurrent != nil, chats.indexedThread(threadId) != nil else { return false }
                focusChatThread(threadId)
                return true
            }
            appliedChatRead[threadId] = order
            let priorStep = chats.indexedThread(threadId)?.pendingStep
            if priorStep?.id != updated.pendingStep?.id {
                Task { await refreshTurboNeeds() }
            }
            chats.replaceDetail(updated)
            if openIfCurrent != nil {
                focusChatThread(threadId)
            } else if selectedChatThreadId == threadId, pickerReadProject != updated.projectName {
                pickerProjectChanged()
            }
            if updated.seen ?? legacyChatVisible(threadId) {
                quietDirectChats([threadId], before: cutoff)
            }
            placeSecretCard(in: threadId)
            chatThreadDiffs[threadId] = AgentChatGitDiff(dto: detail.diff)
            if let sv = detail.sessionView {
                directChatSessionViews[threadId] = sv
                if let openId = sv.activeTerminalId {
                    _ = terminalStore.bind(terminalId: openId, toThreadKey: TerminalSessionStore.chatThreadKey(threadId), project: nil)
                } else if !sv.open {
                    chats.queuedTerminalMessagesByThread.removeValue(forKey: threadId)
                }
            }
            if detail.sessionView?.open == true {
                if let queuedPrompt = detail.queuedFollowUp?.prompt, !queuedPrompt.isEmpty {
                    chats.queuedTerminalMessagesByThread[threadId] = queuedPrompt
                } else if detail.queuedFollowUp == nil {
                    chats.queuedTerminalMessagesByThread.removeValue(forKey: threadId)
                }
            } else if let queuedText = chats.queuedTerminalMessagesByThread[threadId],
                      detail.turns.contains(where: { $0.userPrompt.trimmingCharacters(in: .whitespacesAndNewlines) == queuedText.trimmingCharacters(in: .whitespacesAndNewlines) }) {
                chats.queuedTerminalMessagesByThread.removeValue(forKey: threadId)
            }
            if updated.running {
                runningChatThreadIds.insert(threadId)
            } else {
                runningChatThreadIds.remove(threadId)
                if let targetMode = waitingToOpenChatTerminal.removeValue(forKey: threadId) {
                    Task { [sender] in await self.openDirectChatTerminal(threadId: threadId, targetMode: targetMode, from: sender) }
                }
                if let queued, queued == chatReplyDrafts[threadId]?.queueID,
                   let sent = chatReplyDrafts[threadId]?.turnEnded(
                       running: updated.running, turn: detail.turns.last?.id, status: detail.turns.last?.status,
                       held: detail.queuedSwitch?.held ?? detail.queuedFollowUp?.held
                   ) {
                    deliverChatMessage(threadId: threadId, sent: sent)
                }
            }
            ensureDirectChatPolling()
            if chatDiffScope == .turn {
                let turnDetail = try? await client.fetchDirectChatDetail(threadId: threadId, diffScope: .turn)
                guard !Task.isCancelled, self.client === client, !deletingChatThreadIds.contains(threadId),
                      version == detailVersions[threadId, default: 0] else { return false }
                if let turnDetail {
                    guard turnDetail.thread.id == threadId else { return false }
                    if appliedChatRead[threadId] == order {
                        chatTurnDiffs[threadId] = AgentChatGitDiff(dto: turnDetail.diff)
                    }
                }
            }
            return true
        } catch {
            if openIfCurrent != nil { throw error }
            guard self.client === client, version == detailVersions[threadId, default: 0],
                  order > appliedChatRead[threadId, default: 0],
                  let queued, chatReplyDrafts[threadId]?.queueID == queued else { return false }
            switch error {
            case ToolrollClientError.unauthenticated, ToolrollClientError.refused, ToolrollClientError.httpStatus(404, _):
                chatReplyDrafts[threadId]?.failQueue(error.localizedDescription)
            default:
                break
            }
            return false
        }
    }

    func reloadTurbo(threadId: String) async {
        detailVersions[threadId, default: 0] += 1
        if await refreshDirectChatDetail(threadId: threadId) { settledReads[threadId, default: 0] += 1 }
    }

    private(set) var settledReads: [String: Int] = [:]

    func refreshTurboNeeds() async {
        guard let client, let rows = await rowsInOrder(client), self.client === client else { return }
        applyWorkRows(rows)
        updateDockBadge(for: rows.rows)
    }

    private var queuedChatIDs: [String] {
        chatReplyDrafts.compactMap { id, draft in draft.isQueued && !id.hasPrefix("pending-") ? id : nil }
    }

    private func claimChats() {
        guard client != nil || activeProfile.isDemo else { return }
        useChats(of: workspaceIdentity)
    }

    func useChats(of owner: WorkspaceIdentity?) {
        guard owner == nil || owner != chats.owner else { return }
        let back = owner != nil && owner == awaited?.owner ? awaited : nil, next = back ?? AccountChats(owner: owner)
        awaited = nil
        if back != nil || neverClaimed, client != nil || owner != nil { next.takeTyped(from: chats) }
        if back == nil, !neverClaimed {
            isNewTaskSheetOpen = false
            isAddProjectSheetOpen = false
            isCommandPaletteOpen = false
            isNotificationBellOpen = false
            isActivityOpen = false
            isWorkflowListOpen = false
            pendingComposerDraft = nil
            pendingDroppedFolderURL = nil
        }
        neverClaimed = false
        taskChat = TaskChatSession()
        chats = next
        openBoxes()
        VoiceDictationController.shared.accountChanged(in: self)
        if back == nil { closeConfirmations() }
    }

    private func awaitSignIn(of owner: WorkspaceIdentity) {
        guard awaited?.owner != owner else { return }
        if neverClaimed {
            neverClaimed = false
            awaited = AccountChats(owner: owner)
            closeConfirmations()
        } else {
            useChats(of: owner)
            for box in Self.boxes { chats[keyPath: box.draft].setAside() }
            awaited = chats
            chats = AccountChats()
            VoiceDictationController.shared.accountChanged(in: self)
        }
        for box in Self.boxes { chats[keyPath: box.draft].wait(for: draftHistoryKey(box.thread)) }
    }

    private static let boxes: [(draft: ReferenceWritableKeyPath<AccountChats, ComposerDraft>, thread: String)] =
        [(\.home, "home"), (\.newWork, "new-work"), (\.leadTab, "lead-tab")]

    private func openBoxes() {
        guard savesDrafts else { return }
        for box in Self.boxes { chats[keyPath: box.draft].restoreHistory(key: draftHistoryKey(box.thread)) }
    }

    private func cancelQueuedReplies() {
        for id in chatReplyDrafts.keys where chatReplyDrafts[id]?.isQueued == true {
            chatReplyDrafts[id]?.failQueue("The connection changed. Review your message before retrying.")
        }
    }

    private var hasOpenDirectChatTerminal: Bool {
        directChatSessionViews.values.contains(where: \.open)
            || terminalStore.summaries.contains(where: { $0.threadId != nil && $0.endedAt == nil })
    }

    struct ChatPolling: Equatable {
        let connected: Bool
        let pending: Set<String>

        func interval(attempt: Int) -> Duration {
            if connected && pending.isEmpty { return .seconds(15) }
            return .milliseconds(min(2_000, 450 << min(attempt / 4, 3)))
        }
    }

    @ObservationIgnored private(set) var polling: ChatPolling?

    private func ensureDirectChatPolling() {
        let pending = Set(queuedChatIDs).union(waitingToOpenChatTerminal.keys)
            .union(chats.queuedTerminalMessagesByThread.keys)
            .union(directChatSessionViews.compactMap { $0.value.isWaitingToSwitch ? $0.key : nil })
        let active = !runningChatThreadIds.isEmpty || !pending.isEmpty || hasOpenDirectChatTerminal
        guard !activeProfile.isDemo, isLocalSession, client != nil, active else {
            directChatPollTask?.cancel()
            directChatPollTask = nil
            polling = nil
            return
        }
        let policy = ChatPolling(connected: sseConnected, pending: pending)
        guard directChatPollTask == nil || polling != policy else { return }
        directChatPollTask?.cancel()
        polling = policy
        directChatPollTask = Task { [weak self] in
            var attempt = 0
            var reconciliation = ContinuousClock.now
            while !Task.isCancelled {
                do { try await Task.sleep(for: policy.interval(attempt: attempt)) } catch { return }
                guard let self, !Task.isCancelled else { return }
                attempt = min(12, attempt + 1)
                var ids = pending
                let before = self.chatReadOrder
                let reconcile = !policy.connected || pending.isEmpty || ContinuousClock.now >= reconciliation + .seconds(15)
                if reconcile {
                    reconciliation = .now
                    if let id = self.selectedChatThreadId,
                       self.runningChatThreadIds.contains(id) || self.sessionView(for: id)?.open == true {
                        ids.insert(id)
                    }
                    if self.runningChatThreadIds.contains(where: { !ids.contains($0) })
                        || self.directChatSessionViews.contains(where: { $0.value.open && !ids.contains($0.key) })
                        || (ids.isEmpty && self.hasOpenDirectChatTerminal) {
                        await self.refreshDirectChats()
                    }
                }
                for id in ids where self.appliedChatRead[id, default: 0] <= before {
                    guard !Task.isCancelled else { return }
                    await self.reconcileDirectChat(id)
                }
                if !Task.isCancelled { self.ensureDirectChatPolling() }
            }
        }
    }

    private func maybePromptBackgroundOnFirstChat() {
        guard canManageBackgroundService, !directChatBackgroundOn else { return }
        let key = "toolroll.dismissedBackgroundBannerV1"
        guard !UserDefaults.standard.bool(forKey: key) else { return }
        showBackgroundServiceBanner = true
    }

    public func dismissBackgroundServiceBanner() {
        UserDefaults.standard.set(true, forKey: "toolroll.dismissedBackgroundBannerV1")
        showBackgroundServiceBanner = false
    }

    func chatDestination(_ project: String?) -> [String?] {
        ["chat", project, defaultChatProvider.rawValue, defaultChatModelId, defaultChatEffort]
    }

    @discardableResult
    func startChatThread(
        prompt: String,
        project: String?,
        provider: AgentChatProvider? = nil,
        modelId: String? = nil,
        effort: String? = nil,
        attachments: [ComposerAttachment] = [],
        requestID: String? = nil,
        fromHome: Bool = false,
        from pressed: Sender
    ) async -> SendOutcome {
        guard let sender = still(pressed) else { return .failed(Sender.accountChanged) }
        let chats = sender.chats
        let trimmed = SecretText.plainLines(prompt).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { return .failed("Enter a message.") }
        let chosenProvider = provider ?? defaultChatProvider
        let chosenModel = modelId ?? (provider == nil ? defaultChatModelId : chosenProvider.defaultModelId)
        let allowedEfforts = directChatAvailableEfforts(provider: chosenProvider, modelId: chosenModel)
        let rawEffort = effort ?? defaultChatEffort
        let chosenEffort = allowedEfforts.contains(rawEffort)
            ? rawEffort
            : (directChatModelOption(provider: chosenProvider, modelId: chosenModel)?.defaultEffort ?? allowedEfforts.first ?? "high")
        let projName = project ?? activeProject ?? selectedProject ?? allProjects.first ?? "Workspace"

        if activeProfile.isDemo {
            let newId = DirectChatDateParser.makeHex32RequestId()
            let composed = ComposerAttachmentStore.composeSubmission(text: trimmed, attachments: attachments)
            let thread = AgentChatThread(
                id: newId,
                title: String(composed.title.prefix(64)),
                projectName: projName,
                branch: "toolroll/chat-\(newId.prefix(8))",
                provider: chosenProvider,
                modelId: chosenModel,
                messages: [
                    AgentChatMessage(role: .user, text: composed.combinedMessage),
                    AgentChatMessage(
                        role: .assistant,
                        text: "Demo mode: in a live local Toolroll install, this starts an isolated local git clone (`toolroll/chat-\(newId.prefix(8))`) and streams \(chosenProvider.displayName) over SSE.",
                        tools: [AgentChatToolEvent(name: "Clone", detail: "isolated local repo", status: "done")]
                    ),
                ]
            )
            chatThreads.insert(thread, at: 0)
            selectChatThread(thread.id)
            return .sent
        }

        guard let client = sender.client, isLocalSession else {
            let reason = directChatProblem ?? "Connect to your local Toolroll engine to start a chat."
            if requestID == nil { notice = WorkbenchNotice(kind: .refusal, message: reason) }
            return .failed(reason)
        }

        let resolvedProject = localFolderPath(for: projName)
            ?? projectsRead?.projects.first(where: { $0.name.caseInsensitiveCompare(projName) == .orderedSame })?.path
            ?? terminalsResponse?.projects.first(where: { $0.name.caseInsensitiveCompare(projName) == .orderedSame })?.path
            ?? projName

        let chat = UnsentChat(project: resolvedProject, provider: chosenProvider, modelId: chosenModel, effort: chosenEffort)
        if SecretText.command(trimmed) != nil || SecretText.mayHoldKey(trimmed) {
            sendChatMessage(threadId: keepUnsent(chat, in: projName, text: trimmed, attachments: attachments, chats: chats))
            return .moved
        }
        let composed = ComposerAttachmentStore.composeSubmission(text: trimmed, attachments: attachments)
        let request = requestID ?? DirectChatDateParser.makeHex32RequestId()
        let initialPrompt = composed.combinedMessage.isEmpty ? trimmed : composed.combinedMessage
        let firstLine = initialPrompt.components(separatedBy: .newlines).first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? initialPrompt
        let optimisticTitle = String(firstLine.prefix(64))

        let tempId = "pending-\(DirectChatDateParser.makeHex32RequestId())"
        let optimisticThread = AgentChatThread(
            id: tempId,
            title: optimisticTitle.isEmpty ? "New chat" : optimisticTitle,
            projectName: projName,
            branch: "Preparing clone…",
            provider: chosenProvider,
            modelId: chosenModel,
            posture: DirectChatPosture.defaultFor(chosenProvider),
            running: true,
            lastStatus: "running",
            messages: [
                AgentChatMessage(role: .user, text: initialPrompt),
                AgentChatMessage(
                    id: "\(tempId)-assistant",
                    role: .assistant,
                    text: "",
                    tools: [
                        AgentChatToolEvent(
                            id: "setup-workspace",
                            ordinal: 1,
                            name: "Workspace",
                            detail: "Creating isolated local clone…",
                            status: "running"
                        )
                    ],
                    isStreaming: true,
                    status: "running"
                ),
            ]
        )
        if !fromHome {
            chatThreads.insert(optimisticThread, at: 0)
            runningChatThreadIds.insert(tempId)
            selectChatThread(tempId)
        }
        maybePromptBackgroundOnFirstChat()

        do {
            let started = try await client.startDirectChat(
                project: resolvedProject,
                prompt: initialPrompt,
                provider: chosenProvider,
                modelId: chosenModel,
                effort: chosenEffort,
                requestId: request
            )
            guard started.ok, let threadId = started.threadId, !threadId.isEmpty, started.turnId?.isEmpty == false else {
                throw ToolrollClientError.refused(started.error ?? "Could not start chat.")
            }

            let images = attachments.filter { $0.kind == .image }
            if !images.isEmpty {
                do {
                    try await uploadImageAttachments(images, to: threadId, client: client)
                } catch {
                    if fromHome { return .failed("Chat started. " + error.localizedDescription) }
                    var draft = chats.drafts[tempId] ?? ComposerDraft()
                    draft.attachments.append(contentsOf: images)
                    draft.failQueue(error.localizedDescription)
                    chats.drafts[tempId] = draft
                }
            }
            if let draft = chats.drafts.removeValue(forKey: tempId) { chats.drafts[threadId] = draft }
            let wasSelected = chats.selected == tempId || (fromHome && chats.selected == nil && selectedTaskId == nil)
            await showStartedChat(threadId, for: tempId, selecting: wasSelected, in: chats, client: client)
            return .sent
        } catch let pasted as PastedSecret {
            chats.threads.removeAll { $0.id == tempId }
            chats.running.remove(tempId)
            let id = keepUnsent(chat, in: projName, text: trimmed, attachments: attachments, chats: chats)
            chats.drafts[id]?.hold()
            chats.secrets(in: id).ask(pasted, draft: trimmed, version: chats.drafts[id]?.version, sent: initialPrompt, request: request)
            return .moved
        } catch {
            let err = error.localizedDescription
            if let idx = chats.threads.firstIndex(where: { $0.id == tempId }) {
                chats.threads[idx].running = false
                chats.threads[idx].lastStatus = "failed"
                if let mIdx = chats.threads[idx].messages.lastIndex(where: { $0.role == .assistant }) {
                    chats.threads[idx].messages[mIdx].isStreaming = false
                    chats.threads[idx].messages[mIdx].isError = true
                    chats.threads[idx].messages[mIdx].text = err
                }
            }
            chats.running.remove(tempId)
            chats.drafts[tempId]?.failQueue(err)
            if requestID == nil, self.chats === chats { notice = WorkbenchNotice(kind: .refusal, message: err) }
            return .failed(err)
        }
    }

    func showStartedChat(_ threadId: String, for tempId: String, selecting: Bool, in chats: AccountChats, client: ToolrollClient) async {
        chats.threads.removeAll { $0.id == tempId }
        chats.running.remove(tempId)
        chats.running.insert(threadId)

        if let detail = try? await client.fetchDirectChatDetail(threadId: threadId) {
            let realThread = AgentChatThread(detail: detail)
            chats.threads.removeAll { $0.id == threadId }
            chats.threads.insert(realThread, at: 0)
            if self.chats === chats, self.client === client, detail.thread.id == threadId {
                chatThreadDiffs[threadId] = AgentChatGitDiff(dto: detail.diff)
            }
            if realThread.running {
                chats.running.insert(threadId)
            } else {
                chats.running.remove(threadId)
            }
        } else if self.chats === chats {
            await refreshDirectChats(pushed: true)
        }

        if selecting {
            chats.selected = threadId
            restartSSE()
        }
        ensureDirectChatPolling()
    }

    @discardableResult
    public func sendChatMessage(threadId: String) -> Task<Void, Never>? {
        guard let thread = chatThreads.first(where: { $0.id == threadId }), readyToSend(in: threadId) else { return nil }
        let running = runningChatThreadIds.contains(threadId) || thread.running
        let turn = thread.messages.last.flatMap { running && $0.isStreaming && !threadId.hasPrefix("pending-") ? $0.turnID : nil }
        guard let sent = chatReplyDrafts[threadId]?.begin(running: running, turn: turn) else {
            ensureDirectChatPolling()
            return nil
        }
        return deliverChatMessage(threadId: threadId, sent: sent)
    }

    func finishDemoTurboTurn(_ id: String) {
        runningChatThreadIds.remove(id)
        guard let message = chatThreads.first(where: { $0.id == id })?.messages.last,
              let sent = chatReplyDrafts[id]?.turnEnded(running: false, turn: message.turnID, status: message.status) else { return }
        deliverChatMessage(threadId: id, sent: sent)
    }

    @discardableResult
    func deliverChatMessage(threadId: String, sent: ComposerDraft.Submission, anyway: ChatSecrets.Question? = nil,
                            cut: ChatSecrets.Cut? = nil) -> Task<Void, Never>? {
        if activeProfile.isDemo, let idx = chatThreads.firstIndex(where: { $0.id == threadId }) {
            let composed = ComposerAttachmentStore.composeSubmission(text: sent.text, attachments: sent.attachments)
            chatThreads[idx].messages.append(AgentChatMessage(role: .user, text: composed.combinedMessage))
            chatThreads[idx].messages.append(AgentChatMessage(role: .assistant, text: "Demo reply recorded in isolated clone `\(chatThreads[idx].branch)`."))
            chatThreads[idx].updatedAt = Date()
            chatReplyDrafts[threadId]?.finish(sent, .sent)
            return nil
        }
        let chats = chats, unsent = chats.unsent[threadId]
        guard let client, isLocalSession, unsent != nil || !threadId.hasPrefix("pending-") else {
            chats.drafts[threadId]?.finish(sent, .failed("Connect to your local Toolroll engine to send a message."))
            return nil
        }

        return Task {
            var prompt = ""
            let request = anyway?.request ?? sent.key
            do {
                let secret = cut?.name.map { "/secret " + $0 } ?? SecretText.command(sent.text)?.text
                if let unsent {
                    prompt = anyway?.sent ?? ComposerAttachmentStore.composeSubmission(
                        text: SecretText.plainLines(sent.text), attachments: sent.attachments).combinedMessage
                    return try await startUnsent(unsent, in: threadId, sent: sent, prompt: secret ?? prompt, request: request,
                                                 anyway: anyway, cut: cut, chats: chats, client: client)
                }
                if let secret { return try await openSecretCard(in: threadId, sent: sent, command: secret, cut: cut, chats: chats, client: client) }
                if let anyway {
                    prompt = anyway.sent
                } else {
                    let images = sent.attachments.filter { $0.kind == .image }
                    let paths = try await uploadImageAttachments(images, to: threadId, client: client)
                    let other = sent.attachments.filter { $0.kind != .image }
                    prompt = [
                        SecretText.plainLines(sent.text).trimmingCharacters(in: .whitespacesAndNewlines),
                        paths.isEmpty ? "" : "Attached images in this workspace:\n" + paths.map { "- \($0)" }.joined(separator: "\n"),
                        ComposerAttachmentStore.formatContextBlock(for: other),
                    ].filter { !$0.isEmpty }.joined(separator: "\n\n")
                }
                guard self.client === client, !deletingChatThreadIds.contains(threadId) else {
                    throw ToolrollClientError.refused("The chat is no longer connected.")
                }
                let queueForTerminal = sessionView(for: threadId)?.open == true
                let reply = try await client.sendDirectChatMessage(
                    threadId: threadId,
                    prompt: prompt,
                    requestId: request,
                    expectedPredecessor: sent.expectedPredecessor,
                    queueIfRunning: queueForTerminal,
                    sendAnyway: anyway?.sendAnyway
                )
                chats.secrets(in: threadId).edited("")
                chats.drafts[threadId]?.finish(sent, .sent)
                guard self.client === client, self.chats === chats, !deletingChatThreadIds.contains(threadId) else { return }
                if reply.queued == true {
                    chats.queuedTerminalMessagesByThread[threadId] = reply.queuedFollowUp?.prompt ?? prompt
                } else if let slash = reply.slashCommand {
                    if slash.opensInTerminal == true {
                        if !isBottomTerminalOpen { toggleBottomTerminal() }
                    }
                    if slash.reviewPath != nil {
                        Task { await refreshLeadChat() }
                    }
                } else {
                    chats.running.insert(threadId)
                }
                ensureDirectChatPolling()
                await refreshDirectChatDetail(threadId: threadId)
            } catch let pasted as PastedSecret {
                chats.drafts[threadId]?.hold()
                let unchanged = chats.drafts[threadId]?.version == sent.version
                chats.drafts[threadId]?.keep(sent, problem: unchanged ? nil : pasted.words)
                chats.secrets(in: threadId).ask(pasted, draft: sent.text, version: sent.version, sent: prompt, request: request)
            } catch {
                if self.chats === chats { recordChatGitErrorIfRelevant(threadId: threadId, error: error.localizedDescription) }
                chats.drafts[threadId]?.finish(sent, .failed(error.localizedDescription))
            }
        }
    }

    @discardableResult
    func uploadImageAttachments(
        _ attachments: [ComposerAttachment],
        to threadId: String,
        client: ToolrollClient
    ) async throws -> [String] {
        var clonePaths: [String] = []
        for item in attachments where item.kind == .image {
            let url = URL(fileURLWithPath: item.path)
            guard let bytes = try? await AttachmentPreparation.shared.read(url, limit: 10 * 1024 * 1024), !bytes.isEmpty else {
                throw ToolrollClientError.refused("Couldn’t read \(item.displayName).")
            }
            let ext = URL(fileURLWithPath: item.path).pathExtension.lowercased()
            let mime: String? = switch ext {
            case "png": "image/png"
            case "jpg", "jpeg": "image/jpeg"
            case "webp": "image/webp"
            case "gif": "image/gif"
            default: nil
            }
            let filename = URL(fileURLWithPath: item.path).lastPathComponent
            try Task.checkCancellation()
            guard self.client === client else { throw ToolrollClientError.refused(Sender.accountChanged) }
            let res = try await client.attachDirectChatFile(
                threadId: threadId,
                filename: filename,
                mimeType: mime,
                data: bytes
            )
            guard res.ok, let rel = res.cloneRelativePath, !rel.isEmpty else {
                throw ToolrollClientError.refused(res.error ?? "Couldn’t upload \(item.displayName).")
            }
            clonePaths.append(rel)
        }
        return clonePaths
    }

    private func recordChatGitErrorIfRelevant(threadId: String, error: String) {
        let lower = error.lowercased()
        if lower.contains("repair") || lower.contains("config changed") || lower.contains("commondir") || lower.contains(".git pointer") {
            chatGitBindingErrors[threadId] = error
        }
    }

    private func stopDirectChat(_ id: String) async throws -> String? {
        guard let client, isLocalSession else { throw ToolrollClientError.refused(Self.chatNeedsThisMac) }
        let reply = try await client.stopDirectChat(threadId: id)
        if self.client === client { await refreshDirectChatDetail(threadId: id) }
        guard reply.ok else { throw ToolrollClientError.refused(reply.error ?? "Couldn’t stop this chat.") }
        return reply.said
    }

    private static let chatNeedsThisMac = "Nothing was sent. Connect to Toolroll on this Mac first."

    func actOnDirectChat(_ id: String, note: String?) async throws -> String {
        guard activeProfile.isDemo || client != nil && isLocalSession else { throw ToolrollClientError.refused(Self.chatNeedsThisMac) }
        guard let note else {
            if activeProfile.isDemo {
                stopChatThread(threadId: id)
                return "Stopped."
            }
            if chatReplyDrafts[id]?.isQueued == true { chatReplyDrafts[id]?.failQueue("You requested a stop.") }
            return try await stopDirectChat(id) ?? "Stopped."
        }
        let before = chatReplyDrafts[id]
        let again = before?.text == note && before?.attachments.isEmpty == true && before?.problem != nil
        guard again || before?.isEmpty != false else {
            throw ToolrollClientError.refused("There’s a draft in this chat. Check it before sending.")
        }
        if !again { chatReplyDrafts[id, default: ComposerDraft()].text = note }
        let sending = sendChatMessage(threadId: id)
        await sending?.value
        guard let draft = chatReplyDrafts[id], !draft.isEmpty else { return "Sent." }
        if draft.isQueued { return "Sends when this reply finishes." }
        if draft.isSending || pastedQuestion(in: id) != nil { throw ToolrollClientError.refused("Open the chat to finish sending this note.") }
        if sending == nil { chatReplyDrafts[id] = before }
        throw ToolrollClientError.refused(draft.problem ?? "The note wasn’t sent.")
    }

    public func stopChatThread(threadId: String) {
        if chatReplyDrafts[threadId]?.isQueued == true {
            chatReplyDrafts[threadId]?.failQueue("You requested a stop.")
        }
        if activeProfile.isDemo {
            runningChatThreadIds.remove(threadId)
            if let i = chatThreads.firstIndex(where: { $0.id == threadId }) {
                if chatThreads[i].pendingStep != nil { finishDemoStep(at: i, decision: nil) }
                chatThreads[i].running = false
            }
            return
        }
        guard client != nil, isLocalSession else { return }
        Task { [sender = sender] in
            do {
                let said = try await stopDirectChat(threadId)
                guard still(sender) != nil else { return }
                if let said { notice = WorkbenchNotice(kind: .info, message: said) }
            } catch {
                guard still(sender) != nil else { return }
                notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            }
        }
    }

    public var runningTaskCount: Int {
        workRowsResponse.rows.count { $0.status == .running }
    }

    public var hasActiveLocalWork: Bool {
        !runningChatThreadIds.isEmpty || runningTaskCount > 0
    }

    @discardableResult
    public func stopAllRunningWorkAndWait() async -> (ok: Bool, message: String?) {
        let chatsResult = await stopAllRunningChatsAndWait()
        guard let client, isLocalSession else {
            if hasActiveLocalWork {
                return (false, chatsResult.message ?? "Toolroll isn't connected locally, so running work couldn't be stopped.")
            }
            return chatsResult
        }
        let running = workRowsResponse.rows.filter { $0.status == .running }
        var firstError: String? = chatsResult.ok ? nil : chatsResult.message
        for row in running {
            do {
                let steps = try await client.fetchSteps(taskId: row.id)
                if let live = steps.liveRun {
                    _ = try await client.stopTask(taskId: steps.task.id, runId: live)
                }
            } catch {
                firstError = firstError ?? error.localizedDescription
            }
        }
        if !running.isEmpty {
            for _ in 0..<10 {
                if let rows = await rowsInOrder(client) {
                    applyWorkRows(rows)
                }
                if runningTaskCount == 0 { break }
                try? await Task.sleep(for: .milliseconds(400))
            }
        }
        if hasActiveLocalWork {
            let reason = firstError.map { " (\($0))" } ?? ""
            return (false, "Some work is still running and couldn't be stopped\(reason). Keep it running with Background Service or stop it before quitting.")
        }
        if let firstError {
            return (false, "Couldn't confirm all work stopped: \(firstError)")
        }
        return (true, nil)
    }

    @discardableResult
    public func stopAllRunningChatsAndWait() async -> (ok: Bool, message: String?) {
        cancelQueuedReplies()
        guard let client, isLocalSession else {
            if !runningChatThreadIds.isEmpty {
                return (false, "Toolroll isn't connected locally, so running chats couldn't be stopped.")
            }
            return (true, nil)
        }
        let ids = Array(runningChatThreadIds)
        var firstError: String? = nil
        for id in ids {
            do {
                _ = try await client.stopDirectChat(threadId: id)
            } catch {
                firstError = firstError ?? error.localizedDescription
            }
        }
        if !ids.isEmpty {
            for _ in 0..<10 {
                await refreshDirectChats(pushed: true)
                if runningChatThreadIds.isEmpty { break }
                try? await Task.sleep(for: .milliseconds(400))
            }
        }
        if !runningChatThreadIds.isEmpty {
            let reason = firstError.map { " (\($0))" } ?? ""
            return (false, "Some Direct Chats are still running and couldn't be stopped\(reason).")
        }
        if let firstError {
            return (false, "Couldn't confirm all chats stopped: \(firstError)")
        }
        return (true, nil)
    }

    public func agentName(for provider: AgentChatProvider) -> String {
        provider.displayName(serverLabel: agentsRead.agents.first(where: { $0.id == provider.rawValue })?.name)
    }

    public func updateChatThreadModel(threadId: String, provider: AgentChatProvider, modelId: String, effort: String? = nil) {
        setDefaultChatModel(provider: provider, modelId: modelId, effort: effort)
        let effectiveEffort = effort ?? defaultChatEffort
        if activeProfile.isDemo {
            if let idx = chatThreads.firstIndex(where: { $0.id == threadId }) {
                chatThreads[idx].provider = provider
                chatThreads[idx].providerLabel = nil
                chatThreads[idx].pickerProvider = nil
                chatThreads[idx].modelId = modelId
                chatThreads[idx].effort = effectiveEffort
                chatThreads[idx].posture = DirectChatPosture.defaultFor(provider)
            }
            return
        }
        guard let client, isLocalSession else { return }
        let isCurrentlyRunning = runningChatThreadIds.contains(threadId)
            || (chatThreads.first(where: { $0.id == threadId })?.running ?? false)
        if isCurrentlyRunning {
            queuedChatSwitchByThread[threadId] = (provider: provider, modelId: modelId, effort: effectiveEffort)
        } else {
            queuedChatSwitchByThread.removeValue(forKey: threadId)
        }
        Task { [sender = sender] in
            do {
                let res = try await client.updateDirectChatModel(
                    threadId: threadId,
                    provider: provider,
                    modelId: modelId,
                    effort: effectiveEffort
                )
                guard still(sender) != nil else { return }
                if !res.ok {
                    queuedChatSwitchByThread.removeValue(forKey: threadId)
                    notice = WorkbenchNotice(kind: .refusal, message: res.error ?? "Could not switch model.")
                    return
                }
                if !isCurrentlyRunning {
                    queuedChatSwitchByThread.removeValue(forKey: threadId)
                }
                await refreshDirectChatDetail(threadId: threadId)
            } catch {
                guard still(sender) != nil else { return }
                queuedChatSwitchByThread.removeValue(forKey: threadId)
                notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            }
        }
    }

    public func deleteChatThread(id: String, discardChanges: Bool = false, keepBranch: Bool = false) {
        if activeProfile.isDemo {
            chatThreads.removeAll { $0.id == id }
            chatThreadDiffs.removeValue(forKey: id)
            chatDeleteConfirmationThread = nil
            if selectedChatThreadId == id { selectedChatThreadId = nil }
            return
        }
        if chats.unsent[id] != nil { return chats.forgetUnsent(id) }
        guard let client, isLocalSession else { return }
        guard !deletingChatThreadIds.contains(id) else { return }

        let existingIndex = chatThreads.firstIndex(where: { $0.id == id })
        let existingThread = existingIndex.map { chatThreads[$0] }
        let existingDiff = chatThreadDiffs[id]
        let existingGitError = chatGitBindingErrors[id]
        let wasSelected = selectedChatThreadId == id

        if !discardChanges && !keepBranch,
           let thread = existingThread,
           !thread.running,
           thread.changedFilesCount > 0 || (existingDiff?.dirty == true) {
            chatDeleteConfirmationThread = thread
            return
        }

        let shouldOptimisticallyHide = discardChanges || keepBranch || (existingThread?.running != true)
        chatReplyDrafts[id]?.cancelQueue()
        detailVersions[id, default: 0] += 1
        appliedChatRead.removeValue(forKey: id)
        deletingChatThreadIds.insert(id)
        if chatDeleteConfirmationThread?.id == id {
            chatDeleteConfirmationThread = nil
        }
        if shouldOptimisticallyHide {
            chatThreads.removeAll { $0.id == id }
            chatThreadDiffs.removeValue(forKey: id)
            chatGitBindingErrors.removeValue(forKey: id)
            runningChatThreadIds.remove(id)
            if wasSelected {
                selectedChatThreadId = nil
            }
        }

        let chats = chats
        Task {
            do {
                let res = try await client.deleteDirectChat(threadId: id, discard: discardChanges, keepBranch: keepBranch)
                deletingChatThreadIds.remove(id)
                guard self.chats === chats else { return }
                if !res.ok {
                    if shouldOptimisticallyHide, let thread = existingThread {
                        if !chats.threads.contains(where: { $0.id == id }) {
                            let targetIndex = min(existingIndex ?? 0, chats.threads.count)
                            chats.threads.insert(thread, at: targetIndex)
                        }
                        if let existingDiff { chatThreadDiffs[id] = existingDiff }
                        if let existingGitError { chatGitBindingErrors[id] = existingGitError }
                        if thread.running { chats.running.insert(id) }
                        if wasSelected && chats.selected == nil {
                            chats.selected = id
                        }
                    }
                    if res.code == "unmerged_changes", let thread = existingThread ?? chats.threads.first(where: { $0.id == id }) {
                        chatDeleteConfirmationThread = thread
                        return
                    }
                    notice = WorkbenchNotice(kind: .refusal, message: res.error ?? "Could not delete chat.")
                    return
                }
                chatDeleteConfirmationThread = nil
                chats.threads.removeAll { $0.id == id }
                chatThreadDiffs.removeValue(forKey: id)
                chatGitBindingErrors.removeValue(forKey: id)
                chats.running.remove(id)
                if wasSelected {
                    if chats.selected == id {
                        chats.selected = nil
                    }
                    restartSSE()
                }
            } catch {
                deletingChatThreadIds.remove(id)
                guard self.chats === chats else { return }
                if shouldOptimisticallyHide, let thread = existingThread {
                    if !chats.threads.contains(where: { $0.id == id }) {
                        let targetIndex = min(existingIndex ?? 0, chats.threads.count)
                        chats.threads.insert(thread, at: targetIndex)
                    }
                    if let existingDiff { chatThreadDiffs[id] = existingDiff }
                    if let existingGitError { chatGitBindingErrors[id] = existingGitError }
                    if thread.running { chats.running.insert(id) }
                    if wasSelected && chats.selected == nil {
                        chats.selected = id
                    }
                }
                notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            }
        }
    }

    public func refreshChatDiff(threadId: String) async {
        await refreshDirectChatDetail(threadId: threadId)
    }

    func applyMainEditsToChat(threadId: String, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        if activeProfile.isDemo {
            if let idx = chatThreads.firstIndex(where: { $0.id == threadId }) {
                chatThreads[idx].mainDirtyFiles = []
            }
            notice = WorkbenchNotice(kind: .info, message: "Brought uncommitted changes into this chat's clone (demo).")
            return
        }
        guard let client = sender.client, isLocalSession else { return }
        do {
            let res = try await client.applyMainEditsToDirectChat(threadId: threadId)
            guard still(sender) != nil else { return }
            if !res.ok {
                let err = res.error ?? "Could not bring in uncommitted edits."
                recordChatGitErrorIfRelevant(threadId: threadId, error: err)
                notice = WorkbenchNotice(kind: .refusal, message: err)
                return
            }
            chatGitBindingErrors.removeValue(forKey: threadId)
            notice = WorkbenchNotice(kind: .info, message: res.said ?? "Brought uncommitted changes into this chat.")
            await refreshDirectChatDetail(threadId: threadId)
        } catch {
            guard still(sender) != nil else { return }
            recordChatGitErrorIfRelevant(threadId: threadId, error: error.localizedDescription)
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func dismissMainDirtyNotice(threadId: String) {
        if let idx = chatThreads.firstIndex(where: { $0.id == threadId }) {
            chatThreads[idx].mainDirtyFiles = []
        }
    }

    func repairChatGitBinding(threadId: String, from sender: Sender) async {
        guard let client = still(sender)?.client, isLocalSession else { return }
        do {
            let res = try await client.repairDirectChatGit(threadId: threadId)
            guard still(sender) != nil else { return }
            if !res.ok {
                notice = WorkbenchNotice(kind: .refusal, message: res.error ?? "Could not repair workspace git binding.")
                return
            }
            chatGitBindingErrors.removeValue(forKey: threadId)
            notice = WorkbenchNotice(kind: .info, message: res.said ?? "Workspace git binding repaired.")
            await refreshDirectChatDetail(threadId: threadId)
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func openChatShipSheet(threadId: String) async {
        guard !isExecutingChatShip else { return }
        chatShip = ChatShip(threadId: threadId, client: client)
        chatShipError = nil
        chatShipPreview = nil
        isChatShipSheetOpen = true
        await reloadChatShipPreview(mode: nil, title: nil, goal: nil)
    }

    private func closeChatShip() {
        isChatShipSheetOpen = false
        chatShip = nil
        isLoadingChatShipPreview = false
        isExecutingChatShip = false
        chatShipPreview = nil
        chatShipError = nil
    }

    public func reloadChatShipPreview(mode: String?, title: String?, goal: String?) async {
        guard let shown = chatShip else { return }
        let threadId = shown.threadId
        isLoadingChatShipPreview = true
        chatShipError = nil
        defer { if chatShip?.id == shown.id { isLoadingChatShipPreview = false } }

        if activeProfile.isDemo {
            let thread = chatThreads.first(where: { $0.id == threadId })
            let files = chatThreadDiffs[threadId]?.changedFiles ?? ["AgentChatView.swift"]
            let chosenMode = mode ?? "ship"
            chatShipPreview = DirectChatShipPreview(
                threadId: threadId,
                mode: chosenMode,
                canAutoMerge: true,
                autoMergeReason: nil,
                termsDigest: DirectChatDateParser.makeHex32RequestId(),
                title: title ?? thread?.title ?? "Changes from Direct Chat",
                goal: goal ?? "Ship verified changes from Direct Chat.",
                baseSha: "19c35fa4",
                branch: chosenMode == "keep-branch" ? "\(thread?.branch ?? "toolroll/chat-demo")-1" : (thread?.branch ?? "toolroll/chat-demo"),
                changedFiles: files,
                checkCommand: "npm test",
                githubRepo: "acme/toolroll",
                githubBase: "main",
                mergeSummary: chosenMode == "ship"
                    ? "Freezes a snapshot commit, runs npm test, opens a PR into acme/toolroll (main), and merges automatically once checks pass on this exact commit."
                    : "Freezes a snapshot commit and saves local branch without pushing."
            )
            return
        }

        guard let client = shown.client, isLocalSession else {
            chatShipError = "Connect to your local Toolroll engine to ship."
            return
        }
        do {
            let preview = try await client.previewDirectChatShip(
                threadId: threadId,
                mode: mode,
                title: title,
                goal: goal
            )
            guard chatShip?.id == shown.id else { return }
            guard preview.threadId == threadId, !preview.termsDigest.isEmpty,
                  preview.mode == "ship" || preview.mode == "keep-branch" else {
                chatShipError = "Couldn’t verify this preview. Try again."
                return
            }
            chatShipPreview = preview
            chatGitBindingErrors.removeValue(forKey: threadId)
        } catch {
            guard chatShip?.id == shown.id else { return }
            recordChatGitErrorIfRelevant(threadId: threadId, error: error.localizedDescription)
            chatShipError = error.localizedDescription
        }
    }

    func executeChatShip(mode: String, title: String, goal: String, password: String) async -> ApprovalReply {
        guard let shown = chatShip, let preview = chatShipPreview else { return .reconnected }
        let threadId = shown.threadId
        isExecutingChatShip = true
        chatShipError = nil
        defer { if chatShip?.id == shown.id { isExecutingChatShip = false } }

        if activeProfile.isDemo {
            let ship = DirectChatShipSummary(
                id: preview.termsDigest,
                seq: 1,
                mode: mode,
                branch: preview.branch,
                candidateSha: "f4a8c912deadbeef",
                state: mode == "ship" ? "armed" : "kept",
                taskId: mode == "ship" ? "dc-\(preview.termsDigest.prefix(8))" : nil,
                prUrl: nil,
                detail: nil,
                createdAt: ISO8601DateFormatter().string(from: Date()),
                stateAt: ISO8601DateFormatter().string(from: Date())
            )
            if let idx = chatThreads.firstIndex(where: { $0.id == threadId }) {
                chatThreads[idx].ships.insert(ship, at: 0)
            }
            isChatShipSheetOpen = false
            notice = WorkbenchNotice(kind: .info, message: mode == "ship" ? "Shipped snapshot — verifying checks (demo)." : "Saved branch \(preview.branch) (demo).")
            return .done("")
        }

        guard shown.client === self.client else {
            closeChatShip()
            notice = WorkbenchNotice(kind: .refusal, message: Self.reconnectedWords)
            return .reconnected
        }
        guard let client = shown.client, isLocalSession else {
            let words = "Connect to your local Toolroll engine to ship."
            chatShipError = words
            return .refused(words)
        }
        do {
            let res = try await client.executeDirectChatShip(
                threadId: threadId,
                mode: mode,
                termsDigest: preview.termsDigest,
                title: title,
                goal: goal,
                password: password.isEmpty ? nil : password
            )
            guard chatShip?.id == shown.id else { return res.ok ? .done("") : .reconnected }
            if !res.ok {
                if res.code == "terms_changed" {
                    await reloadChatShipPreview(mode: mode, title: title, goal: goal)
                    guard chatShip?.id == shown.id else { return .reconnected }
                    let words = res.error ?? "The changes were updated. Review them again."
                    chatShipError = words
                    return .refused(words)
                }
                let err = res.error ?? "Could not ship chat."
                recordChatGitErrorIfRelevant(threadId: threadId, error: err)
                chatShipError = err
                return Self.untypedReply(err)
            }
            isChatShipSheetOpen = false
            notice = WorkbenchNotice(kind: .info, message: res.said ?? "Shipped.")
            await refreshDirectChatDetail(threadId: threadId)
            if let rows = await rowsInOrder(client), self.client === client {
                applyWorkRows(rows)
            }
            return .done("")
        } catch {
            guard chatShip?.id == shown.id else { return .reconnected }
            let words = error.localizedDescription
            recordChatGitErrorIfRelevant(threadId: threadId, error: words)
            chatShipError = words
            return approvalReply(to: error, on: Pressed(client: client))
        }
    }

    func cancelChatShip(threadId: String, shipId: String, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        if activeProfile.isDemo {
            if let idx = chatThreads.firstIndex(where: { $0.id == threadId }),
               let sIdx = chatThreads[idx].ships.firstIndex(where: { $0.id == shipId }) {
                let s = chatThreads[idx].ships[sIdx]
                chatThreads[idx].ships[sIdx] = DirectChatShipSummary(
                    id: s.id, seq: s.seq, mode: s.mode, branch: s.branch, candidateSha: s.candidateSha,
                    state: "cancelled", taskId: s.taskId, prUrl: s.prUrl, detail: "Cancelled by owner.",
                    createdAt: s.createdAt, stateAt: ISO8601DateFormatter().string(from: Date())
                )
            }
            return
        }
        guard let client = sender.client, isLocalSession else { return }
        do {
            let res = try await client.cancelDirectChatShip(threadId: threadId, shipId: shipId)
            guard still(sender) != nil else { return }
            if !res.ok {
                notice = WorkbenchNotice(kind: .refusal, message: res.error ?? "Could not cancel Ship.")
                return
            }
            notice = WorkbenchNotice(kind: .info, message: res.said ?? "Auto-merge cancelled.")
            await refreshDirectChatDetail(threadId: threadId)
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func loadDirectChatArtifactData(for artifact: DirectChatArtifact) async -> Data? {
        if let cached = chatArtifactImages[artifact.url] {
            return cached
        }
        if activeProfile.isDemo {
            chatArtifactImages[artifact.url] = DemoFixtures.demoArtifactPngData
            return DemoFixtures.demoArtifactPngData
        }
        guard let client, isLocalSession else { return nil }
        let session = pageSessionID
        if let bytes = try? await client.fetchDirectChatArtifactData(urlPath: artifact.url), !bytes.isEmpty,
           self.client === client, pageSessionID == session, !Task.isCancelled, NSImage(data: bytes) != nil {
            chatArtifactImages[artifact.url] = bytes
            return bytes
        }
        return nil
    }

    public func promoteChatToTask(threadId: String) async {
        await openChatShipSheet(threadId: threadId)
    }

    @discardableResult
    public func refreshLocalDiscovery() -> Task<Void, Never>? {
        guard !activeProfile.isDemo else { return nil }
        return Task.detached(priority: .utility) {
            let repos = LocalWorkspaceDiscovery.scanGitRepositories(limit: 40)
            await MainActor.run { [weak self] in
                guard let self, !self.activeProfile.isDemo else { return }
                self.discoveredGitRepos = repos
            }
        }
    }

    func loadCliHistory() {
        guard isLocalSession, !activeProfile.isDemo else { return }
        let generation = terminalStore.sessionGeneration
        Task {
            let threads = await Task.detached(priority: .utility) { LocalWorkspaceDiscovery.scanCliThreads() }.value
            guard isLocalSession, generation == terminalStore.sessionGeneration else { return }
            localCliThreads = threads
        }
    }

    public func selectCliThread(_ thread: LocalCliThread) {
        guard isLocalSession, !activeProfile.isDemo, localCliThreads.contains(thread) else { return }
        openWorkHome()
        selectedCliThreadId = thread.id
    }

    func continueCliThreadAsTask(_ thread: LocalCliThread, from sender: Sender) async {
        guard still(sender) != nil else { return }
        if let path = thread.projectPath,
           !allProjects.contains(where: { $0.caseInsensitiveCompare(thread.projectName) == .orderedSame }) {
            await addLocalProject(path: path, from: sender)
            guard still(sender) != nil else { return }
        } else {
            activeProject = thread.projectName
        }
        pendingComposerDraft = "Continue \(thread.provider.displayName) thread (\(thread.sessionId.prefix(8))): \(thread.title)"
        selectedCliThreadId = nil
        isComposingNewWork = true
        workspaceMode = .workbench
    }

    var worktreeSetupModel: (provider: String, model: String) {
        let buildCurrent = modelsRead.roles.first(where: { $0.key == "build" })?.current ?? ""
        let parts = buildCurrent.split(separator: "|", maxSplits: 1).map(String.init)
        let provider = parts.count == 2 ? parts[0] : "claude"
        let model = parts.count == 2 ? parts[1] : AgentChatProvider.claude.defaultModelId
        return (provider, model)
    }

    public func approveProjectWorktreeSetup(repoPath: String, command: String, password: String) async -> Bool {
        await approveProjectWorktreeSetup(repoPath: repoPath, command: command, password: password, on: pressed).problem == nil
    }

    func approveProjectWorktreeSetup(repoPath: String, command: String, password: String, on pressed: Pressed) async -> ApprovalReply {
        guard isCurrent(pressed) else { return .reconnected }
        let cleanCmd = command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanCmd.isEmpty else {
            let msg = "Enter a setup command first."
            notice = WorkbenchNotice(kind: .refusal, message: msg)
            return .refused(msg)
        }
        guard let client = pressed.client, !activeProfile.isDemo else {
            let msg = "Saved worktree setup (demo)."
            notice = WorkbenchNotice(kind: .info, message: msg)
            return .done(msg)
        }
        let (provider, model) = worktreeSetupModel

        busyLabel = "Approving setup…"
        defer { busyLabel = nil }
        do {
            let reply = try await client.approveProjectWorktreeSetup(
                repo: repoPath,
                provider: provider,
                model: model,
                command: cleanCmd,
                password: password
            )
            if isCurrent(pressed) { notice = WorkbenchNotice(kind: .info, message: reply) }
            return .done(reply)
        } catch {
            let reply = approvalReply(to: error, on: pressed)
            if case .refused(let words) = reply { notice = WorkbenchNotice(kind: .refusal, message: words) }
            return reply
        }
    }

    public func toggleInspector(tab: InspectorTab) {
        if isInspectorVisible && inspectorTab == tab {
            isInspectorVisible = false
        } else {
            if tab == .terminal {
                openInspectorTerminalForCurrentContext()
                return
            }
            inspectorTab = tab
            isInspectorVisible = true
            if tab == .artifact {
                syncTaskArtifacts()
            }
        }
    }

    public func syncTaskArtifacts() {
        var virtuals: [WorkbenchArtifact] = []

        if let cards = stepCards {
            var md: [String] = []
            md.append("# \(cards.task.title)")
            var metaParts: [String] = ["Task `\(cards.task.id)`"]
            if let proj = cards.task.project, !proj.isEmpty { metaParts.append("Project `\(proj)`") }
            if let st = cards.task.state, !st.isEmpty { metaParts.append("State **\(st)**") }
            md.append("> " + metaParts.joined(separator: " · "))

            if let headline = cards.headline, !headline.isEmpty {
                md.append(headline)
            }

            if !cards.cards.isEmpty {
                md.append("## Execution Steps")
                md.append("| Step | State | Agent | Notes |")
                md.append("| :--- | :--- | :--- | :--- |")
                for c in cards.cards {
                    let agentStr = c.agent.map { a in [a.provider, a.model].compactMap { $0 }.joined(separator: " / ") } ?? "—"
                    let note = c.sentence.replacingOccurrences(of: "|", with: "\\|")
                    md.append("| **\(c.label)** | `\(c.state)` | \(agentStr) | \(note) |")
                }
            }

            let termsCards = cards.cards.compactMap { c -> (String, StepTerms)? in
                guard let t = c.terms, (!t.rows.isEmpty || !t.warnings.isEmpty || t.summary != nil) else { return nil }
                return (c.label, t)
            }
            if !termsCards.isEmpty {
                md.append("## Plan & Scope")
                for (label, terms) in termsCards {
                    md.append("### \(label)\(terms.revision.map { " (\($0))" } ?? "")")
                    if let summary = terms.summary, !summary.isEmpty {
                        md.append("> \(summary)")
                    }
                    for row in terms.rows {
                        md.append("- **\(row.label):** \(row.words)")
                        for line in row.lines where !line.isEmpty {
                            md.append("  - \(line)")
                        }
                    }
                    if !terms.warnings.isEmpty {
                        md.append("### Warnings")
                        for w in terms.warnings {
                            md.append("- \(w)")
                        }
                    }
                }
            }

            if let diff = diffResponse, !diff.files.isEmpty {
                md.append("## Changed Files (\(diff.files.count))")
                md.append("| File | Additions | Deletions |")
                md.append("| :--- | :--- | :--- |")
                for f in diff.files {
                    md.append("| `\(f.path)` | `+\(f.added ?? 0)` | `-\(f.removed ?? 0)` |")
                }
            }

            if let fail = cards.failure {
                md.append("## Failure Report")
                md.append("> \(fail.line)")
            }

            if let stopped = cards.planStopped {
                md.append("## Plan Stopped")
                md.append("> \(stopped.line)")
                if let probs = stopped.problems {
                    for p in probs { md.append("- \(p)") }
                }
            }

            let doc = WorkbenchArtifact(
                id: "task-brief::\(cards.task.id)",
                title: "Task Plan",
                subtitle: "Artifact · \(cards.task.id)",
                markdown: md.joined(separator: "\n\n"),
                filePath: nil,
                isPinnedVirtual: true
            )
            virtuals.append(doc)
        }

        let fileTabs = openArtifacts.filter { !$0.isPinnedVirtual }
        openArtifacts = virtuals + fileTabs
        if activeArtifactId == nil || !openArtifacts.contains(where: { $0.id == activeArtifactId }) {
            activeArtifactId = openArtifacts.first?.id
        }
    }

    public func openTaskArtifact() {
        syncTaskArtifacts()
        if let first = openArtifacts.first(where: { $0.isPinnedVirtual }) {
            activeArtifactId = first.id
        }
        inspectorTab = .artifact
        isInspectorVisible = true
    }

    public func openMarkdownArtifact(path: String) {
        guard !activeProfile.isDemo else { return }
        let url = URL(fileURLWithPath: path)
        guard let content = try? String(contentsOf: url, encoding: .utf8) else {
            notice = WorkbenchNotice(kind: .refusal, message: "Could not read \(url.lastPathComponent).")
            return
        }
        let id = "file::\(url.path)"
        let title = url.deletingPathExtension().lastPathComponent
        let subtitle = "Artifact · \(url.path)"
        let doc = WorkbenchArtifact(
            id: id,
            title: title,
            subtitle: subtitle,
            markdown: content,
            filePath: url.path,
            isPinnedVirtual: false
        )
        if let idx = openArtifacts.firstIndex(where: { $0.id == id }) {
            openArtifacts[idx] = doc
        } else {
            openArtifacts.append(doc)
        }
        activeArtifactId = id
        inspectorTab = .artifact
        isInspectorVisible = true
    }

    public func reloadArtifactFile(id: String) {
        guard !activeProfile.isDemo else { return }
        guard let idx = openArtifacts.firstIndex(where: { $0.id == id }),
              let path = openArtifacts[idx].filePath,
              let content = try? String(contentsOfFile: path, encoding: .utf8)
        else { return }
        let old = openArtifacts[idx]
        openArtifacts[idx] = WorkbenchArtifact(
            id: old.id,
            title: old.title,
            subtitle: old.subtitle,
            markdown: content,
            filePath: path,
            isPinnedVirtual: false
        )
    }

    public func closeArtifact(id: String) {
        openArtifacts.removeAll { $0.id == id }
        if activeArtifactId == id {
            activeArtifactId = openArtifacts.first?.id
        }
    }

    public func pickAndOpenMarkdownArtifact() {
        guard !activeProfile.isDemo else { return }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = false
        panel.allowedContentTypes = [.plainText]
        panel.prompt = "Open Artifact"
        panel.message = "Choose a Markdown or text artifact to open in the right pane"
        if let root = canvasProjectRoot ?? (selectedProject.flatMap { resolveLocalProjectRoot(for: $0) }) {
            panel.directoryURL = URL(fileURLWithPath: root)
        }
        if panel.runModal() == .OK, let url = panel.url {
            openMarkdownArtifact(path: url.path)
        }
    }

    public func discoverProjectMarkdownFiles() -> [URL] {
        let targetProj = selectedProject ?? selectedRow?.project ?? canvasProjectName
        guard !targetProj.isEmpty,
              let root = resolveLocalProjectRoot(for: targetProj)
        else { return [] }
        let fm = FileManager.default
        var results: [URL] = []
        let candidates = [root, "\(root)/docs", "\(root)/docs/adr"]
        for dir in candidates {
            guard let items = try? fm.contentsOfDirectory(at: URL(fileURLWithPath: dir), includingPropertiesForKeys: nil) else { continue }
            for u in items where u.pathExtension.lowercased() == "md" {
                results.append(u)
            }
        }
        return Array(results.sorted { $0.lastPathComponent < $1.lastPathComponent }.prefix(14))
    }

    public func goBack() async {
        guard let prev = backStack.popLast() else { return }
        forwardStack.append(isComposingNewWork ? nil : selectedTaskId)
        if let taskId = prev {
            isComposingNewWork = false
            await selectTask(taskId, recordHistory: false)
        } else {
            isComposingNewWork = true
        }
    }

    public func goForward() async {
        guard let next = forwardStack.popLast() else { return }
        backStack.append(isComposingNewWork ? nil : selectedTaskId)
        if let taskId = next {
            isComposingNewWork = false
            await selectTask(taskId, recordHistory: false)
        } else {
            isComposingNewWork = true
        }
    }

    public func pickAndAddLocalFolder() {
        guard !activeProfile.isDemo else { return }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Add Project"
        panel.message = "Choose a local Git repository folder to add to Toolroll"
        if panel.runModal() == .OK, let url = panel.url {
            Task { [sender = sender] in await addLocalProject(path: url.path, from: sender) }
        }
    }

    public func localFolderPath(for projectName: String) -> String? {
        guard !activeProfile.isDemo else { return nil }
        if let direct = resolveLocalProjectRoot(for: projectName) {
            return direct
        }
        return discoveredGitRepos.first(where: { $0.name.caseInsensitiveCompare(projectName) == .orderedSame })?.path
    }

    public func cancelPendingLeadProjectResume() {
        chats.pendingLeadResumePrompt = nil
        returnToLeadAfterProjectAdd = false
    }

    private func waitForConnectedProject(_ folderName: String, path folderPath: String, client: ToolrollClient) async {
        let targetPath = URL(fileURLWithPath: folderPath).standardizedFileURL.path.lowercased()
        for _ in 0..<8 {
            let read = try? await client.fetchProjects()
            guard self.client === client else { return }
            if let fetched = read {
                projectsRead = fetched
                let found = fetched.projects.contains { proj in
                    proj.name.caseInsensitiveCompare(folderName) == .orderedSame
                        || URL(fileURLWithPath: proj.path).standardizedFileURL.path.lowercased() == targetPath
                }
                if found {
                    return
                }
            }
            try? await Task.sleep(nanoseconds: 350_000_000)
        }
    }

    func finishLocalProjectAdd(folderName: String, folderPath: String, reply: String, from sender: Sender) async {
        guard let sender = still(sender), let client = sender.client else { return }
        let shouldReturnToLead = returnToLeadAfterProjectAdd || (isShowingWorkHome && preferredOrchestrationMode == "lead")
        let resumePrompt = sender.chats.pendingLeadResumePrompt
        sender.chats.pendingLeadResumePrompt = nil
        returnToLeadAfterProjectAdd = false

        activeProject = folderName
        notice = WorkbenchNotice(kind: .info, message: reply)
        await waitForConnectedProject(folderName, path: folderPath, client: client)
        if still(sender) != nil { await refreshAll() }

        if shouldReturnToLead {
            if still(sender) != nil {
                isSetupOpen = false
                openLeadCanvas()
                await refreshLeadChat()
            }
            guard let sender = still(sender) else {
                sender.chats.pendingLeadResumePrompt = resumePrompt
                return
            }
            if let resumePrompt, !resumePrompt.isEmpty {
                let continuation = "I just connected the \(folderName) project (\(folderPath)). Please continue with my previous request:\n\n\(resumePrompt)"
                _ = await sendLeadMessage(continuation, from: sender)
            }
        }
    }

    func addLocalProject(path folderPath: String, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        busyLabel = "Adding project…"
        defer { busyLabel = nil }
        let folderName = (folderPath as NSString).lastPathComponent
        if activeProfile.isDemo {
            notice = WorkbenchNotice(kind: .info, message: "Connect a workspace to add a folder.")
            return
        }
        guard let client = sender.client else { return }
        do {
            let reply = try await client.openLocalProject(path: folderPath)
            await finishLocalProjectAdd(folderName: folderName, folderPath: folderPath, reply: reply, from: sender)
        } catch {
            guard still(sender) != nil else { return }
            let message = error.localizedDescription
            let lower = message.lowercased()
            let outsideProjectsRoot = lower.contains("projects folder") || lower.contains("signed in with a password")
            if isLocalSession && outsideProjectsRoot {
                do {
                    let cliReply = try await LocalDaemonBootstrapper.addLocalRepositoryViaCLI(path: folderPath)
                    await finishLocalProjectAdd(folderName: folderName, folderPath: folderPath, reply: cliReply, from: sender)
                    return
                } catch {
                    guard still(sender) != nil else { return }
                    cancelPendingLeadProjectResume()
                    notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
                    return
                }
            }
            cancelPendingLeadProjectResume()
            notice = WorkbenchNotice(kind: .refusal, message: message)
        }
    }

    public func registeredProjectName(forFolderURL url: URL) -> String? {
        guard !activeProfile.isDemo else { return nil }
        let targetPath = url.standardizedFileURL.path.lowercased()
        if let matched = (projectsRead?.projects ?? []).first(where: {
            URL(fileURLWithPath: $0.path).standardizedFileURL.path.lowercased() == targetPath
        }) {
            return matched.name
        }
        let folderName = url.lastPathComponent
        if !folderName.isEmpty,
           let matchedByName = allProjects.first(where: { $0.caseInsensitiveCompare(folderName) == .orderedSame }),
           let resolved = localFolderPath(for: matchedByName),
           URL(fileURLWithPath: resolved).standardizedFileURL.path.lowercased() == targetPath {
            return matchedByName
        }
        return nil
    }

    func confirmDroppedProjectFolder(_ url: URL, from sender: Sender) async {
        guard still(sender) != nil, !activeProfile.isDemo else { return }
        pendingDroppedFolderURL = nil
        if let existing = registeredProjectName(forFolderURL: url) {
            selectedProject = existing
            activeProject = existing
            notice = WorkbenchNotice(kind: .info, message: "Switched project to \(existing).")
            await refreshLeadChat()
            return
        }
        await addLocalProject(path: url.standardizedFileURL.path, from: sender)
        guard still(sender) != nil else { return }
        let folderName = url.lastPathComponent
        if !folderName.isEmpty {
            selectedProject = folderName
            activeProject = folderName
        }
    }

    public func attachDroppedFolderAsContext(_ url: URL) {
        guard !activeProfile.isDemo else { return }
        pendingDroppedFolderURL = nil
        if let att = ComposerAttachmentStore.makeAttachment(for: url.standardizedFileURL) {
            appendUniqueAttachments([att], to: &workDraftAttachments)
        }
    }

    public func dismissDroppedProjectFolder() {
        pendingDroppedFolderURL = nil
    }

    func selectModel(value: String, label: String, forRoleKey roleKey: String, from sender: Sender) async {
        guard still(sender) != nil else { return }
        var fields: [String: String] = [:]
        if roleKey == "all" {
            for role in modelsRead.roles {
                fields[role.key] = value
            }
            fields["plan-strong"] = "clear"
            fields["build-strong"] = "clear"
            fields["build-light"] = "clear"
            fields["review-strong"] = "clear"
        } else {
            fields[roleKey] = value
            switch roleKey {
            case "plan":
                fields["plan-strong"] = "clear"
            case "review":
                fields["review-strong"] = "clear"
            default:
                break
            }
        }
        await submitModelFields(fields, friendlyLabel: label, from: sender)
    }

    func applyModelPreset(_ preset: AgentPreset, from sender: Sender) async {
        await submitModelFields(preset.fields, friendlyLabel: preset.name, from: sender)
    }

    private(set) var runtimeInventory: [CLIRuntime] = []
    private(set) var versionsUnavailable = false
    @ObservationIgnored private var runtimeRead = 0

    func loadRuntimeInventory() async {
        guard let client, !activeProfile.isDemo else { return }
        runtimeRead += 1
        let ticket = runtimeRead
        let inventory: [CLIRuntime]?
        if let runtimes = modelsRead.runtimes { inventory = runtimes }
        else { inventory = try? await client.runtimeInventory() }
        guard ticket == runtimeRead, self.client === client else { return }
        runtimeInventory = inventory ?? []
        versionsUnavailable = inventory == nil
    }

    public func refreshModelCatalog() async {
        guard let client, !activeProfile.isDemo, !isCheckingModelCatalog else { return }
        isCheckingModelCatalog = true
        modelChangeError = nil
        changingLead = false
        defer { isCheckingModelCatalog = false }
        do {
            _ = try await client.checkModelCatalog()
            let read = try await client.fetchModels()
            guard self.client === client else { return }
            modelsRead = read
            await loadRuntimeInventory()
            if let project = pickerProject { try? await refreshDirectChatPicker(project: project) }
        } catch {
            guard self.client === client else { return }
            modelChangeError = error.localizedDescription
        }
    }

    @discardableResult
    func saveLead(_ read: LeadSettings, selection: LeadSelection?, from sender: Sender) async -> Bool {
        guard still(sender) != nil, modelsRead.canChange, busyLabel == nil, modelPasswordPrompt == nil else { return false }
        var fields = ["scope": read.scope, "lead": "clear"]
        if let selection {
            fields["lead"] = selection.provider + "|" + selection.model
            fields["lead-effort"] = selection.effort
        }
        return await submitModelFields(fields, friendlyLabel: "Lead", digest: read.digest, from: sender)
    }

    func cancelModelChange() {
        pendingModelFields = nil
        modelPasswordPrompt = nil
        modelChangeError = nil
        changingLead = false
    }

    var pendingModelID: UUID? { pendingModelFields?.id }

    func awaitingConfirmation(for preset: AgentPreset?) -> Bool {
        guard let preset, let pending = pendingModelFields else { return false }
        return pending.fields == preset.fields && pending.digest == modelsRead.digest && isCurrent(pending.pressed)
    }

    @discardableResult
    public func retryPendingModelChange(password: String) async -> Bool {
        guard let pending = pendingModelFields, isCurrent(pending.pressed) else {
            cancelModelChange()
            return false
        }
        return await submitModelFields(pending.fields, friendlyLabel: "model selection", password: password,
                                       digest: pending.digest, from: sender)
    }

    func respondToReviewSuggestion(_ offer: ToolrollShared.ReviewSuggestion, digest: String, dismiss: Bool, from sender: Sender) async {
        guard let client = still(sender)?.client, modelsRead.digest == digest, modelsRead.canChange,
              offer == modelsRead.reviewSuggestion, busyLabel == nil else { return }
        if !dismiss {
            await submitModelFields(["review": "\(offer.provider)|\(offer.model)"], friendlyLabel: offer.model, digest: modelsRead.digest, from: sender)
            return
        }
        busyLabel = "Dismissing…"
        defer { busyLabel = nil }
        modelChangeError = nil
        changingLead = false
        do {
            try await client.dismissReviewSuggestion()
            guard still(sender) != nil else { return }
            let read = try await client.fetchModels()
            guard still(sender) != nil else { return }
            modelsRead = read
        } catch {
            guard still(sender) != nil else { return }
            modelChangeError = error.localizedDescription
        }
    }

    @discardableResult
    private func submitModelFields(_ fields: [String: String], friendlyLabel: String, password: String = "", digest: String? = nil, from sender: Sender) async -> Bool {
        guard let sender = still(sender) else { return false }
        changingLead = fields["lead"] != nil
        busyLabel = "Switching to \(friendlyLabel)…"
        modelChangeError = nil
        defer { busyLabel = nil }

        if activeProfile.isDemo {
            if fields["lead"] != nil {
                sampleLeadEffort = fields["lead-effort"] == "auto" ? nil : fields["lead-effort"]
                cancelModelChange()
                leadSettingsRevision += 1
                return true
            }
            let updatedRoles = modelsRead.roles.map { role -> ModelRoleSummary in
                guard let nextVal = fields[role.key] else { return role }
                let nextLabel = role.choices.flatMap(\.models).first(where: { $0.value == nextVal })?.label ?? friendlyLabel
                return ModelRoleSummary(key: role.key, label: role.label, current: nextVal, words: nextLabel, choices: role.choices)
            }
            modelsRead = ModelsReadResponse(
                version: modelsRead.version, canChange: modelsRead.canChange, digest: modelsRead.digest,
                problem: nil, defaultAgent: modelsRead.defaultAgent, roles: updatedRoles, presets: modelsRead.presets
            )
            cancelModelChange()
            notice = WorkbenchNotice(kind: .info, message: "Switched to \(friendlyLabel).")
            return true
        }

        guard let client = sender.client else { return false }
        do {
            if digest == nil, let read = try? await client.fetchModels() {
                guard self.client === client else { return false }
                modelsRead = read
            }
            let reply = try await client.updateModels(digest: digest ?? modelsRead.digest, fields: fields, password: password)
            guard self.client === client else { return false }
            cancelModelChange()
            notice = WorkbenchNotice(kind: .info, message: reply)
            if fields["lead"] != nil { leadSettingsRevision += 1 }
            if let refreshed = try? await client.fetchModels(), self.client === client {
                modelsRead = refreshed
            }
            return true
        } catch _ where self.client !== client {
        } catch let error as ToolrollClientError where handleSignInRefusal(error) {
        } catch ToolrollClientError.passwordRequired(let msg) {
            pendingModelFields = (UUID(), fields, digest, Pressed(client: client))
            modelPasswordPrompt = msg
            modelChangeError = nil
        } catch {
            let msg = error.localizedDescription
            modelChangeError = msg
            notice = WorkbenchNotice(kind: .refusal, message: msg)
        }
        return false
    }

    public var needsCount: Int {
        pendingAdviceCount + (workRowsResponse.forYou?.count
            ?? max(workRowsResponse.needsCount, waitingEverywhere.count + turboNeeds.count))
    }

    public var selectedRow: WorkRow? {
        guard let id = selectedTaskId else { return nil }
        return workRowsResponse.rows.first(where: { $0.id == id }) ?? archivedRows.first(where: { $0.id == id }) ?? heldUpRow(id)
    }

    public var selectedTaskOwner: String? {
        guard let id = selectedTaskId else { return nil }
        return presence.owners[id] ?? nil
    }

    public var selectedTaskPresence: TaskPresence? {
        guard let id = selectedTaskId else { return nil }
        return presence.tasks[id]
    }

    public var activeTerminalCount: Int {
        if activeProfile.isDemo { return max(1, terminalStore.liveTerminalCount) }
        return terminalStore.liveTerminalCount
    }

    var paletteGroups: [PaletteGroup] {
        if isSetupOpen { return [.workspace] }
        switch workspaceMode {
        case .roadmap: return [.roadmap, .view]
        case .decide: return [.decisions, .tasks]
        case .archive: return [.tasks, .workspace]
        case .fleet: return [.workspace, .people, .tasks]
        case .canvas, .automations: return [.view, .workspace]
        case .workbench:
            if selectedCliThreadId != nil || (isInspectorVisible && inspectorTab == .terminal)
                || (selectedTaskId != nil && taskViewMode == .terminal) {
                return [.terminal, .view, .task]
            }
            if selectedChatThreadId != nil || showLeadConversation { return [.view, .workspace] }
            if selectedTaskId != nil { return [.task, .results, .terminal, .people] }
            return [.tasks, .decisions, .workspace]
        }
    }

    public func paletteItems() -> [PaletteItem] {
        CommandPaletteEngine.buildItems(
            rows: workRowsResponse.rows,
            selectedTaskId: selectedTaskId,
            presence: presence,
            candidates: candidatesResponse?.candidates ?? [],
            profiles: profiles,
            activeProfileName: activeProfile.name,
            terminalControlling: terminalStore.hasActiveControllingSession,
            roadmapCards: roadmapController.flatCards,
            selectedRoadmapItemId: roadmapController.activeTargetItemId,
            roadmapCanEdit: roadmapController.board?.canEdit ?? true,
            decideDeckEnabled: decideController.isEnabled,
            decideDeckCount: decideController.remainingCount,
            showSessionInfo: offersSessionInfo
        )
    }

    static let demoHome: WorkRowsResponse = {
        guard HomeSample.current != nil,
              let sample = try? SharedDemoFixtures.decode("work-rows", as: WorkRowsResponse.self) else { return DemoFixtures.workRows }
        return sample
    }()

    #if DEBUG
    private(set) var demoScreen: String?

    func applyDemoScreen(_ arguments: [String]) -> Bool {
        if activeProfile.isDemo, HomeSample.current != nil {
            demoScreen = "home"
            isSetupOpen = false
            return true
        }
        guard activeProfile.isDemo, arguments.contains("--demo"),
              let index = arguments.firstIndex(of: "--screen"), arguments.indices.contains(index + 1)
        else { return false }
        let screen = arguments[index + 1]
        guard screen == "home" || screen == "chat" || DemoFixtures.workRows.rows.contains(where: { screen == "task:\($0.id)" })
        else { return false }
        demoScreen = screen
        isSetupOpen = false
        return true
    }

    private func ensureDemoChatForScreenshot() {
        if let existing = chatThreads.first {
            selectChatThread(existing.id)
            return
        }
        let demoThread = AgentChatThread(
            id: "demo-chat-inset",
            title: "Audit token refresh retry window",
            projectName: "api-gateway",
            branch: "fix/refresh-retry",
            provider: .claude,
            modelId: AgentChatProvider.claude.defaultModelId,
            effort: "high",
            running: false,
            changedFilesCount: 2,
            messages: [
                AgentChatMessage(
                    id: "demo-msg-1",
                    role: .user,
                    text: "Check why mobile clients occasionally hit a 401 when two refresh requests race.",
                    timestamp: Date().addingTimeInterval(-420)
                ),
                AgentChatMessage(
                    id: "demo-msg-2",
                    role: .assistant,
                    text: "The rotation handler invalidates the previous token before checking the 10-second grace window. I updated `rotateRefreshToken` to accept the prior family token during grace and added a concurrent rotation test.",
                    timestamp: Date().addingTimeInterval(-180)
                ),
            ],
            createdAt: Date().addingTimeInterval(-600),
            updatedAt: Date().addingTimeInterval(-180)
        )
        chats.threads.insert(demoThread, at: 0)
        selectChatThread(demoThread.id)
    }
    #endif

    @ObservationIgnored var notifier = DesktopNotifier.shared
    @ObservationIgnored private var notificationReady = false
    @ObservationIgnored private var openedNotification = false

    private func deliverNotifications() async {
        notificationReady = true
        notifier.onSelect = { [weak self] info in
            guard let self, self.notificationReady, let client = self.client else { return false }
            let opened = await self.openNotification(.init(info, scope: self.bannerScope))
            guard self.client === client else { return false }
            if opened { self.openedNotification = true }
            return opened
        }
        await notifier.deliver()
    }

    @ObservationIgnored private var launch: Task<Void, Never>?

    @discardableResult
    func startAtLaunch() -> Task<Void, Never> {
        if let launch { return launch }
        let task = Task { await self.start() }
        launch = task
        return task
    }

    public func start() async {
        #if DEBUG
        if activeProfile.isDemo, let screen = demoScreen {
            await refreshLiveFleet()
            if screen == "home" {
                openWorkHome()
            } else if screen == "chat" {
                ensureDemoChatForScreenshot()
            } else {
                await selectTask(String(screen.dropFirst("task:".count)), recordHistory: false)
            }
            return
        }
        #endif
        if !activeProfile.isDemo && client == nil {
            isAutoConnectingLocal = true
            let generation = terminalStore.sessionGeneration
            if await connectToLocalConsoleIfAvailable(silent: true, autoStart: false) {
                isAutoConnectingLocal = false
                return
            }
            guard generation == terminalStore.sessionGeneration, !Task.isCancelled else { isAutoConnectingLocal = false; return }
            if !attemptedAutoBootstrap {
                attemptedAutoBootstrap = true
                let (canStart, install) = await Task.detached(priority: .utility) { () -> (Bool, String?) in
                    if LocalDaemonBootstrapper.canAutoStartLocally() { return (true, nil) }
                    if case .missingRuntime(let command) = LocalDaemonBootstrapper.resolvePlan() { return (false, command) }
                    return (false, nil)
                }.value
                guard !activeProfile.isDemo, client == nil, generation == terminalStore.sessionGeneration, !Task.isCancelled else {
                    isAutoConnectingLocal = false
                    return
                }
                if canStart {
                    await startLocalEngine(silent: true, allowNpxFallback: false)
                    if isLocalSession || generation != terminalStore.sessionGeneration || Task.isCancelled {
                        isAutoConnectingLocal = false
                        return
                    }
                } else if let install {
                    missingRuntimeInstallCommand = install
                }
            }
            isAutoConnectingLocal = false
            startLocalReconnectLoopIfNeeded()
        }
        let session = client
        await refreshAll()
        guard client === session, !Task.isCancelled else { return }
        if !notifier.hasPendingTap, !openedNotification, selectedTaskId == nil, let first = needsRows.first ?? runningRows.first ?? failedRows.first ?? workRowsResponse.rows.first {
            await selectTask(first.id)
        }
        restartSSE()
    }

    public var showPasswordNudge: Bool {
        guard isLocalSession, passwordSet == false else { return false }
        if let until = passwordNudgeSnoozedUntil, until > Date() { return false }
        return true
    }

    public func snoozePasswordNudge() {
        let until = Date().addingTimeInterval(Self.passwordNudgeSnooze)
        passwordNudgeSnoozedUntil = until
        UserDefaults.standard.set(until, forKey: Self.passwordNudgeKey)
    }

    public func openSetPassword() {
        setPasswordProblem = nil
        isSetPasswordOpen = true
    }

    @discardableResult
    public func handleSignInRefusal(_ error: Error) -> Bool {
        switch error as? ToolrollClientError {
        case .passwordNotSet?:
            openSetPassword()
            notice = WorkbenchNotice(kind: .info, message: "Set a password first; then do this again.")
            return true
        case .fullSignInNeeded?:
            if isLocalSession {
                signInProblem = nil
                isSignInSheetOpen = true
                notice = WorkbenchNotice(kind: .info, message: "Sign in with your password to continue.")
            } else {
                notice = WorkbenchNotice(kind: .refusal, message: "Sign in with your password to do this.")
            }
            return true
        default:
            return false
        }
    }

    @discardableResult
    public func signInWithPassword(
        _ password: String,
        saveToTouchID: Bool = false,
        authMethod: LocalSessionAuthMethod = .passwordSignIn
    ) async -> Bool {
        signInProblem = nil
        guard !signInBusy else { return false }
        guard !password.isEmpty else {
            signInProblem = "Enter your password."
            return false
        }
        let effectiveAuth: LocalSessionAuthMethod = authMethod == .keychainSignIn ? .keychainSignIn : .passwordSignIn
        if let pending = pendingLocalConsole {
            guard pending.origin == activeProfile.origin,
                  pending.account == activeProfile.account
            else {
                pendingLocalConsole = nil
                signInProblem = Self.reconnectedWords
                return false
            }
            let expectedGen = terminalStore.sessionGeneration
            signInBusy = true
            defer { signInBusy = false }
            do {
                let creds = try await LocalConsoleConnector.signInWithPassword(
                    origin: pending.origin,
                    account: pending.account,
                    password: password,
                    databasePath: pending.databasePath,
                    authMethod: effectiveAuth
                )
                guard pendingLocalConsole == pending,
                      terminalStore.sessionGeneration == expectedGen,
                      activeProfile.origin == pending.origin,
                      activeProfile.account == pending.account
                else {
                    signInProblem = Self.reconnectedWords
                    return false
                }
                pendingLocalConsole = nil
                isSignInSheetOpen = false
                await adoptConnectedLocalSession(creds, silent: false)
                if saveToTouchID && isTouchIDAvailable, loginTarget == pending {
                    _ = saveVerifiedPassword(password)
                }
                return true
            } catch {
                signInProblem = error.localizedDescription
                return false
            }
        }
        guard let boundClient = client, isLocalSession else {
            signInProblem = "Toolroll isn't connected locally. Run `toolroll up`, then try again."
            return false
        }
        let expectedOrigin = activeProfile.origin
        let expectedAccount = activeProfile.account
        let expectedGen = terminalStore.sessionGeneration
        let transportOrigin = await boundClient.transport.origin
        let transportAccount = await boundClient.transport.account
        guard transportOrigin == expectedOrigin, transportAccount == expectedAccount else {
            signInProblem = Self.reconnectedWords
            return false
        }
        signInBusy = true
        defer { signInBusy = false }
        do {
            let upgraded = try await boundClient.signInWithPassword(
                account: expectedAccount,
                password: password,
                expectedOrigin: expectedOrigin,
                authMethod: effectiveAuth
            )
            guard terminalStore.isCurrent(generation: expectedGen, client: boundClient),
                  activeProfile.origin == expectedOrigin,
                  activeProfile.account == expectedAccount
            else {
                signInProblem = Self.reconnectedWords
                return false
            }
            savedLogin.clear()
            adoptRenewedSession(upgraded)
            passwordSet = upgraded.passwordSet ?? true
            var touchMsg = ""
            if saveToTouchID && isTouchIDAvailable {
                let saved = saveVerifiedPassword(password)
                if saved.ok {
                    touchMsg = " \(touchIDLabel) enabled."
                }
            }
            isSignInSheetOpen = false
            notice = WorkbenchNotice(kind: .info, message: "Signed in.\(touchMsg)")
            let keep = selectedTaskId
            await refreshAll()
            if let keep { await selectTask(keep) }
            return true
        } catch {
            signInProblem = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func signInWithTouchID() async -> Bool {
        guard canPrompt, !signInBusy, let target = loginTarget else { return false }
        promptedAtLaunch = true
        if usesSavedLogin {
            signInBusy = true
            defer { signInBusy = false }
            let generation = terminalStore.sessionGeneration
            do {
                let creds = try await savedLogin.signIn(target)
                guard loginTarget == target, terminalStore.sessionGeneration == generation else { return false }
                if let client {
                    guard await client.adoptLogin(creds), self.client === client else { return false }
                    adoptRenewedSession(creds)
                    isSignInSheetOpen = false
                    signInProblem = nil
                    await refreshAll()
                } else {
                    await adoptConnectedLocalSession(creds, silent: true)
                }
                return true
            } catch TouchIDVaultError.cancelled {
                return false
            } catch {
                guard loginTarget == target, terminalStore.sessionGeneration == generation else { return false }
                refreshTouchIDState()
                signInProblem = error.localizedDescription
                isSignInSheetOpen = true
                return false
            }
        }
        guard let pw = await unlockPasswordWithTouchID(reason: "Sign in to Toolroll") else { return false }
        return await signInWithPassword(pw, saveToTouchID: false, authMethod: .keychainSignIn)
    }

    @discardableResult
    public func setFirstPassword(_ password: String, again: String, saveToTouchID: Bool = false) async -> Bool {
        setPasswordProblem = nil
        guard password.count >= 8 else { setPasswordProblem = "Use at least 8 characters."; return false }
        guard password == again else { setPasswordProblem = "The two passwords don't match. Type them again."; return false }
        guard let client else { setPasswordProblem = "Toolroll isn't connected. Run `toolroll up`, then try again."; return false }
        let pressed = accountMark
        setPasswordBusy = true
        defer { setPasswordBusy = false }
        sseTask?.cancel()
        sseTask = nil
        do {
            try await client.setFirstPassword(password)
        } catch {
            setPasswordProblem = error.localizedDescription
            return false
        }
        let keep = selectedTaskId
        let connected = await connectToLocalConsoleIfAvailable(silent: true, autoStart: false)
        if let keep { await selectTask(keep) }
        guard connected else {
            setPasswordProblem = "Toolroll couldn't reconnect. Run `toolroll` in Terminal, then reopen this window."
            return false
        }
        guard passwordSet == true else {
            setPasswordProblem = "Toolroll didn't take that password. Try again, or set it in Terminal with `toolroll password set`."
            return false
        }
        var touchMsg = ""
        if saveToTouchID && isTouchIDAvailable && accountMark == pressed {
            let saved = saveVerifiedPassword(password)
            if saved.ok {
                touchMsg = " \(touchIDLabel) approvals enabled."
            }
        }
        isSetPasswordOpen = false
        notice = WorkbenchNotice(kind: .info, message: "Password set.\(touchMsg) Keep it in your password manager.")
        return true
    }

    func adoptRenewedSession(_ creds: LocalSessionCredentials) {
        hasFullLocalSession = false
        guard let eq = creds.cookieHeader.firstIndex(of: "="), eq != creds.cookieHeader.startIndex,
              creds.cookieHeader.index(after: eq) != creds.cookieHeader.endIndex,
              !creds.account.isEmpty, !creds.databasePath.isEmpty else {
            localSessionCookie = nil
            resetPageDrafts()
            return
        }
        let name = String(creds.cookieHeader[..<eq])
        let value = String(creds.cookieHeader[creds.cookieHeader.index(after: eq)...])
        let identity = WorkspaceIdentity.local(creds.account, database: creds.databasePath, origin: creds.origin)
        if pageDrafts == nil || pageDraftIdentity != identity || pageDraftIdentity?.origin != identity.origin {
            resetPageDrafts(session: value)
            pageDraftIdentity = identity
        }
        localSessionCookie = (name, value, creds.origin)
        hasFullLocalSession = isLocalSession && client != nil && creds.authMethod != .localOwnerProver
        guard let set = creds.passwordSet, set != passwordSet else { return }
        passwordSet = set
        if approvalCard?.needsPasswordSet == true, let task = selectedTaskId { Task { await reviewSelectedPlan(task: task) } }
    }

    func adoptConnectedLocalSession(_ creds: LocalSessionCredentials, silent: Bool) async {
        let localProf = ConnectionProfile(
            name: "local",
            origin: creds.origin,
            account: creds.account,
            token: "",
            label: "Local Toolroll (\(creds.origin.replacingOccurrences(of: "http://", with: "")))",
            isDemo: false
        )
        let loaded = profileStore.load()
        self.profiles = [localProf] + loaded.profiles.filter { $0.name != "local" }
        self.activeProfile = localProf
        localReconnectTask?.cancel()
        localReconnectTask = nil
        sseTask?.cancel()
        sseTask = nil
        sseConnected = false
        self.pendingLocalConsole = nil
        self.isSignInSheetOpen = false
        self.signInProblem = nil
        self.isLocalSession = true
        self.localDatabasePath = creds.databasePath
        self.missingRuntimeInstallCommand = nil
        let fresh = ToolrollClient(localSession: creds, savedLogin: savedLogin)
        savedLogin.onRefusal = { [weak self, weak fresh] in
            guard let self, let fresh, self.client === fresh else { return }
            self.refreshTouchIDState()
            self.resetPageDrafts()
            self.signInProblem = SavedLogin.refusal
            self.isSignInSheetOpen = true
        }
        self.client = fresh
        await fresh.onSessionRenewed { [weak self, weak fresh] renewed in
            Task { @MainActor in
                guard let fresh, self?.client === fresh else { return }
                self?.adoptRenewedSession(renewed)
            }
        }
        guard client === fresh else { return }
        self.passwordSet = creds.passwordSet
        syncRoadmapAndDecideClient()
        refreshAgentRequests(notifyNew: false)
        startAgentRequestPolling()
        adoptRenewedSession(creds)
        self.resetTerminalWorkspaceState(for: fresh)
        self.selectedTaskId = nil
        self.notice = silent ? nil : WorkbenchNotice(kind: .info, message: "Connected to Local Toolroll at \(creds.origin) as \(creds.account).")
        isAutoConnectingLocal = false
        await refreshAll()
        guard client === fresh else { return }
        restartSSE()
    }

    private var workspaceIdentity: WorkspaceIdentity? {
        guard client != nil, let known = isLocalSession ? localDatabasePath : activeProfile.workspaceId, !known.isEmpty else { return nil }
        return isLocalSession ? .local(activeProfile.account, database: known, origin: activeProfile.origin)
            : WorkspaceIdentity(account: activeProfile.account, install: known, origin: activeProfile.origin)
    }

    private func forgetRowsOfAnotherWorkspace() {
        let identity = workspaceIdentity
        if rowsIdentity != nil && rowsIdentity != identity { notifier.discardTap() }
        defer { rowsIdentity = identity }
        guard client != nil, identity == nil || identity != rowsIdentity else { return }
        workRowsResponse = WorkRowsResponse()
        archivedRows = []
    }

    private func closeConfirmations() {
        sessionInfo.close()
        sessionFocus = nil
        accountMark = UUID()
        leadRecord = nil
        selectedTaskRequest = nil
        taskEvidenceImages.removeAll()
        lastLiveDiffFetchAt.removeAll()
        chatArtifactImages.removeAll()
        chatTurnDiffs.removeAll()
        chatThreadDiffs.removeAll()
        clearResultDiff()
        pendingAgentRequests = []
        closeChatShip()
        chatDeleteConfirmationThread = nil
        pendingCancel = nil
        pendingModelPick = nil
        cancelModelChange()
        modelPickerTaskId = nil
        modelPickerSteps = nil
        isProjectSettingsOpen = false
        projectSettingsSnapshot = nil
        directionScopes = []
        standingDirections = []
        projectSettingsTargetName = nil
        flowDecision = nil
        pendingTerminalStart = nil
        pendingEndTerminalId = nil
        waitingToOpenChatTerminal = [:]
        automationToResume = nil
        canvasCaptureConfirmation = nil
        pendingSendBackPrefill = nil
        bulkSelection = []
        isForkSheetOpen = false
        isNewLeadSheetOpen = false
        isSetPasswordOpen = false
        isPhonePairSheetOpen = false
        isSharedBrowserSheetOpen = false
        sharedBrowserState = nil
        sharedBrowserFrameData = nil
        sharedBrowserCredentials = nil
        sharedBrowserError = nil
        sharedBrowserStatus = nil
        sharedBrowserBusy = false
        returnToLeadAfterProjectAdd = false
        selectedTaskId = nil
        approvalCard = nil
        notice = nil
    }

    func act(_ work: @escaping @MainActor () async -> Void) {
        let pressed = client
        Task { if client === pressed { await work() } }
    }

    private func resetForYou() {
        isQueueOpen = false
        forYouFolds = ForYouFolds()
        openingTaskId = nil
        stepCards = nil
        backStack = []
        forwardStack = []
    }

    private func resetTerminalWorkspaceState(for nextClient: ToolrollClient?) {
        resetForYou()
        terminalStore.reset(for: nextClient)
        terminalsAwaitingReconnect.removeAll()
        drawerFocused = false
        drawerTerminalId = nil
        drawerTaskId = nil
        pendingEndTerminalId = nil
        terminalOrigin = nil
        terminalDragScope = UUID()
        isCliThreadsExpanded = false
        otherChatModes.removeAll()
        reattaching.removeAll()
        paneWorkspace = PaneWorkspaceState()
        localCliThreads = []
        selectedCliThreadId = nil
        terminalsResponse = nil
        activeAgentSetupTerminalId = nil
        activeAgentSetupTitle = nil
        pendingTerminalStart = nil
        selectedTerminalId = nil
        isTerminalSplitOpen = false
        terminalIsScratch = false
    }

    private func startLocalReconnectLoopIfNeeded() {
        guard !activeProfile.isDemo, client == nil, localReconnectTask == nil else { return }
        localReconnectTask = Task { [weak self] in
            var retrySeconds = 2
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(retrySeconds)) } catch { return }
                retrySeconds = min(30, retrySeconds * 2)
                guard let self, !Task.isCancelled else { return }
                if self.activeProfile.isDemo || self.client != nil {
                    self.localReconnectTask = nil
                    return
                }
                let generation = self.terminalStore.sessionGeneration
                if let creds = await LocalConsoleConnector.discoverAndConnect() {
                    guard !Task.isCancelled, !self.activeProfile.isDemo, self.client == nil,
                          generation == self.terminalStore.sessionGeneration else { continue }
                    self.localReconnectTask = nil
                    await self.adoptConnectedLocalSession(creds, silent: true)
                    return
                }
                if !Task.isCancelled, self.client == nil, let target = await LocalConsoleConnector.discoverPasswordProtectedConsoleAsync() {
                    let capabilities = await TouchIDVault.readCapabilities()
                    guard !Task.isCancelled, !self.activeProfile.isDemo, self.client == nil,
                          generation == self.terminalStore.sessionGeneration else { continue }
                    self.localReconnectTask = nil
                    self.resetWorkspaceForPendingLocalSignIn(target, capabilities: capabilities)
                    await self.promptForLocalSignIn()
                    return
                }
            }
        }
    }

    @discardableResult
    public func connectToLocalConsoleIfAvailable(silent: Bool = false, autoStart: Bool = false) async -> Bool {
        if silent && activeProfile.isDemo { return false }
        leavePreviewForLocalWorkspace()
        let generation = terminalStore.sessionGeneration
        let discovered = await LocalConsoleConnector.discoverAndConnect()
        guard !activeProfile.isDemo, generation == terminalStore.sessionGeneration, !Task.isCancelled else { return false }
        if let creds = discovered {
            localAutoStartFailures = 0
            localAutoStartNextAllowedAt = nil
            await adoptConnectedLocalSession(creds, silent: silent)
            return true
        }
        let descriptor = await LocalConsoleConnector.discoverPasswordProtectedConsoleAsync()
        guard !activeProfile.isDemo, generation == terminalStore.sessionGeneration, !Task.isCancelled else { return false }
        if let descriptor {
            localAutoStartFailures = 0
            localAutoStartNextAllowedAt = nil
            let capabilities = await TouchIDVault.readCapabilities()
            guard !activeProfile.isDemo, generation == terminalStore.sessionGeneration, !Task.isCancelled else { return false }
            resetWorkspaceForPendingLocalSignIn(descriptor, capabilities: capabilities)
            await promptForLocalSignIn()
            return true
        }
        if autoStart {
            if let existing = localEngineStartTask {
                await existing.value
                return client != nil || pendingLocalConsole != nil
            }
            let (canStart, install) = await Task.detached(priority: .utility) { () -> (Bool, String?) in
                if LocalDaemonBootstrapper.canAutoStartLocally() { return (true, nil) }
                if case .missingRuntime(let command) = LocalDaemonBootstrapper.resolvePlan() { return (false, command) }
                return (false, nil)
            }.value
            guard !activeProfile.isDemo, generation == terminalStore.sessionGeneration, !Task.isCancelled else { return false }
            if canStart {
                await startLocalEngine(silent: silent, allowNpxFallback: false)
                if client != nil || pendingLocalConsole != nil { return true }
                return false
            } else if let install {
                missingRuntimeInstallCommand = install
            }
        }
        if !silent {
            notice = WorkbenchNotice(kind: .refusal, message: "Local Toolroll couldn't start automatically. Install the Toolroll CLI or connect a remote workspace.")
        }
        return false
    }

    public func canSilentAutoStartOnReopen(now: Date = Date()) -> Bool {
        guard localAutoStartFailures < Self.maxSilentAutoStartFailures else { return false }
        if let next = localAutoStartNextAllowedAt, now < next { return false }
        return true
    }

    public func recordSilentAutoStartFailure(now: Date = Date()) {
        localAutoStartFailures += 1
        let delay = min(300.0, 5.0 * pow(2.0, Double(max(0, localAutoStartFailures - 1))))
        localAutoStartNextAllowedAt = now.addingTimeInterval(delay)
    }

    public func ensureLocalConsoleOnReopen(now: Date = Date()) async {
        guard !activeProfile.isDemo,
              client == nil,
              !isAutoConnectingLocal,
              !isUpdatingBackgroundService,
              pendingLocalConsole == nil
        else { return }
        isAutoConnectingLocal = true
        defer { isAutoConnectingLocal = false }
        let allowAutoStart = canSilentAutoStartOnReopen(now: now)
        let connected = await connectToLocalConsoleIfAvailable(silent: true, autoStart: allowAutoStart)
        if connected {
            localAutoStartFailures = 0
            localAutoStartNextAllowedAt = nil
        } else if allowAutoStart {
            recordSilentAutoStartFailure(now: now)
        }
        if client == nil && pendingLocalConsole == nil && !activeProfile.isDemo {
            startLocalReconnectLoopIfNeeded()
        }
    }

    func resetWorkspaceForPendingLocalSignIn(_ descriptor: LocalConsoleDescriptor, capabilities: TouchIDVault.Capabilities? = nil) {
        savedLogin.clear()
        sseTask?.cancel()
        sseTask = nil
        sseConnected = false
        localReconnectTask?.cancel()
        localReconnectTask = nil
        agentRequestPollTask?.cancel()
        agentRequestPollTask = nil
        leadBusyPollTask?.cancel()
        leadBusyPollTask = nil
        directChatPollTask?.cancel()
        directChatPollTask = nil
        isAutoConnectingLocal = false
        client = nil
        localSessionCookie = nil
        resetTerminalWorkspaceState(for: nil)
        selectedTaskId = nil
        selectedChatThreadId = nil
        workRowsResponse = WorkRowsResponse()
        archivedRows = []
        presence = PresenceSnapshot()
        leadChat = LeadChatResponse()
        stepCards = nil
        taskResult = nil
        taskOverview = nil
        notice = nil
        pendingLocalConsole = descriptor
        let localProf = ConnectionProfile(
            name: "local",
            origin: descriptor.origin,
            account: descriptor.account,
            token: "",
            label: "Local Toolroll (\(descriptor.origin.replacingOccurrences(of: "http://", with: "")))",
            isDemo: false
        )
        let loaded = profileStore.load()
        profiles = [localProf] + loaded.profiles.filter { $0.name != "local" }
        activeProfile = localProf
        isLocalSession = true
        localDatabasePath = descriptor.databasePath
        awaitSignIn(of: .local(descriptor.account, database: descriptor.databasePath, origin: descriptor.origin))
        passwordSet = true
        signInProblem = nil
        syncRoadmapAndDecideClient()
        refreshTouchIDState(using: capabilities)
        isSignInSheetOpen = !usesSavedLogin || !isTouchIDEnabled
        if savedLogin.wasRefused(descriptor) { signInProblem = SavedLogin.refusal }
    }

    public func switchProfile(name: String) async {
        notifier.discardTap()
        cancelModelChange()
        savedLogin.clear()
        if name == "local" {
            _ = await connectToLocalConsoleIfAvailable(silent: false, autoStart: true)
            return
        }
        if activeProfile.isDemo && name == activeProfile.name { return }
        sseTask?.cancel()
        sseTask = nil
        sseConnected = false
        localReconnectTask?.cancel()
        localReconnectTask = nil
        pendingLocalConsole = nil
        localSessionCookie = nil
        isSignInSheetOpen = false
        signInProblem = nil
        let loaded = profileStore.load()
        if let target = loaded.profiles.first(where: { $0.name == name }) {
            try? profileStore.setActive(name: name)
            profiles = loaded.profiles
            activeProfile = target
            isLocalSession = false
            localDatabasePath = nil
            client = ToolrollClient(profile: target)
        } else if name == "demo" {
            let demo = ProfileStore.demoProfile()
            isAutoConnectingLocal = false
            activeProfile = demo
            profiles = [demo]
            isLocalSession = false
            localDatabasePath = nil
            client = nil
            useChats(of: nil)
            useSampleWorkspace()
        }
        syncRoadmapAndDecideClient()
        resetTerminalWorkspaceState(for: client)
        selectedTaskId = nil
        approvalCard = nil
        notice = nil
        await start()
    }

    public func savePairedProfile(_ profile: ConnectionProfile) async {
        notifier.discardTap()
        do {
            try profileStore.save(profile: profile, makeActive: true)
            cancelModelChange()
            sseTask?.cancel()
            sseTask = nil
            sseConnected = false
            localReconnectTask?.cancel()
            localReconnectTask = nil
            pendingLocalConsole = nil
            localSessionCookie = nil
            isSignInSheetOpen = false
            signInProblem = nil
            let loaded = profileStore.load()
            profiles = loaded.profiles
            activeProfile = profile
            isLocalSession = false
            localDatabasePath = nil
            client = ToolrollClient(profile: profile)
            syncRoadmapAndDecideClient()
            isPairSheetOpen = false
            resetTerminalWorkspaceState(for: client)
            selectedTaskId = nil
            approvalCard = nil
            notice = WorkbenchNotice(kind: .info, message: "Connected to \(profile.displayTitle) as \(profile.account).")
            await start()
        } catch {
            notice = WorkbenchNotice(kind: .refusal, message: "Could not save profile: \(error.localizedDescription)")
        }
    }

    private func applyWorkRows(_ rows: WorkRowsResponse) {
        if let client, isLocalSession, !activeProfile.isDemo { Task { _ = try? await client.adviceInbox() } }
        if workRowsResponse != rows { workRowsResponse = rows }
        if let transient = transientRefreshNotice, notice?.kind == .refusal, notice?.message == transient {
            notice = nil
            transientRefreshNotice = nil
        }
        loadCachedGeminiSubscription()
    }

    public func refreshAll() async {
        isLoading = true
        defer { isLoading = false }
        syncRoadmapAndDecideClient()
        refreshLocalDiscovery()
        refreshAgentRequests(notifyNew: true)
        async let authentication: Void = refreshLoginCapabilities()
        loadCachedGeminiSubscription()

        if activeProfile.isDemo {
            let base = Self.demoHome
            let rows = base.rows.map { row -> WorkRow in
                if demoApprovedTasks.contains(row.id) {
                    return WorkRow(
                        id: row.id, title: row.title, href: row.href, project: row.project,
                        age: row.age, status: .running, word: "Running", ask: nil,
                        chip: "Approved", group: "running", rank: row.rank, detail: "Approved in-app — build running"
                    )
                }
                return row
            }
            let needs = rows.filter { $0.status == .needs }.count
            workRowsResponse = WorkRowsResponse(
                version: base.version, project: base.project, projectName: base.projectName,
                needsCount: needs, rows: rows, room: base.room, spend: base.spend
            )
            presence = DemoFixtures.presence
            if leadChat.messages.isEmpty { leadChat = DemoFixtures.leadChat }
            await refreshDirectChats(pushed: true)
            await refreshLiveFleet()
            sseConnected = true
            if let id = selectedTaskId {
                await loadSelectedTaskDetails(taskId: id)
            }
            return
        }

        guard let client else { return }
        let order = needsOrder
        let terminalGen = terminalStore.sessionGeneration
        let drafts = pageDrafts
        let cookie = localSessionCookie?.value
        do {
            let cutoff = Date.now
            async let rowsReq = client.fetchWorkRows(order: order)
            async let presReq = client.fetchPresence()
            async let termsReq = client.fetchTerminals()
            let leadPath = leadProjectPath
            async let leadReq = client.fetchLeadChat(project: leadPath)
            let project = pickerProject
            async let agentsReq = client.fetchAgents(project: project)
            async let modelsReq = client.fetchModels()
            async let archivedReq = client.fetchWorkRows(view: "archived")
            async let fleetReq: Void = refreshLiveFleet(pushed: true)

            let rows = try await rowsReq
            guard !activeProfile.isDemo, self.client === client, terminalStore.isCurrent(generation: terminalGen, client: client) else { return }
            if order == needsOrder {
                applyWorkRows(rows)
                processTaskNotifications(rows.rows, before: cutoff)
            }
            if let pres = try? await presReq, self.client === client, presence != pres { presence = pres }
            if let terms = try? await termsReq, self.client === client, terminalStore.isCurrent(generation: terminalGen, client: client) { terminalsResponse = terms }
            if let chat = try? await leadReq, self.client === client, leadPath == leadProjectPath { leadChat = chat }
            if let ag = try? await agentsReq, self.client === client, pickerProject == project { agentsRead = ag }
            if let mod = try? await modelsReq, self.client === client { modelsRead = mod }
            await authentication
            await fleetReq
            let updates = try? await client.fetchAutomations()
            guard self.client === client else { return }
            automations = updates
            let projects = try? await client.fetchProjects()
            guard self.client === client else { return }
            projectsRead = projects
            if let archived = try? await archivedReq, self.client === client, archivedRows != archived.rows { archivedRows = archived.rows }
            guard self.client === client else { return }
            await refreshDirectChats(pushed: true)

            guard self.client === client else { return }
            if let id = selectedTaskId {
                await loadSelectedTaskDetails(taskId: id)
            }
            guard self.client === client else { return }
            restartSSE()
            maybeAutoRefreshSubscriptionUsage()
            guard self.client === client, !Task.isCancelled else { return }
            await deliverNotifications()
        } catch {
            let isAuthFailure = Self.isSignInError(error)
            if self.client === client, pageDrafts === drafts, localSessionCookie?.value == cookie,
               error as? ToolrollClientError == .unauthenticated {
                resetPageDrafts()
            }
            guard self.client === client, order == needsOrder else { return }
            if isAuthFailure && isLocalSession {
                if await connectToLocalConsoleIfAvailable(silent: true, autoStart: false) {
                    return
                }
                guard self.client === client, order == needsOrder else { return }
            }
            let message = error.localizedDescription
            transientRefreshNotice = isAuthFailure ? nil : message
            notice = WorkbenchNotice(
                kind: .refusal,
                message: message,
                action: isAuthFailure ? .signIn : nil
            )
        }
    }

    static func isSignInError(_ error: Error) -> Bool {
        if let clientError = error as? ToolrollClientError {
            switch clientError {
            case .unauthenticated, .fullSignInNeeded:
                return true
            case .httpStatus(401, _), .httpStatus(403, _):
                return messageSuggestsSignIn(clientError.localizedDescription)
            case .refused(let text):
                return messageSuggestsSignIn(text)
            default:
                return false
            }
        }
        return messageSuggestsSignIn(error.localizedDescription)
    }

    static func messageSuggestsSignIn(_ message: String) -> Bool {
        let lower = message.lowercased()
        return lower.contains("sign in again") || lower.contains("session ended") || lower.contains("your access changed")
    }

    func refreshWorkList(includeFleet: Bool = true) async {
        refreshAgentRequests(notifyNew: true)
        guard !activeProfile.isDemo, let client else { await refreshAll(); return }
        let order = needsOrder
        let terminalGen = terminalStore.sessionGeneration
        let cutoff = Date.now
        async let rowsReq = client.fetchWorkRows(order: order)
        async let archivedReq = client.fetchWorkRows(view: "archived")
        let leadPath = leadProjectPath
        async let leadReq = client.fetchLeadChat(project: leadPath)
        async let termsReq = client.fetchTerminals()
        async let fleetReq: Void = includeFleet ? refreshLiveFleet(pushed: true) : ()
        guard self.client === client, terminalStore.isCurrent(generation: terminalGen, client: client) else { return }
        if let rows = try? await rowsReq, order == needsOrder, self.client === client, terminalStore.isCurrent(generation: terminalGen, client: client) {
            applyWorkRows(rows)
            processTaskNotifications(rows.rows, before: cutoff)
        }
        if let archived = try? await archivedReq, self.client === client, archivedRows != archived.rows { archivedRows = archived.rows }
        if let chat = try? await leadReq, self.client === client, leadPath == leadProjectPath {
            leadChat = chat
            if !chat.busy { leadBusyPollTask?.cancel() }
        }
        if let terms = try? await termsReq, self.client === client, terminalStore.isCurrent(generation: terminalGen, client: client) { terminalsResponse = terms }
        await fleetReq
        let updates = try? await client.fetchAutomations()
        guard self.client === client else { return }
        automations = updates
        restartSSE()
    }

    public func selectTask(_ taskId: String, recordHistory: Bool = true, steps: StepCardsResponse? = nil, fresh: Bool = false) async {
        leadRecord = nil
        selectedTaskRequest = taskId
        openingTaskNotification = fresh
        workspaceMode = .workbench
        openingTaskNotification = false
        drawerFocused = false
        paneWorkspace.focusPrimaryWork()
        if recordHistory && (selectedTaskId != taskId || isComposingNewWork) {
            backStack.append(isComposingNewWork ? nil : selectedTaskId)
            forwardStack.removeAll()
        }
        isComposingNewWork = false
        selectedCliThreadId = nil
        selectedChatThreadId = nil
        selectedTerminalId = nil
        restoreSteerDraft(taskId)
        guard fresh || selectedTaskId != taskId || stepCards?.task.id != taskId else { return }
        if fresh, selectedTaskId == taskId {
            taskViewMode = .activity
            taskChat = TaskChatSession()
            await loadSelectedTaskDetails(taskId: taskId, steps: steps)
            return
        }
        selectedTaskId = taskId
        candidatesResponse = nil
        stepCards = nil
        diffResponse = nil
        taskViewMode = .activity
        detachHiddenTerminals()
        taskResult = nil
        taskOverview = nil
        pendingSendBackPrefill = nil
        resetRunReads()
        selectedDiffPath = nil
        selectedDiffFile = nil
        selectedDiffRunId = nil
        chats.pendingTaskReviewComments = []
        approvalCard = nil
        openingTaskId = client == nil ? nil : taskId
        let session = client
        await loadSelectedTaskDetails(taskId: taskId, steps: steps)
        guard self.client === session, selectedTaskRequest == taskId, let selectedTaskId,
              selectedTaskId == taskId || selectedTaskId == stepCards?.task.id else { return }
        if openingTaskId == taskId { openingTaskId = nil }
        restartSSE()
    }

    public func selectLiveRun(_ runId: Int) async {
        if activeProfile.isDemo, selectedLiveRunId == runId { return }
        selectedLiveRunId = runId
        liveRunRecords = liveRunRecordsById[runId] ?? []
        detachHiddenTerminals()
        if let cachedSub = liveRunSubRecordsById[runId] {
            liveRunSubRecords = cachedSub
        } else {
            liveRunSubRecords = []
        }
        guard !activeProfile.isDemo, let client else { return }
        _ = client
        isLoadingLiveRun = true
        defer { isLoadingLiveRun = false }
        await pollLiveRunIncremental(runId: runId, includeDiff: stepCards?.liveRun == runId)
        if liveRunRecordsById[runId] == nil, selectedLiveRunId == runId {
            liveRunRecords = []
        }
        if liveRunSubRecordsById[runId] == nil, selectedLiveRunId == runId {
            liveRunSubRecords = []
        }
    }

    private func mergeLiveRecords(existing: [LiveAgentRecord], incoming: LiveRunWindowResponse, cap: Int = 2000) -> [LiveAgentRecord] {
        var combined = incoming.restarted ? incoming.records : (existing + incoming.records)
        if combined.count > cap {
            combined = HelperShelf.tail(combined, limit: cap) { $0.subIndex != nil && ($0.k == "child" || $0.k == "end") }
        }
        return combined
    }

    private func resetRunReads() {
        for feed in runReads.values { feed.reset() }
        runReads.removeAll()
        endedLiveRuns.removeAll()
        selectedLiveRunId = nil
        liveRunRecords = []
        liveRunRecordsById = [:]
        liveRunSubRecords = []
        liveRunSubRecordsById = [:]
        liveRunMainCursorById = [:]
        liveRunSubCursorById = [:]
        liveRunDiff = nil
        lastLiveDiffFetchAt = [:]
    }

    public func pollLiveRunIncremental(runId: Int, includeDiff: Bool = true) async {
        guard !activeProfile.isDemo, let client else { return }
        let task = selectedTaskId
        let feed = runReads[runId] ?? LiveShelfFeed()
        runReads[runId] = feed
        await feed.request(pushed: true) { [weak self] in
            guard let self, self.client === client, self.selectedTaskId == task else { return }
            await self.readRunWindows(runId, task: task, client: client)
        }.value
        guard self.client === client, selectedTaskId == task, !Task.isCancelled else { return }
        if includeDiff && (stepCards?.liveRun == runId || selectedRow?.status == .running) {
            await refreshLiveRunDiff(runId: runId, force: false)
        }
    }

    private func readRunWindows(_ runId: Int, task: String?, client: ToolrollClient) async {
        let mainCursor = liveRunMainCursorById[runId]
        let subCursor = liveRunSubCursorById[runId]
        async let subReq = client.fetchLiveRunWindow(runId: runId, file: "sub", cursor: subCursor)
        if let mainCursor, taskChat.chat.live?.run == runId, taskChat.cursor == mainCursor,
           let shared = followTaskChat(run: runId) {
            await shared.value
        } else if let main = try? await client.fetchLiveRunWindow(runId: runId, file: "main", cursor: mainCursor) {
            guard !Task.isCancelled, self.client === client, selectedTaskId == task else { return }
            acceptMainWindow(main, for: runId, cursor: mainCursor)
        }

        let sub = try? await subReq
        guard !Task.isCancelled, self.client === client, selectedTaskId == task else { return }
        if let sub {
            if !sub.live { endedLiveRuns.insert(runId) }
            if subCursor == nil || sub.restarted || !sub.records.isEmpty {
                let updatedSub = mergeLiveRecords(existing: subCursor == nil ? [] : (liveRunSubRecordsById[runId] ?? []), incoming: sub)
                liveRunSubRecordsById[runId] = updatedSub
                if selectedLiveRunId == runId {
                    liveRunSubRecords = updatedSub
                }
            }
            if let nextSubCursor = sub.cursor, !nextSubCursor.isEmpty {
                liveRunSubCursorById[runId] = nextSubCursor
            }
        }
    }

    func acceptMainWindow(_ main: LiveRunWindowResponse, for runId: Int, cursor: String?) {
        guard liveRunMainCursorById[runId] == cursor else { return }
        if !main.live { endedLiveRuns.insert(runId) }
        if cursor == nil || main.restarted || !main.records.isEmpty {
            let existing = cursor == nil ? [] : (liveRunRecordsById[runId] ?? [])
            let updated = mergeLiveRecords(existing: existing, incoming: main)
            liveRunRecordsById[runId] = updated
            if selectedLiveRunId == runId { liveRunRecords = updated }
        }
        if let next = main.cursor, !next.isEmpty { liveRunMainCursorById[runId] = next }
    }

    private var liveDiffVisible: Bool {
        workspaceMode == .workbench && isInspectorVisible && inspectorTab == .diff && !isSetupOpen
            && selectedTaskId != nil && selectedDiffRunId == nil
    }

    private func liveDiffVisibilityChanged() {
        liveDiffRead = nil
        guard liveDiffVisible, let run = stepCards?.liveRun ?? (selectedRow?.status == .running ? selectedLiveRunId : nil) else { return }
        Task { [weak self] in await self?.refreshLiveRunDiff(runId: run, force: true) }
    }

    public func refreshLiveRunDiff(runId: Int, force: Bool = false) async {
        guard liveDiffVisible, !activeProfile.isDemo, let client,
              stepCards?.liveRun == runId || (stepCards?.liveRun == nil && selectedLiveRunId == runId) else { return }
        let task = selectedTaskId
        let revision = [liveRunMainCursorById[runId], liveRunSubCursorById[runId]]
        let now = liveClock()
        if !force, liveRunDiff?.run == runId, let last = lastLiveDiffFetchAt[runId] {
            if now.timeIntervalSince(last) < 2.5 { return }
            if revision == liveDiffRevision, !diffFileFailed, now.timeIntervalSince(last) < 15 { return }
        }
        guard liveDiffRead == nil || force else { return }
        let read = UUID()
        liveDiffRead = read
        defer { if liveDiffRead == read { liveDiffRead = nil } }
        guard let diff = try? await client.fetchLiveRunDiff(runId: runId), liveDiffRead == read,
              self.client === client, selectedTaskId == task, !Task.isCancelled, liveDiffVisible,
              stepCards?.liveRun == runId || (stepCards?.liveRun == nil && selectedLiveRunId == runId),
              diff.run == nil || diff.run == runId else { return }
        let changed = liveRunDiff != diff || revision != liveDiffRevision
        lastLiveDiffFetchAt[runId] = now
        liveDiffRevision = revision
        if liveRunDiff != diff { liveRunDiff = diff }
        guard isShowingLiveRunDiff, force || changed || selectedDiffFile == nil else { return }
        if let path = (diff.files.first { $0.path == selectedDiffPath } ?? diff.files.first)?.path {
            await selectDiffFile(path: path)
        }
    }

    private func applyLiveFleetResponse(_ response: LiveFleetResponse) {
        if liveFleetUnavailable { liveFleetUnavailable = false }
        if liveFleetTiles != response.tiles { liveFleetTiles = response.tiles }
        var paused = pausedRunIds.intersection(response.tiles.compactMap(\.runId))
        for tile in response.tiles {
            guard let runId = tile.runId else { continue }
            if tile.isPaused { paused.insert(runId) }
            if tile.isWorking { paused.remove(runId) }
        }
        if pausedRunIds != paused { pausedRunIds = paused }
    }

    var demoWatch: DemoFixtures.WatchState = .working
    var demoReview = false

    public func refreshLiveFleet(pushed: Bool = false, usage: Bool = false) async {
        await shelfFeed.fleet(pushed: pushed, usage: usage) { [weak self] include in
            await self?.readFleet(usage: include)
        }.value
    }

    private func readFleet(usage: Bool) async {
        if activeProfile.isDemo {
            let tile = DemoFixtures.watch(demoWatch).tile
            liveFleetUnavailable = false
            liveFleetTiles = [tile]
            return
        }
        guard let client else {
            if !isAutoConnectingLocal { liveFleetUnavailable = true }
            return
        }
        isLoadingLiveFleet = true
        defer { isLoadingLiveFleet = false }
        do {
            let fleet = try await client.fetchAgentsLive(usage: usage)
            guard self.client === client, !Task.isCancelled else { return }
            if usage { usageTiles = fleet.tiles }
            applyLiveFleetResponse(LiveFleetResponse(version: fleet.version, tiles: fleet.tiles.map(\.withoutUsage)))
        } catch is CancellationError {
            return
        } catch let urlError as URLError where urlError.code == .cancelled {
            return
        } catch {
            guard self.client === client, !Task.isCancelled else { return }
            liveFleetUnavailable = true
        }
    }

    private func readTaskRun(_ run: Int?, client: ToolrollClient, read: UUID) async {
        guard self.client === client, detailRead == read, let run, !Task.isCancelled else { return }
        await pollLiveRunIncremental(runId: run, includeDiff: false)
    }

    func removeTaskChat(signedOut: Bool) {
        openWorkHome()
        resetRunReads()
        taskResult = nil
        taskOverview = nil
        approvalCard = nil
        candidatesResponse = nil
        clearResultDiff()
        if signedOut, let target = loginTarget {
            resetWorkspaceForPendingLocalSignIn(target)
            isSignInSheetOpen = true
        }
        notice = WorkbenchNotice(kind: .refusal, message: signedOut ? "Sign in again to see your tasks." : "This task is no longer available.")
    }

    public func loadSelectedTaskDetails(taskId: String, steps: StepCardsResponse? = nil) async {
        guard selectedTaskId == taskId else { return }
        if activeProfile.isDemo {
            taskOverview = taskId == "t-handoff-rebase" ? DemoFixtures.watch(demoWatch).overview : nil
            stepCards = DemoFixtures.steps(for: taskId, watch: demoWatch)
            #if DEBUG
            if crewSample == "crew-answers", let steps = stepCards {
                if taskId == "t-diff-stream" {
                    stepCards = StepCardsResponse(task: steps.task, headline: "Ready", latestRun: 14,
                                                  review: TaskReview(run: 14, receipt: "demo", source: "build"))
                }
                let answers = demoLeadAnswers.filter { $0.sent.task == taskId }
                stepCards?.leadAnswers = answers
            }
            #endif
            selectedLiveRunId = taskId == "t-handoff-rebase" ? (stepCards?.liveRun ?? stepCards?.latestRun) : nil
            liveRunRecords = (taskId == "t-handoff-rebase") ? (demoWatch == .reviewing
                ? DemoFixtures.reviewLines.map { LiveAgentRecord(k: "progress", textLines: [$0]) } : DemoFixtures.liveRunRecords) : []
            liveRunSubRecords = (taskId == "t-handoff-rebase" && demoWatch != .reviewing)
                ? [
                    LiveAgentRecord(k: "child", at: "2026-12-01T10:00:00Z", desc: "Check auth test coverage", subIndex: 1),
                    LiveAgentRecord(k: "step", at: "2026-12-01T10:00:05Z", stepId: "s-1", kind: "read", target: "src/auth.test.ts", subIndex: 1),
                    LiveAgentRecord(k: "done", at: "2026-12-01T10:00:08Z", stepId: "s-1", ok: true, out: ["18 passing assertions"], subIndex: 1),
                    LiveAgentRecord(k: "end", at: "2026-12-01T10:00:10Z", ok: true, subIndex: 1),
                    LiveAgentRecord(k: "child", desc: "Review the merge", subIndex: 2),
                    LiveAgentRecord(k: "say", textLines: ["Checking both branches for renamed settings."], subIndex: 2),
                ]
                : []
            approvalCard = demoApprovedTasks.contains(taskId) ? nil : DemoFixtures.approvalCard(for: taskId)
            candidatesResponse = DemoFixtures.candidates(for: taskId, watch: demoWatch)
            diffResponse = DemoFixtures.diff(for: taskId)
            liveRunDiff = (taskId == "t-handoff-rebase" && demoWatch != .done && demoWatch != .reviewing)
                ? ResultDiffResponse(
                    version: 1,
                    task: taskId,
                    run: stepCards?.liveRun,
                    totals: diffResponse?.totals,
                    files: diffResponse?.files ?? [],
                    live: true
                )
                : nil
            if let firstPath = effectiveDiffResponse?.files.first?.path {
                selectedDiffPath = firstPath
                selectedDiffFile = DemoFixtures.diffFile(path: firstPath)
            }
            if taskId == "t-handoff-rebase" && taskTerminalId(taskId) == nil {
                _ = try? terminalStore.attachDemo(
                    terminalId: "demo-term-\(taskId)",
                    taskId: taskId,
                    project: "toolroll",
                    program: "shell",
                    branch: "tr/t-handoff-rebase/c-8a2f",
                    controller: "sam",
                    me: "alex",
                    makeActive: true
                )
                terminalStore.bind(terminalId: "demo-term-\(taskId)", toThreadKey: TerminalSessionStore.taskThreadKey(taskId))
            }
            if taskId == "t-handoff-rebase", let steps = stepCards {
                showDemoChat(steps)
                if let review = stepCards?.review {
                    taskResult = TaskResultResponse(task: taskId, deliverable: "code", run: review.run,
                                                    summary: "The branch is up to date. Both files now use the same setting.")
                } else {
                    taskResult = nil
                }
            }
            syncTaskArtifacts()
            return
        }

        guard let client else { return }
        let read = UUID()
        detailRead = read
        defer { if detailRead == read { detailRead = nil } }
        async let stepsReq: StepCardsResponse = {
            if let steps { return steps }
            return try await client.fetchSteps(taskId: taskId)
        }()
        async let candsReq = client.fetchCandidates(taskId: taskId)
        async let diffReq = client.fetchDiff(taskId: taskId)
        async let resultReq = client.fetchTaskResult(taskId: taskId)
        async let overviewReq = client.fetchTaskOverview(taskId: taskId)

        var activeLiveRun: Int? = nil
        let fetchedSteps = try? await stepsReq
        guard detailRead == read, selectedTaskId == taskId, self.client === client else { return }
        let taskId = fetchedSteps.map { $0.task.root == taskId ? taskId : $0.task.id } ?? taskId
        if fetchedSteps != nil {
            if selectedTaskId != taskId { restoreSteerDraft(taskId) }
            selectedTaskId = taskId
        }
        let chatRead = refreshTaskChat()
        if let steps = fetchedSteps {
            if let review = steps.review, review.run != taskResult?.run || review.receipt != stepCards?.review?.receipt {
                taskResult = nil
                clearResultDiff()
            }
            let previousLive = stepCards?.liveRun
            stepCards = steps
            if drawerTaskId == taskId, drawerTerminalId == nil {
                drawerTerminalId = reusableDrawerTaskTerminalId(for: taskId)
            }
            activeLiveRun = steps.liveRun
            let allRunIds = Set(steps.cards.flatMap(\.runs) + [steps.liveRun, steps.review?.run].compactMap { $0 })
            let targetRun: Int?
            if let active = steps.liveRun, active != previousLive, selectedLiveRunId == previousLive {
                targetRun = active
            } else if let pinned = selectedLiveRunId, allRunIds.contains(pinned) {
                targetRun = pinned
            } else {
                targetRun = steps.liveRun ?? steps.review?.run ?? steps.cards.flatMap(\.runs).max()
            }
            selectedLiveRunId = targetRun
            async let runRead: Void = readTaskRun(targetRun, client: client, read: read)
            let needsApproval = steps.cards.contains(where: { $0.needsYou && $0.terms != nil })
                || (selectedRow?.status == .needs && steps.review == nil && selectedRow?.need?.question == nil)
            if needsApproval && isLocalSession && steps.recovery == nil && steps.retry == nil && steps.held == nil {
                let card = try? await client.fetchApprovalCard(taskId: taskId)
                guard detailRead == read, selectedTaskId == taskId, self.client === client else { return }
                approvalCard = card.flatMap { reviewablePlan($0, root: taskId) }
            } else {
                approvalCard = nil
            }
            if let runId = targetRun {
                await runRead
                guard detailRead == read, selectedTaskId == taskId, self.client === client else { return }
                if liveRunRecordsById[runId] == nil {
                    liveRunRecords = []
                }
                if liveRunSubRecordsById[runId] == nil {
                    liveRunSubRecords = []
                }
            } else {
                liveRunRecords = []
                liveRunSubRecords = []
            }
        }
        let fetchedResult = try? await resultReq
        let fetchedOverview = (try? await overviewReq) ?? nil
        let fetchedCandidates = try? await candsReq
        let fetchedDiff = try? await diffReq
        await chatRead?.value
        let previousDiff = effectiveDiffResponse
        guard detailRead == read, selectedTaskId == taskId, self.client === client else { return }
        detailRead = nil
        taskResult = fetchedResult
        if let review = stepCards?.review {
            func matches(_ task: String, _ run: Int?) -> Bool {
                run == review.run && (task == taskId || task == fetchedSteps?.task.id)
            }
            if fetchedSteps == nil || fetchedResult.map({ matches($0.task, $0.run) }) != true {
                taskResult = nil
            }
            let diff = fetchedDiff.flatMap { matches($0.task, $0.run) ? $0 : nil }
            if fetchedDiff?.run != nil && diff == nil { taskResult = nil }
            if taskResult == nil || diff == nil || diffResponse?.run != review.run || selectedDiffRunId != nil {
                clearResultDiff()
            }
            if taskResult != nil { diffResponse = diff }
        } else if let fetchedDiff {
            diffResponse = fetchedDiff
        }
        taskOverview = fetchedOverview
        if let fetchedCandidates, fetchedCandidates.taskId == taskId || fetchedCandidates.taskId == fetchedSteps?.task.id {
            candidatesResponse = fetchedCandidates
        }
        if let runId = activeLiveRun {
            await refreshLiveRunDiff(runId: runId, force: liveRunDiff?.run != runId)
            guard selectedTaskId == taskId, self.client === client else { return }
        } else {
            liveRunDiff = nil
        }
        if activeLiveRun == nil || liveDiffVisible, let activeDiff = effectiveDiffResponse,
           let first = activeDiff.files.first?.path,
           !isShowingLiveRunDiff {
            if let path = selectedDiffPath, activeDiff.files.contains(where: { $0.path == path }) {
                if previousDiff?.run != activeDiff.run || previousDiff?.task != activeDiff.task || previousDiff?.live != activeDiff.live {
                    selectedDiffFile = nil
                    await selectDiffFile(path: path)
                }
            } else {
                await selectDiffFile(path: first)
            }
        }
        restartSSE()
        syncTaskArtifacts()
    }

    func handleOverviewNextStep(_ step: OverviewNextStep, taskId: String, from sender: Sender) async {
        guard still(sender) != nil else { return }
        switch step.kind {
        case "diff":
            inspectorTab = .diff
            isInspectorVisible = true
        case "terminal":
            await attachOrStartTerminal(taskId: taskId, program: "shell", openDrawer: true)
        case "send-back":
            guard taskId == selectedTaskId else { return }
            let trimmed = step.prefill?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if stepCards?.review != nil {
                pendingSendBackPrefill = trimmed
            } else {
                if !trimmed.isEmpty, chats.taskSteerDrafts[taskId]?.isEmpty != false {
                    chats.taskSteerDrafts[taskId, default: ComposerDraft()].text = trimmed
                }
                composerFocusTick &+= 1
            }
        case "ask-lead":
            let trimmed = step.prefill?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !trimmed.isEmpty {
                leadDraft = trimmed
            }
            inspectorTab = .lead
            isInspectorVisible = true
        case "settings-agents":
            showSettings(.agents)
        case "retry":
            if stepCards?.retry != nil {
                await retrySelectedTask(from: sender)
            } else if stepCards?.planStopped?.again != nil || stepCards?.plan != nil {
                await planAgainSelectedTask(from: sender)
            } else if let prefill = step.prefill, !prefill.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if chats.taskSteerDrafts[taskId]?.isEmpty != false { chats.taskSteerDrafts[taskId, default: ComposerDraft()].text = prefill }
                composerFocusTick &+= 1
            }
        default:
            break
        }
    }

    public func loadTaskEvidenceImage(urlPath: String) async -> Data? {
        if let cached = taskEvidenceImages[urlPath] {
            return cached
        }
        guard !activeProfile.isDemo, let client else { return nil }
        let session = pageSessionID
        if let bytes = try? await client.fetchAuthenticatedBytes(path: urlPath),
           self.client === client, pageSessionID == session, !Task.isCancelled, NSImage(data: bytes) != nil {
            taskEvidenceImages[urlPath] = bytes
            return bytes
        }
        return nil
    }

    public func activeChatDiff(for threadId: String) -> AgentChatGitDiff {
        if chatDiffScope == .turn {
            return chatTurnDiffs[threadId] ?? AgentChatGitDiff()
        }
        return chatThreadDiffs[threadId] ?? AgentChatGitDiff()
    }

    public func setChatDiffScope(_ scope: DiffScopeMode, threadId: String) async {
        chatDiffScope = scope
        if scope == .branch {
            await refreshDirectChatDetail(threadId: threadId)
            return
        }
        if activeProfile.isDemo {
            if chatTurnDiffs[threadId] == nil, let branchDiff = chatThreadDiffs[threadId] ?? DemoFixtures.directChatDiffs[threadId] {
                chatTurnDiffs[threadId] = branchDiff
            }
            return
        }
        guard let client, isLocalSession else { return }
        if let turnDetail = try? await client.fetchDirectChatDetail(threadId: threadId, diffScope: .turn),
           self.client === client, turnDetail.thread.id == threadId {
            chatTurnDiffs[threadId] = AgentChatGitDiff(dto: turnDetail.diff)
        }
    }

    func queueChatReviewComment(threadId: String, comment: InlineDiffComment) {
        chats.pendingChatReviewComments[threadId, default: []].append(comment)
    }

    func chatCommentChanged(_ comment: InlineDiffComment, threadId: String) -> Bool {
        let diff = comment.scope == .turn ? chatTurnDiffs[threadId] : chatThreadDiffs[threadId]
        return comment.patch != diff?.diffText
    }

    public func removeChatReviewComment(threadId: String, id: UUID) {
        var list = chats.pendingChatReviewComments[threadId] ?? []
        list.removeAll { $0.id == id }
        if list.isEmpty {
            chats.pendingChatReviewComments.removeValue(forKey: threadId)
        } else {
            chats.pendingChatReviewComments[threadId] = list
        }
    }

    public func clearChatReviewComments(threadId: String) {
        chats.pendingChatReviewComments.removeValue(forKey: threadId)
    }

    public func sendQueuedChatReviewBatch(threadId: String) async {
        let queued = chats.pendingChatReviewComments[threadId] ?? []
        guard !queued.isEmpty else { return }
        let preview = DiffReviewEngine.formatBatchPrompt(comments: queued) { chatCommentChanged($0, threadId: threadId) }
        if !activeProfile.isDemo {
            guard let client, isLocalSession else {
                notice = WorkbenchNotice(kind: .info, message: "Reconnect to send your comments.")
                return
            }
            for scope in DiffScopeMode.allCases where queued.contains(where: { $0.scope == scope }) {
                let latest = try? await client.fetchDirectChatDetail(threadId: threadId, diffScope: scope)
                guard self.client === client, chats.pendingChatReviewComments[threadId] == queued else { return }
                guard let latest, latest.thread.id == threadId, latest.diff.unread != true else {
                    notice = WorkbenchNotice(kind: .info, message: "Couldn’t check the latest changes. Try again.")
                    return
                }
                if scope == .turn { chatTurnDiffs[threadId] = AgentChatGitDiff(dto: latest.diff) }
                else { chatThreadDiffs[threadId] = AgentChatGitDiff(dto: latest.diff) }
            }
        }
        let prompt = DiffReviewEngine.formatBatchPrompt(comments: queued) { chatCommentChanged($0, threadId: threadId) }
        guard preview == prompt else {
            notice = WorkbenchNotice(kind: .info, message: "The diff changed. Review your comments before sending.")
            return
        }
        guard let thread = chatThreads.first(where: { $0.id == threadId }), !thread.running,
              !runningChatThreadIds.contains(threadId) else { return }
        if let draft = chatReplyDrafts[threadId], !draft.isEmpty || draft.isSending || draft.isQueued {
            notice = WorkbenchNotice(kind: .info, message: "Send or clear your draft before sending comments.")
            return
        }
        chatReplyDrafts[threadId, default: ComposerDraft()].text = prompt
        chats.pendingChatReviewComments.removeValue(forKey: threadId)
        sendChatMessage(threadId: threadId)
    }

    public var availableDiffRuns: [Int] {
        guard let steps = stepCards else { return [] }
        let all = steps.cards.flatMap(\.runs) + [steps.liveRun, steps.review?.run].compactMap { $0 }
        return Array(Set(all)).sorted()
    }

    private func clearResultDiff() {
        fileRead = nil
        runRead = nil
        diffFileFailed = false
        diffResponse = nil
        selectedDiffRunId = nil
        selectedDiffPath = nil
        selectedDiffFile = nil
        liveRunDiff = nil
    }

    public func selectDiffRun(_ runId: Int?) async {
        guard !activeProfile.isDemo, let client, let taskId = selectedTaskId else { return }
        let read = UUID()
        runRead = read
        do {
            let diff = try await client.fetchDiff(taskId: taskId, runId: runId)
            guard runRead == read, selectedTaskId == taskId, self.client === client else { return }
            selectedDiffRunId = runId
            diffResponse = diff
            selectedDiffFile = nil
            if runId == nil, let live = stepCards?.liveRun, liveDiffVisible {
                await refreshLiveRunDiff(runId: live, force: true)
                if isShowingLiveRunDiff { return }
            }
            let files = effectiveDiffResponse?.files ?? []
            if let path = (files.first { $0.path == selectedDiffPath } ?? files.first)?.path {
                await selectDiffFile(path: path)
            } else {
                selectedDiffPath = nil
            }
        } catch {
            guard runRead == read, selectedTaskId == taskId, self.client === client else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func queueTaskReviewComment(
        path: String,
        startLine: Int,
        endLine: Int? = nil,
        snippet: String? = nil,
        text: String
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        chats.pendingTaskReviewComments.append(
            InlineDiffComment(path: path, line: startLine, endLine: endLine, snippet: snippet, text: trimmed)
        )
    }

    public func removeTaskReviewComment(id: UUID) {
        chats.pendingTaskReviewComments.removeAll { $0.id == id }
    }

    public func clearTaskReviewComments() {
        chats.pendingTaskReviewComments.removeAll()
    }

    var diffReviewKey: String? {
        guard let diff = effectiveDiffResponse else { return nil }
        return "task:\(diff.task):\(diff.run ?? -1)"
    }

    func sendQueuedTaskReviewBatch(from sender: Sender, scope: String? = nil, openReview: Bool = true) async {
        guard still(sender) != nil, busyLabel == nil, let root = selectedTaskId,
              scope == nil || scope == diffReviewKey else { return }
        let task = scope == nil ? root : effectiveDiffResponse?.task ?? root
        let queued = scope.map { chats.pendingTaskComments(for: $0) } ?? chats.pendingTaskReviewComments
        guard !queued.isEmpty else { return }
        if let review = stepCards?.review {
            guard let scope, effectiveDiffResponse?.run == review.run, task == stepCards?.task.id else {
                notice = WorkbenchNotice(kind: .refusal, message: "Open the current result to review these comments.")
                return
            }
            for comment in queued {
                guard stepCards?.review == review, still(sender) != nil, scope == diffReviewKey,
                      chats.pendingTaskComments(for: scope).contains(comment),
                      await saveReviewComment(comment, from: sender, scope: scope) else { return }
                sender.chats.removeTaskComment(id: comment.id, for: scope)
            }
            if openReview, still(sender) != nil, stepCards?.review == review { pendingSendBackPrefill = "" }
            return
        }
        let prompt = DiffReviewEngine.formatBatchPrompt(comments: queued)
        guard await steerTask(taskId: task, note: prompt, from: sender) else { return }
        if let scope {
            for item in queued { sender.chats.removeTaskComment(id: item.id, for: scope) }
            sender.chats.addSavedTaskComments(queued, for: scope)
        } else {
            let ids = Set(queued.map(\.id))
            sender.chats.pendingTaskReviewComments.removeAll { ids.contains($0.id) }
            sender.chats.inlineDiffComments.append(contentsOf: queued)
        }
    }

    func addInlineDiffComment(path: String, line: Int, text: String, from sender: Sender) async {
        let note = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let comment = InlineDiffComment(path: path, line: line, text: note)
        _ = await saveReviewComment(comment, from: sender, scope: nil)
    }

    func saveReviewComment(_ comment: InlineDiffComment, from sender: Sender, scope: String?) async -> Bool {
        guard let current = still(sender), !comment.text.isEmpty, scope == nil || scope == diffReviewKey else { return false }
        do {
            if !activeProfile.isDemo {
                guard let client = current.client, let run = effectiveDiffResponse?.run ?? stepCards?.review?.run else {
                    throw ToolrollClientError.refused("This run is unavailable. Try again.")
                }
                let note = comment.old || comment.endLine != nil ? (comment.snippet ?? "") + comment.text : comment.text
                _ = try await client.saveRunComment(runId: run, note: note, path: comment.path, line: comment.line, request: comment.id)
            }
            if let scope {
                sender.chats.addSavedTaskComments([comment], for: scope)
            } else {
                sender.chats.inlineDiffComments.append(comment)
            }
            return true
        } catch {
            if still(sender) != nil { notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription) }
            return false
        }
    }

    public func selectDiffFile(path: String) async {
        guard let diff = effectiveDiffResponse, let entry = diff.files.first(where: { $0.path == path }) else { return }
        let read = UUID()
        fileRead = read
        if selectedDiffPath != path { selectedDiffFile = nil }
        selectedDiffPath = path
        diffFileFailed = false
        if activeProfile.isDemo {
            selectedDiffFile = DemoFixtures.diffFile(path: path)
            return
        }
        let live = isShowingLiveRunDiff
        guard let client, let taskId = selectedTaskId else {
            selectedDiffFile = nil
            diffFileFailed = true
            return
        }
        let file: ResultDiffFileResponse?
        if live {
            if let run = diff.run ?? stepCards?.liveRun {
                file = try? await client.fetchLiveRunDiffFile(runId: run, fileIndex: entry.fileIndex)
            } else {
                file = nil
            }
        } else {
            file = try? await client.fetchDiffFile(taskId: diff.task, fileIndex: entry.fileIndex, runId: diff.run)
        }
        guard self.client === client, fileRead == read, selectedTaskId == taskId, selectedDiffPath == path,
              isShowingLiveRunDiff == live, effectiveDiffResponse?.run == diff.run, effectiveDiffResponse?.task == diff.task else { return }
        selectedDiffFile = file?.path == path ? file : nil
        diffFileFailed = selectedDiffFile == nil
    }

    static let planChangedWords = "The plan changed. Review it, then approve."

    #if DEBUG
    func loadWalkRead(card: ApprovalCard?, result: TaskResultResponse?, diff: ResultDiffResponse?) {
        precondition(activeProfile.isDemo)
        approvalCard = card.flatMap { reviewablePlan($0, root: selectedTaskId ?? "") }
        taskResult = result
        diffResponse = diff
    }
    #endif

    private func reviewablePlan(_ card: ApprovalCard, root: String) -> ApprovalCard? {
        guard card.task == (stepCards?.task.id ?? root), card.task == root || stepCards?.task.root == root,
              card.digest?.isEmpty == false, card.nonce?.isEmpty == false,
              card.terms.contains(where: { !$0.words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { return nil }
        return card
    }

    func stillShowing(_ pressed: ShownPlan) -> Bool {
        guard selectedTaskId == pressed.root, client === pressed.client,
              let current = approvalCard, current.task == pressed.card.task,
              current.task == (stepCards?.task.id ?? pressed.root),
              current.digest == pressed.card.digest, current.terms == pressed.card.terms,
              current.reading?.documentHash == pressed.card.reading?.documentHash else {
            notice = WorkbenchNotice(kind: .refusal, message: Self.planChangedWords)
            return false
        }
        return true
    }

    func reviewSelectedPlan(task: String) async {
        guard selectedTaskId == task, let client else { return }
        do {
            let card = try await client.fetchApprovalCard(taskId: stepCards?.task.id ?? task)
            guard selectedTaskId == task, self.client === client else { return }
            guard let plan = reviewablePlan(card, root: task) else {
                notice = WorkbenchNotice(kind: .refusal, message: card.problem ?? "No plan is available to review.")
                return
            }
            approvalCard = plan
        } catch {
            guard selectedTaskId == task, self.client === client else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func requestApprovalFromCard(_ pressed: ShownPlan, note: String = "", password: String? = nil) async -> (noteSent: Bool, prompt: String?) {
        guard !isApproving, stillShowing(pressed), busyLabel == nil else { return (false, nil) }
        isApproving = true
        defer { isApproving = false }
        var proof = password ?? ""
        if proof.isEmpty && (requireApprovalConfirmation || approvalCard?.problem != nil) {
            let title = selectedRow?.title ?? pressed.root
            let unlocked = await unlockPasswordWithTouchID(reason: "Approve plan for \(title)")
            guard stillShowing(pressed) else { return (false, nil) }
            guard let unlocked, !unlocked.isEmpty else { return (false, "Confirm with your password to approve.") }
            proof = unlocked
        }
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            guard await steerTask(taskId: pressed.card.task, note: trimmed, from: sender) else { return (false, nil) }
            guard stillShowing(pressed) else { return (true, nil) }
        }
        return (!trimmed.isEmpty, await approveSelectedTask(pressed, password: proof))
    }

    @discardableResult
    func approveSelectedTask(_ pressed: ShownPlan, password: String) async -> String? {
        guard stillShowing(pressed), let digest = pressed.card.digest, let nonce = approvalCard?.nonce else { return nil }
        if requireApprovalConfirmation && password.isEmpty { return "Confirm with your password to approve." }
        let task = pressed.card.task
        busyLabel = "Approving plan…"
        defer { busyLabel = nil }

        if activeProfile.isDemo {
            demoApprovedTasks.insert(pressed.root)
            approvalCard = nil
            notice = WorkbenchNotice(kind: .info, message: "Approved plan for \(pressed.root). Build started.")
            await refreshAll()
            return nil
        }

        guard let client else { return nil }
        func refreshNonce() async throws -> String? {
            let fresh = try await client.fetchApprovalCard(taskId: task)
            guard stillShowing(pressed) else { return nil }
            approvalCard = reviewablePlan(fresh, root: pressed.root)
            guard stillShowing(pressed) else { return nil }
            return fresh.nonce
        }
        do {
            let reply: String
            do {
                reply = try await client.approveTask(taskId: task, digest: digest, nonce: nonce, password: password)
            } catch let err as ToolrollClientError where err.localizedDescription.localizedCaseInsensitiveContains("stale") {
                guard let fresh = try await refreshNonce(), stillShowing(pressed) else { return nil }
                reply = try await client.approveTask(taskId: task, digest: digest, nonce: fresh, password: password)
            }
            if selectedTaskId == pressed.root, self.client === client, approvalCard?.digest == digest, approvalCard?.task == task {
                approvalCard = nil
            }
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshAll()
        } catch let error as ToolrollClientError where handleSignInRefusal(error) {
        } catch {
            guard stillShowing(pressed) else { return nil }
            _ = try? await refreshNonce()
            guard stillShowing(pressed) else { return nil }
            if case ToolrollClientError.passwordRequired(let words) = error { return words }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
        return nil
    }

    @discardableResult
    func sendBackSelectedResult(note: String, from sender: Sender, expected: TaskReview? = nil,
                                comments: [ToolrollClient.RevisionComment] = [], request: UUID = UUID()) async -> Bool {
        let feedback = FeedbackNote(note)
        guard !feedback.tooLong, feedback.canSend || !comments.isEmpty,
              comments.isEmpty || expected != nil, busyLabel == nil, let client = still(sender)?.client else { return false }
        guard let root = selectedTaskId, let steps = stepCards,
              steps.task.id == root || steps.task.root == root,
              let review = steps.review, expected == nil || review == expected else {
            notice = WorkbenchNotice(kind: .refusal, message: "The result changed. Review it before sending feedback.")
            return false
        }
        busyLabel = "Sending back…"
        defer { busyLabel = nil }
        do {
            let reply = try await client.sendBackResult(taskId: steps.task.id, runId: review.run, source: review.source,
                                                        note: feedback.text, batch: comments.map(\.id), request: request)
            guard still(sender) != nil else { return false }
            if expected != nil, sender.chats.taskSendBackNotes[root]?.utf8.elementsEqual(note.utf8) == true {
                sender.chats.taskSendBackNotes[root] = nil
            }
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshAll()
            return still(sender) != nil
        } catch {
            guard still(sender) != nil else { return false }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return false
        }
    }

    @discardableResult
    func answerQuestion(questionId: Int, optionId: String, note: String = "", advance: Bool = true, from sender: Sender) async -> Bool {
        guard busyLabel == nil, let task = selectedTaskId,
              (stepCards?.question ?? selectedRow?.need?.question)?.id == questionId, let client = still(sender)?.client else { return false }
        busyLabel = "Sending answer…"
        defer { busyLabel = nil }

        do {
            let reply = try await client.answerQuestion(questionId: questionId, optionId: optionId, note: note)
            guard still(sender) != nil else { return false }
            if advance { notice = WorkbenchNotice(kind: .info, message: reply) }
            await refreshAll()
            if advance, selectedTaskId == task, let next = needsRows.first(where: { $0.id != task }) {
                await selectTask(next.id)
            }
            return true
        } catch {
            guard still(sender) != nil else { return false }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return false
        }
    }

    func planAgainSelectedTask(from sender: Sender) async {
        guard let sender = still(sender) else { return }
        guard let taskId = stepCards?.task.id ?? selectedTaskId else { return }
        busyLabel = "Starting plan…"
        defer { busyLabel = nil }

        guard let client = sender.client else { return }
        do {
            let reply: String
            if let stopped = stepCards?.planStopped, let again = stopped.again {
                reply = try await client.planTask(taskId: taskId, source: again.source, incident: stopped.incident)
            } else if let ask = stepCards?.plan {
                reply = try await client.planTask(taskId: taskId, source: ask.source)
            } else {
                notice = WorkbenchNotice(kind: .refusal, message: "This task cannot be planned again right now.")
                return
            }
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshAll()
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func recoverTask(_ edit: TaskRecovery, from sender: Sender) async {
        guard busyLabel == nil, let sender = still(sender), let client = sender.client, stepCards?.recovery == edit.request else { return }
        busyLabel = "Saving…"
        defer { busyLabel = nil }
        do {
            let reply = try await client.recoverTask(edit)
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshAll()
        } catch let error as ToolrollClientError where handleSignInRefusal(error) {
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func retrySelectedTask(from sender: Sender) async {
        guard busyLabel == nil, let sender = still(sender) else { return }
        guard let taskId = stepCards?.task.id ?? selectedTaskId,
              let retry = stepCards?.retry
        else { return }
        busyLabel = "Retrying build…"
        defer { busyLabel = nil }

        guard let client = sender.client else { return }
        do {
            let reply = try await client.retryTask(taskId: taskId, runId: retry.run, digest: retry.digest)
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshAll()
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func holdOrResumeSelectedTask(from sender: Sender) async {
        guard let sender = still(sender) else { return }
        guard let taskId = stepCards?.task.id ?? selectedTaskId else { return }
        busyLabel = stepCards?.held != nil ? "Resuming…" : "Pausing…"
        defer { busyLabel = nil }

        guard let client = sender.client else { return }
        do {
            let reply: String
            if let hold = stepCards?.held {
                reply = try await client.resumeHold(taskId: taskId, holdId: hold.id)
            } else {
                reply = try await client.holdTask(taskId: taskId)
            }
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshAll()
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func pauseRun(taskId: String, runId: Int, note: String? = nil, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        if activeProfile.isDemo {
            pausedRunIds.insert(runId)
            notice = WorkbenchNotice(kind: .info, message: "Build paused (demo).")
            await refreshLiveFleet(pushed: true)
            return
        }
        busyLabel = "Pausing…"
        defer { busyLabel = nil }
        guard let client = sender.client else { return }
        do {
            let reply = try await client.pauseTask(taskId: taskId, runId: runId, note: note)
            guard still(sender) != nil else { return }
            pausedRunIds.insert(runId)
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshLiveFleet(pushed: true)
            if selectedTaskId == taskId {
                await loadSelectedTaskDetails(taskId: taskId)
            }
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func resumeRun(taskId: String, runId: Int, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        if activeProfile.isDemo {
            pausedRunIds.remove(runId)
            notice = WorkbenchNotice(kind: .info, message: "Build resumed (demo).")
            await refreshLiveFleet(pushed: true)
            return
        }
        busyLabel = "Resuming…"
        defer { busyLabel = nil }
        guard let client = sender.client else { return }
        do {
            let reply = try await client.resumeTask(taskId: taskId, runId: runId)
            guard still(sender) != nil else { return }
            pausedRunIds.remove(runId)
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshLiveFleet(pushed: true)
            if selectedTaskId == taskId {
                await loadSelectedTaskDetails(taskId: taskId)
            }
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func pauseOrResumeSelectedRun(from sender: Sender) async {
        guard stepCards?.liveControls?.pause == true, let taskId = stepCards?.task.id ?? selectedTaskId,
              let runId = stepCards?.liveRun
        else { return }
        if isRunPaused(runId: runId) {
            await resumeRun(taskId: taskId, runId: runId, from: sender)
        } else {
            await pauseRun(taskId: taskId, runId: runId, from: sender)
        }
    }

    func stopSelectedTask(from sender: Sender) async {
        guard let sender = still(sender) else { return }
        guard let taskId = stepCards?.task.id ?? selectedTaskId,
              let runId = stepCards?.liveControls?.stopRun
        else { return }
        busyLabel = "Stopping run…"
        defer { busyLabel = nil }

        guard let client = sender.client else { return }
        do {
            let reply = try await client.stopTask(taskId: taskId, runId: runId)
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshAll()
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func cancelSelectedTask(from sender: Sender) async {
        guard let taskId = stepCards?.task.id ?? selectedTaskId else { return }
        await prepareCancel(taskId: taskId, alsoArchive: false, from: sender)
    }

    @discardableResult
    func createTask(title: String, project: String?, body: String, planFirst: Bool, canvasKey: String? = nil, from pressed: Sender) async -> String? {
        guard let sender = still(pressed) else { return nil }
        do {
            return try await fileTask(title: title, project: project, body: body, planFirst: planFirst, canvasKey: canvasKey, from: sender)
        } catch {
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func submitTaskDraft(_ draft: Binding<ComposerDraft>, project: String?, planFirst: Bool, details: String? = nil, preset: WorkflowPresetSummary? = nil, setup: SendSetup? = nil, onFiled: ((String?) -> Void)? = nil) -> Task<Void, Never>? {
        let setup = setup ?? draft.wrappedValue.retrySetup
        let planFirst = planFirst && (setup == nil || setup == .automatic)
        let destination = ["task", activeProfile.origin, activeProfile.account, project, String(planFirst), details, preset?.id]
        guard let sent = draft.wrappedValue.begin(destination: destination, setup: setup) else { return nil }
        let composed = ComposerAttachmentStore.composeSubmission(text: sent.text, attachments: sent.attachments)
        return Task { [sender] in
            do {
                guard self.client === sender.client else { throw ToolrollClientError.refused("The connection changed. Check the project and retry.") }
                let id = try await fileTask(title: composed.title, project: project, body: details ?? composed.goal, planFirst: planFirst, key: sent.key, preset: preset, setup: setup, from: sender)
                draft.wrappedValue.finish(sent, .sent)
                guard still(sender) != nil else { return }
                if let onFiled { onFiled(id) } else if let id, id.hasPrefix(Self.leadReceipt) { openFiledLead(id) }
            } catch {
                draft.wrappedValue.finish(sent, .failed(error.localizedDescription))
            }
        }
    }

    func fileTask(title: String, project: String?, body: String, planFirst: Bool, key: String = DirectChatDateParser.makeHex32RequestId(), canvasKey: String? = nil, preset: WorkflowPresetSummary? = nil, setup: SendSetup? = nil, from sender: Sender) async throws -> String? {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw ToolrollClientError.refused("Enter a task title.") }
        busyLabel = "Filing task…"
        defer { busyLabel = nil }

        if activeProfile.isDemo {
            if canvasKey != nil { throw ToolrollClientError.refused("Connect to a workspace to create the task.") }
            isNewTaskSheetOpen = false
            notice = WorkbenchNotice(kind: .info, message: preset.map { "Started \($0.name) (demo)." } ?? "Filed demo task \"\(trimmed)\".")
            return nil
        }
        guard let client = sender.client else { throw ToolrollClientError.refused("Not connected to Toolroll.") }
        let reply = try await client.fileTask(title: trimmed, project: project, body: body, planFirst: planFirst, key: key, canvasKey: canvasKey, preset: preset?.id, setup: setup?.setup)
        guard still(sender) != nil else { return reply.taskId }
        if canvasKey != nil && reply.taskId == nil {
            throw ToolrollClientError.refused("Task creation wasn’t confirmed. Check Tasks before retrying the pin.")
        }
        isNewTaskSheetOpen = false
        isComposingNewWork = false
        notice = WorkbenchNotice(kind: .info, message: setup.map { [reply.message, $0.setup.receipt].compactMap { $0 }.joined(separator: " · ") } ?? (reply.leadProject != nil ? nil : preset.map { "Started \($0.name)." }) ?? reply.message)
        await refreshAll()
        return reply.leadProject.map { Self.leadReceipt + $0 } ?? reply.taskId ?? reply.flowHref
    }

    func handOffTask(taskId: String, to person: String, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        busyLabel = "Handing off to \(person)…"
        defer { busyLabel = nil }

        if activeProfile.isDemo {
            var owners = presence.owners
            owners[taskId] = person
            presence = PresenceSnapshot(me: presence.me, tasks: presence.tasks, owners: owners, accounts: presence.accounts)
            notice = WorkbenchNotice(kind: .info, message: "Handed off \(taskId) to \(person).")
            return
        }
        guard let client = sender.client else { return }
        do {
            let res = try await client.assignTaskPerson(taskId: taskId, person: person)
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: res.warning ?? "Assigned \(taskId) to \(res.person).")
            await refreshAll()
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func promoteCandidate(taskId: String, candidateId: String, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        busyLabel = "Applying result…"
        defer { busyLabel = nil }

        if activeProfile.isDemo {
            if let existing = candidatesResponse {
                let updated = existing.candidates.map { c -> HandoffCandidate in
                    guard c.id == candidateId else { return c }
                    return HandoffCandidate(
                        id: c.id, author: c.author, createdAt: c.createdAt, files: c.files, note: c.note,
                        stale: false, promotedAt: "just now", promotedBy: "alex", runId: 15,
                        branch: "tr/\(taskId)/c-\(c.id.prefix(6))", headCommit: "9ab4c102",
                        checkStatus: "passed", liveCheckState: "passed", publication: nil, canOpenPr: true
                    )
                }
                candidatesResponse = CandidatesListResponse(ok: true, taskId: taskId, currentBaseCommit: existing.currentBaseCommit, candidates: updated)
            }
            notice = WorkbenchNotice(kind: .info, message: "Applied result \(candidateId.prefix(8)) — checks passed.")
            return
        }
        guard let client = sender.client else { return }
        do {
            let res = try await client.promoteCandidate(taskId: taskId, candidateId: candidateId)
            guard still(sender) != nil else { return }
            let runStr = res.runId.map { "Run #\($0)" } ?? "task"
            notice = WorkbenchNotice(kind: .info, message: "Applied result \(candidateId.prefix(8)) to \(runStr). Checks queued.")
            await loadSelectedTaskDetails(taskId: taskId)
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func openCandidatePr(taskId: String, candidateId: String, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        busyLabel = "Opening Pull Request…"
        defer { busyLabel = nil }

        if activeProfile.isDemo {
            if let existing = candidatesResponse {
                let updated = existing.candidates.map { c -> HandoffCandidate in
                    guard c.id == candidateId else { return c }
                    return HandoffCandidate(
                        id: c.id, author: c.author, createdAt: c.createdAt, files: c.files, note: c.note,
                        stale: c.stale, promotedAt: c.promotedAt, promotedBy: c.promotedBy, runId: c.runId,
                        branch: c.branch, headCommit: c.headCommit, checkStatus: c.checkStatus,
                        liveCheckState: c.liveCheckState,
                        publication: CandidatePublication(id: 1, state: "opened", prNumber: 488, prUrl: "https://github.com/ap9000/toolroll/pull/488"),
                        canOpenPr: false
                    )
                }
                candidatesResponse = CandidatesListResponse(ok: true, taskId: taskId, currentBaseCommit: existing.currentBaseCommit, candidates: updated)
            }
            notice = WorkbenchNotice(kind: .info, message: "Opened PR #488.")
            return
        }
        guard let client = sender.client else { return }
        do {
            let res = try await client.openCandidatePr(taskId: taskId, candidateId: candidateId)
            guard still(sender) != nil else { return }
            if let prNum = res.publication.prNumber {
                notice = WorkbenchNotice(kind: .info, message: "Opened PR #\(prNum) for Run #\(res.runId).")
            } else {
                notice = WorkbenchNotice(kind: .info, message: "Queued Git Push & PR publication (\(res.publication.state)) for Run #\(res.runId).")
            }
            await loadSelectedTaskDetails(taskId: taskId)
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func openNewTerminal(project: String?) {
        guard supportsProjectTerminals, !isSetupOpen else { return }
        let targetProject = (project?.isEmpty == false ? project : nil)
            ?? selectedRow?.project
            ?? selectedProject
        presentStandalone(id: nil)
        terminalDraftProject = targetProject ?? ""
        autoStartShellIfReady(project: targetProject, threadKey: nil)
    }

    private func presentStandalone(id: String?) {
        if !showingStandaloneTerminal {
            if workspaceMode != .workbench { terminalOrigin = .workspace(workspaceMode) }
            else if let chat = selectedChatThreadId { terminalOrigin = .chat(chat) }
            else if let task = selectedTaskId { terminalOrigin = .task(task) }
            else if let history = selectedCliThreadId { terminalOrigin = .history(history) }
            else { terminalOrigin = .home(isComposingNewWork) }
        }
        workspaceMode = .workbench
        paneWorkspace.focusPrimaryWork()
        drawerFocused = false
        isComposingNewWork = false
        selectedCliThreadId = nil
        selectedChatThreadId = nil
        selectedTaskId = nil
        selectedTerminalId = id
        terminalStore.activeTerminalId = id
        if notice?.kind == .info { notice = nil }
        detachHiddenTerminals()
    }

    func leaveStandaloneTerminal() {
        selectedTerminalId = nil
        let origin = terminalOrigin
        terminalOrigin = nil
        switch origin {
        case .chat(let id) where chatThreads.contains(where: { $0.id == id }):
            selectChatThread(id)
        case .task(let id):
            if stepCards?.task.id == id {
                selectedTaskId = id
                setTaskViewMode(.activity)
                restartSSE()
            } else {
                Task { await selectTask(id, recordHistory: false) }
            }
        case .history(let id):
            if let thread = localCliThreads.first(where: { $0.id == id }) { selectCliThread(thread) }
            else { openWorkHome() }
        case .workspace(let mode): workspaceMode = mode
        case .home(let composing): isComposingNewWork = composing
        default: openWorkHome()
        }
        detachHiddenTerminals()
    }

    func showTerminalDrawer(id: String?, task: String? = nil) {
        drawerTerminalId = id
        drawerTaskId = task == selectedTaskId ? task : nil
        inspectorTab = .terminal
        suppressInspectorTerminalAutoEnsure = true
        isInspectorVisible = true
        suppressInspectorTerminalAutoEnsure = false
        drawerFocused = true
        detachHiddenTerminals()
    }

    private func isTerminalLive(_ id: String?) -> Bool {
        guard let id else { return false }
        if terminalStore.session(for: id)?.isExited == true { return false }
        if let summary = terminalStore.summariesById[id] { return summary.endedAt == nil }
        return terminalStore.session(for: id) != nil
    }

    private var canPrepareDrawerTerminal: Bool {
        !isSetupOpen && pendingTerminalStart == nil && terminalStore.canStartNewTerminal
            && (drawerTaskId != nil || supportsProjectTerminals || activeProfile.isDemo)
    }

    private func reusableDrawerTaskTerminalId(for taskId: String) -> String? {
        guard let id = taskTerminalId(taskId),
              id != activeAgentSetupTerminalId,
              !canvasTerminalIds.contains(id),
              !terminalStore.paneOwnedTerminalIds.contains(id) else { return nil }
        if isTerminalLive(id) || terminalStore.session(for: id)?.isRendering == true {
            return id
        }
        return nil
    }

    private func reusableDrawerProjectTerminalId(for targetPath: String?) -> String? {
        guard targetPath != nil || activeProfile.isDemo else { return nil }
        let excluded = canvasTerminalIds.union(terminalStore.paneOwnedTerminalIds)
        if let currentId = drawerSessionId,
           !excluded.contains(currentId),
           isTerminalLive(currentId) {
            if let summary = terminalSummary(forId: currentId) {
                if summary.task == nil && summary.threadId == nil && (targetPath == nil || summary.repo == targetPath) {
                    return currentId
                }
            } else if activeProfile.isDemo, let session = terminalStore.session(for: currentId),
                      session.taskId == nil {
                let targetName = targetPath.map { URL(fileURLWithPath: $0).lastPathComponent }
                if targetPath == nil || session.project == targetPath || session.project == targetName {
                    return currentId
                }
            }
        }
        if let targetPath {
            if let existing = terminalStore.summaries
                .filter({
                    $0.endedAt == nil && $0.task == nil && $0.threadId == nil && $0.repo == targetPath
                        && $0.id != activeAgentSetupTerminalId
                        && !excluded.contains($0.id)
                })
                .sorted(by: { $0.startedAt > $1.startedAt })
                .first {
                return existing.id
            }
            if activeProfile.isDemo {
                let targetName = URL(fileURLWithPath: targetPath).lastPathComponent
                if let existing = terminalStore.sessions.values.first(where: {
                    !$0.isExited && $0.taskId == nil
                        && ($0.project == targetPath || $0.project == targetName)
                        && $0.terminalId != nil
                        && !excluded.contains($0.terminalId!)
                })?.terminalId {
                    return existing
                }
            }
        }
        return nil
    }

    private func openInspectorTerminalForCurrentContext() {
        let useTaskBuild = workspaceMode == .workbench && selectedChatThreadId == nil
            && selectedTaskId.map(canUseTaskBuildTerminal) == true
        let nextTaskId: String? = useTaskBuild ? selectedTaskId : nil
        if let taskId = nextTaskId, selectedTaskId == taskId, taskViewMode != .activity {
            setTaskViewMode(.activity)
        }
        let existingId: String? = if let taskId = nextTaskId {
            reusableDrawerTaskTerminalId(for: taskId)
        } else {
            reusableDrawerProjectTerminalId(for: currentTerminalContextProjectPath)
        }
        showTerminalDrawer(id: existingId, task: nextTaskId)
        if let window = NSApp?.keyWindow, window.attachedSheet == nil, window.firstResponder is NSTextView {
            window.makeFirstResponder(nil)
        }
        if existingId == nil && canPrepareDrawerTerminal {
            isPreparingDrawerTerminal = true
        }
        Task { await ensureDrawerTerminalForCurrentContext() }
    }

    private func registeredTerminalProjectPath(for candidate: String?) -> String? {
        guard let raw = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        if activeProfile.isDemo { return raw }
        let projects = terminalsResponse?.projects ?? []
        if raw.hasPrefix("/") {
            return projects.first(where: { $0.path == raw })?.path
        }
        if let resolved = resolvedProjectPath(for: raw),
           let exact = projects.first(where: { $0.path == resolved })?.path {
            return exact
        }
        return projects.first(where: { $0.name.caseInsensitiveCompare(raw) == .orderedSame })?.path
    }

    var currentTerminalContextProjectPath: String? {
        if workspaceMode == .canvas, let path = registeredTerminalProjectPath(for: canvasProjectRoot) {
            return path
        }
        if workspaceMode == .workbench {
            if let cli = selectedCliThread,
               let path = registeredTerminalProjectPath(for: cli.projectPath ?? cli.projectName) {
                return path
            }
            if let chat = selectedChatThread,
               let path = registeredTerminalProjectPath(for: chat.projectName) {
                return path
            }
            if let row = selectedRow,
               let path = registeredTerminalProjectPath(for: row.project) {
                return path
            }
            if let stepProject = stepCards?.task.project,
               let path = registeredTerminalProjectPath(for: stepProject) {
                return path
            }
        }
        if let path = registeredTerminalProjectPath(for: activeProject ?? selectedProject) {
            return path
        }
        let choices = terminalProjects(matching: nil)
        return choices.count == 1 ? choices.first : nil
    }

    var currentTerminalContextProjectName: String? {
        if workspaceMode == .canvas, !canvasProjectName.isEmpty {
            return canvasProjectName
        }
        if workspaceMode == .workbench {
            if let cli = selectedCliThread { return cli.projectName }
            if let chat = selectedChatThread { return chat.projectName }
            if let row = selectedRow { return row.project }
            if let stepProject = stepCards?.task.project, !stepProject.isEmpty { return stepProject }
        }
        return activeProject ?? selectedProject ?? terminalProject
    }

    public func toggleBottomTerminal() {
        if isBottomTerminalOpen {
            closeBottomTerminal()
        } else {
            isBottomTerminalOpen = true
            drawerFocused = true
            if drawerSessionId == nil && canPrepareDrawerTerminal {
                isPreparingDrawerTerminal = true
            }
            Task { await ensureBottomTerminalForCurrentContext() }
        }
    }

    public func openDockedBrowser() {
        sharedBrowserSender = sender
        notifier.discardTap()
        inspectorTab = .browser
        isInspectorVisible = true
    }

    public func openSurfaceLauncher() {
        inspectorTab = .launcher
        isInspectorVisible = true
    }

    public func closeBottomTerminal() {
        isBottomTerminalOpen = false
        if !(isInspectorVisible && inspectorTab == .terminal) {
            drawerFocused = false
            isPreparingDrawerTerminal = false
        }
        detachHiddenTerminals()
    }

    public func ensureBottomTerminalForCurrentContext() async {
        guard isBottomTerminalOpen, !isSetupOpen else { return }
        await ensureDrawerTerminalForCurrentContext()
    }

    public func ensureDrawerTerminalForCurrentContext() async {
        guard drawerVisible, !isSetupOpen else {
            isPreparingDrawerTerminal = false
            return
        }
        isPreparingDrawerTerminal = true
        defer { isPreparingDrawerTerminal = false }

        if workspaceMode == .workbench, selectedChatThreadId == nil, let taskId = selectedTaskId,
           canUseTaskBuildTerminal(taskId) {
            drawerTaskId = taskId
            if let existing = reusableDrawerTaskTerminalId(for: taskId) {
                drawerTerminalId = existing
                await reattachTerminal(id: existing, makeActive: false)
                return
            }
            drawerTerminalId = nil
            await startTerminalForCurrentContext(program: "shell", threadKey: TerminalSessionStore.taskThreadKey(taskId))
            return
        }

        drawerTaskId = nil
        if !activeProfile.isDemo && isLocalSession && terminalsResponse == nil, let boundClient = client {
            let generation = terminalStore.sessionGeneration
            if let fresh = try? await boundClient.fetchTerminals(),
               terminalStore.isCurrent(generation: generation, client: boundClient) {
                terminalsResponse = fresh
            }
            guard drawerVisible, !isSetupOpen else { return }
        }

        let targetPath = currentTerminalContextProjectPath
        if let existing = reusableDrawerProjectTerminalId(for: targetPath) {
            drawerTerminalId = existing
            await reattachTerminal(id: existing, makeActive: false)
            return
        }
        if let targetPath, supportsProjectTerminals || activeProfile.isDemo {
            drawerTerminalId = nil
            await startTerminalForCurrentContext(program: "shell", projectOverride: targetPath, threadKey: "drawer")
        }
    }

    func openProjectTerminalInDrawer(project: String? = nil) {
        drawerTaskId = nil
        guard let targetPath = project == nil ? currentTerminalContextProjectPath : registeredTerminalProjectPath(for: project) else {
            notice = WorkbenchNotice(kind: .info, message: "Choose a connected project to open a terminal.")
            return
        }
        let existing = reusableDrawerProjectTerminalId(for: targetPath)
        showTerminalDrawer(id: existing, task: nil)
        if let existing {
            Task { await reattachTerminal(id: existing, makeActive: false) }
            return
        }
        if canPrepareDrawerTerminal {
            isPreparingDrawerTerminal = true
        }
        Task {
            defer { isPreparingDrawerTerminal = false }
            guard drawerVisible, !isSetupOpen else { return }
            guard supportsProjectTerminals || activeProfile.isDemo else { return }
            await startTerminalForCurrentContext(program: "shell", projectOverride: targetPath, threadKey: "drawer")
        }
    }

    func showTaskDrawer(_ task: String, program: String = "shell") {
        drawerProgram = program
        if selectedTaskId == task { setTaskViewMode(.activity) }
        showTerminalDrawer(id: taskTerminalId(task), task: task)
    }

    @discardableResult
    func moveTerminal(_ id: String, from source: UUID?, beside target: UUID, axis: PaneSplitAxis) -> Bool {
        guard !isSetupOpen, workspaceMode == .workbench, id != activeAgentSetupTerminalId,
              paneWorkspace.root.pane(id: target) != nil,
              let state = terminalStore.terminalState(forTerminalId: id) else { return false }
        if let source {
            guard terminalStore.boundTerminalId(forThreadKey: TerminalSessionStore.paneThreadKey(source)) == id,
                  paneWorkspace.moveTerminal(source, beside: target, axis: axis) else { return false }
            drawerFocused = false
            return true
        }
        guard !terminalStore.paneOwnedTerminalIds.contains(id) else { return false }
        let project = terminalStore.summariesById[id]?.repo ?? terminalStore.session(for: id)?.project
        var next = paneWorkspace
        let pane = next.split(paneId: target, axis: axis, newContent: .terminal(program: state.program, project: project))
        let prior = terminalStore.threadTerminalBindings.filter { $0.value == id }
        guard prior.count <= 1 else { return false }
        let wasSecondary = terminalStore.splitTerminalId == id
        guard terminalStore.transfer(terminalId: id, fromThreadKey: prior.first?.key, toPane: pane.id, project: project) else { return false }
        paneWorkspace = next
        if selectedTerminalId == id { leaveStandaloneTerminal() }
        if wasSecondary { closeTerminalSplit() }
        if drawerTerminalId == id {
            drawerTerminalId = nil
            if drawerVisible { isInspectorVisible = false }
        }
        if let chat = selectedChatThreadId, prior.keys.contains(TerminalSessionStore.chatThreadKey(chat)) {
            chatThreadViewMode = .chat
        }
        if let task = selectedTaskId, terminalStore.summariesById[id]?.task == task || prior.keys.contains(TerminalSessionStore.taskThreadKey(task)) {
            taskViewMode = .activity
        }
        focusPane(id: pane.id)
        return true
    }

    public func attachOrStartTerminal(
        taskId: String,
        program: String = "shell",
        openDrawer: Bool = true,
        password: String? = nil
    ) async {
        if openDrawer {
            showTaskDrawer(taskId, program: program)
            return
        }
        busyLabel = "Attaching \(program) Live Terminal…"
        defer { busyLabel = nil }

        let taskThreadKey = TerminalSessionStore.taskThreadKey(taskId)
        if activeProfile.isDemo {
            let demoId = "demo-term-\(taskId)-\(program)-\(UUID().uuidString.prefix(6))"
            do {
                _ = try terminalStore.attachDemo(
                    terminalId: demoId,
                    taskId: taskId,
                    project: selectedRow?.project ?? "toolroll",
                    program: program,
                    branch: "tr/\(taskId)/live",
                    controller: "sam",
                    me: "alex",
                    makeActive: true
                )
                terminalStore.bind(terminalId: demoId, toThreadKey: taskThreadKey)
                if drawerVisible && drawerTaskId == taskId { drawerTerminalId = demoId }
                detachHiddenTerminals()
            } catch {
                notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            }
            return
        }
        guard let boundClient = client else { return }
        let generation = terminalStore.sessionGeneration
        let bound = connectionBinding
        let taskRow = workRowsResponse.rows.first(where: { $0.id == taskId })
            ?? archivedRows.first(where: { $0.id == taskId })
        let stepProject = stepCards?.task.id == taskId ? stepCards?.task.project : nil
        let rawProject = [taskRow?.project, stepProject]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first(where: { !$0.isEmpty })
        let targetProject = rawProject
        let targetProjectName = rawProject.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "the project"
        let targetRun = taskBuildRun(taskId)
        if isLocalSession && targetRun == nil {
            notice = WorkbenchNotice(kind: .refusal, message: "Choose a saved build or open a project terminal.")
            return
        }
        let paneOwned = terminalStore.paneOwnedTerminalIds

        if let existingId = taskTerminalId(taskId),
           let state = terminalStore.terminalState(forTerminalId: existingId),
           state.isRunning,
           state.program == program {
            do {
                _ = try await terminalStore.reattach(
                    terminalId: existingId,
                    client: boundClient,
                    makeActive: true,
                    expectedGeneration: generation
                )
                guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
                terminalStore.bind(terminalId: existingId, toThreadKey: taskThreadKey)
                detachHiddenTerminals()
                return
            } catch TerminalSessionStoreError.staleSession {
                return
            } catch {
                guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
                notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
                return
            }
        }

        do {
            try terminalStore.validateCanStartOrReuseTerminal(
                taskId: taskId,
                runId: targetRun,
                project: targetProjectName,
                program: program,
                reuseExisting: !isLocalSession
            )
            let outcome = try await terminalStore.startAndAttach(
                client: boundClient,
                expectedGeneration: generation,
                taskId: taskId,
                project: targetProjectName,
                makeActive: true,
                start: { client in
                    if self.isLocalSession {
                        return try await client.startNewTerminal(project: targetProject, taskId: taskId,
                                                                 runId: targetRun, program: program, password: password)
                    }
                    return try await client.startOrReuseTerminal(
                        taskId: taskId,
                        project: targetProject,
                        runId: targetRun,
                        program: program,
                        password: password,
                        excluding: paneOwned
                    )
                }
            )
            guard let outcome else { return }
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            let started = outcome.started
            terminalStore.bind(terminalId: started.id, toThreadKey: taskThreadKey)
            if drawerVisible && drawerTaskId == taskId { drawerTerminalId = started.id }
            detachHiddenTerminals()
            if let fresh = try? await boundClient.fetchTerminals(),
               terminalStore.isCurrent(generation: generation, client: boundClient) {
                terminalsResponse = fresh
            }
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            terminalIsScratch = started.scratch == true
            if terminalIsScratch {
                notice = WorkbenchNotice(kind: .refusal, message: started.note ?? "This terminal opened outside the selected build.")
            }
        } catch TerminalSessionStoreError.staleSession {
            return
        } catch ToolrollClientError.passwordRequired(let msg) {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            pendingTerminalStart = PendingTerminalStart(
                pressed: Pressed(client: boundClient),
                taskId: taskId,
                project: targetProject,
                runId: targetRun,
                program: program,
                openDrawer: openDrawer,
                reuseExisting: !isLocalSession,
                threadKey: taskThreadKey,
                inSplitPane: false,
                selectAsStandalone: false,
                message: msg,
                connectionGeneration: generation,
                origin: bound.origin,
                account: bound.account
            )
        } catch ToolrollClientError.fullSignInNeeded {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            isSignInSheetOpen = true
        } catch ToolrollClientError.passwordNotSet {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            isSetPasswordOpen = true
        } catch {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func startProjectTerminal(
        project: String?,
        program: String = "shell",
        openDrawer: Bool = false,
        threadKey: String? = nil,
        inSplitPane: Bool = false,
        selectAsStandalone: Bool = true,
        password: String? = nil
    ) async {
        if openDrawer { showTerminalDrawer(id: nil) }
        busyLabel = "Starting \(program) Live Terminal…"
        defer { busyLabel = nil }

        let matches = terminalProjects(matching: project)
        guard supportsProjectTerminals, matches.count == 1, let resolvedPath = matches.first else {
            notice = WorkbenchNotice(kind: .refusal, message: "Choose a registered project on this Mac.")
            return
        }
        let projectLabel = URL(fileURLWithPath: resolvedPath).lastPathComponent
        let isPaneKey = threadKey.map(TerminalSessionStore.isPaneKey) ?? false
        if activeProfile.isDemo {
            let demoId = "demo-term-\(program)-\(UUID().uuidString.prefix(6))"
            do {
                _ = try terminalStore.attachDemo(
                    terminalId: demoId,
                    taskId: nil,
                    project: projectLabel,
                    program: program,
                    branch: projectLabel,
                    controller: "alex",
                    me: "alex",
                    makeActive: !inSplitPane && !isPaneKey
                )
                applyStartedTerminalPlacement(
                    terminalId: demoId,
                    threadKey: threadKey,
                    project: resolvedPath,
                    inSplitPane: inSplitPane,
                    selectAsStandalone: selectAsStandalone
                )
            } catch {
                notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            }
            return
        }
        guard let boundClient = client else { return }
        let generation = terminalStore.sessionGeneration
        let bound = connectionBinding
        do {
            try terminalStore.validateCanStartOrReuseTerminal(
                taskId: nil,
                runId: nil,
                project: projectLabel,
                program: program,
                reuseExisting: false
            )
            let outcome = try await terminalStore.startAndAttach(
                client: boundClient,
                expectedGeneration: generation,
                taskId: nil,
                project: projectLabel,
                makeActive: !inSplitPane && !isPaneKey,
                start: { client in
                    try await client.startNewTerminal(project: resolvedPath, program: program, password: password)
                }
            )
            guard let outcome else { return }
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            let started = outcome.started
            applyStartedTerminalPlacement(
                terminalId: started.id,
                threadKey: threadKey,
                project: resolvedPath,
                inSplitPane: inSplitPane,
                selectAsStandalone: selectAsStandalone
            )
            if let fresh = try? await boundClient.fetchTerminals(),
               terminalStore.isCurrent(generation: generation, client: boundClient) {
                terminalsResponse = fresh
            }

        } catch TerminalSessionStoreError.staleSession {
            return
        } catch ToolrollClientError.passwordRequired(let msg) {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            pendingTerminalStart = PendingTerminalStart(
                pressed: Pressed(client: boundClient),
                taskId: nil,
                project: resolvedPath,
                runId: nil,
                program: program,
                openDrawer: openDrawer,
                reuseExisting: false,
                threadKey: threadKey,
                inSplitPane: inSplitPane,
                selectAsStandalone: selectAsStandalone,
                message: msg,
                connectionGeneration: generation,
                origin: bound.origin,
                account: bound.account
            )
        } catch ToolrollClientError.fullSignInNeeded {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            isSignInSheetOpen = true
        } catch ToolrollClientError.passwordNotSet {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            isSetPasswordOpen = true
        } catch {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func submitPendingTerminalStart(password: String, request: UUID) async -> String? {
        guard let pending = pendingTerminalStart, pending.id == request else { return Self.reconnectedWords }
        let placement = pending.threadKey ?? (pending.inSplitPane ? "split" : "standalone")
        guard terminalStartInFlight.insert(placement).inserted else { return "A terminal is already starting." }
        defer { terminalStartInFlight.remove(placement) }
        guard !password.isEmpty else { return "Enter your Toolroll password to start a terminal." }
        let generation = pending.connectionGeneration
        let bound = connectionBinding
        guard let boundClient = client,
              terminalStore.isCurrent(generation: generation, client: boundClient),
              bound.origin == pending.origin,
              bound.account == pending.account
        else {
            pendingTerminalStart = nil
            return Self.reconnectedWords
        }
        if let setupKind = pending.agentSetupKind, let agentId = pending.agentId {
            let agentName = pending.agentName ?? agentId
            do {
                let termId = try await boundClient.startAgentTerminal(
                    kind: setupKind,
                    agentId: agentId,
                    confirmCommand: pending.agentConfirmCommand,
                    password: password
                )
                guard terminalStore.isCurrent(generation: generation, client: boundClient) else {
                    pendingTerminalStart = nil
                    return nil
                }
                let session = try await terminalStore.attach(
                    client: boundClient,
                    terminalId: termId,
                    taskId: nil,
                    project: "",
                    program: agentId,
                    branch: "setup",
                    makeActive: false,
                    expectedGeneration: generation
                )
                guard terminalStore.isCurrent(generation: generation, client: boundClient) else {
                    pendingTerminalStart = nil
                    return nil
                }
                pendingTerminalStart = nil
                activeAgentSetupTitle = "\(setupKind == "install" ? "Installing" : "Signing in to") \(agentName)"
                activeAgentSetupTerminalId = termId
                _ = session.requestTakeControl()
                return nil
            } catch TerminalSessionStoreError.staleSession {
                pendingTerminalStart = nil
                return nil
            } catch {
                guard terminalStore.isCurrent(generation: generation, client: boundClient) else {
                    pendingTerminalStart = nil
                    return nil
                }
                return error.localizedDescription
            }
        }
        if let threadId = pending.directChatThreadId {
            let targetMode = pending.directChatTargetMode ?? .terminal
            let thread = chatThreads.first(where: { $0.id == threadId })
            do {
                let result = try await boundClient.startDirectChatTerminal(
                    threadId: threadId,
                    waitForTurn: false,
                    password: password
                )
                guard terminalStore.isCurrent(generation: generation, client: boundClient) else {
                    pendingTerminalStart = nil
                    return nil
                }
                pendingTerminalStart = nil
                switch result {
                case .started(let termId, let sv):
                    if let sv { directChatSessionViews[threadId] = sv }
                    _ = try await terminalStore.attach(
                        client: boundClient,
                        terminalId: termId,
                        taskId: nil,
                        project: thread?.projectName ?? "",
                        program: "claude",
                        branch: thread?.branch ?? "",
                        makeActive: true,
                        expectedGeneration: generation
                    )
                    guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return nil }
                    _ = terminalStore.bind(terminalId: termId, toThreadKey: TerminalSessionStore.chatThreadKey(threadId), project: nil)
                    applyChatViewModeDirect(targetMode, for: threadId)
                    if let fresh = try? await boundClient.fetchTerminals(),
                       terminalStore.isCurrent(generation: generation, client: boundClient) {
                        terminalsResponse = fresh
                    }
                    ensureDirectChatPolling()
                    return nil
                case .waiting(_, let sv):
                    if let sv { directChatSessionViews[threadId] = sv }
                    waitingToOpenChatTerminal[threadId] = targetMode
                    ensureDirectChatPolling()
                    return nil
                }
            } catch TerminalSessionStoreError.staleSession {
                pendingTerminalStart = nil
                return nil
            } catch {
                guard terminalStore.isCurrent(generation: generation, client: boundClient) else {
                    pendingTerminalStart = nil
                    return nil
                }
                return error.localizedDescription
            }
        }
        let resolvedPath = pending.project
        if let task = pending.taskId, isLocalSession, pending.runId == nil || pending.runId != taskBuildRun(task) {
            return "The selected build changed. Reopen the terminal."
        }
        if pending.taskId == nil, !terminalProjects(matching: resolvedPath).contains(resolvedPath ?? "") {
            return "This project is no longer available."
        }
        if let key = pending.threadKey, TerminalSessionStore.isPaneKey(key),
           !paneWorkspace.allLeaves.contains(where: { TerminalSessionStore.paneThreadKey($0.id) == key }) {
            return "This pane has closed."
        }
        let paneOwned = terminalStore.paneOwnedTerminalIds
        let projectLabel = pending.project.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "workspace"
        do {
            let canReuse = pending.reuseExisting && pending.taskId != nil && !isLocalSession
            try terminalStore.validateCanStartOrReuseTerminal(
                taskId: pending.taskId,
                runId: pending.runId,
                project: projectLabel,
                program: pending.program,
                reuseExisting: canReuse
            )
            let outcome = try await terminalStore.startAndAttach(
                client: boundClient,
                expectedGeneration: generation,
                taskId: pending.taskId,
                project: projectLabel,
                makeActive: !pending.inSplitPane && !(pending.threadKey.map(TerminalSessionStore.isPaneKey) ?? false),
                start: { client in
                    if canReuse, let taskId = pending.taskId, !taskId.isEmpty {
                        return try await client.startOrReuseTerminal(
                            taskId: taskId,
                            project: resolvedPath,
                            runId: pending.runId,
                            program: pending.program,
                            password: password,
                            excluding: paneOwned
                        )
                    }
                    return try await client.startNewTerminal(project: resolvedPath,
                                                             taskId: pending.taskId, runId: pending.runId,
                                                             program: pending.program, password: password)
                }
            )
            guard let outcome else {
                pendingTerminalStart = nil
                return nil
            }
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else {
                pendingTerminalStart = nil
                return nil
            }
            pendingTerminalStart = nil
            applyStartedTerminalPlacement(
                terminalId: outcome.started.id,
                threadKey: pending.threadKey,
                project: pending.taskId == nil ? resolvedPath : nil,
                inSplitPane: pending.inSplitPane,
                selectAsStandalone: pending.selectAsStandalone
            )
            if let fresh = try? await boundClient.fetchTerminals(),
               terminalStore.isCurrent(generation: generation, client: boundClient) {
                terminalsResponse = fresh
            }
            return nil
        } catch TerminalSessionStoreError.staleSession {
            pendingTerminalStart = nil
            return nil
        } catch {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else {
                pendingTerminalStart = nil
                return nil
            }
            return error.localizedDescription
        }
    }

    private func applyStartedTerminalPlacement(
        terminalId: String,
        threadKey: String?,
        project: String? = nil,
        inSplitPane: Bool,
        selectAsStandalone: Bool
    ) {
        if let threadKey {
            let paneStillOpen = !TerminalSessionStore.isPaneKey(threadKey) || paneWorkspace.allLeaves.contains {
                TerminalSessionStore.paneThreadKey($0.id) == threadKey
            }
            if paneStillOpen, TerminalSessionStore.isPaneKey(threadKey),
               let old = terminalStore.boundTerminalId(forThreadKey: threadKey),
               terminalStore.session(for: old)?.isExited == true || terminalStore.summariesById[old]?.endedAt != nil {
                terminalStore.unbind(threadKey: threadKey)
            }
            if !paneStillOpen || !terminalStore.bind(terminalId: terminalId, toThreadKey: threadKey, project: project) {
                terminalStore.detach(terminalId: terminalId)
                detachHiddenTerminals()
                return
            }
        }
        if inSplitPane {
            terminalStore.splitTerminalId = terminalId
            isTerminalSplitOpen = true
        } else if selectAsStandalone && threadKey == nil {
            presentStandalone(id: terminalId)
        } else if threadKey == nil || (drawerVisible && drawerTaskId.map(TerminalSessionStore.taskThreadKey) == threadKey) {
            drawerTerminalId = terminalId
        }
        detachHiddenTerminals()
    }

    public func selectTerminalThread(_ terminalId: String) async {
        guard !terminalStore.paneOwnedTerminalIds.contains(terminalId) else { return }
        guard terminalId != activeAgentSetupTerminalId, terminalStore.terminalState(forTerminalId: terminalId) != nil else { return }
        presentStandalone(id: terminalId)
        await reattachTerminal(id: terminalId, makeActive: true)
    }

    public func openTerminalInSplit(_ terminalId: String) async {
        guard !terminalStore.paneOwnedTerminalIds.contains(terminalId) else { return }
        if let primary = selectedTerminalId, primary != terminalId {
            terminalStore.splitTerminalId = terminalId
            isTerminalSplitOpen = true
            await reattachTerminal(id: terminalId, makeActive: false)
            return
        }
        moveTerminal(terminalId, from: nil, beside: paneWorkspace.focusedPaneId, axis: .horizontal)
    }

    public func closeTerminalSplit() {
        secondaryTerminalFocused = false
        isTerminalSplitOpen = false
        terminalStore.splitTerminalId = nil
        if selectedChatThreadId != nil && chatThreadViewMode == .split {
            chatThreadViewMode = .chat
        }
        if selectedTaskId != nil && taskViewMode == .split {
            taskViewMode = .activity
        }
        detachHiddenTerminals()
    }

    public func reattachTerminal(id: String, makeActive: Bool = true) async {
        guard visibleTerminalIds.contains(id), id != activeAgentSetupTerminalId,
              reattaching.insert(id).inserted else { return }
        defer { reattaching.remove(id) }
        if let session = terminalStore.session(for: id), !session.isAttached, !session.isExited,
           terminalsAwaitingReconnect.remove(id) != nil {
            session.replaceSurface(WorkbenchSurfaces.make())
        }
        if let session = terminalStore.session(for: id), session.isAttached,
           session.isExited || session.connectionState == .connecting { return }
        if activeProfile.isDemo {
            if let existing = terminalStore.session(for: id), existing.isAttached {
                if makeActive { terminalStore.activeTerminalId = id }
            } else {
                _ = try? terminalStore.reattachDemo(terminalId: id, makeActive: makeActive)
            }
            detachHiddenTerminals()
            return
        }
        guard let boundClient = client else { return }
        let generation = terminalStore.sessionGeneration
        if let existing = terminalStore.session(for: id),
           existing.isAttached,
           existing.connectionState == .connected {
            if makeActive {
                terminalStore.activeTerminalId = id
            }
            detachHiddenTerminals()
            return
        }
        do {
            _ = try await terminalStore.reattach(
                terminalId: id,
                client: boundClient,
                makeActive: makeActive,
                expectedGeneration: generation
            )
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            detachHiddenTerminals()
        } catch TerminalSessionStoreError.staleSession {
            return
        } catch {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func startTerminalForCurrentContext(
        program: String,
        projectOverride: String? = nil,
        threadKey: String? = nil,
        inSplitPane: Bool = false
    ) async {
        guard pendingTerminalStart == nil, !isSetupOpen else { return }
        let placement = threadKey ?? (inSplitPane ? "split" : "standalone")
        guard terminalStartInFlight.insert(placement).inserted else { return }
        defer { terminalStartInFlight.remove(placement) }
        if let key = threadKey, key.hasPrefix("task:") {
            await attachOrStartTerminal(taskId: String(key.dropFirst(5)), program: program, openDrawer: false)
            return
        }
        await startProjectTerminal(
            project: projectOverride, program: program,
            threadKey: threadKey == "drawer" ? nil : threadKey,
            inSplitPane: inSplitPane, selectAsStandalone: !inSplitPane && threadKey == nil
        )
    }

    public func detachTerminal(id: String) {
        terminalStore.detach(terminalId: id)
    }

    func confirmEndTerminal(_ id: String) {
        guard pendingEndTerminalId == id, id != activeAgentSetupTerminalId else { return }
        let generation = terminalStore.sessionGeneration
        pendingEndTerminalId = nil
        Task {
            guard generation == terminalStore.sessionGeneration else { return }
            await closeTerminal(id: id)
        }
    }

    private func closeTerminal(id: String) async {
        if activeProfile.isDemo {
            terminalStore.markExited(terminalId: id, code: 0, signal: nil)
            return
        }
        guard let boundClient = client else { return }
        let generation = terminalStore.sessionGeneration
        let closingChatThreadId = terminalStore.summariesById[id]?.threadId
            ?? directChatSessionViews.first(where: { $0.value.terminalId == id })?.key
        do {
            try await boundClient.closeTerminal(terminalId: id)
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            if let fresh = try? await boundClient.fetchTerminals(),
               terminalStore.isCurrent(generation: generation, client: boundClient) {
                terminalsResponse = fresh
            }
            if let tid = closingChatThreadId {
                chats.queuedTerminalMessagesByThread.removeValue(forKey: tid)
                terminalStore.unbind(threadKey: TerminalSessionStore.chatThreadKey(tid))
                if chatMode(for: tid) != .chat {
                    applyChatViewModeDirect(.chat, for: tid)
                }
                await refreshDirectChatDetail(threadId: tid)
            }
        } catch {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func removeTerminal(id: String) async {
        guard terminalStore.session(for: id)?.isExited == true || terminalStore.summariesById[id]?.endedAt != nil else { return }
        func clearRemovedTerminal() {
            if selectedTerminalId == id { leaveStandaloneTerminal() }
            if terminalStore.splitTerminalId == id { closeTerminalSplit() }
            if drawerTerminalId == id { drawerTerminalId = nil }
            terminalStore.remove(terminalId: id)
        }
        if activeProfile.isDemo {
            clearRemovedTerminal()
            return
        }
        guard let boundClient = client else { return }
        let generation = terminalStore.sessionGeneration
        do {
            try await boundClient.removeTerminal(terminalId: id)
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            clearRemovedTerminal()
            if let fresh = try? await boundClient.fetchTerminals(),
               terminalStore.isCurrent(generation: generation, client: boundClient) {
                terminalsResponse = fresh
            }
        } catch {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func chatMode(for id: String) -> ChatThreadViewMode {
        selectedChatThreadId == id ? chatThreadViewMode : otherChatModes[id] ?? .chat
    }

    private func applyChatViewModeDirect(_ mode: ChatThreadViewMode, for id: String) {
        drawerFocused = false
        if selectedChatThreadId == id { chatThreadViewMode = mode }
        else { otherChatModes[id] = mode }
        detachHiddenTerminals()
    }

    func openDirectChatTerminal(threadId: String, targetMode: ChatThreadViewMode = .terminal, from sender: Sender) async {
        guard still(sender) != nil else { return }
        let mode: ChatThreadViewMode = targetMode == .chat ? .terminal : targetMode
        if let sv = sessionView(for: threadId), !sv.offersTerminal {
            return
        }
        if activeProfile.isDemo {
            applyChatViewModeDirect(mode, for: threadId)
            return
        }
        guard !isSetupOpen, let boundClient = client, isLocalSession else { return }
        let placement = TerminalSessionStore.chatThreadKey(threadId)
        if let sv = sessionView(for: threadId), let openId = sv.activeTerminalId {
            _ = terminalStore.bind(terminalId: openId, toThreadKey: placement, project: nil)
            applyChatViewModeDirect(mode, for: threadId)
            if terminalStore.session(for: openId)?.isAttached != true {
                await reattachTerminal(id: openId, makeActive: true)
            }
            return
        }
        let thread = chatThreads.first(where: { $0.id == threadId })
        if runningChatThreadIds.contains(threadId) || thread?.running == true || sessionView(for: threadId)?.isWaitingToSwitch == true {
            waitingToOpenChatTerminal[threadId] = mode
            ensureDirectChatPolling()
            return
        }
        guard pendingTerminalStart == nil else { return }
        guard terminalStartInFlight.insert(placement).inserted else { return }
        defer { terminalStartInFlight.remove(placement) }
        let generation = terminalStore.sessionGeneration
        let bound = connectionBinding
        do {
            let result = try await boundClient.startDirectChatTerminal(
                threadId: threadId,
                waitForTurn: false,
                password: nil
            )
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            switch result {
            case .started(let termId, let sv):
                if let sv { directChatSessionViews[threadId] = sv }
                _ = try await terminalStore.attach(
                    client: boundClient,
                    terminalId: termId,
                    taskId: nil,
                    project: thread?.projectName ?? "",
                    program: "claude",
                    branch: thread?.branch ?? "",
                    makeActive: true,
                    expectedGeneration: generation
                )
                guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
                _ = terminalStore.bind(terminalId: termId, toThreadKey: placement, project: nil)
                applyChatViewModeDirect(mode, for: threadId)
                if let fresh = try? await boundClient.fetchTerminals(),
                   terminalStore.isCurrent(generation: generation, client: boundClient) {
                    terminalsResponse = fresh
                }
                ensureDirectChatPolling()
            case .waiting(_, let sv):
                if let sv { directChatSessionViews[threadId] = sv }
                waitingToOpenChatTerminal[threadId] = mode
                ensureDirectChatPolling()
            }
        } catch TerminalSessionStoreError.staleSession {
            return
        } catch ToolrollClientError.passwordRequired(let msg) {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            pendingTerminalStart = PendingTerminalStart(
                pressed: Pressed(client: boundClient),
                taskId: nil,
                project: thread?.projectName,
                runId: nil,
                program: "claude",
                openDrawer: false,
                reuseExisting: false,
                threadKey: placement,
                inSplitPane: false,
                selectAsStandalone: false,
                message: msg,
                connectionGeneration: generation,
                origin: bound.origin,
                account: bound.account,
                directChatThreadId: threadId,
                directChatTargetMode: mode
            )
        } catch ToolrollClientError.fullSignInNeeded {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            isSignInSheetOpen = true
        } catch ToolrollClientError.passwordNotSet {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            isSetPasswordOpen = true
        } catch {
            guard terminalStore.isCurrent(generation: generation, client: boundClient) else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func setChatThreadViewMode(_ mode: ChatThreadViewMode, for thread: String? = nil) {
        guard let id = thread ?? selectedChatThreadId else { return }
        if mode == .chat {
            applyChatViewModeDirect(.chat, for: id)
            return
        }
        if let sv = sessionView(for: id), !sv.offersTerminal {
            return
        }
        if !activeProfile.isDemo && ToolrollClient.isHex32ThreadId(id) {
            if let sv = sessionView(for: id), let openId = sv.activeTerminalId {
                _ = terminalStore.bind(terminalId: openId, toThreadKey: TerminalSessionStore.chatThreadKey(id), project: nil)
                applyChatViewModeDirect(mode, for: id)
                if terminalStore.session(for: openId)?.isAttached != true {
                    Task { await self.reattachTerminal(id: openId, makeActive: true) }
                }
            } else {
                Task { [sender] in await self.openDirectChatTerminal(threadId: id, targetMode: mode, from: sender) }
            }
            return
        }
        applyChatViewModeDirect(mode, for: id)
    }

    private var focusedChatId: String? {
        if case .agentChat(let id) = paneWorkspace.focusedPane?.content { return id }
        return selectedChatThreadId
    }

    func autoStartShellIfReady(project: String?, threadKey: String?, inSplitPane: Bool = false) {
        guard !isSetupOpen, pendingTerminalStart == nil, supportsProjectTerminals,
              terminalStore.canStartNewTerminal else { return }
        let matches = terminalProjects(matching: project)
        let resolved: String? = {
            if matches.count == 1 { return matches.first }
            if let active = resolvedProjectPath(for: project ?? activeProject ?? selectedProject),
               matches.contains(active) { return active }
            return matches.first
        }()
        guard let resolved else { return }
        Task {
            await self.startTerminalForCurrentContext(
                program: "shell",
                projectOverride: resolved,
                threadKey: threadKey,
                inSplitPane: inSplitPane
            )
        }
    }

    func autoStartPaneShellIfReady(paneId: UUID) {
        guard !isSetupOpen, pendingTerminalStart == nil, supportsProjectTerminals,
              terminalStore.canStartNewTerminal,
              let pane = paneWorkspace.allLeaves.first(where: { $0.id == paneId }) else { return }
        let matches = terminalProjects(matching: paneTerminalProject(pane))
        guard !matches.isEmpty else { return }
        Task {
            await self.startPaneTerminal(paneId: paneId)
        }
    }

    public func toggleThreadTerminalMode() {
        guard !isSetupOpen else { return }
        if let id = focusedChatId {
            let next: ChatThreadViewMode = chatMode(for: id) == .terminal ? .chat : .terminal
            setChatThreadViewMode(next, for: id)
            if next == .terminal,
               (activeProfile.isDemo || !ToolrollClient.isHex32ThreadId(id)),
               terminalStore.terminalId(forChatThreadId: id) == nil,
               let chat = chatThreads.first(where: { $0.id == id }) {
                autoStartShellIfReady(project: chat.projectName, threadKey: TerminalSessionStore.chatThreadKey(id))
            }
        } else if let taskId = selectedTaskId {
            toggleTaskTerminalMode()
            if taskViewMode == .terminal, taskTerminalId(taskId) == nil,
               pendingTerminalStart == nil, terminalStore.canStartNewTerminal,
               (!isLocalSession || taskBuildRun(taskId) != nil) {
                Task {
                    await self.startTerminalForCurrentContext(
                        program: "shell",
                        threadKey: TerminalSessionStore.taskThreadKey(taskId)
                    )
                }
            }
        } else if showingStandaloneTerminal {
            leaveStandaloneTerminal()
        } else if supportsProjectTerminals {
            let targetProject = selectedCliThread?.projectPath ?? terminalProject
            openNewTerminal(project: targetProject)
            autoStartShellIfReady(project: targetProject, threadKey: nil)
        } else {
            toggleInspector(tab: .terminal)
        }
    }

    public func toggleThreadSplitMode() {
        guard !isSetupOpen else { return }
        if let id = focusedChatId {
            setChatThreadViewMode(chatMode(for: id) == .split ? .chat : .split, for: id)
        } else if selectedTaskId != nil {
            setTaskViewMode(taskViewMode == .split ? .activity : .split)
        } else if let primaryId = selectedTerminalId {
            if isTerminalSplitOpen { closeTerminalSplit() }
            else {
                isTerminalSplitOpen = true
                if terminalStore.splitTerminalId == nil {
                    let project = terminalDraftProject ?? terminalSummary(forId: primaryId)?.repo ?? terminalStore.session(for: primaryId)?.project
                    autoStartShellIfReady(project: project, threadKey: nil, inSplitPane: true)
                }
            }
        } else if supportsProjectTerminals {
            splitPane(axis: .horizontal, content: .terminal(program: "shell", project: terminalProject))
            if let created = paneWorkspace.focusedPane {
                autoStartPaneShellIfReady(paneId: created.id)
            }
        }
    }

    public func toggleTaskTerminalMode() {
        setTaskViewMode(taskViewMode == .terminal ? .activity : .terminal)
    }

    public func setTaskViewMode(_ mode: TaskViewMode) {
        drawerFocused = false
        taskViewMode = mode
        if mode != .activity, drawerVisible, let task = drawerTaskId, task == selectedTaskId {
            isInspectorVisible = false
        } else {
            detachHiddenTerminals()
        }
    }

    public func activeWorktreeBranch(for row: WorkRow) -> String {
        if let id = taskTerminalId(row.id),
           let state = terminalStore.terminalState(forTerminalId: id),
           !state.branch.isEmpty,
           (taskViewMode != .activity || !terminalIsScratch) {
            return state.branch
        }
        if let candBranch = candidatesResponse?.candidates.first(where: { $0.branch != nil })?.branch, !candBranch.isEmpty {
            return candBranch
        }
        return "tr/\(row.id)"
    }

    public func siblingActiveTasks(for row: WorkRow) -> [WorkRow] {
        guard let proj = row.project, !proj.isEmpty else { return [] }
        return workRowsResponse.rows.filter { other in
            other.id != row.id
                && other.project == proj
                && (other.status == .running || other.status == .needs || other.status == .queued)
        }
    }

    @discardableResult
    func forkSelectedTask(title: String, twist: String, planFirst: Bool, preset: AgentPreset?,
                          key: String = DirectChatDateParser.makeHex32RequestId(), from sender: Sender) async -> String? {
        guard let sender = still(sender), let parent = selectedRow else { return Sender.accountChanged }
        var lines: [String] = [
            "Parallel fork of task `\(parent.id)` (\"\(parent.title)\") in an isolated worktree.",
        ]
        if let steps = stepCards, steps.task.id == parent.id || steps.task.root == parent.id,
           let headline = steps.headline, !headline.isEmpty {
            lines.append("Parent context: \(headline)")
        }
        if !twist.isEmpty {
            lines.append("Approach twist for this fork:\n\(twist)")
        }
        if let preset {
            guard modelsRead.canChange, modelsRead.presets.contains(preset), modelPasswordPrompt == nil,
                  await submitModelFields(preset.fields, friendlyLabel: preset.name, digest: modelsRead.digest, from: sender)
            else { return modelChangeError ?? modelPasswordPrompt ?? "Check the model settings before starting this fork." }
        }
        guard still(sender) != nil, client === sender.client, selectedRow?.id == parent.id,
              selectedRow?.project == parent.project else { return "The original task changed. Reopen the fork." }
        do {
            _ = try await fileTask(title: title, project: parent.project, body: lines.joined(separator: "\n\n"),
                                   planFirst: planFirst, key: key, from: sender)
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    public func selectAdjacentTask(delta: Int) async {
        let ordered = visibleRows
        guard !ordered.isEmpty else { return }
        if let currentId = selectedTaskId,
           let idx = ordered.firstIndex(where: { $0.id == currentId }) {
            let nextIdx = max(0, min(ordered.count - 1, idx + delta))
            await selectTask(ordered[nextIdx].id)
        } else if let first = ordered.first {
            await selectTask(first.id)
        }
    }

    private var lastAlert: (scope: String, id: Int)?

    private func processTaskNotifications(_ rows: [WorkRow], before cutoff: Date) {
        updateDockBadge(for: rows)

        if let alerts = workRowsResponse.alerts {
            let scope = bannerScope
            let previous = lastAlert?.scope == scope ? lastAlert?.id : nil
            let settings = notificationPreferences.needsYou
            if let previous, settings.systemNotification {
                for id in alerts.reversed() where id > previous {
                    DesktopNotifier.shared.notifyAlert(id: id, scope: scope, playSound: settings.sound)
                }
            }
            lastAlert = (scope, max(previous ?? 0, alerts.first ?? 0))
        }

        let previouslyQuiet = quietTasks
        quietTasks = Set(rows.filter {
            $0.seen == true || (workRowsResponse.alertBadge != nil && $0.status == .finished && $0.rank == 3 && $0.seen == nil)
        }.map(\.id))
        DesktopNotifier.shared.clear(scope: bannerScope, before: cutoff, tasks: quietTasks)
        let hadBaseline = !lastKnownTaskStatuses.isEmpty
        let repeated = Set(workRowsResponse.forYou?.grouped ?? []).subtracting(workRowsResponse.forYou?.groups.map(\.id) ?? [])
        for row in rows {
            let current = row.displayTone
            let prev = lastKnownTaskStatuses[row.id]
            lastKnownTaskStatuses[row.id] = current
            guard !quietTasks.contains(row.id), hadBaseline, prev != current || (current == .needs && previouslyQuiet.contains(row.id)), !repeated.contains(row.id) else { continue }
            guard let kind = current.workTone.statusKind else { continue }
            let channels = notificationPreferences[kind]
            guard channels.systemNotification else { continue }
            if onlyWhenNeeded && kind != .needsYou && kind != .error { continue }
            let subtitle: String
            switch kind {
            case .needsYou:
                subtitle = row.need?.question != nil ? "Question waiting" : "Needs your approval"
            case .error:
                subtitle = "Task failed"
            case .done:
                guard prev == .running else { continue }
                subtitle = "Task finished"
            case .working:
                subtitle = "Task started"
            }
            lastNotifiedTaskId = row.id
            let scope = bannerScope
            let owner = sender
            let task = row.id
            let question = row.need?.question
            let title = row.project ?? "Toolroll"
            let body = row.title
            let sound = channels.sound
            Task {
                guard let client = owner.client, still(owner)?.client === client else { return }
                var decision = question.map { "question:\($0.id)" }
                if decision == nil, current != .running {
                    let steps = try? await client.fetchSteps(taskId: task)
                    guard still(owner)?.client === client, scope == bannerScope,
                          lastKnownTaskStatuses[task] == current, !quietTasks.contains(task) else { return }
                    if let steps, steps.task.id == task || steps.task.root == task {
                        decision = steps.notificationDecision
                    }
                }
                DesktopNotifier.shared.notify(taskId: task, decision: decision, title: title, subtitle: subtitle,
                                              body: body, playSound: sound, scope: scope)
            }
        }
    }

    public var mcpGatewayEndpoint: String {
        let base = activeProfile.origin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return "\(base)/mcp"
    }

    public var mcpConfigSnippet: String {
        """
        {
          "mcpServers": {
            "toolroll": {
              "url": "\(mcpGatewayEndpoint)"
            }
          }
        }
        """
    }

    @discardableResult
    func steerTask(taskId: String, note: String, from pressed: Sender) async -> Bool {
        let run = stepCards?.task.id == taskId ? stepCards?.liveRun : nil
        do {
            guard let sender = still(pressed) else { return false }
            try await deliverSteer(taskId: taskId, note: note, run: run, key: DirectChatDateParser.makeHex32RequestId(), from: sender)
            return true
        } catch {
            guard still(pressed) != nil else { return false }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return false
        }
    }

    private func steerTarget(_ id: String, expectedRun: Int?) -> String? {
        guard selectedTaskId != id || hasTaskComposer, chats.taskSteerRuns[id] == expectedRun else { return nil }
        if let run = expectedRun {
            guard selectedTaskId == id, steerAttempt == run, !chats.restoredSteer.contains(id),
                  let steps = stepCards, steps.task.id == id || steps.task.root == id, steps.liveRun == run else { return nil }
            return steps.task.id
        }
        if selectedTaskId == id && taskChat.loaded { return nil }
        if let steps = stepCards, steps.task.id == id || steps.task.root == id, steps.liveRun != nil { return nil }
        return id
    }

    func canSubmitSteer(_ id: String, expectedRun: Int?) -> Bool {
        guard let draft = chats.taskSteerDrafts[id], !draft.isEmpty, !draft.isSending, !draft.isQueued else { return false }
        return steerTarget(id, expectedRun: expectedRun) != nil
    }

    @discardableResult
    func submitSteerDraft(taskId: String, expectedRun run: Int? = nil) -> Task<Void, Never>? {
        guard canSubmitSteer(taskId, expectedRun: run), let target = steerTarget(taskId, expectedRun: run) else { return nil }
        guard let sent = chats.taskSteerDrafts[taskId]?.begin(run: run) else { return nil }
        let note = ComposerAttachmentStore.composeSubmission(text: sent.text, attachments: sent.attachments).combinedMessage
        let pressed = sender
        let selected = selectedTaskId == taskId
        return Task {
            do {
                guard let sender = still(pressed) else { throw ToolrollClientError.refused(Sender.accountChanged) }
                if (selected && selectedTaskId != taskId) || steerTarget(taskId, expectedRun: run) != target {
                    throw ToolrollClientError.refused("The attempt changed. Review your message before sending.")
                }
                try await deliverSteer(taskId: target, note: note, run: sent.run, key: sent.key, from: sender)
                pressed.chats.taskSteerDrafts[taskId]?.finish(sent, .sent)
                if pressed.chats.taskSteerDrafts[taskId]?.isEmpty == true { pressed.chats.taskSteerRuns[taskId] = nil }
            } catch {
                pressed.chats.taskSteerDrafts[taskId]?.finish(sent, .failed(error.localizedDescription))
            }
        }
    }

    private func deliverSteer(taskId: String, note: String, run: Int?, key: String, from sender: Sender) async throws {
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw ToolrollClientError.refused("Enter a note.") }
        busyLabel = "Saving note…"
        defer { busyLabel = nil }
        if activeProfile.isDemo {
            throw ToolrollClientError.refused("Demo mode can’t send steering notes.")
        }
        guard let client = sender.client else { throw ToolrollClientError.refused("Not connected to Toolroll.") }
        let reply = try await client.steerTask(taskId: taskId, note: trimmed, liveRun: run, key: key)
        guard still(sender) != nil else { return }
        notice = WorkbenchNotice(kind: .info, message: reply)
        if let root = selectedTaskId, root == taskId || stepCards?.task.id == taskId {
            await loadSelectedTaskDetails(taskId: root)
        }
    }

    func pingApproval(taskId: String, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        busyLabel = "Sending approval ping…"
        defer { busyLabel = nil }

        if activeProfile.isDemo {
            notice = WorkbenchNotice(kind: .info, message: "Sent approval ping for \(taskId).")
            return
        }
        guard let client = sender.client else { return }
        do {
            let reply = try await client.pingApproval(taskId: taskId)
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: reply)
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func prepareLeadPrompt(_ prompt: String) {
        guard workDraft.isEmpty, !workDraft.isSending else { return }
        openLeadCanvas()
        workDraftText = prompt
    }

    static let leadReceipt = "lead:"

    func openFiledLead(_ receipt: String) {
        let path = String(receipt.dropFirst(Self.leadReceipt.count)), projects = projectsRead?.projects ?? []
        if let project = projects.first(where: { $0.path == path }) {
            selectedProject = projects.filter { $0.name == project.name }.count > 1 ? path : project.name
        }
        openLeadCanvas()
    }

    public func openLeadCanvas() {
        openWorkHome()
        showLeadConversation = true
        preferredOrchestrationMode = "lead"
        pastLeadChat = nil
        Task { await refreshLeadChat(); await refreshTeamLeads() }
    }

    public internal(set) var pastLeadChat: LeadChatResponse? {
        get { chats.pastLeadChat }
        _modify { yield &chats.pastLeadChat }
    }
    public internal(set) var teamLeads = TeamLeadsRead()
    private(set) var pendingAdviceCount = 0
    var domainLead: LeadPin?
    var domainDrafts: [String: String] = [:]
    var choosingLead = false
    public var isNewLeadSheetOpen = false {
        didSet {
            if isNewLeadSheetOpen { notifier.discardTap() }
            else { domainLead = nil; choosingLead = false }
        }
    }
    public private(set) var isStartingLeadConversation = false
    @ObservationIgnored private var pastReadGeneration = 0

    public var earlierLeadConversations: [LeadEarlierConversation] { leadChat.earlier }

    func newLeadConversation(from sender: Sender) async {
        guard let sender = still(sender) else { return }
        if !showLeadConversation { openLeadCanvas() }
        pastReadGeneration &+= 1
        pastLeadChat = nil
        guard let client = sender.client, !activeProfile.isDemo else { composerFocusTick &+= 1; return }
        guard !isStartingLeadConversation else { return }
        isStartingLeadConversation = true
        defer { isStartingLeadConversation = false }
        do {
            _ = try await client.startNewLeadConversation(project: leadProjectPath)
            guard still(sender) != nil else { return }
            await refreshLeadChat()
            guard !Task.isCancelled, still(sender) != nil else { return }
            composerFocusTick &+= 1
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func openPastConversation(_ id: Int) async {
        notifier.discardTap()
        if !showLeadConversation { openLeadCanvas() }
        pastReadGeneration &+= 1
        if activeProfile.isDemo { pastLeadChat = DemoFixtures.pastLeadChat; return }
        guard let client else { return }
        let generation = pastReadGeneration
        do {
            let read = try await client.fetchLeadChat(past: id)
            guard generation == pastReadGeneration, self.client === client else { return }
            pastLeadChat = read
        } catch {
            guard generation == pastReadGeneration, self.client === client else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func backToCurrentConversation() {
        pastReadGeneration &+= 1
        pastLeadChat = nil
        Task { await refreshLeadChat() }
    }

    private(set) var pinnedLeads: [LeadPin] = []
    private(set) var pinsUnavailable = false
    @ObservationIgnored private var pinRead = 0

    func refreshLeadPins() async {
        guard let client, !activeProfile.isDemo else { return }
        if isLocalSession { Task { _ = try? await client.adviceInbox() } }
        pinRead &+= 1
        let read = pinRead
        do {
            let pins = try await client.fetchLeadPins()
            guard self.client === client, read == pinRead, !Task.isCancelled else { return }
            pinnedLeads = pins
            pinsUnavailable = false
        } catch {
            guard self.client === client, read == pinRead, !Task.isCancelled else { return }
            pinnedLeads = []
            pinsUnavailable = true
        }
    }

    func openDomainLead(_ pin: LeadPin) {
        guard client != nil, !pin.personal else { return }
        domainLead = pin
        isNewLeadSheetOpen = true
        Task { await refreshTeamLeads() }
    }

    func pinLead(_ id: String, pinned: Bool) async throws {
        guard let client else { throw ToolrollClientError.unauthenticated }
        let pins = try await client.setLeadPin(id, pinned: pinned)
        guard self.client === client else { throw ToolrollClientError.unauthenticated }
        pinRead &+= 1
        pinnedLeads = pins
        pinsUnavailable = false
    }

    func openPinnedLead(_ pin: LeadPin) {
        guard pinnedLeads.contains(pin), client != nil else { return }
        if !pin.personal {
            openDomainLead(pin)
        } else if let scope = pin.scope, scope.kind == "task" || scope.kind == "project" {
            openInBrowser(path: "/chat?" + ToolrollClient.formEncoded([(scope.kind, scope.key)]))
        } else if pin.id == leadChat.leadId && selectedProject == nil {
            openLeadCanvas()
        } else if isLocalSession && pin.scope == nil {
            openInBrowser(path: "/chat?private=1")
        } else {
            notice = WorkbenchNotice(kind: .refusal, message: "Open this pinned conversation from its project or task.")
        }
    }

    @ObservationIgnored private var teamRead = 0
    private(set) var teamUnavailable = false

    public func refreshTeamLeads() async {
        teamRead += 1
        let ticket = teamRead
        if activeProfile.isDemo {
            teamLeads = TeamLeadsRead(leads: [], canCreateLead: true, projects: ["/Users/alex/Developer/toolroll", "/Users/alex/Developer/payments-api"])
            return
        }
        guard let client else { teamLeads = TeamLeadsRead(); return }
        let read = try? await client.fetchTeam()
        guard self.client === client, ticket == teamRead else { return }
        teamUnavailable = read == nil
        teamLeads = read ?? TeamLeadsRead()
    }

    public var newLeadProjectChoices: [(path: String, name: String)] {
        teamLeads.projects.map { path in (path, (path as NSString).lastPathComponent) }
    }

    func createTeamLead(name: String, projects: [String], starter: LeadStarter? = nil, focus: String? = nil,
                        instructions: String? = nil, requestId: String = UUID().uuidString, from sender: Sender) async -> String? {
        guard let sender = still(sender) else { return Sender.accountChanged }
        if activeProfile.isDemo { return "Connect a workspace to add leads." }
        guard let client = sender.client else { return "Connect to Toolroll first." }
        do {
            let id = try await client.createTeamLead(name: name, projects: projects, preset: starter?.name, focus: focus,
                                                     instructions: instructions, requestId: requestId)
            guard still(sender) != nil, self.client === client else { return Sender.accountChanged }
            if domainDrafts[id] == nil { domainDrafts[id] = starter?.firstRunPrompt }
            openDomainLead(LeadPin(id: id, name: name))
            return nil
        } catch {
            guard still(sender) != nil else { return Sender.accountChanged }
            return error.localizedDescription
        }
    }

    public func resolvedProjectPath(for nameOrPath: String?) -> String? {
        guard !activeProfile.isDemo else { return nil }
        guard let raw = nameOrPath?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        if raw.hasPrefix("/") { return raw }
        if let matched = (projectsRead?.projects ?? []).first(where: { $0.name.caseInsensitiveCompare(raw) == .orderedSame }) {
            return matched.path
        }
        if let matched = (terminalsResponse?.projects ?? []).first(where: { $0.name.caseInsensitiveCompare(raw) == .orderedSame }) {
            return matched.path
        }
        return localFolderPath(for: raw)
    }

    public func refreshLeadChat() async {
        guard let client, !activeProfile.isDemo else { return }
        let path = leadProjectPath
        if let refreshed = try? await client.fetchLeadChat(project: path), self.client === client, leadProjectPath == path {
            leadChat = refreshed
            startLeadBusyPollingIfNeeded()
        }
    }

    #if DEBUG
    func openCrewSample(on: Bool) {
        let changed = CrewSample.changes.map {
            LeadChatCard(id: $0.id, kind: "action", label: "Crew chat", state: "confirmed", said: $0.said,
                         links: $0.crew.task.map { [LeadChatLink(label: "Open the task", href: "/t/\($0)", task: $0)] } ?? [], crew: $0.crew, sent: $0.sent)
        }
        let answered = demoLeadAnswers.map {
            LeadChatCard(id: $0.card, kind: "steer", label: "Message the build", state: "confirmed",
                         links: [LeadChatLink(label: "Open the task", href: "/t/\($0.sent.task)", task: $0.sent.task)], sent: $0.sent)
        }
        let card = LeadChatCard(id: CrewSample.card, kind: "action", label: CrewSample.title, state: on ? "confirmed" : "pending",
                                lines: CrewSample.lines, said: on ? "Crew chat is on." : nil,
                                primary: on ? nil : LeadCardPrimary(kind: "confirm", label: "Turn on"), dismissable: !on, setup: CrewSample.setup)
        leadChat = LeadChatResponse(messages: [
            LeadMessage(id: 55, role: "operator", text: CrewSample.question, at: CrewSample.asked),
            LeadMessage(id: 56, role: "assistant", text: CrewSample.answer, at: CrewSample.answered, cards: crewSample == "crew-line" ? changed : crewSample == "crew-answers" ? answered : [card]),
        ], session: 7)
    }
    #endif

    func confirmLeadProposal(_ card: LeadChatCard, from sender: Sender) async {
        #if DEBUG
        if activeProfile.isDemo, card.id == CrewSample.card { return openCrewSample(on: true) }
        #endif
        guard let client = still(sender)?.client, !activeProfile.isDemo else { return }
        busyLabel = "\(card.primary?.label ?? "Confirming")…"
        defer { busyLabel = nil }
        do {
            let said = try await client.confirmLeadProposal(
                id: card.id,
                irreversible: card.primary?.irreversible ?? false
            )
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: said)
            await refreshLeadChat()
            await refreshAll()
            if let updatedCard = leadChat.messages.flatMap(\.cards).first(where: { $0.id == card.id }),
               let shipLink = updatedCard.links.first(where: { $0.href.hasPrefix("/direct-chats/") && $0.href.hasSuffix("/ship") }) {
                await openLeadLink(shipLink)
            }
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func dismissLeadProposal(_ card: LeadChatCard, from sender: Sender) async {
        guard let client = still(sender)?.client, !activeProfile.isDemo else { return }
        busyLabel = "Dismissing…"
        defer { busyLabel = nil }
        do {
            let said = try await client.dismissLeadProposal(id: card.id)
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: said)
            await refreshLeadChat()
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func dismissHarnessProblem(needId: String, from sender: Sender) async {
        guard let client = still(sender)?.client, !activeProfile.isDemo else { return }
        guard needId.hasPrefix("harness-problem:"),
              let id = Int(needId.dropFirst("harness-problem:".count)),
              id > 0 else { return }
        busyLabel = "Dismissing…"
        defer { busyLabel = nil }
        do {
            let said = try await client.dismissHarnessProblem(id: id)
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: said)
            await refreshWorkList()
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public func openLeadLink(_ link: LeadChatLink) async {
        if flowCardRef(href: link.href) != nil { await openFlowDecision(href: link.href); return }
        let destination = URLComponents(string: link.href)
        if destination?.fragment == "findings" || destination?.queryItems?.contains(where: { ["run", "result"].contains($0.name) }) == true {
            openInBrowser(path: link.href)
            return
        }
        if let taskId = link.task, !taskId.isEmpty {
            await selectTask(taskId)
            if link.tab == "diff" {
                isInspectorVisible = true
                inspectorTab = .diff
            }
            return
        }
        let href = link.href.trimmingCharacters(in: .whitespacesAndNewlines)
        if href == "/flows" || href.hasPrefix("/flows/") {
            workspaceMode = .automations
            return
        }
        if href == "/projects" {
            let lastUserPrompt = leadChat.messages
                .last(where: { $0.role == "user" && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })?
                .text
                .trimmingCharacters(in: .whitespacesAndNewlines)
            chats.pendingLeadResumePrompt = lastUserPrompt
            returnToLeadAfterProjectAdd = true
            isAddProjectSheetOpen = true
            return
        }
        switch href {
        case "/recipes": isWorkflowListOpen = true; return
        case "/settings": showSettings(.general); return
        case "/settings/approval#fast-approvals" where isLocalSession: showSettings(.approvals); return
        case "/settings/appearance", "/settings/general?section=appearance": showSettings(.appearance); return
        case "/settings/lead", "/settings/agents#providers": showSettings(.agents); return
        case "/settings/phone#phone-devices": showSettings(.phone); return
        default: break
        }
        if href.hasPrefix("/direct-chats/") {
            let tail = String(href.dropFirst("/direct-chats/".count)).components(separatedBy: "?").first ?? ""
            let parts = tail.split(separator: "/").map(String.init)
            let chatId = parts.first ?? ""
            let wantsShip = parts.count >= 2 && parts[1] == "ship"
            if !chatId.isEmpty {
                if !chatThreads.contains(where: { $0.id == chatId }) {
                    await refreshDirectChats(pushed: true)
                }
                if chatThreads.contains(where: { $0.id == chatId }) {
                    selectChatThread(chatId)
                    if wantsShip {
                        await openChatShipSheet(threadId: chatId)
                    }
                    return
                }
            }
        }
        openInBrowser(path: href)
    }

    @discardableResult
    func askLeadAboutCanvas(_ message: String, from sender: Sender) async -> SendOutcome {
        guard still(sender) != nil else { return .failed(Sender.accountChanged) }
        openLeadCanvas()
        return await sendLeadMessage(message, from: sender)
    }

    private func leadAttachmentMimeType(for attachment: ComposerAttachment) -> String {
        let ext = URL(fileURLWithPath: attachment.path).pathExtension.lowercased()
        switch ext {
        case "pdf": return "application/pdf"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "svg": return "image/svg+xml"
        case "md", "markdown": return "text/markdown"
        case "json": return "application/json"
        case "csv": return "text/csv"
        case "html", "htm": return "text/html"
        case "xml": return "application/xml"
        case "txt", "log", "swift", "ts", "tsx", "js", "jsx", "py", "rs", "go", "rb", "sh", "yaml", "yml", "toml", "css", "scss", "sql", "c", "h", "cpp", "hpp", "java", "kt":
            return "text/plain"
        default:
            if attachment.kind == .image { return "image/png" }
            if let utType = UTType(filenameExtension: ext), let mime = utType.preferredMIMEType {
                return mime
            }
            return "application/octet-stream"
        }
    }

    private func uploadLeadAttachments(
        _ attachments: [ComposerAttachment],
        using client: ToolrollClient,
        requireUpload: Bool,
        fullResolution: Bool,
        prepared: inout [UUID: AttachmentPreparation.Image]
    ) async throws -> (attachmentIds: [String], endpointMissing: Bool, unuploaded: [ComposerAttachment]) {
        var ids: [String] = []
        var unuploaded: [ComposerAttachment] = []
        let uploadable = attachments.filter { $0.kind != .folder }.prefix(8)
        let folderItems = attachments.filter { $0.kind == .folder }
        unuploaded.append(contentsOf: folderItems)

        for item in uploadable {
            let url = URL(fileURLWithPath: item.path)
            let uploadData: Data?
            let mime: String
            if item.kind == .image {
                let image = try await AttachmentPreparation.shared.prepare(url, fullResolution: fullResolution)
                prepared[item.id] = image
                uploadData = image.data
                mime = image.mime
            } else {
                uploadData = try? await AttachmentPreparation.shared.read(url, limit: 12_000_000)
                mime = leadAttachmentMimeType(for: item)
            }
            try Task.checkCancellation()
            guard self.client === client else { throw ToolrollClientError.refused(Sender.accountChanged) }
            guard let data = uploadData, !data.isEmpty else {
                if requireUpload { throw ToolrollClientError.refused("Couldn’t attach \(item.displayName). Check the file and its size.") }
                unuploaded.append(item)
                continue
            }
            do {
                let res = try await client.uploadLeadAttachment(filename: item.displayName, mime: mime, data: data)
                if let attId = res.attachment?.id, !attId.isEmpty {
                    ids.append(attId)
                } else {
                    unuploaded.append(item)
                }
            } catch ToolrollClientError.httpStatus(404, _) where !requireUpload {
                return (attachmentIds: [], endpointMissing: true, unuploaded: attachments)
            } catch {
                if requireUpload { throw error }
                unuploaded.append(item)
            }
        }
        return (attachmentIds: ids, endpointMissing: false, unuploaded: unuploaded)
    }

    func leadDestination(_ message: String, project: String?) -> (path: String?, message: String) {
        guard !activeProfile.isDemo else { return (nil, message) }
        let destination = project ?? composerProject
        let path = resolvedProjectPath(for: destination)
        guard path == nil,
              let name = destination?.trimmingCharacters(in: .whitespacesAndNewlines),
              !name.isEmpty, !message.localizedCaseInsensitiveContains(name), !message.hasPrefix("[Project:") else {
            return (path, message)
        }
        return (nil, "[Project: \(name)] \(message)")
    }

    @discardableResult
    func submitLeadDraft(_ draft: Binding<ComposerDraft>, text: String? = nil, project: String? = nil, setup: SendSetup? = nil, crew: LeadMessageCrew? = nil,
                         onSent: (() -> Void)? = nil) -> Task<Void, Never>? {
        let message = ComposerAttachmentStore.composeSubmission(text: text ?? draft.wrappedValue.text,
                                                               attachments: draft.wrappedValue.attachments).combinedMessage
        let (crew, setup) = draft.wrappedValue.leadTarget(crew: crew, setup: setup)
        let target: (path: String?, message: String) = crew == nil ? leadDestination(message, project: project) : (resolvedProjectPath(for: project ?? composerProject), message)
        let destination = ["lead", activeProfile.origin, activeProfile.account, target.path, target.message]
        guard leadChat.canSend || activeProfile.isDemo,
              let sent = draft.wrappedValue.begin(destination: destination, leadSession: leadChat.session ?? 0, setup: setup, crew: crew) else { return nil }
        return Task { [sender] in
            guard self.client === sender.client else {
                draft.wrappedValue.finish(sent, .failed("The connection changed. Check the conversation and retry."))
                return
            }
            let outcome = await sendLeadMessage(target, attachments: sent.attachments,
                                                homeRequestID: sent.key, draftSession: sent.leadSession, setup: setup, crew: sent.crew, from: sender)
            draft.wrappedValue.finish(sent, outcome)
            if outcome == .sent, still(sender) != nil { onSent?() }
        }
    }

    @discardableResult
    func sendLeadMessage(_ text: String, attachments: [ComposerAttachment] = [], from sender: Sender) async -> SendOutcome {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { return .failed("Enter a message.") }
        guard let sender = still(sender) else { return .failed(Sender.accountChanged) }
        let baseMessage = trimmed.isEmpty
            ? ComposerAttachmentStore.composeSubmission(text: "", attachments: attachments).combinedMessage
            : trimmed
        return await sendLeadMessage(leadDestination(baseMessage, project: nil), attachments: attachments,
                                     homeRequestID: nil, draftSession: nil, from: sender)
    }

    private func sendLeadMessage(_ target: (path: String?, message: String), attachments: [ComposerAttachment],
                                 homeRequestID: String?, draftSession: Int?, setup: SendSetup? = nil, crew: LeadMessageCrew? = nil,
                                 from sender: Sender) async -> SendOutcome {
        let (scopedProjectPath, baseMessage) = target
        busyLabel = "Sending to Lead…"
        defer { busyLabel = nil }

        if activeProfile.isDemo {
            var msgs = leadChat.messages
            let nextId = (msgs.map(\.id).max() ?? 0) + 1
            msgs.append(LeadMessage(id: nextId, role: "user", text: baseMessage, at: "now", setup: setup?.setup, crew: crew))
            msgs.append(LeadMessage(id: nextId + 1, role: "assistant", text: "Demo mode: start local Toolroll (`toolroll up`) or connect a remote workspace (`⌘⇧P`) to chat with your real central Lead.", at: "now",
                                    cards: setup?.setup.planning == "dynamic" ? [LeadChatCard(id: DemoProposal.id, kind: "action", label: DemoProposal.title,
                                                                                              workflow: true, workflowDraft: DemoProposal().summary)] : []))
            leadChat = LeadChatResponse(leadName: leadChat.leadName, canSend: true, busy: false, messages: msgs)
            return .sent
        }
        guard sender.client != nil else { return .failed("Not connected to Toolroll.") }

        let chats = sender.chats
        let startsAnswer = !leadIsWorking
        let pendingId = startsAnswer ? nil : UUID().uuidString
        if startsAnswer {
            leadTurnStartedAt = Date()
            chats.sendingLeadMessage = LeadMessage(id: (chats.leadChat.messages.map(\.id).max() ?? 0) + 1, role: "operator", text: baseMessage, setup: setup?.setup, crew: crew)
        } else if let pendingId {
            chats.pendingWaitingLeadMessages.append(LeadPendingMessage(id: pendingId, text: baseMessage))
        }
        defer {
            if startsAnswer { chats.sendingLeadMessage = nil }
            if let pendingId { chats.pendingWaitingLeadMessages.removeAll { $0.id == pendingId } }
        }
        let outcome = await deliverLeadMessage(baseMessage, to: scopedProjectPath, attachments: attachments, from: sender,
                                               homeRequestID: homeRequestID, draftSession: draftSession, setup: setup, crew: crew)
        if outcome != .sent, startsAnswer, still(sender) != nil { leadTurnStartedAt = nil }
        return outcome
    }

    private func deliverLeadMessage(_ baseMessage: String, to scopedProjectPath: String?, attachments: [ComposerAttachment],
                                    from sender: Sender, homeRequestID: String?, draftSession: Int?, setup: SendSetup?,
                                    crew: LeadMessageCrew?) async -> SendOutcome {
        guard let client = sender.client else { return .failed("Not connected to Toolroll.") }
        var attachmentIds: [String] = []
        var fallbackAttachments = attachments
        var prepared: [UUID: AttachmentPreparation.Image] = [:]
        let fullResolution = UserDefaults.standard.bool(forKey: "toolroll.fullResolution")
        if !attachments.isEmpty {
            do {
                let upload = try await uploadLeadAttachments(attachments, using: client, requireUpload: homeRequestID != nil,
                                                               fullResolution: fullResolution, prepared: &prepared)
                attachmentIds = upload.attachmentIds
                fallbackAttachments = upload.endpointMissing ? attachments : upload.unuploaded
            } catch {
                return .failed(error.localizedDescription)
            }
        }

        let imageUploads: [ToolrollClient.LeadImageUpload]
        do {
            if fallbackAttachments.contains(where: { $0.kind == .image }) {
                imageUploads = try await AttachmentPreparation.shared.inline(fallbackAttachments, prepared: prepared, fullResolution: fullResolution)
            } else {
                imageUploads = []
            }
            try Task.checkCancellation()
            guard still(sender)?.client === client else { return .failed(Sender.accountChanged) }
        } catch {
            return .failed(error.localizedDescription)
        }
        if fullResolution, imageUploads.count < fallbackAttachments.filter({ $0.kind == .image }).count {
            return .failed("Couldn’t attach every image. Choose up to four readable images.")
        }
        var finalMessage = baseMessage
        if !fallbackAttachments.isEmpty && !finalMessage.contains("Attached context:") {
            let block = ComposerAttachmentStore.formatContextBlock(for: fallbackAttachments)
            if !block.isEmpty {
                finalMessage = "\(finalMessage)\n\n\(block)"
            }
        }

        do {
            _ = try await client.sendLeadMessage(
                message: finalMessage, setup: setup?.setup,
                project: scopedProjectPath,
                session: draftSession ?? sender.chats.leadChat.session,
                images: imageUploads,
                attachmentIds: attachmentIds,
                crew: crew?.board,
                requestId: homeRequestID ?? DirectChatDateParser.makeHex32RequestId()
            )
            let refreshed = try? await client.fetchLeadChat(project: scopedProjectPath)
            guard self.client === client, scopedProjectPath == leadProjectPath else { return .sent }
            if let refreshed {
                leadChat = refreshed
                if !refreshed.busy {
                    liveLeadTurn = nil
                    leadTurnStartedAt = nil
                }
            }
            startLeadBusyPollingIfNeeded()
            return .sent
        } catch {
            let words = error.localizedDescription
            if homeRequestID == nil, self.client === client { notice = WorkbenchNotice(kind: .refusal, message: words) }
            return .failed(words)
        }
    }

    func stopLeadTurn(from sender: Sender) async {
        guard let sender = still(sender) else { return }
        if activeProfile.isDemo {
            liveLeadTurn = nil
            leadTurnStartedAt = nil
            return
        }
        guard let client = sender.client else { return }
        guard leadCanStop else { return }
        do {
            let reply = try await client.stopLeadTurn(turnId: liveLeadTurn?.turnId)
            guard still(sender) != nil else { return }
            let refreshed = try? await client.fetchLeadChat(project: leadProjectPath)
            guard self.client === client else { return }
            if let refreshed { leadChat = refreshed }
            liveLeadTurn = nil
            leadTurnStartedAt = nil
            notice = WorkbenchNotice(kind: .info, message: reply)
        } catch {
            guard self.client === client else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    public var newestOperatorLeadMessageId: Int? {
        leadChat.messages.last(where: \.isOperator)?.id
    }

    var unsavedLeadMessage: LeadMessage? {
        chats.sendingLeadMessage.flatMap { $0.id > newestOperatorLeadMessageId ?? 0 ? $0 : nil }
    }

    var leadCanStop: Bool { leadChat.busy || liveLeadTurn != nil }

    var leadIsWorking: Bool { leadCanStop || chats.sendingLeadMessage != nil }

    @discardableResult
    func moveLeadMessage(_ id: Int, to index: Int, expected: [Int], from sender: Sender) async {
        guard let client = still(sender)?.client, !activeProfile.isDemo, let from = expected.firstIndex(of: id),
              expected.indices.contains(index), from != index else { return }
        var order = expected
        order.insert(order.remove(at: from), at: index)
        let project = leadChat.room.hasPrefix("chat?project=") ? leadProjectPath : nil
        do { try await client.reorderLead(expected: expected, order: order, project: project) }
        catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t move this message. Check the queue and try again.")
        }
        await refreshLeadChat()
    }

    func removeQueuedLeadMessage(_ id: Int, from sender: Sender) async {
        guard let client = still(sender)?.client, !activeProfile.isDemo else { return }
        do { try await client.removeQueuedLead(message: id) }
        catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t remove this message. The Lead may have read it already.")
        }
        await refreshLeadChat()
    }

    func takeBackLeadMessage(messageId: Int? = nil, from sender: Sender) async -> Bool {
        guard let sender = still(sender) else { return false }
        guard !isTakingBackLeadMessage else { return false }
        isTakingBackLeadMessage = true
        defer { isTakingBackLeadMessage = false }

        if activeProfile.isDemo {
            var msgs = leadChat.messages
            guard let idx = msgs.lastIndex(where: \.isOperator) else {
                return false
            }
            if let targetId = messageId, msgs[idx].id != targetId {
                return false
            }
            let restored = msgs[idx].text
            msgs.removeSubrange(idx..<msgs.count)
            liveLeadTurn = nil
            leadChat = LeadChatResponse(leadName: leadChat.leadName, canSend: true, busy: false, messages: msgs)
            chats.putInBoth(restored)
            composerFocusTick &+= 1
            return true
        }

        guard let client = sender.client else { return false }
        let projectScope: String? = leadChat.room.hasPrefix("chat?project=") ? leadProjectPath : nil
        do {
            let reply = try await client.takeBackLeadMessage(messageId: messageId, project: projectScope)
            let restored = reply.restoredText ?? ""
            sender.chats.putInBoth(restored)
            guard still(sender) != nil else { return true }
            liveLeadTurn = nil
            composerFocusTick &+= 1
            if let refreshed = try? await client.fetchLeadChat(project: leadProjectPath), self.client === client {
                leadChat = refreshed
            }
            return true
        } catch {
            guard still(sender) != nil else { return false }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return false
        }
    }

    private func clearLeadTurn() {
        liveLeadTurn = nil
        if chats.sendingLeadMessage == nil { leadTurnStartedAt = nil }
    }

    private var leadBusyPollTask: Task<Void, Never>?

    private func startLeadBusyPollingIfNeeded() {
        leadBusyPollTask?.cancel()
        guard leadChat.busy, let client, !activeProfile.isDemo else { return }
        let project = leadProjectPath
        leadBusyPollTask = Task { [weak self] in
            for _ in 0..<360 {
                try? await Task.sleep(for: LiveStreamPolicy.leadBusyFallback)
                if Task.isCancelled { return }
                guard let self else { return }
                if self.sseConnected { continue }
                if let refreshed = try? await client.fetchLeadChat(project: project), self.client === client, self.leadProjectPath == project {
                    self.leadChat = refreshed
                    if !refreshed.busy { self.clearLeadTurn(); return }
                }
            }
        }
    }

    public func openInBrowser(path: String) {
        if activeProfile.isDemo {
            notice = WorkbenchNotice(kind: .info, message: "Demo mode: connect a workspace to open that page.")
            return
        }
        let base = activeProfile.origin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if let url = URL(string: base + (path.hasPrefix("/") ? path : "/" + path)) { NSWorkspace.shared.open(url) }
    }

    public internal(set) var automations: AutomationsResponse?
    public var automationToResume: Automation?

    public func startAutomationWithLead() {
        openLeadCanvas()
        chats.putInBoth("Set up a workflow that runs every ")
    }

    public func openTaskInBrowser(taskId: String) {
        if activeProfile.isDemo {
            notice = WorkbenchNotice(kind: .info, message: "Demo mode — connect a workspace to open \(taskId).")
            return
        }
        let base = activeProfile.origin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if let url = URL(string: "\(base)/t/\(taskId)") {
            NSWorkspace.shared.open(url)
        }
    }

    public func openProjectSettings(projectName: String? = nil) {
        notifier.discardTap()
        projectSettingsTargetName = projectName ?? selectedRow?.project ?? activeProject ?? selectedProject ?? allProjects.first
        isProjectSettingsOpen = true
    }

    public func openProjectLiveViewSettings() {
        openProjectSettings()
    }

    @discardableResult
    public func loadStandingDirections() async -> Bool {
        guard !activeProfile.isDemo, let client else { return false }
        let owner = chats
        do {
            let settings = try await client.directionSettings()
            guard self.client === client, chats === owner, !Task.isCancelled else { return false }
            standingDirections = settings.directions
            directionScopes = settings.scopes ?? (["global"] + (projectsRead?.projects.map(\.path) ?? []))
            return true
        } catch {
            guard self.client === client, chats === owner, !Task.isCancelled else { return false }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return false
        }
    }

    var changesDirectionsHere: Bool { activeProfile.isDemo || isLocalSession }

    func asksWhoWrote(_ direction: ToolrollClient.StandingDirectionDTO) -> Bool {
        changesDirectionsHere && !activeProfile.isDemo && direction.by == nil && direction.digest != nil
    }

    func addStandingDirection(scope: String, text: String, from sender: Sender) async -> (ok: Bool, message: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return (false, "Enter a standing direction first.") }
        if activeProfile.isDemo {
            let now = ISO8601DateFormatter().string(from: Date())
            let created = ToolrollClient.StandingDirectionDTO(
                id: "dir_\(UUID().uuidString.prefix(8).lowercased())",
                scope: scope,
                text: trimmed,
                enabled: true,
                source: "user",
                createdAt: now,
                updatedAt: now
            )
            standingDirections.append(created)
            return (true, "Standing direction saved (demo).")
        }
        guard let client = still(sender)?.client else { return (false, chats === sender.chats ? "Not connected." : Sender.accountChanged) }
        do {
            let created = try await client.addStandingDirection(scope: scope, text: trimmed)
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            standingDirections.append(created)
            return (true, created.enabled ? "Standing direction saved." : "Saved, but off. Choose “Change in browser…” to turn it on.")
        } catch {
            return (false, error.localizedDescription)
        }
    }

    func toggleStandingDirection(_ direction: ToolrollClient.StandingDirectionDTO, from sender: Sender) async -> (ok: Bool, message: String) {
        guard let sender = still(sender) else { return (false, Sender.accountChanged) }
        if activeProfile.isDemo {
            if let idx = standingDirections.firstIndex(where: { $0.id == direction.id }) {
                let d = standingDirections[idx]
                standingDirections[idx] = ToolrollClient.StandingDirectionDTO(
                    id: d.id,
                    scope: d.scope,
                    text: d.text,
                    enabled: !d.enabled,
                    source: d.source,
                    createdAt: d.createdAt,
                    updatedAt: ISO8601DateFormatter().string(from: Date())
                )
            }
            return (true, direction.enabled ? "Direction paused." : "Direction enabled.")
        }
        guard let client = sender.client else { return (false, "Not connected.") }
        do {
            let updated = try await client.updateStandingDirection(id: direction.id, enabled: !direction.enabled, saw: direction.digest)
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            if let idx = standingDirections.firstIndex(where: { $0.id == updated.id }) {
                standingDirections[idx] = updated
            }
            return (true, updated.enabled ? "Direction enabled." : "Direction paused.")
        } catch {
            return await directionRefused(error, client: client, from: sender)
        }
    }

    func keepStandingDirection(_ direction: ToolrollClient.StandingDirectionDTO, text: String? = nil, saw: String?, from sender: Sender) async -> (ok: Bool, message: String) {
        guard let sender = still(sender) else { return (false, Sender.accountChanged) }
        guard let client = sender.client else { return (false, "Not connected.") }
        do {
            let updated = try await client.updateStandingDirection(id: direction.id, text: text, keep: true, saw: saw)
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            if let idx = standingDirections.firstIndex(where: { $0.id == updated.id }) { standingDirections[idx] = updated }
            return (true, "Kept as yours.")
        } catch {
            return await directionRefused(error, client: client, from: sender)
        }
    }

    private func directionRefused(_ error: Error, client: ToolrollClient, from sender: Sender) async -> (ok: Bool, message: String) {
        guard still(sender) != nil else { return (false, Sender.accountChanged) }
        if let current = try? await client.fetchStandingDirections(), still(sender) != nil { standingDirections = current }
        return (false, error.localizedDescription)
    }

    func removeStandingDirection(_ direction: ToolrollClient.StandingDirectionDTO, from sender: Sender) async -> (ok: Bool, message: String) {
        guard let sender = still(sender) else { return (false, Sender.accountChanged) }
        if activeProfile.isDemo {
            standingDirections.removeAll { $0.id == direction.id }
            return (true, "Standing direction removed.")
        }
        guard let client = sender.client else { return (false, "Not connected.") }
        do {
            try await client.removeStandingDirection(id: direction.id)
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            standingDirections.removeAll { $0.id == direction.id }
            return (true, "Standing direction removed.")
        } catch {
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            return (false, error.localizedDescription)
        }
    }

    func undoReplyPage(_ page: LeadPage, from sender: Sender) async throws {
        guard let client = still(sender)?.client else { throw CancellationError() }
        try await client.undoReplyPage(page)
    }

    private var sharedBrowserClient: ToolrollClient? { sharedBrowserSender.flatMap(still)?.client }
    private func sharedBrowserClient(for sender: Sender) -> ToolrollClient? { still(sender) == nil ? nil : sharedBrowserClient }

    public func refreshSharedBrowser(silent: Bool = false) async {
        guard !activeProfile.isDemo, let client = sharedBrowserClient else { return }
        let chats = chats
        if !silent { sharedBrowserError = nil }
        do {
            let next = try await client.fetchSharedBrowserState()
            guard self.chats === chats else { return }
            sharedBrowserState = next
            if let active = next.activeSession {
                if let frame = try? await client.fetchSharedBrowserFrame(session: active.id), self.chats === chats {
                    sharedBrowserFrameData = frame
                }
            } else {
                sharedBrowserFrameData = nil
                sharedBrowserCredentials = nil
            }
        } catch {
            if !silent, self.chats === chats {
                sharedBrowserError = error.localizedDescription
            }
        }
    }

    func openSharedBrowser(profile: String, url: String, from sender: Sender) async {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let client = sharedBrowserClient(for: sender) else { return }
        let chats = chats
        sharedBrowserBusy = true
        sharedBrowserError = nil
        sharedBrowserStatus = nil
        defer { if self.chats === chats { sharedBrowserBusy = false } }
        do {
            _ = try await client.openSharedBrowser(profile: profile, url: trimmed, takeover: true)
            guard self.chats === chats else { return }
            sharedBrowserStatus = "Opened page in shared browser."
            await refreshSharedBrowser(silent: true)
        } catch {
            if self.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    func toggleSharedBrowserTakeover(from sender: Sender) async {
        guard let client = sharedBrowserClient(for: sender), let active = sharedBrowserState?.activeSession else { return }
        let chats = chats
        let nextTakeover = !active.takeover
        sharedBrowserBusy = true
        sharedBrowserError = nil
        sharedBrowserStatus = nil
        defer { if self.chats === chats { sharedBrowserBusy = false } }
        do {
            _ = try await client.setSharedBrowserTakeover(
                session: active.id,
                active: nextTakeover,
                reason: nextTakeover ? "Human took over from Mac" : nil
            )
            guard self.chats === chats else { return }
            sharedBrowserStatus = nextTakeover
                ? "You have control. Agents are paused on this browser."
                : "Handed back to agent."
            await refreshSharedBrowser(silent: true)
            if nextTakeover {
                await loadSharedBrowserCredentials()
            } else {
                sharedBrowserCredentials = nil
            }
        } catch {
            if self.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    func sendSharedBrowserInput(
        kind: String,
        x: Double? = nil,
        y: Double? = nil,
        deltaY: Double? = nil,
        text: String? = nil,
        secure: Bool = false,
        key: String? = nil,
        url: String? = nil,
        from sender: Sender
    ) async {
        guard let client = sharedBrowserClient(for: sender), let active = sharedBrowserState?.activeSession else { return }
        let chats = chats
        guard active.takeover else {
            sharedBrowserError = "Take over the browser first before interacting."
            return
        }
        sharedBrowserBusy = true
        sharedBrowserError = nil
        defer { if self.chats === chats { sharedBrowserBusy = false } }
        do {
            _ = try await client.sendSharedBrowserInput(
                session: active.id,
                kind: kind,
                x: x,
                y: y,
                deltaY: deltaY,
                text: text,
                secure: secure,
                key: key,
                url: url
            )
            guard self.chats === chats else { return }
            await refreshSharedBrowser(silent: true)
        } catch {
            if self.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    public func loadSharedBrowserCredentials() async {
        guard let client = sharedBrowserClient, let active = sharedBrowserState?.activeSession else {
            sharedBrowserCredentials = nil
            return
        }
        let chats = chats
        do {
            let items = try await client.fetchSharedBrowserCredentials(session: active.id)
            if self.chats === chats { sharedBrowserCredentials = items }
        } catch {
            if self.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    func fillSharedBrowserCredential(itemId: String, itemTitle: String, field: String, from sender: Sender) async {
        guard let client = sharedBrowserClient(for: sender), let active = sharedBrowserState?.activeSession else { return }
        let chats = chats
        sharedBrowserBusy = true
        sharedBrowserError = nil
        sharedBrowserStatus = nil
        defer { if self.chats === chats { sharedBrowserBusy = false } }
        do {
            let res = try await client.fillSharedBrowserCredential(session: active.id, itemId: itemId, field: field)
            guard self.chats === chats else { return }
            sharedBrowserStatus = "Filled \(res.filled) from \(itemTitle) on \(res.origin)."
            await refreshSharedBrowser(silent: true)
        } catch {
            if self.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    func closeSharedBrowserSession(from sender: Sender) async {
        guard let client = sharedBrowserClient(for: sender), let active = sharedBrowserState?.activeSession else { return }
        let chats = chats
        sharedBrowserBusy = true
        sharedBrowserError = nil
        sharedBrowserStatus = nil
        defer { if self.chats === chats { sharedBrowserBusy = false } }
        do {
            _ = try await client.closeSharedBrowser(session: active.id)
            guard self.chats === chats else { return }
            sharedBrowserFrameData = nil
            sharedBrowserCredentials = nil
            sharedBrowserStatus = "Closed shared browser session."
            await refreshSharedBrowser(silent: true)
        } catch {
            if self.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    public func loadProjectSettings(repoPath: String) async -> ToolrollClient.ProjectSettingsSnapshot? {
        if activeProfile.isDemo {
            let demo = ToolrollClient.ProjectSettingsSnapshot(
                repoPath: repoPath,
                projectName: (repoPath as NSString).lastPathComponent,
                liveCommandsShown: false,
                liveViewNonce: "demo",
                networkOpen: false,
                networkLocalAny: false,
                networkHosts: "",
                concurrency: 1,
                suggestedSetupCommand: "pnpm install --frozen-lockfile"
            )
            projectSettingsSnapshot = demo
            return demo
        }
        guard let client, !Task.isCancelled else { return nil }
        let owner = chats, session = pageSessionID
        do {
            let snap = try await client.fetchProjectSettings(repo: repoPath)
            guard !Task.isCancelled, self.client === client, chats === owner, pageSessionID == session,
                  snap.repoPath == repoPath else { return nil }
            projectSettingsSnapshot = snap
            return snap
        } catch {
            guard !Task.isCancelled, self.client === client, chats === owner, pageSessionID == session else { return nil }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return nil
        }
    }

    func updateProjectLiveCommands(
        repoPath: String,
        show: Bool,
        inherit: Bool,
        nonce: String?,
        password: String,
        from sender: Sender
    ) async -> (ok: Bool, message: String) {
        guard let sender = still(sender) else { return (false, Sender.accountChanged) }
        if activeProfile.isDemo {
            return (true, show ? "Commands shown (demo)." : "Commands hidden (demo).")
        }
        guard let client = sender.client else { return (false, "Not connected.") }
        do {
            let reply = try await client.setProjectLiveCommands(repo: repoPath, show: show, inherit: inherit, nonce: nonce, password: password)
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            notice = WorkbenchNotice(kind: .info, message: reply)
            return (true, reply)
        } catch {
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            handleSignInRefusal(error)
            return (false, error.localizedDescription)
        }
    }

    func updateProjectNetwork(
        repoPath: String,
        open: Bool,
        localAny: Bool,
        hosts: String,
        password: String,
        from sender: Sender
    ) async -> (ok: Bool, message: String) {
        guard let sender = still(sender) else { return (false, Sender.accountChanged) }
        if activeProfile.isDemo {
            return (true, "Saved network settings (demo).")
        }
        guard let client = sender.client else { return (false, "Not connected.") }
        do {
            let reply = try await client.setProjectNetwork(repo: repoPath, open: open, localAny: localAny, hosts: hosts, password: password)
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            notice = WorkbenchNotice(kind: .info, message: reply)
            return (true, reply)
        } catch {
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            handleSignInRefusal(error)
            return (false, error.localizedDescription)
        }
    }

    func updateProjectConcurrency(repoPath: String, concurrency: Int, from sender: Sender) async -> (ok: Bool, message: String) {
        guard let sender = still(sender) else { return (false, Sender.accountChanged) }
        if activeProfile.isDemo {
            return (true, "Saved. Up to \(concurrency) at once (demo).")
        }
        guard let client = sender.client else { return (false, "Not connected.") }
        do {
            let reply = try await client.setProjectConcurrency(repo: repoPath, concurrency: concurrency)
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            notice = WorkbenchNotice(kind: .info, message: reply)
            return (true, reply)
        } catch {
            guard still(sender) != nil else { return (false, Sender.accountChanged) }
            handleSignInRefusal(error)
            return (false, error.localizedDescription)
        }
    }

    public var resolvedLocalDatabasePath: String? {
        guard !activeProfile.isDemo else { return nil }
        if let localDatabasePath, !localDatabasePath.isEmpty { return localDatabasePath }
        return LocalConsoleConnector.candidateDatabasePaths().first {
            FileManager.default.fileExists(atPath: $0)
        }
    }

    private func refreshLoginCapabilities() async {
        guard let target = loginTarget, approvalKeychain.available == nil else {
            refreshTouchIDState()
            return
        }
        let session = client
        let capabilities = await TouchIDVault.readCapabilities()
        guard loginTarget == target, client === session else { return }
        refreshTouchIDState(using: capabilities)
    }

    public func refreshTouchIDState() {
        refreshTouchIDState(using: nil)
    }

    private func refreshTouchIDState(using capabilities: TouchIDVault.Capabilities?) {
        usesSavedLogin = false
        hasKeychainPassword = nil
        guard let target = loginTarget else { isTouchIDEnabled = false; return }
        if let available = approvalKeychain.available {
            isTouchIDAvailable = available()
        } else {
            let current = capabilities ?? TouchIDVault.probeCapabilities()
            isTouchIDAvailable = current.isAvailable
            touchIDLabel = current.label
            touchIDSystemImage = current.systemImage
        }
        usesSavedLogin = savedLogin.available(target)
        hasKeychainPassword = try? approvalKeychain.contains(target.account, target.origin)
        isTouchIDEnabled = isTouchIDAvailable && (usesSavedLogin || hasKeychainPassword == true)
    }

    func enableTouchID(password: String) async -> (ok: Bool, message: String) {
        guard let target = loginTarget, let client, !password.isEmpty, !savedLogin.available(target),
              case .localSession(let session) = await client.transport, session.account == target.account,
              session.databasePath == target.databasePath, session.origin == target.origin,
              self.client === client, loginTarget == target, !signInBusy else { return (false, Self.reconnectedWords) }
        signInBusy = true
        defer { signInBusy = false }
        do {
            let login = try await client.signInWithPassword(account: target.account, password: password, expectedOrigin: target.origin)
            guard self.client === client, loginTarget == target, login.passwordSet == true, !Task.isCancelled else {
                return (false, Self.reconnectedWords)
            }
            savedLogin.clear()
            adoptRenewedSession(login)
            return saveVerifiedPassword(password)
        } catch {
            return (false, error.localizedDescription)
        }
    }

    private func saveVerifiedPassword(_ password: String) -> (ok: Bool, message: String) {
        guard let target = loginTarget, !savedLogin.available(target), (approvalKeychain.available ?? TouchIDVault.isAuthenticationAvailable)() else {
            return (false, "Couldn’t enable approvals on this Mac.")
        }
        do {
            try approvalKeychain.save(password, target.account, target.origin)
            refreshTouchIDState()
            guard hasKeychainPassword == true else { return (false, "Couldn’t confirm the password was saved.") }
            return (true, "Password saved in Keychain.")
        } catch {
            refreshTouchIDState()
            return (false, error.localizedDescription)
        }
    }

    @discardableResult
    func disableTouchID() -> String? {
        guard let target = loginTarget else { return Self.reconnectedWords }
        defer { refreshTouchIDState() }
        do {
            try approvalKeychain.remove(target.account, target.origin)
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    public func unlockPasswordWithTouchID(reason: String) async -> String? {
        guard canPrompt, isTouchIDEnabled, let target = loginTarget else { return nil }
        let generation = terminalStore.sessionGeneration
        let task = selectedTaskId, digest = approvalCard?.digest, receipt = stepCards?.review?.receipt
        do {
            let unlocked: String
            if usesSavedLogin {
                unlocked = try await savedLogin.authorize(target, reason: reason)
            } else {
                unlocked = try await TouchIDVault.unlockPassword(account: target.account, origin: target.origin, reason: reason)
            }
            guard loginTarget == target, generation == terminalStore.sessionGeneration, selectedTaskId == task,
                  approvalCard?.digest == digest, stepCards?.review?.receipt == receipt else {
                notice = WorkbenchNotice(kind: .refusal, message: Self.reconnectedWords)
                return nil
            }
            return unlocked
        } catch TouchIDVaultError.cancelled {
            return nil
        } catch {
            guard loginTarget == target else { return nil }
            refreshTouchIDState()
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return nil
        }
    }

    struct ConnectionBinding: Equatable {
        let origin: String
        let account: String
    }

    var connectionBinding: ConnectionBinding {
        ConnectionBinding(origin: activeProfile.origin, account: activeProfile.account)
    }

    static let reconnectedWords = "Toolroll reconnected while you confirmed. Nothing was sent; try again."

    public func refreshAgentRequests(notifyNew: Bool = true) {
        guard !activeProfile.isDemo, let dbPath = resolvedLocalDatabasePath else {
            pendingAgentRequests = []
            return
        }
        let pending = AgentRequestStore.loadPending(databasePath: dbPath)
        let hadBaseline = !knownAgentRequestIds.isEmpty || !pendingAgentRequests.isEmpty
        if notifyNew {
            for req in pending where !knownAgentRequestIds.contains(req.id) {
                if hadBaseline || isLocalSession {
                    DesktopNotifier.shared.notifyAlert(id: nil, scope: bannerScope)
                }
            }
        }
        for req in pending {
            knownAgentRequestIds.insert(req.id)
        }
        if pending != pendingAgentRequests {
            pendingAgentRequests = pending
            updateDockBadge(for: workRowsResponse.rows)
        }
    }

    private func startAgentRequestPolling() {
        agentRequestPollTask?.cancel()
        agentRequestPollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: LiveStreamPolicy.agentRequestFallback)
                guard !Task.isCancelled, let self else { return }
                if self.sseConnected { continue }
                self.refreshAgentRequests(notifyNew: true)
            }
        }
    }

    public func networkRequestTerms(for request: AgentRequest) async -> AgentNetworkRequestTerms? {
        guard request.kind == .network, let client, !activeProfile.isDemo else { return nil }
        return await AgentRequestStore.networkTerms(for: request, client: client)
    }

    func approveAgentRequest(_ request: AgentRequest, terms: AgentNetworkRequestTerms?, typedPassword: String? = nil, on pressed: Pressed) async -> ApprovalReply {
        guard isCurrent(pressed) else { return .reconnected }
        guard let dbPath = resolvedLocalDatabasePath else {
            return .refused("No local Toolroll database connected.")
        }
        if request.kind == .network {
            guard request.appliedWords(terms: terms) != nil else {
                return .refused("Update Toolroll to review this request.")
            }
        } else if request.appliedWords == nil {
            return .refused("This request names nothing to approve.")
        }
        guard let client = pressed.client else { return .refused("Not connected.") }
        resolvingAgentRequestId = request.id
        defer { resolvingAgentRequestId = nil }

        let password: String
        if let typed = typedPassword, !typed.isEmpty {
            password = typed
        } else if requireApprovalConfirmation {
            if isTouchIDEnabled {
                guard let unlocked = await unlockPasswordWithTouchID(
                    reason: "Approve a \(request.kind == .network ? "network" : "settings") change for \(request.projectName)"
                ) else {
                    return .cancelled
                }
                password = unlocked
            } else {
                return .needsPassword("Confirm with your password to approve.")
            }
        } else {
            password = ""
        }
        guard isCurrent(pressed) else { return .reconnected }

        let said: String
        switch request.kind {
        case .network:
            guard let terms, pendingAgentRequests.contains(request) else {
                return .refused("This request changed. Review it again.")
            }
            do {
                said = try await client.approveNetworkRequest(repo: terms.repo, id: terms.id, digest: terms.digest, password: password)
            } catch { return approvalReply(to: error, on: pressed) }
        case .worktreeSetup:
            let cmd = request.params.command ?? ""
            let reply = await approveProjectWorktreeSetup(repoPath: request.repo, command: cmd, password: password, on: pressed)
            guard case .done(let words) = reply else { return reply }
            said = words
        case .liveView:
            let show = request.params.showCommands ?? true
            do {
                let snap = try await client.fetchProjectSettings(repo: request.repo)
                guard isCurrent(pressed) else { return .reconnected }
                said = try await client.setProjectLiveCommands(repo: request.repo, show: show, nonce: snap.liveViewNonce, password: password)
            } catch { return approvalReply(to: error, on: pressed) }
        }

        let saved = request.kind == .network || AgentRequestStore.resolve(
            databasePath: dbPath,
            id: request.id,
            status: .approved,
            note: said
        ) != nil
        refreshAgentRequests(notifyNew: false)
        guard isCurrent(pressed) else { return .done(said) }
        await refreshAll()
        notice = saved
            ? WorkbenchNotice(kind: .info, message: said)
            : WorkbenchNotice(kind: .refusal, message: "Approved, but the request couldn't be marked as answered. It may still show as waiting.")
        return .done(said)
    }

    public func declineAgentRequest(_ request: AgentRequest, note: String? = nil) {
        guard let dbPath = resolvedLocalDatabasePath else { return }
        let saved = AgentRequestStore.resolve(
            databasePath: dbPath,
            id: request.id,
            status: .declined,
            note: note ?? "Declined in Toolroll.app"
        )
        refreshAgentRequests(notifyNew: false)
        guard saved != nil else {
            notice = WorkbenchNotice(kind: .refusal, message: "The request couldn't be declined. Try again.")
            return
        }
        notice = WorkbenchNotice(kind: .info, message: "Declined request from \(request.requester).")
    }

    var canManageBackgroundService: Bool { client != nil && loginTarget != nil }

    public func refreshBackgroundServiceStatus() async {
        guard canManageBackgroundService, let target = loginTarget else { return }
        let status = await BackgroundServiceBridge.fetchStatus(databasePath: target.databasePath)
        guard canManageBackgroundService, loginTarget == target else { return }
        backgroundServiceStatus = status
    }

    @discardableResult
    public func setBackgroundServiceEnabled(_ enabled: Bool) async -> (ok: Bool, message: String) {
        guard canManageBackgroundService, let target = loginTarget else { return (false, "Connect to Toolroll on this Mac.") }
        let current = client
        isUpdatingBackgroundService = true
        defer { isUpdatingBackgroundService = false }
        if enabled, let child = managedLocalEngineProcess, child.isRunning {
            child.terminate()
            for _ in 0..<20 {
                if !child.isRunning { break }
                try? await Task.sleep(for: .milliseconds(200))
            }
            managedLocalEngineProcess = nil
        }
        if enabled {
            await LocalDaemonBootstrapper.terminateTrackedChild()
        }
        guard client === current, loginTarget == target else { return (false, Self.reconnectedWords) }
        let res = await BackgroundServiceBridge.setEnabled(enabled, databasePath: target.databasePath)
        await refreshBackgroundServiceStatus()
        guard client === current, loginTarget == target else { return res }
        if res.ok {
            directChatBackgroundOn = enabled
            if enabled {
                showBackgroundServiceBanner = false
                for _ in 0..<10 {
                    guard client === current, loginTarget == target else { return res }
                    if await connectToLocalConsoleIfAvailable(silent: true, autoStart: false) {
                        await refreshDirectChats(pushed: true)
                        break
                    }
                    try? await Task.sleep(for: .milliseconds(400))
                }
            }
            notice = WorkbenchNotice(kind: .info, message: res.message)
        }
        return res
    }

    public func loadCachedGeminiSubscription() {
        guard !activeProfile.isDemo, let dbPath = resolvedLocalDatabasePath else { return }
        if let stored = SubscriptionUsageBridge.loadGeminiStatus(databasePath: dbPath) {
            geminiSubscription = stored
        }
    }

    private func maybeAutoRefreshSubscriptionUsage() {
        guard isLocalSession, !activeProfile.isDemo, !didAutoRefreshUsage, !isRefreshingUsage else { return }
        let limits = workRowsResponse.limits ?? []
        let hasStale = limits.contains { limit in
            if case .passed = limit.resetState(now: Date()) { return true }
            return false
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let age = geminiSubscription.flatMap { formatter.date(from: $0.observedAt) }.map { -$0.timeIntervalSinceNow }
        let needsGemini = age.map { $0 < 0 || $0 >= 15 * 60 } ?? true
        guard hasStale || needsGemini else { return }
        didAutoRefreshUsage = true
        Task {
            guard let client, isLocalSession, !activeProfile.isDemo else { return }
            if hasStale { await refreshSubscriptionUsage(silent: true) }
            else { await refreshGeminiAccount() }
            guard self.client === client else { return }
            await refreshAgentChoices()
        }
    }

    private func refreshGeminiAccount() async {
        guard let client, isLocalSession, !activeProfile.isDemo, let path = resolvedLocalDatabasePath else { return }
        let result = await SubscriptionUsageBridge.refreshAll(databasePath: path, geminiOnly: true)
        guard self.client === client, path == resolvedLocalDatabasePath, result.ok else { return }
        if let status = result.gemini { geminiSubscription = status }
    }

    public func refreshSubscriptionUsage(silent: Bool = false) async {
        guard !activeProfile.isDemo, !isRefreshingUsage else { return }
        isRefreshingUsage = true
        defer { isRefreshingUsage = false }
        let res = await SubscriptionUsageBridge.refreshAll(databasePath: resolvedLocalDatabasePath)
        if let gemini = res.gemini {
            geminiSubscription = gemini
        } else {
            loadCachedGeminiSubscription()
        }
        if res.ok {
            lastUsageRefreshAt = Date()
            if let client, let rows = await rowsInOrder(client) {
                applyWorkRows(rows)
            }
            if !silent {
                notice = WorkbenchNotice(kind: .info, message: "Updated Claude, Codex, and Gemini usage.")
            }
        } else if !silent, let msg = res.message {
            notice = WorkbenchNotice(kind: .refusal, message: msg)
        }
    }

    public func openExternalURL(_ raw: String) {
        if let url = URL(string: raw) {
            NSWorkspace.shared.open(url)
        }
    }

    func executePaletteAction(_ action: PaletteAction, from sender: Sender) async {
        guard still(sender) != nil else { return }
        isCommandPaletteOpen = false
        switch action {
        case .selectTask(let taskId):
            await selectTask(taskId)
        case .handOff(let taskId, let person):
            await handOffTask(taskId: taskId, to: person, from: sender)
        case .promoteCandidate(let taskId, let candidateId):
            await promoteCandidate(taskId: taskId, candidateId: candidateId, from: sender)
        case .openCandidatePr(let taskId, let candidateId):
            await openCandidatePr(taskId: taskId, candidateId: candidateId, from: sender)
        case .openTerminal(let taskId, let program):
            if selectedTaskId != taskId { await selectTask(taskId) }
            guard selectedTaskId == taskId else { return }
            showTaskDrawer(taskId, program: program)
        case .releaseTerminalControl:
            commandTerminalSession?.releaseControl()
        case .openInBrowser(let taskId):
            openTaskInBrowser(taskId: taskId)
        case .pingApproval(let taskId):
            await pingApproval(taskId: taskId, from: sender)
        case .switchInspectorTab(let tab):
            if tab == "session" {
                guard offersSessionInfo else { return }
                inspectorTab = .session
                isInspectorVisible = true
                return
            }
            isInspectorVisible = true
            if tab == "terminal", let task = selectedTaskId { showTaskDrawer(task) }
            else if tab == "terminal" { showTerminalDrawer(id: drawerSessionId, task: drawerTaskId) }
            else if tab == "diff" { inspectorTab = .diff }
            else if tab == "lead" { inspectorTab = .lead }
        case .toggleInspector:
            isInspectorVisible.toggle()
        case .switchProfile(let name):
            await switchProfile(name: name)
        case .openSettings:
            showSettings(settingsPane)
        case .openPairWorkspace:
            showWorkspacePairing()
        case .refreshAll:
            await refreshAll()
        case .openRoadmap:
            openRoadmap()
        case .newRoadmapItem:
            openRoadmap()
            roadmapController.createDefaultColumnId = roadmapController.board?.columns.first?.id ?? "inbox"
            roadmapController.showCreateSheet = true
        case .turnRoadmapItemIntoTask(let itemId):
            openRoadmap(itemId: itemId)
            await roadmapController.beginPromote(itemId: itemId)
        case .filterRoadmap:
            openRoadmap()
            roadmapController.showFilterPopover = true
        case .toggleRoadmapLayout:
            openRoadmap()
            roadmapController.layout = (roadmapController.layout == .board) ? .list : .board
        case .selectRoadmapItem(let itemId):
            openRoadmap(itemId: itemId)
        case .openDecideDeck:
            openDecideDeck()
        case .splitPaneRight:
            splitPaneRight()
        case .splitPaneDown:
            splitPaneDown()
        case .zoomPane:
            toggleZoomPane()
        case .closePane:
            closeFocusedPane()
        case .focusNextPane:
            focusNextPane()
        case .focusPreviousPane:
            focusPreviousPane()
        case .movePaneNext:
            movePaneNext()
        case .movePanePrevious:
            movePanePrevious()
        }
    }

    private func restartSSE() {
        var rooms = LiveStreamPolicy.workbenchRooms
        if let taskId = selectedTaskId {
            rooms.append("task:\(taskId)")
            if let current = stepCards?.task.id, taskId != current { rooms.append("task:\(current)") }
        }
        if let liveRunId = stepCards?.liveRun, selectedTaskId != nil {
            rooms.append("agent:\(liveRunId)")
        }
        if workspaceMode == .roadmap || workspaceMode == .decide {
            rooms.append(roadmapController.currentRoom)
        }
        if let chatId = selectedChatThreadId, !chatId.hasPrefix("pending-") {
            rooms.append("direct-chat:\(chatId)")
        }
        if activeProfile.isDemo {
            sseTask?.cancel()
            sseTask = nil
            sseRooms = rooms
            sseConnected = true
            return
        }
        if rooms == sseRooms && sseTask != nil { return }
        sseRooms = rooms
        sseTask?.cancel()
        sseConnected = false
        guard let client else { return }

        sseTask = Task { [weak self, liveClock] in
            var backoffSeconds: UInt64 = 1
            var retrying = false
            while !Task.isCancelled {
                guard self?.client === client else { return }
                let heartbeat = OSAllocatedUnfairLock(initialState: liveClock())
                let stream = await client.streamLive(rooms: rooms) {
                    heartbeat.withLock { $0 = liveClock() }
                }
                let reconnecting = retrying
                let watchTick: @Sendable () async -> Void = {
                    while !Task.isCancelled {
                        do { try await Task.sleep(for: .seconds(15)) } catch { return }
                        if liveClock().timeIntervalSince(heartbeat.withLock { $0 }) > LiveStreamPolicy.tickTimeout {
                            stream.cancel()
                            return
                        }
                    }
                }
                let readStream: @Sendable () async -> Void = { [weak self] in
                    for await signal in stream {
                        guard let self, !Task.isCancelled, signal != .ended else { return }
                        await self.receiveLiveStreamSignal(signal, reconnecting: reconnecting)
                    }
                }
                await withTaskGroup(of: Void.self) { group in
                    group.addTask(operation: readStream)
                    group.addTask(operation: watchTick)
                    await group.next()
                    group.cancelAll()
                }
                stream.cancel()
                guard !Task.isCancelled, self?.client === client else { return }
                retrying = true
                if self?.sseConnected == true { backoffSeconds = 1 }
                self?.sseConnected = false
                if let self, self.mountedShelves > 0 {
                    self.disconnectReads.request { [weak self] in
                        guard let self, self.client === client, !self.sseConnected else { return }
                        await self.refreshLiveFleet()
                        guard !Task.isCancelled, self.client === client else { return }
                        if let rows = await self.rowsInOrder(client) { self.applyWorkRows(rows) }
                        if self.client === client, self.isLocalSession { await self.refreshDirectChats() }
                    }
                }
                try? await Task.sleep(nanoseconds: backoffSeconds * 1_000_000_000)
                backoffSeconds = min(backoffSeconds * 2, 16)
            }
        }
    }

    func receiveLiveStreamSignal(_ signal: LiveSignal, reconnecting: Bool) async {
        guard !Task.isCancelled else { return }
        if !sseConnected {
            sseConnected = true
            threadRefresh &+= 1
            if signal != .reload && (reconnecting || (notifier.hasPendingTap && !isLoading)) {
                enqueueLiveRead(.everything)
            }
        }
        switch signal {
        case .hello, .ended:
            break
        case .tick:
            if mountedShelves > 0 && isLocalSession {
                directReads.request { [weak self] in await self?.readDirectChats() }
            }
            sessionInfo.receive(signal, task: selectedTaskId)
        case .leadTurn(let room, let turn):
            if turn.done { threadRefresh &+= 1 }
            handleLiveLeadTurn(room: room, turn: turn)
        case .change, .turn, .gone, .reload:
            threadRefresh &+= 1
            sessionInfo.receive(signal, task: selectedTaskId)
            if let route = LiveRoomRoute.of(signal) { enqueueLiveRead(route) }
        }
    }

    @discardableResult
    private func enqueueLiveRead(_ route: LiveRoomRoute, pushed: Bool = true) -> Task<Void, Never> {
        liveInvalidations.request(route, pushed: pushed) { [weak self, client] in
            guard let self, self.client === client else { return }
            await self.handleLiveRoute(route)
        }
    }

    private func reconcileDirectChat(_ id: String) async {
        await enqueueLiveRead(.directChat(id), pushed: false).value
    }

    private func handleLiveLeadTurn(room: String, turn: LiveLeadTurn) {
        guard room == "chat" || room.hasPrefix("chat?") else { return }
        if turn.done && !turn.ok {
            liveLeadTurn = nil
            leadTurnStartedAt = nil
        } else {
            if leadTurnStartedAt == nil { leadTurnStartedAt = Date() }
            liveLeadTurn = turn.keepingWords(of: liveLeadTurn)
        }
        if turn.done { enqueueLiveRead(.leadChat) }
    }

    private(set) var threadRefresh = 0

    private func handleLiveRoute(_ route: LiveRoomRoute) async {
        switch route {
        case .everything:
            if let id = selectedChatThreadId, !id.hasPrefix("pending-"), isLocalSession {
                enqueueLiveRead(.directChat(id))
            }
            await refreshAll()
        case .workList:
            if leadChat.crew != nil { crewRefresh &+= 1 }
            let cutoff = Date.now
            if mountedShelves > 0 && isLocalSession {
                directReads.request(pushed: true) { [weak self] in await self?.readDirectChats() }
            } else if isLocalSession, let client, let list = try? await client.fetchDirectChats(), self.client === client {
                let quiet = Set(list.threads.filter { $0.seen == true }.map(\.id))
                quietDirectChats(quiet, before: cutoff)
                for summary in list.threads {
                    if let index = chatThreads.firstIndex(where: { $0.id == summary.id && $0.seen != summary.seen }) {
                        chatThreads[index] = AgentChatThread(summary: summary, preserving: chatThreads[index])
                    }
                }
            }
            guard !Task.isCancelled else { return }
            if leadChat.messages.contains(where: { $0.cards.contains { $0.taskHeadline != nil } }) {
                enqueueLiveRead(.leadChat)
            }
            await refreshWorkList(includeFleet: false)
            await loadOptionsReceipts()
        case .fleet:
            shelfFeed.fleet(pushed: true) { [weak self] usage in await self?.readFleet(usage: usage) }
        case .run(let runId):
            let task = selectedTaskId
            await pollLiveRunIncremental(runId: runId, includeDiff: true)
            guard !Task.isCancelled, selectedTaskId == task else { return }
            if taskChat.chat.live?.run != runId || taskChat.cursor == nil {
                followTaskChat(run: runId)
            } else if taskChat.cursor != liveRunMainCursorById[runId], taskChat.newest == nil, taskChat.retry == nil {
                refreshTaskChat()
            }
        case .leadChat:
            if leadChat.crew != nil { crewRefresh &+= 1 }
            guard let client else { return }
            let project = leadProjectPath
            let turn = liveLeadTurn
            if let chat = try? await client.fetchLeadChat(project: project), self.client === client,
               leadProjectPath == project, !Task.isCancelled {
                leadChat = chat
                guard liveLeadTurn == turn else { return }
                if !chat.busy {
                    leadBusyPollTask?.cancel()
                    clearLeadTurn()
                } else if liveLeadTurn?.done == true {
                    liveLeadTurn = nil
                    leadTurnStartedAt = Date()
                }
            }
        case .directChat(let chatId):
            await refreshDirectChatDetail(threadId: chatId)
        case .roadmap:
            if workspaceMode == .roadmap {
                await roadmapController.reloadBoard()
                await roadmapController.refreshSelectedDetail()
            }
            if workspaceMode == .decide || decideController.isEnabled {
                await decideController.reload()
            }
        case .task(let taskId):
            await loadOptionsReceipts()
            guard !Task.isCancelled else { return }
            if let selectedTaskId, taskId == selectedTaskId || taskId == stepCards?.task.id {
                await loadSelectedTaskDetails(taskId: selectedTaskId)
            }
            guard !Task.isCancelled else { return }
            let cutoff = Date.now
            if let client, let rows = await rowsInOrder(client), self.client === client, !Task.isCancelled {
                applyWorkRows(rows)
                processTaskNotifications(rows.rows, before: cutoff)
                if let row = rows.rows.first(where: { $0.id == taskId }), row.project == canvasProjectName,
                   (row.status == .finished || row.status == .needs) {
                    let linkedPaths = Set(canvasPins.filter { $0.linkedTaskId == taskId }.map(\.artboardPath))
                    var invalidated = false
                    for i in canvasArtboards.indices where linkedPaths.contains(canvasArtboards[i].path) {
                        canvasArtboards[i].cachedStateKey = nil
                        invalidated = true
                    }
                    if invalidated { await loadCanvasForCurrentProject() }
                }
            }
            if let client, let pres = try? await client.fetchPresence(), self.client === client, presence != pres {
                presence = pres
            }
            restartSSE()
        }
    }
}

@MainActor
private protocol TerminalPaneTransfer: AnyObject {
    func transfer(terminalId: String, fromThreadKey: String?, toPane: UUID, project: String?) -> Bool
}

extension TerminalSessionStore: TerminalPaneTransfer {}

private extension TerminalPaneTransfer where Self == TerminalSessionStore {
    func transfer(terminalId id: String, fromThreadKey source: String?, toPane pane: UUID, project: String?) -> Bool {
        let store: TerminalSessionStore = self
        let key = Self.paneThreadKey(pane)
        guard store.threadTerminalBindings[key] == nil,
              store.threadTerminalBindings.first(where: { $0.value == id })?.key == source else { return false }
        let priorProject = source.flatMap { store.threadTerminalProjects[$0] }
        if let source {
            guard store.boundTerminalId(forThreadKey: source) == id else { return false }
            store.unbind(threadKey: source)
        }
        guard store.bind(terminalId: id, toThreadKey: key, project: project),
              store.terminalId(forPane: pane, project: project) == id else {
            store.unbind(threadKey: key)
            if let source { store.bind(terminalId: id, toThreadKey: source, project: priorProject) }
            return false
        }
        if store.activeTerminalId == id { store.activeTerminalId = nil }
        if store.splitTerminalId == id { store.splitTerminalId = nil }
        return true
    }
}
