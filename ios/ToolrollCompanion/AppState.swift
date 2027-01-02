import enum ToolrollShared.HomeSample
import struct ToolrollShared.TaskRecovery
import CryptoKit
import Foundation
import LocalAuthentication
import Network
import Observation
import struct ToolrollShared.FeedbackNote
import struct ToolrollShared.LiveShelfModel
import class ToolrollShared.LeadSettingsCache
import class ToolrollShared.LiveRead
import class ToolrollShared.LiveRefreshCoalescer
import class ToolrollShared.LiveShelfFeed
import class ToolrollShared.ScrollPauseGate
import enum ToolrollShared.ThreadBucket
import ToolrollCompanionCore
import struct ToolrollShared.AppearancePreference
import struct ToolrollShared.WhatsNew
import UIKit

enum Route: Hashable {
    case task(String)
    case diff(DiffRoute)
    case terminals(project: String?)
    case taskTerminal(TaskTerminalRoute)
    case terminalSession(id: String, direction: TerminalVisualDirection)
}

struct TaskTerminalRoute: Hashable {
    let taskID: String
    let taskTitle: String
    let projectName: String
    let runNumber: Int
    let commitShort: String?
    let commitFull: String?
    let commitIsResult: Bool
}

struct DiffRoute: Hashable {
    let task: String
    let run: Int
    let file: Int
    let path: String
    let additions: Int
    let deletions: Int
    var isLiveRun: Bool = false
}

private final class WeakOwner: @unchecked Sendable {
    weak var value: CompanionAppState?
    init(_ value: CompanionAppState) { self.value = value }
}

private final class LocalNetworkFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = true
    var isLocal: Bool { lock.withLock { value } }
    func set(_ local: Bool) { lock.withLock { value = local } }
}

@MainActor
@Observable
final class CompanionAppState {
    private(set) var connection: CompanionConnectionState = .unpaired {
        didSet {
            if (oldValue == .demo) != (connection == .demo) {
                resetScrollHold()
                decisions.follow(chatScope)
            } else {
                scrollGate.handleConnectionTransition(wasConnected: oldValue == .connected, isNowConnected: connection == .connected)
            }
            if oldValue == .connected, connection != .connected { savedChatSweep.disconnected() }
        }
    }
    let updates = UpdateCoordinator()
    let roadmap = RoadmapStore()
    let workflows = WorkflowStore()

    let shelfFeed = LiveShelfFeed()
    let directReads = LiveShelfFeed()
    private let shelfNeeds = LiveShelfFeed()
    @ObservationIgnored let scrollGate = ScrollPauseGate(scope: "init")
    @ObservationIgnored var activeWorkView: WorkView = .needsYou
    @ObservationIgnored private var pendingThreadsPushed = false
    @ObservationIgnored private var liveCoalescer: LiveRefreshCoalescer<LiveBurstTarget>?
    @ObservationIgnored private lazy var listReads = LiveRead()
    @ObservationIgnored private var pendingFleetForced = false
    @ObservationIgnored private var discardedOnBackground: Set<LiveBurstTarget> = []
    @ObservationIgnored private var needsForegroundRefresh = false
    @ObservationIgnored private var readSequence: UInt64 = 0
    @ObservationIgnored private var badgeFloor: UInt64 = 0

    private func nextReadSequence() -> UInt64 {
        readSequence &+= 1
        return readSequence
    }

    private enum LiveBurstTarget: Hashable, Sendable {
        case work
        case threads
        case task(String)
        case run(Int)
        case roadmap
        case update
        case everything
    }

    var currentScrollScope: String {
        "\(epoch)|\(isDemoMode)|\(workProject?.id ?? "-")|\(needsOrder.rawValue)"
    }

    private func resetScrollHold() {
        liveCoalescer?.reset()
        updates.pendingUpdateStatus = nil
        scrollGate.reset(scope: currentScrollScope, clearSurfaces: true)
    }
    var demoShelfSeen = false
    var shelfHosts = 0
    private(set) var shelfTiles: [LiveShelfModel.Lane] = []
    private(set) var shelfTasks: [LiveShelfModel.Lane] = []
    private(set) var shelfAsks: Set<String> = []
    @ObservationIgnored private(set) var usageTiles: [LiveFleetTile] = []
    var shelfSelection = LiveShelfModel.Selection()
    private var demoKeepsShelf: Bool {
        #if DEBUG
        CommandLine.arguments.contains("--shelf-remembers")
        #else
        false
        #endif
    }

    func choseShelf(_ open: Bool) {
        if !isDemoMode || demoKeepsShelf { ShelfMemory().open = open }
    }
    var shelfKeyboardUp = false
    @ObservationIgnored var shelfResizing = false
    @ObservationIgnored let leadChat = LeadChatModel()
    @ObservationIgnored lazy var decisions = DecisionDesk(self)
    @ObservationIgnored var pendingTerminalStarts: [String: PhoneTerminalReview.Binding] = [:]
    @ObservationIgnored private lazy var liveTerminals = PhoneTerminalStore(app: self)
    var phoneTerminals: PhoneTerminalStore { isDemoMode ? .demo : liveTerminals }
    var supportsPhoneTerminals: Bool {
        isDemoMode || macFeatures?.contains("terminals.v1") == true
    }

    func signTerminal(_ review: PhoneTerminalReview) async throws -> WebAuthnAssertion {
        try await signTerminal(review.approval)
    }

    func signTerminal(_ approval: ApprovalChallengeResponse) async throws -> WebAuthnAssertion {
        guard !isDemoMode, isActive, !actionInFlight, !presentingSystemUI else { throw CancellationError() }
        actionInFlight = true
        defer { actionInFlight = false }
        return try await changeProof(approval, session: sessions.active, demo: false)
    }

    private(set) var macFeatures: [String]?
    private var pairingGate = CompanionPairingGate()
    var pairing: CompanionPairingPhase { pairingGate.phase }
    private(set) var pairedRecord: PairedWorkspaceRecord? { didSet { decisions.follow(chatScope) } }
    private(set) var workspaceLabel: String = "Your Mac"
    private(set) var lastUpdated: Date?
    private(set) var connectionGeneration: UInt64 = 0
    private(set) var refreshTick = 0
    private(set) var liveStreamUp = false
    private(set) var threadRefresh = 0
    private(set) var liveWorkTick = 0
    private(set) var liveThreadsTick = 0
    private(set) var pushesThreads = false

    private var liveFocusTask: String?
    var hasShelfHost: Bool {
        shelfHosts > 0 || liveFocusTask != nil || leadChat.tab == .lead || (leadChat.tab == .threads && !leadChat.threadPath.isEmpty)
    }
    @ObservationIgnored private var liveRuns: [Int] = []
    @ObservationIgnored private var liveFleetAgain: Set<Int> = []
    @ObservationIgnored private var liveEventsTask: Task<Void, Never>?
    var pairingError: String?
    private(set) var pairingErrorTitle = "Pairing didn't finish"
    private(set) var connectedPath: CompanionPath?
    private(set) var localNetworkDenied = false
    private var reconnecting = 0
    var isReconnecting: Bool { reconnecting > 0 }
    private(set) var pairedCount = 0
    var notice: String?
    var pairingFromPairedApp = false
    private(set) var consoleUrl: String?
    var deviceName: String {
        didSet { UserDefaults.standard.set(deviceName, forKey: Self.deviceNameKey) }
    }
    var presentingSystemUI: Bool {
        get { systemSheet.isUp }
        set { if newValue { systemSheet.present() } else { systemSheet.answer() } }
    }
    private var systemSheet = SystemSheet()

    func sceneChanged(inactive: Bool) { systemSheet.sceneChanged(inactive: inactive) }

    private(set) var passkeyStatus: PasskeyStatus? { didSet { decisions.followUnlock() } }
    private var writeGate = PhoneWriteGate()
    private(set) var actionInFlight: Bool {
        get { writeGate.busy }
        set { writeGate.busy = newValue }
    }
    @ObservationIgnored private var lockRevision = 0
    @ObservationIgnored private var lastTouch: ContinuousClock.Instant?
    var supportsPhoneActs: Bool { macFeatures?.contains("passkey.act.v1") == true }
    var supportsChangeSessions: Bool { macFeatures?.contains("passkey.session.v1") == true }
    var isLoginOnlyPasskeys: Bool { passkeyStatus?.loginOnly == true }

    func withExclusiveWrite<T>(_ operation: () async throws -> T) async rethrows -> T? {
        guard writeGate.begin() else { return nil }
        defer { actionInFlight = false }
        return try await operation()
    }

    func beginPhoneWrite() throws {
        guard writeGate.begin() else { throw ApprovalLocalRefusal("Finish the current change first.") }
    }

    func finishPhoneWrite(_ session: MacSession?, ticket: MacSessions.Ticket?, asked: Bool) {
        if writeGate.finish(asked: asked, alwaysAsk: alwaysAsk, cancelled: Task.isCancelled), let session {
            closeAskedWindow(session, ticket: ticket)
        }
    }

    #if DEBUG
    @ObservationIgnored private var demoIdle: TimeInterval?
    #endif

    func touched() {
        #if DEBUG
        if isDemoMode, let demoIdle {
            guard approvalsUnlockedUntil(now: Date()) != nil else { return }
            let until = Date().addingTimeInterval(demoIdle).ISO8601Format(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
            passkeyStatus = passkeyStatus?.with(freshUntil: until)
            return
        }
        #endif
        guard isActive, !isLoginOnlyPasskeys, supportsChangeSessions, !alwaysAsk, let session = sessions.active, !session.lockOwed,
              passkeyStatus?.freshUntil != nil, UIApplication.shared.applicationState == .active else { return }
        let now = ContinuousClock.now
        if let lastTouch, now - lastTouch < .seconds(60) { return }
        lastTouch = now
        Task { await activity("touch", session) }
    }

    private func activity(_ event: String, _ session: MacSession) async {
        let revision = lockRevision, life = lifecycle, generation = connectionGeneration
        guard session === sessions.active, isActive == (event != "background") else { return }
        if event == "foreground" {
            guard UIApplication.shared.isProtectedDataAvailable, await windowSafe(session),
                  session === sessions.active, isActive, revision == lockRevision, life == lifecycle,
                  generation == connectionGeneration, !isLoginOnlyPasskeys, supportsChangeSessions else { return }
        }
        guard !session.lockOwed else { return }
        do {
            let previous = passkeyStatus
            let status = try await session.source.activity(event)
            if session === sessions.active, revision == lockRevision, isActive, event != "background",
               life == lifecycle, generation == connectionGeneration, !session.lockOwed, passkeyStatus == previous {
                passkeyStatus = status
            }
        } catch {
            if event == "background", session === sessions.active {
                oweLock()
                await payOwedLock()
            }
        }
    }

    func phoneLocked() {
        oweLock()
        liveTerminals.clear()
        let task = UIApplication.shared.beginBackgroundTask(withName: "Lock phone session")
        Task {
            defer { if task != .invalid { UIApplication.shared.endBackgroundTask(task) } }
            await payOwedLock()
        }
    }
    private(set) var taskNotices: [String: TaskNotice] = [:]
    private(set) var releases = ReleaseCards()
    var releaseCards: [String: ReleaseCard] { releases.cards }
    var releaseCardFailures: [String: String] { releases.failures }
    var outcomeUnknownMessage: String?
    private var answersByPairing: [String: [AnswerDraftID: String]] = [:]

    func loadAnswers() {
        guard let scope = chatScope, answersByPairing[scope] == nil, !usesDemoData, let record = pairedRecord else { return }
        answersByPairing[scope] = try? DiffReviews.shared.writer.answers(machineId: record.machineId, deviceId: record.deviceId)
    }

    var answerDrafts: [AnswerDraftID: String] {
        guard let scope = chatScope else { return [:] }
        return answersByPairing[scope] ?? [:]
    }

    func messageDraft(_ task: String) -> TaskChatDraft {
        loadAnswers()
        return answerDrafts.first { $0.key.kind == .message && $0.key.task == task }.map { TaskChatDraft(text: $0.value, run: $0.key.run) } ?? TaskChatDraft()
    }

    func saveMessageDraft(_ draft: TaskChatDraft, was: TaskChatDraft, task: String, scope: String?) {
        if let run = was.run, run != draft.run { saveAnswer("", for: .init(task: task, run: run, kind: .message, id: 0), scope: scope, page: task) }
        if let run = draft.run { saveAnswer(draft.text, for: .init(task: task, run: run, kind: .message, id: 0), scope: scope, page: task) }
    }

    func saveAnswer(_ text: String, for id: AnswerDraftID, scope: String?, page: String) {
        guard let scope, scope == chatScope else { return }
        loadAnswers()
        var answers = answerDrafts
        answers[id] = text.isEmpty ? nil : text
        answersByPairing[scope] = answers
        guard !usesDemoData, let record = pairedRecord else { return }
        do {
            try DiffReviews.shared.writer.saveAnswer(text, for: id, machineId: record.machineId, deviceId: record.deviceId)
        }
        catch { setNotice(.init(kind: .failed, text: "Couldn’t save your answer on this phone. Copy it before closing the app."), for: page) }
    }
    var passkeyMessage: PasskeyMessage?
    private(set) var signingWording: String?
    private(set) var demoDoneTasks: Set<String> = []
    private(set) var approvalsSetup: ApprovalsSetupStep?
    private(set) var approvalsReadyCount = 0

    var alwaysAsk: Bool {
        didSet {
            UserDefaults.standard.set(alwaysAsk, forKey: Self.alwaysAskKey)
            if alwaysAsk {
                oweLock()
                Task {
                    await payOwedLock()
                    await reloadDecisions()
                }
            }
        }
    }
    var unlockOnOpen: Bool {
        didSet {
            UserDefaults.standard.set(unlockOnOpen, forKey: Self.unlockOnOpenKey)
            if !unlockOnOpen, lockState != .open { lockState = .open }
        }
    }
    var needsOrder: NeedsOrder {
        didSet {
            UserDefaults.standard.set(needsOrder.rawValue, forKey: Self.needsOrderKey)
            guard needsOrder != oldValue else { return }
            resetScrollHold()
            store.clearOrderedInboxes()
            Task { await loadInbox(.needsYou) }
        }
    }
    var workProject: WorkProject? {
        didSet {
            guard workProject != oldValue else { return }
            resetScrollHold()
            archiveVisibility.changeProject()
            archiveFailure = nil
            store.clearInboxesForScopeChange()
            clearDeck()
        }
    }
    private(set) var workProjectChoices: [WorkProject] = []

    var unlockMinutes: Int? {
        didSet { UserDefaults.standard.set(unlockMinutes ?? 0, forKey: Self.unlockMinutesKey) }
    }
    private(set) var lockState: LockState = .open
    private(set) var lockGeneration = 0
    private(set) var unlockProblem: String?
    private(set) var approvalsAccess: ApprovalsAccess?

    enum LockState: Equatable {
        case open
        case covered
        case unlocking
    }

    var suppressesPrivacyCover: Bool { presentingSystemUI || pairing != .idle }

    var canRunActions: Bool { !isOffline && (isDemoMode || connection == .connected) }

    private(set) var archiveVisibility = ArchiveVisibility() {
        didSet { if archiveVisibility.pending != oldValue.pending { decisions.recount() } }
    }
    @ObservationIgnored private var archiveWorkChanged = false
    var archiveFailure: ArchiveBatch?
    #if DEBUG
    private var failDemoArchive = ProcessInfo.processInfo.arguments.contains("--fail-one-archive")
    #endif
    @ObservationIgnored private let demoStore = CompanionObservedStore()
    @ObservationIgnored private let liveStore = CompanionObservedStore()
    @ObservationIgnored private var lastWrittenSnapshot: CompanionSnapshot?

    var directMove: DirectMove?
    private(set) var macs: [PairedMac] = []
    private(set) var activeMacID: String?
    private(set) var macReach: [String: CompanionMacSummary.Reach] = [:]
    private(set) var macSnapshots: [String: CompanionSnapshot] = [:]
    @ObservationIgnored private let pairings = CompanionPairingStore(settings: UserDefaults.standard, layout: CompanionLayoutFile.standard(), secrets: CompanionKeychainSecrets.shared)
    @ObservationIgnored private lazy var sessions = MacSessions(
        makeClient: { [discovery] pin in CompanionRelayClient.live(pinnedTo: pin, discover: discovery) },
        onCreate: { [weak self] session in self?.watchSessionEnds(session) }
    )
    @ObservationIgnored private let pairingClient: CompanionRelayClient
    @ObservationIgnored private let discovery: CompanionDirectDiscovery
    @ObservationIgnored private let demoSource = DemoCompanionSource()
    @ObservationIgnored private let passkeyManager = PasskeyManager()
    @ObservationIgnored private let demoApprovals = ApprovalKeyLedger()
    @ObservationIgnored private let demoWorkKeys = ActionKeyLedger<WorkAction>()
    @ObservationIgnored private var preparedFinishes: [MacAddressed<PreparedFinish>] = []
    @ObservationIgnored private var preparedCards: [MacAddressed<PreparedCardApproval>] = []
    @ObservationIgnored private var putAsideTasks: [String] = []
    @ObservationIgnored private var glanceReadAt: [String: Date] = [:]
    @ObservationIgnored private var noticeClear: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private let snapshots = CompanionSnapshotStore.standard()
    @ObservationIgnored private var storedChat: TaskConversation?
    @ObservationIgnored private let savedChatSweep = CompanionSavedChatSweep()
    var taskArrival: TaskArrival?
    enum LaunchRestore: Equatable { case loading, unreadable }
    private(set) var launchRestore: LaunchRestore?
    @ObservationIgnored private var launchRead: Task<Void, Never>?
    @ObservationIgnored private var restoringSnapshots: Task<Void, Never>?
    @ObservationIgnored private var snapshotTask: Task<Void, Never>?
    @ObservationIgnored private var snapshotWriteTask: Task<Void, Never>?
    @ObservationIgnored private var connectTask: Task<Bool, Never>?
    @ObservationIgnored private var epoch = 0 {
        didSet {
            taskMutations.removeAll()
            launchRead?.cancel()
            launchRead = nil
            launchRestore = nil
            updates.clearUpdateState()
            roadmap.resetSession()
            workflows.resetSession()
            decisions.takeBack()
            taskArrival = nil
            discardedOnBackground.removeAll()
            needsForegroundRefresh = false
            invalidateAppBadge()
            resetScrollHold()
            archiveVisibility = ArchiveVisibility()
            archiveFailure = nil
            lastPages = nil
            canvasDrafts = [:]
            liveFleetAgain = []
            shelfFeed.reset()
            leadSettings.clear()
            directReads.reset()
            shelfNeeds.reset()
            shelfTiles = []
            shelfTasks = []
            shelfAsks = []
            usageTiles = []
        }
    }
    @ObservationIgnored private var connectEpoch = 0
    @ObservationIgnored private var pairingTask: Task<Void, Never>?
    private(set) var isActive = true
    private(set) var protectedData = CompanionProtectedData(available: UIApplication.shared.isProtectedDataAvailable)
    @ObservationIgnored private var lifecycle = 0
    var currentLifecycle: Int { lifecycle }
    var appIsActive: Bool { isActive }
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    @ObservationIgnored private var retryAttempt = 0
    @ObservationIgnored private var pendingDisconnect: Task<Void, Never>?
    @ObservationIgnored private var disconnectBackgroundTask: UIBackgroundTaskIdentifier = .invalid
    @ObservationIgnored private let pathMonitor = NWPathMonitor()
    @ObservationIgnored private let localNetwork = LocalNetworkFlag()

    #if DEBUG
    @ObservationIgnored var debugScreen: String?
    @ObservationIgnored var debugBenchSource: DebugScrollBenchSource?
    private(set) var commandFixtureAnswer: ((Result<Void, Error>) -> Void)?
    @ObservationIgnored private var debugFrozen = false
    @ObservationIgnored private var debugPatches: [String: [String: Any]] = [:]
    @ObservationIgnored private var debugFailedChecks: Set<String> = []
    @ObservationIgnored private var slowPictures = false
    @ObservationIgnored private var failSampleLeadOnce = ProcessInfo.processInfo.arguments.contains("--demo-lead-save-failure")
    @ObservationIgnored private var debugFailedPictures: Set<Int> = ProcessInfo.processInfo.arguments.contains("--demo-picture-failure")
        ? [CompanionDemoResult.beforeArtifact, CompanionDemoResult.afterArtifact] : []
    #endif

    private var isDebugFrozen: Bool {
        #if DEBUG
        return debugFrozen
        #else
        return false
        #endif
    }

    private static let deviceNameKey = "device.name.v1"
    private static let alwaysAskKey = "approvals.alwaysAsk.v1"
    private static let unlockOnOpenKey = "approvals.unlockOnOpen.v1"
    private static let unlockMinutesKey = "approvals.unlockMinutes.v1"
    private static let needsOrderKey = "work.needsOrder.v1"

    init() {
        let flag = localNetwork
        let discover: CompanionDirectDiscovery = { machineId in
            guard flag.isLocal else { return [] }
            return await CompanionBonjour.discover(machineId: machineId)
        }
        discovery = discover
        pairingClient = CompanionRelayClient.live(discover: discover)
        deviceName = UserDefaults.standard.string(forKey: Self.deviceNameKey)
            ?? CompanionDeviceName.defaultName(identifier: CompanionDeviceName.currentIdentifier(), fallback: UIDevice.current.model)
        alwaysAsk = UserDefaults.standard.bool(forKey: Self.alwaysAskKey)
        unlockOnOpen = UserDefaults.standard.object(forKey: Self.unlockOnOpenKey) as? Bool ?? false
        let minutes = UserDefaults.standard.integer(forKey: Self.unlockMinutesKey)
        unlockMinutes = minutes > 0 ? minutes : nil
        needsOrder = UserDefaults.standard.string(forKey: Self.needsOrderKey).flatMap(NeedsOrder.init(rawValue:)) ?? .newest
        if !CommandLine.arguments.contains("--demo") || demoKeepsShelf { shelfSelection.expanded = ShelfMemory().open }
        let args = ProcessInfo.processInfo.arguments
        #if DEBUG
        if let i = args.firstIndex(of: "--screen"), i + 1 < args.count {
            debugScreen = args[i + 1]
        }
        if DebugScrollBench.isEnabled {
            startScrollBench()
        } else if args.contains("--demo") || HomeSample.current != nil {
            enterDemoMode()
        } else if protectedData.available {
            restoreSavedWorkspace()
        }
        #else
        if args.contains("--demo") {
            enterDemoMode()
        } else if protectedData.available {
            restoreSavedWorkspace()
        }
        #endif
        #if DEBUG
        if let i = args.firstIndex(of: "--pair-payload"), i + 1 < args.count,
           let data = CompanionRelayAuth.base64UrlDecode(args[i + 1]), let text = String(data: data, encoding: .utf8) {
            let payload = text
            Task { @MainActor [weak self] in self?.startPairing(payload: payload) }
        }
        if isDemoMode, let screen = debugScreen, screen.split(separator: ":").first == "unlocked" {
            debugScreen = nil
            applyOneDebugState(screen)
        }
        if let i = args.firstIndex(of: "--debug-state"), i + 1 < args.count {
            applyDebugState(args[i + 1])
            if isDemoMode, CompanionDemoFlow.read.card.progress != nil { flowDecision = CompanionDemoFlow.read }
        }
        #endif
        let owner = WeakOwner(self)
        pathMonitor.pathUpdateHandler = { path in
            let satisfied = path.status == .satisfied
            let local = path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet)
            flag.set(local)
            Task { @MainActor in owner.value?.networkChanged(satisfied: satisfied) }
        }
        pathMonitor.start(queue: DispatchQueue(label: "dev.toolroll.companion.network-path"))
        let coalescer = LiveRefreshCoalescer<LiveBurstTarget>(window: .milliseconds(220)) { [weak self] targets in
            await self?.flushLiveBurst(targets)
        }
        liveCoalescer = coalescer
        scrollGate.reset(scope: currentScrollScope, clearSurfaces: true)
        if isDebugFrozen { launchRead?.cancel(); launchRestore = nil }
        leadChat.attach(self)
        CompanionPushCoordinator.shared.attach(self)
        if !isDemoMode, !isDebugFrozen, connection == .connecting, lockState == .open {
            startBackgroundReconnect()
        }
    }

    var isDemoMode: Bool { connection == .demo }
    var usesDemoData: Bool { isDemoMode || isDebugFrozen }
    var canvasSession: String { "\(epoch)|\(activeMacID ?? "-")|\(pairedRecord?.deviceId ?? "-")|\(isTerminal)|\(connection == .unpaired)|\(usesDemoData)" }
    var canvasDrafts: [String: [(pin: CanvasPin, receipt: String)]] = [:]
    @ObservationIgnored var lastPages: (session: String, list: RecentPages)?
    var isPaired: Bool { pairedRecord != nil }

    var isOffline: Bool {
        switch connection {
        case .unreachable: return true
        default: return false
        }
    }

    var supportsModels: Bool {
        !isDemoMode && !isDebugFrozen && macFeatures?.contains("models.v1") == true
    }

    func appearance(_ value: AppearancePreference?, migrate: Bool, pairing: String) async throws -> AppearancePreference {
        guard canvasSession == pairing, !usesDemoData else { throw CompanionMacRoutingError.notActive }
        return try await fetch { try await $0.appearance(value, migrate: migrate) }
    }

    private(set) var leadSettingsRevision = 0
    let leadSettings = LeadSettingsCache<AgentSettings>()

    func leadScope(_ project: String) -> String { (chatScope ?? "") + "\u{0}" + project }

    func saveSampleLead(_ change: ModelChange) async throws -> AgentSettings {
        guard isDemoMode, change.role == "lead" else { throw OfflineError() }
        #if DEBUG
        if failSampleLeadOnce {
            failSampleLeadOnce = false
            throw ApprovalLocalRefusal("Couldn’t save the model. Try again.")
        }
        #endif
        let saved = try await demoSource.saveSampleLead(change)
        leadSettings.clear()
        leadSettings.remember(saved, scope: leadScope(saved.project))
        leadSettingsRevision += 1
        return saved
    }

    func agentSettings(project: String, check: Bool) async throws -> AgentSettings {
        try await fetch { try await $0.agentSettings(project: project, check: check) }
    }

    func prepareModel(_ change: ModelChange, pairing: String?) async throws -> (ModelChange, ApprovalChallengeResponse) {
        guard !actionInFlight, supportsModels, canRunActions, pairing != nil, pairing == chatScope,
              let ticket = sessions.ticket(), let session = sessions.current(ticket) else { throw OfflineError() }
        actionInFlight = true
        defer { actionInFlight = false }
        let challenge = try await session.source.modelChallenge(change)
        guard isCurrent(ticket, session), pairing == chatScope, let reviewed = change.reviewing(challenge) else {
            throw ApprovalLocalRefusal("Reload the settings and choose again. Update Toolroll on your Mac if this continues.")
        }
        return (reviewed, challenge)
    }

    func setModel(_ change: ModelChange, challenge: ApprovalChallengeResponse, pairing: String?) async throws -> AgentSettings {
        guard !actionInFlight, supportsModels, canRunActions, pairing != nil, pairing == chatScope,
              change.matches(challenge), let ticket = sessions.ticket(), let session = sessions.current(ticket) else { throw OfflineError() }
        actionInFlight = true
        defer { actionInFlight = false }
        let result = try await PhoneWriteGate.submit(challenge, confirm: {
            try await self.changeProof($0, session: session, demo: false)
        }) { assertion in
            guard self.isCurrent(ticket, session), pairing == self.chatScope else { throw CompanionMacRoutingError.notActive }
            guard self.isActive, !Task.isCancelled else { throw CancellationError() }
            return try await session.source.setModel(change, challenge: challenge.challenge, assertion: assertion)
        }
        guard isCurrent(ticket, session), pairing == chatScope else { throw CompanionMacRoutingError.notActive }
        leadSettings.clear()
        leadSettings.remember(result, scope: leadScope(result.project))
        if change.role == "lead" { leadSettingsRevision += 1; leadChat.leadSettingChanged() }
        return result
    }

    func agentSignIn(_ provider: String) async throws -> AgentSignIn {
        try await fetch { try await $0.agentSignIn(provider) }
    }

    func cancelAgentSignIn(_ provider: String, id: String, pairing: String?) async throws -> AgentSignIn {
        guard pairing == chatScope else { throw CompanionMacRoutingError.notActive }
        return try await fetch { try await $0.cancelAgentSignIn(provider, id: id) }
    }

    func sendAgentSignInCode(_ provider: String, id: String, code: String, pairing: String?) async throws -> AgentSignIn {
        guard pairing == chatScope else { throw CompanionMacRoutingError.notActive }
        return try await fetch { try await $0.sendAgentSignInCode(provider, id: id, code: code) }
    }

    func startAgentSignIn(_ provider: String, pairing opened: String?) async throws -> AgentSignIn {
        guard opened == chatScope else { throw CompanionMacRoutingError.notActive }
        if isDemoMode { return await demoSource.startSampleSignIn(provider) }
        guard !actionInFlight, supportsModels, canRunActions, let pairing = chatScope,
              let ticket = sessions.ticket(), let session = sessions.current(ticket) else { throw OfflineError() }
        actionInFlight = true
        defer { actionInFlight = false }
        let challenge = try await session.source.agentSignInChallenge(provider)
        guard isCurrent(ticket, session), pairing == chatScope, AgentSignIn.matches(challenge, provider: provider) else {
            throw ApprovalLocalRefusal("Update Toolroll in Settings to sign in from here.")
        }
        try Task.checkCancellation()
        let assertion = isLoginOnlyPasskeys ? WebAuthnAssertion.session : try await confirmWithPasskey(challenge, demo: false)
        try Task.checkCancellation()
        guard isCurrent(ticket, session), pairing == chatScope else { throw CompanionMacRoutingError.notActive }
        return try await Task { try await session.source.startAgentSignIn(provider, challenge: challenge.challenge, assertion: assertion) }.value
    }

    var whatsNewAvailability: WhatsNewAvailability {
        usesDemoData || !isPaired || isTerminal ? .unsupported : WhatsNewAvailability(features: macFeatures)
    }

    func whatsNew(before: String?) async throws -> WhatsNew? {
        switch whatsNewAvailability {
        case .connecting: throw OfflineError()
        case .unsupported: return nil
        case .available: break
        }
        do {
            return try await fetch { try await $0.whatsNew(before: before) }
        } catch let error as CompanionRPCError where error.code == CompanionRPCError.routeNotAllowed || error.code == CompanionRPCError.unsupported {
            return nil
        }
    }

    var supportsUpdates: Bool {
        !isDemoMode && !isDebugFrozen && macFeatures?.contains(UpdateFeature.flag) == true
    }

    var isTerminal: Bool {
        switch connection {
        case .refused, .damaged: return true
        default: return false
        }
    }

    var pairingFailure: (title: String, body: String) {
        if case .refused(let reason) = connection { return CompanionConnectionPolicy.refusedMessage(reason: reason) }
        return CompanionConnectionPolicy.damagedMessage
    }

    private var store: CompanionObservedStore { isDemoMode ? demoStore : liveStore }

    var roadmapBoardBox: LoadableBox<RoadmapBoardResponse> { store.roadmapBoard }
    func roadmapItemBox(_ id: String) -> LoadableBox<RoadmapItemDetailResponse> { store.roadmapItemBox(id) }
    func saveNextUp(_ next: CompanionSnapshot.RoadmapNextUpSnapshot) { store.roadmapNextUp = next }

    func inboxBox(_ view: WorkView) -> InboxBox { store.inboxBox(view) }
    func taskBox(_ task: String) -> TaskItemBox { store.taskBox(task) }
    func runBox(_ runId: Int) -> LiveRunBox { store.runBox(runId) }
    var hasActiveLocalRun: Bool { store.counts.hasActiveLocalRun }
    var liveFleetBucketOverrides: [String: ThreadBucket] { store.fleet.taskBucketOverrides }

    func listState(for key: String) -> ListState {
        if key.hasPrefix("task:") {
            return store.taskBox(String(key.dropFirst("task:".count))).listState
        }
        return store.lists.preferences[key]
    }

    func inbox(_ view: WorkView) -> Loadable<InboxPage> { store.inboxBox(view).loadable }
    func latestInbox(_ view: WorkView) -> Loadable<InboxPage> { store.inboxBox(view).latestLoadable }
    func inboxUpdatedAt(_ view: WorkView) -> Date? { store.inboxBox(view).updatedAt }
    var unreadNeedsCount: Int { store.counts.visibleUnread }

    func openedThread(_ opening: String) async throws {
        guard isActive, lockState == .open, isConnectedState, !isOffline, !isTerminal, !usesDemoData, !Task.isCancelled,
              let ticket = sessions.ticket(), let session = sessions.current(ticket) else { throw CancellationError() }
        try await liveInboxReads.openedThread {
            try await session.source.openedThread(opening)
            guard isCurrent(ticket, session) else { throw CancellationError() }
        }
    }

    var needsCount: Int? { store.counts.visibleNeeds }

    func row(_ task: String) -> WorkRow? { store.taskBox(task).row }
    func steps(_ task: String) -> Loadable<StepCards> { store.taskBox(task).steps }
    func diff(_ task: String) -> Loadable<ResultDiff> { store.taskBox(task).diff }
    func result(_ task: String) -> Loadable<PhoneTaskResult> { store.taskBox(task).result }
    var threadFamilies: [LiveFleetBox.Family] { store.fleet.families }
    var liveFleetTiles: [LiveFleetTile] { store.fleet.tiles }
    func liveTile(for task: String) -> LiveFleetTile? { store.taskBox(task).liveTile }
    func threadTile(run: Int) -> LiveFleetTile? { store.runBox(run).tile }
    func liveRunDiff(_ runId: Int) -> Loadable<LiveRunDiff> { store.runBox(runId).diff }

    func handoffURL(task: String) -> URL? {
        guard !isDemoMode else { return nil }
        return CompanionHandoff.taskURL(consoleUrl: consoleUrl, taskId: task)
    }

    #if DEBUG
    private func startScrollBench() {
        let source = DebugScrollBenchSource()
        debugBenchSource = source
        workspaceLabel = "Bench Mac"
        macFeatures = [
            LiveEventsFeature.flag,
            LiveEventsFeature.watchesFlag,
            DirectChat.feature,
            DirectChat.liveFeature,
            "lists.v1",
            WorkFeature.flag,
            WorkFeature.v2Flag,
            ResultEvidenceFeature.flag,
            ChatLimits.cardsFeature,
        ]
        passkeyStatus = DemoCompanionSource.demoPasskeyStatus
        lockState = .open
        connection = .connected
        liveRuns = [DebugScrollBenchFixtures.runningRunId]
        restartLiveEvents()
    }
    #endif

    func enterDemoMode() {
        SystemRouter.shared.cancelAlert()
        flushBeforeLeavingMac()
        DiffReviews.shared.clear()
        cancelPairing()
        cancelRetry()
        epoch += 1
        connectionGeneration &+= 1
        disconnectAll()
        pairingError = nil
        notice = nil
        clearApprovalState()
        passkeyStatus = DemoCompanionSource.demoPasskeyStatus
        lockState = .open
        demoStore.reset()
        stopLiveEvents()
        macFeatures = nil
        consoleUrl = nil
        connection = .demo
        resetScrollHold()
        leadChat.macChanged()
    }

    func exitDemoMode() {
        SystemRouter.shared.cancelAlert()
        DiffReviews.shared.clear()
        epoch += 1
        connectionGeneration &+= 1
        demoStore.reset()
        liveStore.reset()
        lastWrittenSnapshot = nil
        clearApprovalState()
        passkeyStatus = nil
        macFeatures = nil
        connection = pairedRecord == nil ? .unpaired : .connecting
        resetScrollHold()
        leadChat.macChanged()
        if let record = pairedRecord {
            restoreSnapshot(for: record)
            startBackgroundReconnect()
        }
        publishSurfaces()
    }

    func protectedDataChanged(_ available: Bool) {
        guard protectedData.changed(to: available, live: !usesDemoData && pairing == .idle) else { return }
        if connection == .unpaired { restoreSavedWorkspace() }
        else if launchRestore != nil { restoreLaunchData() }
        if available { savedChatSweep.unlocked() }
        if lockState == .open && (connection == .connecting || isOffline) { startBackgroundReconnect() }
    }

    private func restoreSavedWorkspace() {
        Task.detached(priority: .utility) { ChatDrops.sweepLegacyCopies() }
        if pairings.migrateIfNeeded() == .unreadableLayout {
            connection = .unpaired
            notice = Self.unreadablePairingsMessage
            return
        }
        syncMacs()
        guard let mac = pairings.active ?? macs.max(by: { $0.lastUsedAt < $1.lastUsedAt }) else {
            connection = .unpaired
            return
        }
        activate(mac, launching: true)
        cover()
        restoreLaunchData()
        let others = macs.filter { $0.id != mac.id }
        let store = snapshots
        restoringSnapshots = Task { [weak self] in
            for other in others {
                let record = other.record
                let loaded = await Task.detached(priority: .utility) {
                    store.load(machineId: record.machineId, deviceId: record.deviceId)
                }.value
                guard let self, !self.isDebugFrozen else { return }
                guard let loaded, self.activeMacID != other.id,
                      self.macSnapshots[other.id] == nil, self.macReach[other.id] != .refused,
                      self.pairings.mac(other.id)?.scope == other.scope,
                      !store.tombstones.isBuried(other.scope) else { continue }
                self.macSnapshots[other.id] = loaded
            }
            self?.restoringSnapshots = nil
            self?.publishSurfaces()
        }
    }

    func restoreLaunchData() {
        guard let record = pairedRecord, let id = activeMacID, !isTerminal, !usesDemoData else { return }
        let started = epoch
        launchRead?.cancel()
        launchRestore = .loading
        launchRead = Task { [weak self] in
            let loaded = await CompanionLaunchSnapshot.load(machineId: record.machineId, deviceId: record.deviceId)
            guard !Task.isCancelled, let self, self.epoch == started, self.activeMacID == id,
                  self.pairedRecord == record, self.pairings.mac(id)?.record == record,
                  !self.isTerminal, !self.usesDemoData else { return }
            self.launchRead = nil
            guard self.protectedData.available, UIApplication.shared.isProtectedDataAvailable, let loaded else {
                self.launchRestore = .unreadable
                return
            }
            self.launchRestore = nil
            if let snapshot = loaded.workspace, self.lastUpdated == nil, self.lastWrittenSnapshot == nil {
                self.macSnapshots[id] = snapshot
                self.applySnapshot(snapshot)
            }
            self.leadChat.attach(self, restored: loaded)
            self.publishSurfaces()
            if self.lockState == .open { self.startBackgroundReconnect() }
        }
    }

    private func restoreSnapshot(for record: PairedWorkspaceRecord) {
        guard !isTerminal else { return }
        let cached = activeMacID.flatMap { macSnapshots[$0] }
        let snapshot: CompanionSnapshot?
        if let cached, cached.machineId == record.machineId, cached.deviceId == record.deviceId {
            snapshot = cached
        } else {
            snapshot = snapshots.load(machineId: record.machineId, deviceId: record.deviceId)
            if let id = activeMacID { macSnapshots[id] = snapshot }
        }
        if let snapshot { applySnapshot(snapshot) }
    }

    private func applySnapshot(_ snapshot: CompanionSnapshot) {
        liveStore.restore(from: snapshot, demo: false)
        lastWrittenSnapshot = snapshot
        lastUpdated = snapshot.savedAt
        consoleUrl = snapshot.consoleUrl
        if let id = activeMacID, pairings.mac(id)?.label == nil { workspaceLabel = snapshot.workspaceLabel }
        updates.restore(snapshot.update, seenAt: snapshot.updateSeenAt)
    }

    func scheduleSnapshot() {
        guard !isDemoMode, !isDebugFrozen, let record = pairedRecord else { return }
        snapshotTask?.cancel()
        let started = epoch
        snapshotTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled, let self, self.epoch == started, self.pairedRecord == record, !self.isDemoMode,
                  !self.isTerminal
            else { return }
            self.snapshotTask = nil
            self.writeSnapshot(record: record)
        }
    }

    private func writeSnapshot(record: PairedWorkspaceRecord, synchronous: Bool = false) {
        guard launchRestore == nil else { return }
        if synchronous {
            snapshotTask?.cancel()
            snapshotTask = nil
        }
        let now = lastUpdated ?? Date()
        let snapshot = liveStore.exportSnapshot(
            machineId: record.machineId,
            deviceId: record.deviceId,
            savedAt: now,
            workspaceLabel: workspaceLabel,
            consoleUrl: consoleUrl,
            update: lastUpdateStatus,
            updateSeenAt: updates.lastUpdateSeenAt
        )
        if let previous = lastWrittenSnapshot, Self.sameSnapshotContent(previous, snapshot) {
            guard synchronous, snapshotWriteTask != nil else { return }
        } else {
            lastWrittenSnapshot = snapshot
            if let id = activeMacID { macSnapshots[id] = snapshot }
            publishSurfaces()
        }
        let store = snapshots
        let rev = store.nextRevision(machineId: record.machineId, deviceId: record.deviceId)
        if synchronous {
            snapshotWriteTask?.cancel()
            snapshotWriteTask = nil
            if (try? store.save(snapshot, revision: rev)) != true { lastWrittenSnapshot = nil }
        } else {
            snapshotWriteTask?.cancel()
            let started = epoch
            snapshotWriteTask = Task { [weak self] in
                guard !Task.isCancelled else { return }
                let saved = await Task.detached(priority: .utility) {
                    (try? store.save(snapshot, revision: rev)) == true
                }.value
                guard !Task.isCancelled, let self, self.epoch == started else { return }
                self.snapshotWriteTask = nil
                if !saved { self.lastWrittenSnapshot = nil }
            }
        }
    }

    private static func sameSnapshotContent(_ lhs: CompanionSnapshot, _ rhs: CompanionSnapshot) -> Bool {
        var normalized = lhs
        normalized.savedAt = rhs.savedAt
        normalized.inboxSavedAt = rhs.inboxSavedAt
        return normalized == rhs
    }

    private func publishSurfaces() {
        guard launchRestore == nil, !isDebugFrozen, !isDemoMode else { return }
        let ordered = macs.sorted { ($0.id == activeMacID ? 0 : 1, $1.lastUsedAt) < ($1.id == activeMacID ? 0 : 1, $0.lastUsedAt) }
        let sources = ordered.compactMap { mac -> (mac: String, snapshot: CompanionSnapshot)? in
            guard macReach[mac.id] != .refused, let snapshot = macSnapshots[mac.id],
                  snapshot.machineId == mac.record.machineId, snapshot.deviceId == mac.record.deviceId else { return nil }
            return (mac.id, snapshot)
        }
        SystemSurfaces.shared.publish(sources: sources)
    }

    private func dropData(for mac: PairedMac) {
        guard !isDebugFrozen else { return }
        if mac.id == activeMacID {
            snapshotTask?.cancel()
            snapshotTask = nil
            snapshotWriteTask?.cancel()
            snapshotWriteTask = nil
        }
        leadChat.retire(scope: mac.scope)
        CompanionPushCoordinator.shared.forgetActivities(scope: mac.scope)
        snapshots.delete(machineId: mac.record.machineId, deviceId: mac.record.deviceId)
        CompanionThreadSnapshotStore.standard().delete(machineId: mac.record.machineId, deviceId: mac.record.deviceId)
        CompanionChatBookStore.standard().delete(machineId: mac.record.machineId, deviceId: mac.record.deviceId)
        savedChats.delete(.init(machineId: mac.record.machineId, deviceId: mac.record.deviceId))
        savedChatSweep.forget(mac.scope)
        storedChat = nil
        DiffReviews.shared.discard(machineId: mac.record.machineId, deviceId: mac.record.deviceId)
        answersByPairing[mac.scope] = nil
        DecisionDesk.forget(mac.scope)
        CanvasImageCache.standard().delete(scope: mac.scope)
        macSnapshots[mac.id] = nil
        publishSurfaces()
    }

    func startPairing(payload: String) {
        pairingError = nil
        notice = nil
        pairingFromPairedApp = isPaired && !isDemoMode
        let qr: PairingQRPayload
        do {
            qr = try PairingQRPayload.parse(payload)
        } catch {
            pairingErrorTitle = "That code didn't work"
            pairingError = (error as? PairingPayloadError ?? .invalid("")).userMessage
            return
        }
        guard !pairings.unreadable else {
            pairingErrorTitle = "Pairing didn't finish"
            pairingError = Self.unreadablePairingsMessage
            return
        }
        guard pairings.canAdd(sameMacAs: nil) || macs.contains(where: { $0.record.workspaceId == qr.workspaceId && $0.record.machineId == qr.machineId }) else {
            pairingErrorTitle = "Too many Macs"
            pairingError = "This \(CompanionDeviceName.current) can keep \(CompanionPairingStore.maxMacs) Macs. Remove one in Settings, then pair again."
            return
        }
        pairingTask?.cancel()
        let attempt = pairingGate.begin()
        let name = CompanionDeviceName.sanitized(deviceName) ?? CompanionDeviceName.current
        pairingTask = Task { await runPairing(qr: qr, deviceName: name, attempt: attempt) }
    }

    private func runPairing(qr: PairingQRPayload, deviceName: String, attempt: UInt64) async {
        let owner = WeakOwner(self)
        do {
            let completion = try await pairingClient.pair(
                qr: qr,
                deviceName: deviceName,
                onCodeReady: { code in
                    await MainActor.run { _ = owner.value?.pairingGate.codeReady(code, attempt: attempt) }
                },
                persist: { keys in
                    guard let state = owner.value else { throw CancellationError() }
                    try await state.storePairing(keys, attempt: attempt)
                }
            )
            guard pairingGate.mayComplete(attempt) else { return }
            pairingTask = nil
            let ok = await reconnect(quiet: false)
            if completion == .activated || ok { pairedCount += 1 }
            if ok { refreshTick += 1 }
            if ok, pairingGate.owns(attempt) {
                await refreshPasskeyStatus()
                if pairingGate.owns(attempt), passkeyStatus?.enrollmentOpen == true, passkeyStatus?.registered == false {
                    approvalsSetup = .offer
                }
            }
            pairingGate.end(attempt)
        } catch {
            guard pairingGate.end(attempt) else { return }
            pairingTask = nil
            await showPairingFailure(error, paths: qr.paths)
        }
    }

    private func storePairing(_ keys: CompanionPairingKeys, attempt: UInt64) throws {
        guard pairingGate.mayComplete(attempt) else { throw CancellationError() }
        flushBeforeLeavingMac()
        let (mac, replaced) = try pairings.add(keys)
        SystemRouter.shared.cancelAlert()
        pairingGate.finishing(attempt: attempt)
        if isDemoMode {
            demoStore.reset()
            clearApprovalState()
            passkeyStatus = nil
        }
        if let current = activeMacID, !replaced.contains(where: { $0.id == current }) { leaveActiveMac() }
        for old in replaced { retire(old) }
        syncMacs()
        activate(mac)
        lastUpdated = nil
    }

    private func showPairingFailure(_ error: Error, paths: [CompanionPath]) async {
        switch error {
        case let pairing as CompanionPairingError:
            pairingErrorTitle = pairing.title
            pairingError = pairing.userMessage
        case CompanionConnectionError.unreachable(let hint):
            pairingErrorTitle = "Couldn't reach your Mac"
            if await Self.localNetworkBlocked(paths) {
                localNetworkDenied = true
                pairingError = Self.localNetworkMessage
            } else if hint == .generic {
                pairingError = "Can't reach your Mac or the relay. Check this \(CompanionDeviceName.current)'s connection, then scan again."
            } else {
                pairingError = CompanionConnectionPolicy.hintMessage(hint)
            }
        case is CompanionNoiseError, is PairingPayloadError:
            pairingErrorTitle = "That code didn't work"
            pairingError = PairingPayloadError.invalid("").userMessage
        default:
            pairingErrorTitle = "Pairing didn't finish"
            pairingError = "This \(CompanionDeviceName.current) couldn't save the pairing keys. Start again on your Mac."
        }
    }

    static let unreadablePairingsMessage =
        "This \(CompanionDeviceName.current)'s saved pairings couldn't be read. Update Toolroll from the App Store or Xcode; pairing again would replace them."

    static let localNetworkMessage =
        "Allow Local Network for Toolroll so this \(CompanionDeviceName.current) can reach your Mac on your Wi-Fi: Settings → Toolroll → Local Network."

    private static func localNetworkBlocked(_ paths: [CompanionPath]) async -> Bool {
        let targets: [(String, UInt16)] = paths.compactMap { path in
            guard path.kind == .direct, let url = URL(string: path.url), let host = url.host, let port = url.port,
                  LocalNetworkAccess.isLocal(host) else { return nil }
            return (host, UInt16(clamping: port))
        }
        guard !targets.isEmpty else { return false }
        return await withTaskGroup(of: Bool.self) { group in
            for (host, port) in targets {
                group.addTask { await LocalNetworkAccess.isDenied(host: host, port: port) }
            }
            for await denied in group where denied {
                group.cancelAll()
                return true
            }
            return false
        }
    }

    func cancelPairing() {
        guard pairing != .idle || pairingTask != nil else { return }
        pairingGate.cancel()
        pairingTask = nil
        let client = pairingClient
        Task { await client.cancelPairing() }
    }

    @discardableResult
    func reconnect(quiet: Bool) async -> Bool {
        guard launchRestore == nil else { return false }
        #if DEBUG
        if debugBenchSource != nil {
            return finishAlreadyConnected(promoteIfNeeded: { false })
        }
        #endif
        if isDebugFrozen { return connection == .connected }
        guard !isDemoMode, !isTerminal, let ticket = sessions.ticket(), let session = sessions.current(ticket) else { return false }
        if let running = connectTask { return await running.value && isCurrent(ticket, session) }
        if let glance = session.glance { await glance.value }
        guard isCurrent(ticket, session) else { return false }
        if let running = connectTask { return await running.value && isCurrent(ticket, session) }
        if await session.client.isConnected {
            let live = await session.client.liveSession
            guard isCurrent(ticket, session), !isDemoMode, !isTerminal,
                  let record = pairedRecord, pairings.mac(session.id)?.record == record else { return false }
            return finishAlreadyConnected {
                guard let live, CompanionMacPin(record: live.record) == session.pin else { return false }
                adopt(live, session: session, record: record)
                return true
            }
        }
        guard isCurrent(ticket, session), !isDemoMode, !isTerminal else { return false }
        if let running = connectTask { return await running.value && isCurrent(ticket, session) }
        let task = Task { await performConnect(quiet: quiet, ticket: ticket, session: session) }
        connectTask = task
        let ok = await task.value
        if connectTask == task { connectTask = nil }
        return ok && isCurrent(ticket, session)
    }

    private func finishAlreadyConnected(promoteIfNeeded: () -> Bool) -> Bool {
        connection == .connected || promoteIfNeeded()
    }

    func startBackgroundReconnect() {
        guard launchRestore == nil, !isDebugFrozen, !isDemoMode, !isTerminal, isActive, pairing == .idle,
              connectTask == nil,
              let ticket = sessions.ticket(), let session = sessions.current(ticket),
              let record = pairedRecord, let mac = pairings.mac(session.id), mac.record == record
        else { return }
        let started = epoch, startedConnect = connectEpoch
        guard UIApplication.shared.isProtectedDataAvailable else {
            connection = .unreachable(hint: .keychainUnavailable)
            scheduleRetry()
            return
        }
        let task = Task<Bool, Never> { [weak self] in
            guard let self else { return false }
            if let glance = session.glance { await glance.value }
            guard self.isCurrent(ticket, session), started == self.epoch, startedConnect == self.connectEpoch,
                  !self.isDemoMode, !self.isTerminal, self.isActive, self.pairing == .idle else { return false }
            let outcome = await self.pairings.loadKeys(for: session.id)
            guard !Task.isCancelled, self.isCurrent(ticket, session), started == self.epoch, startedConnect == self.connectEpoch,
                  !self.isDemoMode, !self.isTerminal, self.isActive, self.pairing == .idle,
                  self.pairedRecord == record, self.pairings.mac(session.id)?.record == record,
                  let keys = self.connectionKeys(outcome, for: session) else { return false }
            if await session.client.isConnected {
                let live = await session.client.liveSession
                guard let live,
                      !self.isDemoMode, !self.isTerminal, self.isActive, self.pairing == .idle,
                      self.sessions.canPromote(
                          ticket: ticket,
                          session: session,
                          live: live,
                          expectedRecord: record,
                          currentRecord: self.pairedRecord,
                          storedRecord: self.pairings.mac(session.id)?.record,
                          startedEpoch: started,
                          currentEpoch: self.epoch,
                          startedConnectEpoch: startedConnect,
                          currentConnectEpoch: self.connectEpoch
                      )
                else { return false }
                if self.connection != .connected {
                    self.adopt(live, session: session, record: record)
                    self.refreshTick += 1
                }
                return true
            }
            guard !Task.isCancelled, self.isCurrent(ticket, session), started == self.epoch, startedConnect == self.connectEpoch,
                  !self.isDemoMode, !self.isTerminal, self.isActive, self.pairing == .idle,
                  self.pairedRecord == record, self.pairings.mac(session.id)?.record == record
            else { return false }
            if self.connection == .connected {
                self.connectedPath = nil
                self.connection = .connecting
            }
            self.connectionGeneration &+= 1
            return await withCheckedContinuation { continuation in
                Task {
                    await self.installConfirmation(session)
                    guard self.isCurrent(ticket, session), started == self.epoch, startedConnect == self.connectEpoch,
                          self.isActive, !self.isDemoMode, !self.isTerminal, self.pairing == .idle,
                          UIApplication.shared.isProtectedDataAvailable, self.pairedRecord == record,
                          self.pairings.mac(session.id)?.record == record else {
                        continuation.resume(returning: false)
                        return
                    }
                    await session.client.connectInBackground(
                        record: record,
                        devicePsk: keys[0],
                        phoneNoisePriv: keys[1],
                        deviceRelayPriv: keys[2]
                    ) { [weak self] result in
                        let adopted = await self?.finishBackgroundConnect(
                            result,
                            started: started,
                            startedConnect: startedConnect,
                            ticket: ticket,
                            session: session,
                            record: record
                        ) ?? false
                        continuation.resume(returning: adopted)
                    }
                }
            }
        }
        connectTask = task
        Task { [weak self] in
            _ = await task.value
            if self?.connectTask == task { self?.connectTask = nil }
        }
    }

    private func finishBackgroundConnect(
        _ outcome: Result<CompanionConnectResult, Error>,
        started: Int,
        startedConnect: Int,
        ticket: MacSessions.Ticket,
        session: MacSession,
        record: PairedWorkspaceRecord
    ) async -> Bool {
        switch outcome {
        case .success(let result):
            guard started == epoch, startedConnect == connectEpoch, !isDemoMode, !isTerminal,
                  pairedRecord == record, pairings.mac(session.id)?.record == record,
                  CompanionMacPin(record: result.record) == session.pin,
                  isCurrent(ticket, session) else {
                if sessions.active !== session { await session.client.disconnect() }
                return false
            }
            adopt(result, session: session, record: record)
            refreshTick += 1
            return true
        case .failure(let error):
            guard started == epoch, startedConnect == connectEpoch, !isDemoMode, pairedRecord == record, isCurrent(ticket, session) else { return false }
            connectedPath = nil
            switch CompanionConnectionPolicy.verdict(for: error) {
            case .superseded:
                return false
            case .refused(let reason):
                becomeTerminal(.refused(reason: reason))
            case .damaged:
                becomeTerminal(.damaged)
            case .unreachable(let hint):
                connection = .unreachable(hint: hint)
                macReach[session.id] = .unreachable
                if hint == .generic || hint == .noPath {
                    let denied = await Self.localNetworkBlocked(record.paths)
                    guard started == epoch, pairedRecord == record, isCurrent(ticket, session) else { return false }
                    localNetworkDenied = denied
                }
                scheduleRetry()
            }
            return false
        }
    }

    func isCurrent(_ ticket: MacSessions.Ticket?, _ session: MacSession) -> Bool {
        sessions.current(ticket) === session
    }

    private func connectionKeys(_ outcome: CompanionKeychain.ReadOutcome, for session: MacSession) -> [Data]? {
        guard UIApplication.shared.isProtectedDataAvailable else {
            connection = .unreachable(hint: .keychainUnavailable)
            scheduleRetry()
            return nil
        }
        switch outcome {
        case .present(let values):
            return values
        case .missing:
            forgetMac(session.id, notice: "This \(CompanionDeviceName.current)'s pairing keys are missing — pair again.")
        case .partial:
            becomeTerminal(.damaged)
        case .unavailable:
            connection = .unreachable(hint: .keychainUnavailable)
            scheduleRetry()
        }
        return nil
    }

    private func performConnect(quiet: Bool, ticket: MacSessions.Ticket, session: MacSession) async -> Bool {
        guard let record = pairedRecord, isCurrent(ticket, session), let mac = pairings.mac(session.id), mac.record == record else { return false }
        let started = epoch, startedConnect = connectEpoch
        guard UIApplication.shared.isProtectedDataAvailable else {
            connection = .unreachable(hint: .keychainUnavailable)
            scheduleRetry()
            return false
        }
        let keyOutcome = await pairings.loadKeys(for: session.id)
        await installConfirmation(session)
        guard !Task.isCancelled, isActive, started == epoch, startedConnect == connectEpoch, !isDemoMode, !isTerminal,
              pairedRecord == record, isCurrent(ticket, session), pairings.mac(session.id)?.record == record
        else { return false }
        guard let keys = connectionKeys(keyOutcome, for: session) else { return false }
        if !quiet, !isConnectedState {
            connection = .connecting
        }
        connectionGeneration &+= 1
        do {
            let result = try await session.client.connect(record: record, devicePsk: keys[0], phoneNoisePriv: keys[1], deviceRelayPriv: keys[2])
            guard started == epoch, startedConnect == connectEpoch, pairedRecord == record, !isDemoMode, isCurrent(ticket, session) else {
                if sessions.active !== session { await session.client.disconnect() }
                return false
            }
            adopt(result, session: session, record: record)
            return true
        } catch {
            guard started == epoch, startedConnect == connectEpoch, !isDemoMode, pairedRecord == record, isCurrent(ticket, session) else { return false }
            connectedPath = nil
            switch CompanionConnectionPolicy.verdict(for: error) {
            case .superseded:
                return false
            case .refused(let reason):
                becomeTerminal(.refused(reason: reason))
            case .damaged:
                becomeTerminal(.damaged)
            case .unreachable(let hint):
                connection = .unreachable(hint: hint)
                macReach[session.id] = .unreachable
                if hint == .generic || hint == .noPath {
                    let denied = await Self.localNetworkBlocked(record.paths)
                    guard started == epoch, pairedRecord == record, isCurrent(ticket, session) else { return false }
                    localNetworkDenied = denied
                }
                scheduleRetry()
            }
            return false
        }
    }

    private func adopt(_ result: CompanionConnectResult, session: MacSession, record: PairedWorkspaceRecord) {
        guard !isDemoMode, !isTerminal, sessions.active === session, !session.retired,
              activeMacID == session.id, pairedRecord == record,
              pairings.mac(session.id)?.record == record,
              CompanionMacPin(record: result.record) == session.pin else { return }
        let hello = result.hello
        if result.record != record {
            pairings.updateRecord(session.id, result.record)
            pairedRecord = pairings.mac(session.id)?.record ?? record
        }
        connectedPath = result.path
        if result.path.kind == .direct { localNetworkDenied = false }
        cancelRetry()
        if let label = hello.workspaceLabel, !label.isEmpty {
            workspaceLabel = label
            pairings.setLabel(session.id, label)
        }
        syncMacs()
        macReach[session.id] = .reachable
        consoleUrl = hello.consoleUrl
        macFeatures = hello.features ?? []
        connectionGeneration &+= 1
        connection = .connected
        roadmap.invalidate()
        updates.invalidate()
        leadChat.attachmentLoader.macReachable()
        restartLiveEvents()
        checkStoredChats()
        if lockState == .open { Task { await self.payOwedLock() } }
        Task {
            guard self.sessions.active === session, await self.windowSafe(session) else { return }
            await self.refreshPasskeyStatus()
            if self.isActive, self.supportsChangeSessions { await self.activity("foreground", session) }
        }
        if macFeatures?.contains(PushFeature.registerFlag) == true {
            CompanionPushCoordinator.shared.requestAuthorizationAndRegister()
            Task { await self.syncPushTokens() }
        }
    }

    private func becomeTerminal(_ state: CompanionConnectionState) {
        epoch += 1
        connectionGeneration &+= 1
        cancelRetry()
        stopLiveEvents()
        connectTask = nil
        connectedPath = nil
        if let id = activeMacID, let mac = pairings.mac(id) {
            if case .refused = state { macReach[id] = .refused }
            dropData(for: mac)
        } else {
            leadChat.forget()
        }
        DiffReviews.shared.clear()
        ResultImages.shared.clear()
        liveStore.reset()
        lastWrittenSnapshot = nil
        lastUpdated = nil
        connection = state
        if let session = sessions.active { Task { await session.client.disconnect() } }
    }

    private func scheduleRetry() {
        retryTask?.cancel()
        guard isActive, !isDemoMode, pairedRecord != nil, connection.isUnreachable else { return }
        let delay = CompanionConnectionPolicy.retryDelay(attempt: retryAttempt)
        retryAttempt += 1
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            await self?.autoReconnect()
        }
    }

    private func cancelRetry() {
        retryTask?.cancel()
        retryTask = nil
        retryAttempt = 0
    }

    private func autoReconnect() async {
        guard isActive, !isDemoMode, pairedRecord != nil, !isTerminal else { return }
        guard pairing == .idle else {
            scheduleRetry()
            return
        }
        reconnecting += 1
        let ok = await reconnect(quiet: true)
        reconnecting -= 1
        if ok { refreshTick += 1 }
    }

    private func networkChanged(satisfied: Bool) {
        guard satisfied, isActive, !isDemoMode, !isTerminal, pairedRecord != nil else { return }
        if isConnectedState, let ticket = sessions.ticket(), let session = sessions.current(ticket) {
            Task { [weak self] in
                guard let self else { return }
                if await session.client.isConnected {
                    await session.client.checkAlive()
                } else if self.isActive, !self.isDemoMode, !self.isTerminal, self.isCurrent(ticket, session) {
                    self.connectedPath = nil
                    self.connectionGeneration &+= 1
                    if self.connection == .connected { self.connection = .connecting }
                    self.startBackgroundReconnect()
                }
            }
        } else if connection.isUnreachable {
            cancelRetry()
            Task { await autoReconnect() }
        }
    }

    var canAutoRefresh: Bool { isActive && isConnectedState && pairing == .idle }

    private var isConnectedState: Bool { connection == .connected }

    func retry() async {
        cancelRetry()
        #if DEBUG
        if isDebugFrozen, HomeSample.current == .saved { connection = .connected }
        #endif
        if await reconnect(quiet: false) { refreshTick += 1 }
    }

    private func sessionEnded(_ end: CompanionSessionEnd, mac: String) async {
        guard !isDemoMode, pairedRecord != nil, mac == activeMacID else { return }
        switch end {
        case .refused(let reason):
            liveTerminals.clear()
            becomeTerminal(.refused(reason: reason))
        case .rekey:
            connectionGeneration &+= 1
            guard isActive else { return }
            if await reconnect(quiet: true) { refreshTick += 1 }
        case .lost:
            connectionGeneration &+= 1
            guard isActive else { return }
            reconnecting += 1
            let ok = await reconnect(quiet: true)
            reconnecting -= 1
            if ok { refreshTick += 1 }
        }
    }

    func handleForeground() async {
        let wasActive = isActive
        let life = lifecycle
        isActive = true
        cancelPendingDisconnect()
        if !wasActive {
            if !isDemoMode, !isTerminal, pairing == .idle, let ticket = sessions.ticket(), let session = sessions.current(ticket) {
                await session.client.checkAlive()
                guard isActive, life == lifecycle, isCurrent(ticket, session) else { return }
                if !isLoginOnlyPasskeys, supportsChangeSessions {
                    Task {
                        guard life == lifecycle, isActive, isCurrent(ticket, session), !isLoginOnlyPasskeys else { return }
                        await activity("foreground", session)
                    }
                }
            }
            invalidateAppBadge()
            leadChat.foreground()
            leadChat.attachmentLoader.macReachable()
        }
        if !wasActive, launchRestore == nil, lockState == .covered, unlocksAutomatically {
            Task {
                guard life == lifecycle, isActive else { return }
                await unlock()
            }
        }
        guard !wasActive, !isDemoMode, pairedRecord != nil, pairing == .idle, !isTerminal,
              let ticket = sessions.ticket(), let session = sessions.current(ticket) else { return }
        cancelRetry()
        func stillHere() -> Bool {
            life == lifecycle && isActive && !isDemoMode && !isTerminal && pairing == .idle && isCurrent(ticket, session)
        }
        let clientConnected = await session.client.isConnected
        guard stillHere() else { return }
        switch CompanionForegroundReconnectDecision.decide(
            clientConnected: clientConnected,
            appReportsConnected: connection == .connected
        ) {
        case .checkAlive:
            if lockState == .open { await payOwedLock() }
            guard stillHere() else { return }
            if liveEventsTask == nil { restartLiveEvents() }
            if needsForegroundRefresh || !discardedOnBackground.isEmpty {
                let dropped = discardedOnBackground
                discardedOnBackground.removeAll()
                needsForegroundRefresh = false
                refreshTick += 1
                if !dropped.contains(.everything) {
                    if !dropped.contains(.roadmap) { roadmap.invalidate() }
                    if !dropped.contains(.update) { updates.invalidate() }
                }
                if !dropped.isEmpty {
                    await flushLiveBurst(dropped)
                }
            }
        case .promoteConnected:
            discardedOnBackground.removeAll()
            needsForegroundRefresh = false
            startBackgroundReconnect()
        case .reconnect(let resetConnectedState):
            discardedOnBackground.removeAll()
            needsForegroundRefresh = false
            connectionGeneration &+= 1
            if resetConnectedState {
                connectedPath = nil
                connection = .connecting
            }
            startBackgroundReconnect()
        }
        refreshOtherMacs()
    }

    func handleBackground() async {
        liveTerminals.clear()
        isActive = false
        connectionGeneration &+= 1
        let pendingTargets = liveCoalescer?.pendingTargets ?? []
        let hadLiveStream = liveEventsTask != nil
        liveCoalescer?.reset()
        updates.pendingUpdateStatus = nil
        scrollGate.releaseAllSurfacesAndFlush()
        scrollGate.reset(scope: currentScrollScope, clearSurfaces: true)
        discardedOnBackground.formUnion(pendingTargets)
        if !pendingTargets.isEmpty || hadLiveStream {
            needsForegroundRefresh = true
        }
        stopLiveEvents()
        lifecycle += 1
        leadChat.background()
        DiffReviews.shared.flush()
        cancelRetry()
        if let record = pairedRecord, !isDemoMode, !isTerminal, !isDebugFrozen {
            writeSnapshot(record: record, synchronous: true)
        }
        guard !isDemoMode, pairing == .idle else { return }
        connectEpoch += 1
        connectTask = nil
        let life = lifecycle
        if isLoginOnlyPasskeys {
            cover()
        } else if supportsChangeSessions, let session = sessions.active {
            cover()
            let task = UIApplication.shared.beginBackgroundTask(withName: "Pause phone session")
            await activity("background", session)
            if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
        } else {
            await lockOnLeave()
        }
        guard !isActive, life == lifecycle else { return }
        disconnectAfterGrace()
    }

    private func disconnectAfterGrace() {
        cancelPendingDisconnect()
        guard !isActive else { return }
        let life = lifecycle
        disconnectBackgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Close connection") { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.pendingDisconnect?.cancel()
                self.pendingDisconnect = nil
                if !self.isActive, life == self.lifecycle { self.disconnectAll() }
                self.endDisconnectBackgroundTask()
            }
        }
        pendingDisconnect = Task { [weak self] in
            try? await Task.sleep(for: AppLockPolicy.backgroundDisconnectGrace)
            guard let self, !Task.isCancelled else { return }
            if !self.isActive, life == self.lifecycle { await self.disconnectAllNow() }
            guard !Task.isCancelled else { return }
            self.pendingDisconnect = nil
            self.endDisconnectBackgroundTask()
        }
    }

    private func cancelPendingDisconnect() {
        pendingDisconnect?.cancel()
        pendingDisconnect = nil
        endDisconnectBackgroundTask()
    }

    private func endDisconnectBackgroundTask() {
        guard disconnectBackgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(disconnectBackgroundTask)
        disconnectBackgroundTask = .invalid
    }

    private func fetch<T: Sendable>(_ read: @escaping @Sendable (any CompanionDataSource) async throws -> T) async throws -> T {
        #if DEBUG
        if let benchSource = debugBenchSource {
            guard await reconnect(quiet: true) else { throw OfflineError() }
            return try await read(benchSource)
        }
        #endif
        if isDemoMode || isDebugFrozen { return try await read(demoSource) }
        guard let ticket = sessions.ticket() else { throw OfflineError() }
        return try await fetch(ticket, read)
    }

    func fetch<T: Sendable>(
        _ ticket: MacSessions.Ticket, _ read: @escaping @Sendable (any CompanionDataSource) async throws -> T
    ) async throws -> T {
        guard let session = sessions.current(ticket) else { throw CompanionMacRoutingError.notActive }
        guard await reconnect(quiet: true), isCurrent(ticket, session) else { throw OfflineError() }
        do {
            let value = try await read(session.source)
            guard isCurrent(ticket, session) else { throw CompanionMacRoutingError.notActive }
            return value
        } catch CompanionConnectionError.closed {
            connectionGeneration &+= 1
            guard isActive, await reconnect(quiet: true), isCurrent(ticket, session) else { throw OfflineError() }
            let value = try await read(session.source)
            guard isCurrent(ticket, session) else { throw CompanionMacRoutingError.notActive }
            return value
        }
    }

    func canvasRead<T: Sendable>(_ read: @escaping @Sendable (any CanvasDataSource) async throws -> T) async throws -> T {
        guard let ticket = sessions.ticket(), let session = sessions.current(ticket) else { throw OfflineError() }
        guard await reconnect(quiet: true), isCurrent(ticket, session) else { throw OfflineError() }
        do {
            return try await read(session.canvas)
        } catch CompanionConnectionError.closed {
            guard isActive, await reconnect(quiet: true), isCurrent(ticket, session) else { throw OfflineError() }
            return try await read(session.canvas)
        }
    }

    func browserRead<T: Sendable>(_ call: @escaping @Sendable (any BrowserDataSource) async throws -> T) async throws -> T {
        guard let ticket = sessions.ticket(), let session = sessions.current(ticket) else { throw OfflineError() }
        guard await reconnect(quiet: true), isCurrent(ticket, session) else { throw OfflineError() }
        let live = LiveBrowserSource(client: session.client) { @MainActor [weak self] method, fields in
            guard let self, self.isCurrent(ticket, session) else { throw CompanionMacRoutingError.notActive }
            try self.beginPhoneWrite()
            defer { self.finishPhoneWrite(session, ticket: ticket, asked: false) }
            return try await self.secretProof(method, fields, source: session.source)
        }
        do {
            return try await call(live)
        } catch CompanionConnectionError.closed {
            guard isActive, await reconnect(quiet: true), isCurrent(ticket, session) else { throw OfflineError() }
            return try await call(live)
        }
    }

    var chatScope: String? {
        #if DEBUG
        if debugBenchSource != nil { return "bench" }
        #endif
        if isDemoMode { return "demo" }
        return pairedRecord.map { "\($0.machineId)\u{0}\($0.deviceId)" }
    }

    func chatFetch<T: Sendable>(_ read: @escaping @Sendable (any CompanionDataSource) async throws -> T) async throws -> T {
        try await fetch(read)
    }

    var answerToSendBack: AnswerToSendBack?

    func changesAnswers() -> @MainActor (CrewCall) async throws -> CrewResult {
        let scope = chatScope
        return { [weak self] call in
            guard let self else { throw CompanionMacRoutingError.notActive }
            return try await self.chatFetch(scope: scope) { try await $0.crewChat(call) }
        }
    }

    func chatFetch<T: Sendable>(scope: String?, _ read: @escaping @Sendable (any CompanionDataSource) async throws -> T) async throws -> T {
        guard let scope, scope == chatScope else { throw CompanionMacRoutingError.notActive }
        return try await fetch(read)
    }

    func domainConversation(leadId: String, room: String?, scope: String) async throws -> DomainChat {
        try await chatFetch(scope: scope) { try await $0.domainChat(leadId: leadId, conversationId: room) }
    }

    func sendDomainMessage(_ message: DomainMessage, scope: String) async throws {
        _ = try await chatFetch(scope: scope) { try await $0.domainSend(message) }
    }

    var supportsWorkV2: Bool {
        isDemoMode || isDebugFrozen || macFeatures?.contains(WorkFeature.v2Flag) == true
    }

    var supportsResultEvidence: Bool {
        usesDemoData || macFeatures?.contains(ResultEvidenceFeature.flag) == true
    }

    func resultEvidence(task: String, run: Int?, scope: String?) async throws -> TaskResultEvidence {
        #if DEBUG
        if slowPictures, usesDemoData, task == CompanionDemoFixtures.reviewTask {
            let shots = (1...8).map { ResultScreenshot(artifact: 9200 + $0, caption: "Sample screen \($0)", path: "sample-\($0).png", mime: "image/png", size: 4096) }
            return TaskResultEvidence(version: 1, task: task, run: 38, screenshots: shots, checks: nil)
        }
        if isDebugFrozen, debugFailedChecks.contains(task) { return try CompanionDemoResult.evidence(task: task, failedCheck: true) }
        #endif
        return try await chatFetch(scope: scope) { try await $0.taskResult(task: task, run: run) }
    }

    func resultImage(task: String, run: Int, artifact: Int, scope: String?, thumbnail: Bool = false) async throws -> Data {
        #if DEBUG
        if usesDemoData, thumbnail, (!slowPictures || artifact == 9202), ProcessInfo.processInfo.arguments.contains("--demo-preview-refused") {
            throw ResultImageError.malformed
        }
        if slowPictures, usesDemoData, (9201...9208).contains(artifact) {
            return try await PictureReads.shared.load(opened: !thumbnail) {
                try await DemoCompanionSource(latency: .seconds(1)).taskResultImage(task: task, run: run,
                    artifact: artifact.isMultiple(of: 2) ? CompanionDemoResult.afterArtifact : CompanionDemoResult.beforeArtifact)
            }
        }
        if isDemoMode, debugFailedPictures.remove(artifact) != nil { throw ResultImageError.malformed }
        #endif
        #if DEBUG
        let wholeImage = usesDemoData || debugBenchSource != nil
        #else
        let wholeImage = usesDemoData
        #endif
        let small = thumbnail && macFeatures?.contains(ResultEvidenceFeature.thumbnail) == true
        return try await PictureReads.shared.load(opened: !thumbnail) {
            if wholeImage { return try await self.chatFetch(scope: scope) { try await $0.taskResultImage(task: task, run: run, artifact: artifact) } }
            return try await ResultImageAssembler.load(thumbnail: small) { offset, preview in
                try await self.picturePiece(scope: scope) {
                    try await $0.imagePiece(task: task, run: run, artifact: artifact, offset: offset, thumbnail: preview)
                }
            }
        }
    }

    func picturePiece<T: Sendable>(scope: String?, _ read: @escaping @Sendable (any CompanionDataSource) async throws -> T) async throws -> T {
        try PictureReads.checkForeground(isActive)
        do {
            return try await chatFetch(scope: scope) { source in
                try await PictureReads.checkForeground(self.isActive)
                return try await read(source)
            }
        } catch is OfflineError {
            try PictureReads.checkForeground(isActive)
            guard scope == chatScope, !isTerminal, isPaired else { throw CompanionMacRoutingError.notActive }
            throw OfflineError()
        }
    }

    var pictureReachable: Int { leadChat.attachmentLoader.reachable }

    var supportsChatCards: Bool {
        isDemoMode || isDebugFrozen || macFeatures?.contains(ChatLimits.cardsFeature) == true
    }

    var supportsReleaseApproval: Bool {
        !isDemoMode && !isDebugFrozen && macFeatures?.contains(ReleaseApprovalCopy.feature) == true
    }

    func loadReleaseCard(_ task: String, again: Bool = false) async {
        guard supportsReleaseApproval else { return }
        if again { releases.forgetFailure(task) }
        let started = epoch, read = releases.begin(task)
        do {
            let card = try await fetch { try await $0.releaseCard(task: task) }
            guard started == epoch else { return }
            releases.finish(task, read: read, card: card)
        } catch {
            guard started == epoch else { return }
            releases.fail(task, read: read, message: ApprovalCopy.readFailure(error))
        }
    }

    @discardableResult
    func approveRelease(_ card: ReleaseCard) async -> Bool {
        guard !actionInFlight else { return false }
        let task = card.taskId
        setNotice(nil, for: task)
        outcomeUnknownMessage = nil
        guard canRunActions, supportsReleaseApproval else {
            setNotice(.init(kind: .failed, text: canRunActions ? "\(ReleaseApprovalCopy.updateMac)." : "Approvals are paused until your Mac is back. Nothing is queued."), for: task)
            return false
        }
        let ticket = sessions.ticket()
        guard let session = sessions.current(ticket) else { return false }
        actionInFlight = true
        defer { actionInFlight = false }
        let read = releases.begin(task)
        do {
            let outcome = try await ReleaseApprovalRunner.run(card, source: session.source) { challenge in
                if self.isLoginOnlyPasskeys { return .session }
                return try await self.confirmWithPasskey(challenge, demo: false)
            }
            guard isCurrent(ticket, session) else { return false }
            switch outcome {
            case .approved(let response):
                setNotice(.init(kind: .confirmed, text: ReleaseApprovalCopy.confirmation(response, card: card), at: Date()), for: task, clearAfter: .seconds(8))
                await refreshAfterAction(task)
                await loadReleaseCard(task)
                return true
            case .changed(let fresh):
                releases.finish(task, read: read, card: fresh)
                setNotice(.init(kind: .changed, text: ReleaseApprovalCopy.changed), for: task)
                return false
            }
        } catch {
            guard isCurrent(ticket, session) else { return false }
            await refreshAfterAction(task)
            await loadReleaseCard(task)
            guard isCurrent(ticket, session), let failure = ApprovalCopy.failure(error, verb: .approve) else { return false }
            switch failure.kind {
            case .changed: setNotice(.init(kind: .changed, text: ReleaseApprovalCopy.changed), for: task)
            case .outcomeUnknown: outcomeUnknownMessage = failure.message
            case .failed: setNotice(.init(kind: .failed, text: failure.message), for: task)
            }
            return false
        }
    }

    func noteSuccess(changed: Bool = true) {
        guard !isDemoMode, !isDebugFrozen else { return }
        guard changed || lastUpdated == nil else { return }
        lastUpdated = Date()
        scheduleSnapshot()
    }

    func invalidateAppBadge() {
        badgeFloor = readSequence
        scrollGate.dropDeferred(key: "appBadge")
        CompanionPushCoordinator.shared.badgeWriter.reset()
    }

    func failurePhase<V>(_ error: Error, keeping existing: Loadable<V>) -> LoadPhase {
        if !isActive || error is CancellationError {
            return existing.value == nil ? .idle : .loaded
        }
        return .failed(loadFailureMessage(error))
    }

    func refreshShelfNeeds(pushed: Bool = false) async {
        await shelfNeeds.request(pushed: pushed) { [weak self] in
            guard let self, !self.isOffline else { return }
            if self.workProject == nil {
                await self.liveInboxReads.request(.needsYou).value
            } else {
                let asked = self.inboxTicket(.needsYou)
                guard let page = try? await self.fetch({ try await $0.workRows(view: .needsYou, cursor: nil, order: asked.order, project: nil) }),
                      asked == self.inboxTicket(.needsYou) else { return }
                self.noteShelfNeeds(InboxPage(firstPage: page), project: page.projectName)
            }
        }.value
    }

    private func noteShelfNeeds(_ page: InboxPage, project: String) {
        let asks = Set(page.otherNeeds.compactMap(\.turboThread))
        let tasks = page.waitingRows.compactMap { row in
            LiveShelfModel.Lane(thread: .task(row.id), title: row.title,
                                project: row.project ?? (project == "All projects" ? nil : project),
                                now: row.need?.line, signalAt: row.need?.at)
        }
        if shelfAsks != asks { shelfAsks = asks }
        if shelfTasks != tasks { shelfTasks = tasks }
    }

    private func inboxTicket(_ view: WorkView) -> InboxTicket {
        InboxTicket(view: view, epoch: epoch, demo: isDemoMode, order: needsOrder, project: workProject?.id, archiveRevision: archiveVisibility.revision)
    }

    @ObservationIgnored private lazy var liveInboxReads = LiveInboxReads { [weak self] view in
        await self?.readInbox(view, quiet: true)
    }

    func loadInbox(_ view: WorkView, quiet: Bool = false) async {
        #if DEBUG && targetEnvironment(simulator)
        if view == .needsYou, loadWalkRead("harness") { return }
        #endif
        if view == .needsYou, quiet, hasShelfHost, !isDemoMode, !isOffline {
            if workProject != nil { await liveInboxReads.request(view).value }
            await refreshShelfNeeds(pushed: true)
        } else if quiet {
            await liveInboxReads.request(view).value
        } else {
            await readInbox(view, quiet: false)
        }
    }

    private func readInbox(_ view: WorkView, quiet: Bool) async {
        let asked = inboxTicket(view)
        let holdScope = currentScrollScope
        let seq = nextReadSequence()
        if !quiet { _ = store.inboxBox(view).setPhase(.loading) }
        do {
            let box = store.inboxBox(view)
            let previewRevision = box.dataRevision
            let (page, mergedPreview, urgent) = try await fetch { [current = box.latestPage] source in
                let page = try await source.workRows(view: view, cursor: nil, order: asked.order, project: asked.project)
                let merged = InboxMerge.refreshed(current: current, firstPage: page)
                return (page, merged, !quiet || CompanionUrgentChange.inboxRequiresImmediateApply(current: current, next: merged))
            }
            guard asked == inboxTicket(view) else { return }
            let immediate = urgent || previewRevision != box.dataRevision || box.phase != .loaded
                || ((view == .needsYou || view == .all) && store.counts.needsCount != page.askingCount)
            let apply: @MainActor () -> Void = { [weak self] in
                guard let self, asked == self.inboxTicket(view) else { return }
                let runBody = {
                    let box = self.store.inboxBox(view)
                    let merged = box.dataRevision == previewRevision
                        ? mergedPreview
                        : InboxMerge.refreshed(current: box.latestPage, firstPage: page)
                    let updatedAt: Date? = (!self.isDemoMode && !self.isDebugFrozen) ? Date() : nil
                    let updateCounts = view == .needsYou || view == .all || self.store.counts.needsCount == nil
                    let changed = self.store.applyInbox(
                        view,
                        page: merged,
                        phase: .loaded,
                        updatedAt: updatedAt,
                        needsCount: page.askingCount,
                        alertBadge: page.alertBadge,
                        updateCounts: updateCounts,
                        demo: self.usesDemoData
                    )
                    if (view == .needsYou || view == .all), asked.project == nil,
                       changed || self.shelfTasks.isEmpty {
                        self.noteShelfNeeds(merged, project: page.projectName)
                    }
                    self.noteSuccess(changed: changed)
                    self.readPutOff()
                }
                #if DEBUG
                DebugScrollBenchMetrics.withSpan("inbox.apply", detail: view.rawValue) { runBody() }
                #else
                runBody()
                #endif
            }
            if immediate {
                scrollGate.applyImmediately(clearingKey: "inbox:\(view.rawValue)", version: seq, apply)
            } else {
                scrollGate.applyOrDefer(key: "inbox:\(view.rawValue)", scope: holdScope, version: seq, apply)
            }
            if asked.project == nil, let badge = page.alertBadge, isActive, !isDemoMode, !isDebugFrozen {
                scrollGate.applyOrDefer(key: "appBadge", scope: holdScope, version: seq) { [weak self] in
                    guard let self, seq > self.badgeFloor, self.currentScrollScope == holdScope else { return }
                    self.badgeFloor = seq
                    let figures = InboxPage(firstPage: page).visibleCounts(total: page.askingCount, badge: badge, lists: self.lists, demo: false, away: self.store.away)
                    CompanionPushCoordinator.shared.badgeWriter.submit(figures.unread)
                }
            }
        } catch let error as CompanionRPCError where error.code == "not_found" && asked.project != nil {
            guard asked == inboxTicket(view) else { return }
            workProject = nil
            await readInbox(view, quiet: quiet)
        } catch {
            guard asked == inboxTicket(view) else { return }
            let box = store.inboxBox(view)
            scrollGate.applyFailure(key: "inbox:\(view.rawValue)", version: seq) {
                box.setPhase(failurePhase(error, keeping: box.latestLoadable))
            }
        }
    }

    func loadWorkProjects() async {
        let started = epoch, demo = isDemoMode
        if !demo, let features = macFeatures, !features.contains(WorkFeature.flag) {
            workProjectChoices = []
            return
        }
        guard let answer = try? await fetch({ try await $0.workProjects() }), started == epoch, demo == isDemoMode else { return }
        workProjectChoices = answer.projects
        if let chosen = workProject, !answer.projects.contains(where: { $0.id == chosen.id }) { workProject = nil }
    }

    func loadMore(_ view: WorkView) async {
        let box = store.inboxBox(view)
        guard box.phase != .loading, let cursor = box.latestPage?.next else { return }
        let asked = inboxTicket(view)
        _ = box.setPhase(.loading)
        _ = box.setMoreFailure(nil)
        do {
            let next = try await fetch { try await $0.workRows(view: view, cursor: cursor, order: asked.order, project: asked.project) }
            guard asked == inboxTicket(view) else { return }
            guard let merged = InboxMerge.appended(current: box.latestPage, cursor: cursor, page: next) else {
                _ = box.setPhase(.loaded)
                return
            }
            let updatedAt: Date? = (!isDemoMode && !isDebugFrozen && box.updatedAt == nil) ? Date() : nil
            let changed = store.applyInbox(
                view,
                page: merged,
                phase: .loaded,
                updatedAt: updatedAt,
                needsCount: store.counts.needsCount,
                alertBadge: store.counts.alertBadge,
                updateCounts: false,
                demo: usesDemoData
            )
            noteSuccess(changed: changed)
        } catch let error as CompanionRPCError where error.code == CompanionRPCError.invalidCursor {
            guard asked == inboxTicket(view) else { return }
            _ = box.apply(page: nil, phase: .loading, updatedAt: nil)
            await loadInbox(view)
        } catch {
            guard asked == inboxTicket(view) else { return }
            _ = box.setPhase(.loaded)
            if isActive, !(error is CancellationError) {
                _ = box.setMoreFailure(loadFailureMessage(error))
            }
        }
    }

    #if DEBUG && targetEnvironment(simulator)
    private struct WalkRead: Decodable {
        let id: String
        let row: WorkRow?
        let steps: StepCards?
        let detail: FlowCardRead?
        let inbox: WorkRows?
        let href: String?
    }

    func loadWalkRead(_ id: String) -> Bool {
        guard isDemoMode, let json = ProcessInfo.processInfo.environment["TOOLROLL_NEED_READ"],
              let read = try? JSONDecoder().decode(WalkRead.self, from: Data(json.utf8)), read.id == id else { return false }
        if let inbox = read.inbox {
            store.applyInbox(.needsYou, page: InboxPage(firstPage: inbox), updatedAt: .now,
                             needsCount: inbox.needsCount, alertBadge: inbox.alertBadge, updateCounts: true, demo: true)
        } else if let detail = read.detail {
            guard let ref = flowCardRef(read.href), detail.flow.id == ref.flow, detail.card.id == ref.card else { return false }
            flowDecision = detail
        } else {
            guard read.row?.id == id, EngineLink(read.row?.href) == .task(id) else { return false }
            store.taskBox(id).setRow(read.row)
            store.taskBox(id).setSteps(Loadable(value: read.steps, phase: read.steps == nil ? .failed("No such task.") : .loaded), asked: read.row?.need?.asked)
        }
        return true
    }
    #endif

    private struct TaskRead: Hashable {
        let epoch: Int
        let task: String
    }
    private struct TaskChangeStamp: Equatable {
        let tick: Int
        let mutation: Int
        let refresh: Int
    }
    private let taskReads = CompanionReadFlights<TaskRead, TaskChangeStamp>()
    @ObservationIgnored private var taskMutations: [String: Int] = [:]

    func loadTask(_ task: String, quiet: Bool = false, changed: Bool = false) async {
        let key = TaskRead(epoch: epoch, task: task)
        if changed { taskMutations[task, default: 0] &+= 1 }
        let stamp = TaskChangeStamp(tick: taskBox(task).liveTick, mutation: taskMutations[task, default: 0], refresh: refreshTick)
        _ = await taskReads.request(key, revision: stamp) { [self] in
            guard key.epoch == epoch else { return false }
            await readTask(task, quiet: quiet)
            return true
        }.value
    }

    private func readTask(_ task: String, quiet: Bool) async {
        #if DEBUG && targetEnvironment(simulator)
        if loadWalkRead(task) { return }
        #endif
        if !isDemoMode { store.noteOpened(task, at: .now) }
        let owner = epoch
        if readsConversations {
            await loadSteps(task, quiet: quiet)
            guard owner == epoch else { return }
            let cards = store.taskBox(task).steps.value
            guard cards?.liveRun == nil || cards?.review != nil else { return }
            async let diff: Void = loadDiff(task, quiet: quiet)
            async let result: Void = loadResult(task, quiet: quiet)
            _ = await (diff, result)
            return
        }
        async let steps: Void = loadSteps(task, quiet: quiet)
        async let diff: Void = loadDiff(task, quiet: quiet)
        async let result: Void = loadResult(task, quiet: quiet)
        _ = await (steps, diff, result)
    }

    func loadResult(_ task: String, quiet: Bool = false) async {
        let started = epoch, demo = isDemoMode
        let seq = nextReadSequence()
        do {
            let result = try await fetch { try await $0.taskResult(task: task) }
            guard started == epoch, demo == isDemoMode else { return }
            scrollGate.applyImmediately(clearingKey: "result:\(task)", version: seq) {
                store.taskBox(task).setResult(Loadable(value: result, phase: .loaded))
            }
        } catch let error as CompanionRPCError where error.code == CompanionRPCError.unsupported {
            guard started == epoch, demo == isDemoMode else { return }
            scrollGate.applyImmediately(clearingKey: "result:\(task)", version: seq) {
                store.taskBox(task).setResult(Loadable())
            }
        } catch {
            guard started == epoch, demo == isDemoMode else { return }
            scrollGate.applyFailure(key: "result:\(task)", version: seq) {
                let box = store.taskBox(task)
                box.setResult(Loadable(value: box.result.value, phase: failurePhase(error, keeping: box.result)))
            }
        }
    }

    func loadSteps(_ task: String, quiet: Bool = false, asked: String? = nil) async {
        let asked = asked ?? store.taskBox(task).row?.need?.asked
        let started = epoch, demo = isDemoMode, holdScope = currentScrollScope
        let seq = nextReadSequence()
        if !quiet { _ = store.taskBox(task).setStepsPhase(.loading) }
        do {
            var steps = try await fetch { try await $0.taskSteps(task: task) }
            #if DEBUG
            steps = debugPatched(steps)
            #endif
            guard started == epoch, demo == isDemoMode else { return }
            let captured = steps
            let current = store.taskBox(task).steps
            let immediate = !quiet || current.phase != .loaded
                || CompanionUrgentChange.stepsRequiresImmediateApply(current: current.value, next: captured)
            let apply: @MainActor () -> Void = { [weak self] in
                guard let self, started == self.epoch, demo == self.isDemoMode else { return }
                let changed = self.store.taskBox(task).setSteps(Loadable(value: captured, phase: .loaded), asked: asked)
                self.noteSuccess(changed: changed)
            }
            if immediate {
                scrollGate.applyImmediately(clearingKey: "steps:\(task)", version: seq, apply)
            } else {
                scrollGate.applyOrDefer(key: "steps:\(task)", scope: holdScope, version: seq, apply)
            }
        } catch {
            guard started == epoch, demo == isDemoMode else { return }
            let box = store.taskBox(task)
            scrollGate.applyFailure(key: "steps:\(task)", version: seq) {
                box.setStepsPhase(failurePhase(error, keeping: box.steps))
            }
        }
    }

    func loadDiff(_ task: String, quiet: Bool = false) async {
        let started = epoch, demo = isDemoMode
        let seq = nextReadSequence()
        if !quiet { _ = store.taskBox(task).setDiffPhase(.loading) }
        do {
            let diff = try await fetch { try await $0.taskDiff(task: task, run: nil) }
            guard started == epoch, demo == isDemoMode else { return }
            scrollGate.applyImmediately(clearingKey: "diff:\(task)", version: seq) {
                noteSuccess(changed: store.taskBox(task).setDiff(Loadable(value: diff, phase: .loaded)))
            }
        } catch {
            guard started == epoch, demo == isDemoMode else { return }
            scrollGate.applyFailure(key: "diff:\(task)", version: seq) {
                let box = store.taskBox(task)
                box.setDiffPhase(failurePhase(error, keeping: box.diff))
            }
        }
    }

    var readsConversations: Bool { !isDemoMode && !isDebugFrozen && macFeatures?.contains(TaskChat.feature) == true }

    func taskConversation(_ task: String, before: String? = nil) async throws -> TaskConversation {
        try await fetch { try await $0.taskConversation(task: task, before: before) }
    }

    func savedChat(_ task: String) -> SavedTaskChat? {
        guard readsConversations || awaitsMac else { return nil }
        if let chat = store.taskBox(task).chat { return chat }
        guard let pairing = savedChatsPairing else { return nil }
        return savedChats.load(TaskConversation.self, .task, task, of: pairing).map { SavedTaskChat(chat: TaskChat(stored: $0)) }
    }

    func keepChat(_ chat: SavedTaskChat?, of task: String, scope: String?) {
        guard scope == chatScope, !isDemoMode, !isDebugFrozen, chat == nil || store.opened[task] != nil else { return }
        store.taskBox(task).chat = chat
        guard chat == nil, let pairing = savedChatsPairing else { return }
        storedChat = nil
        savedChats.delete(.task, task, of: pairing)
    }

    var awaitsMac: Bool { !usesDemoData && macFeatures == nil && isPaired && !isTerminal }

    private var savedChats: CompanionSavedChats { .standard }
    private var savedChatsPairing: CompanionSavedChats.Pairing? {
        usesDemoData ? nil : pairedRecord.map { .init(machineId: $0.machineId, deviceId: $0.deviceId) }
    }

    func storeChat(_ page: TaskConversation, of task: String, scope: String?) {
        guard scope == chatScope, let pairing = savedChatsPairing, storedChat?.task != task || storedChat?.items != page.items else { return }
        storedChat = page
        let chats = savedChats, revision = chats.nextRevision(.task, task, of: pairing)
        Task.detached(priority: .utility) { _ = try? chats.save(page.toStore, .task, task, of: pairing, revision: revision) }
    }

    private func checkStoredChats() {
        guard readsConversations, let pairing = savedChatsPairing, let scope = chatScope else { return }
        let chats = savedChats
        savedChatSweep.connected(scope, .init(
            ids: { await Task.detached(priority: .utility) { chats.ids(.task, of: pairing) }.value },
            ask: { [weak self] task in
                guard let self else { return .unclear }
                do {
                    _ = try await self.fetch { try await $0.taskSteps(task: task) }
                    return .allowed
                } catch { return TaskChatAccess.isGone((error as? CompanionRPCError)?.code) ? .gone : .unclear }
            },
            remove: { [weak self] task in self?.keepChat(nil, of: task, scope: scope) }))
    }

    func watchConversation(run: Int, cursor: String) async throws -> AsyncThrowingStream<LiveRecord, Error> {
        try await fetch { try await $0.watchRun(run: run, cursor: cursor) }
    }

    func openWatch(run: Int, file: LiveStreamFile? = nil) async throws -> (records: [LiveRecord], live: Bool, stream: AsyncThrowingStream<LiveRecord, Error>) {
        #if DEBUG
        if let benchSource = debugBenchSource {
            let window = try await benchSource.runWindow(run: run, cursor: nil, file: file)
            let stream = try await benchSource.watchRun(run: run, cursor: window.window.cursor, file: file)
            return ((window.window.records ?? []).filter { $0.kind != .other }, window.live, stream)
        }
        #endif
        if isDemoMode || isDebugFrozen {
            let window = try await demoSource.runWindow(run: run, cursor: nil, file: file)
            #if DEBUG
            if run == 41, debugPatches["t-live-watch"]?["headline"] as? String == "Reviewing" {
                let records = Self.reviewLines.map { LiveRecord(kind: .progress, text: [$0]) }
                return (file == .sub ? [] : records, true, AsyncThrowingStream { _ in })
            }
            let options = ProcessInfo.processInfo.arguments
            if file == .sub && options.contains("--watch-empty") { return ([], false, AsyncThrowingStream { $0.finish() }) }
            if options.contains("--watch-stopped") {
                return (window.window.records ?? [], false, AsyncThrowingStream { _ in })
            }
            let failed = options.contains("--watch-failed")
            if failed || options.contains("--watch-finished") {
                var records = window.window.records ?? []
                if file == .sub {
                    records.append(.init(kind: .done, stepId: "sub-2", ok: !failed, stream: 2))
                    records.append(.init(kind: .end, ok: true, stream: 1))
                    records.append(.init(kind: .end, ok: !failed, stream: 2))
                }
                return (records, false, AsyncThrowingStream { $0.finish() })
            }
            #endif
            let stream = try await demoSource.watchRun(run: run, cursor: window.window.cursor, file: file)
            return ((window.window.records ?? []).filter { $0.kind != .other }, window.live, stream)
        }
        guard let ticket = sessions.ticket() else { throw OfflineError() }
        let window = try await fetch(ticket) { try await $0.runWindow(run: run, cursor: nil, file: file) }
        if !window.live && window.window.more != true {
            return ((window.window.records ?? []).filter { $0.kind != .other }, false, AsyncThrowingStream { $0.finish() })
        }
        let cursor = window.window.cursor
        let stream = try await fetch(ticket) { try await $0.watchRun(run: run, cursor: cursor, file: file) }
        return ((window.window.records ?? []).filter { $0.kind != .other }, window.live, stream)
    }

    var supportsCombinedWatch: Bool {
        #if DEBUG
        if debugBenchSource != nil { return true }
        #endif
        return !isDemoMode && !isDebugFrozen && macFeatures?.contains(LiveEventsFeature.watchesFlag) == true
    }

    func openWatchAll(run: Int) async throws -> (main: [LiveRecord], sub: [LiveRecord], live: Bool, stream: AsyncThrowingStream<TaggedLiveRecord, Error>) {
        #if DEBUG
        if let benchSource = debugBenchSource {
            let main = try await benchSource.runWindow(run: run, cursor: nil, file: .main)
            let sub = try? await benchSource.runWindow(run: run, cursor: nil, file: .sub)
            let stream = try await benchSource.watchRunAll(run: run, cursor: main.window.cursor, subCursor: sub?.window.cursor)
            return ((main.window.records ?? []).filter { $0.kind != .other }, (sub?.window.records ?? []).filter { $0.kind != .other }, main.live, stream)
        }
        #endif
        guard let ticket = sessions.ticket() else { throw OfflineError() }
        let main = try await fetch(ticket) { try await $0.runWindow(run: run, cursor: nil, file: .main) }
        let sub = try? await fetch(ticket) { try await $0.runWindow(run: run, cursor: nil, file: .sub) }
        let records = (main.window.records ?? []).filter { $0.kind != .other }
        let helpers = (sub?.window.records ?? []).filter { $0.kind != .other }
        if !main.live && main.window.more != true && sub?.window.more != true {
            return (records, helpers, false, AsyncThrowingStream { $0.finish() })
        }
        let mainCursor = main.window.cursor, subCursor = sub?.window.cursor
        let stream = try await fetch(ticket) { try await $0.watchRunAll(run: run, cursor: mainCursor, subCursor: subCursor) }
        return (records, helpers, main.live, stream)
    }

    var supportsLiveEvents: Bool {
        #if DEBUG
        if debugBenchSource != nil { return true }
        #endif
        return !isDemoMode && !isDebugFrozen && macFeatures?.contains(LiveEventsFeature.flag) == true
    }

    var supportsRoadmap: Bool {
        isDemoMode || macFeatures?.contains(RoadmapFeature.flag) == true
    }

    func fallbackPoll(legacy seconds: Double) -> Duration {
        supportsLiveEvents ? LiveEventsPolicy.fallbackPoll : .seconds(seconds)
    }

    var needsTimedRefresh: Bool { canAutoRefresh && !liveStreamUp }

    func focusLiveTask(_ task: String?) {
        guard liveFocusTask != task else { return }
        liveFocusTask = task
        if liveEventsTask != nil || task != nil { restartLiveEvents() }
    }

    func unfocusLiveTask(_ task: String) {
        if liveFocusTask == task { focusLiveTask(nil) }
    }

    private func restartLiveEvents() {
        stopLiveEvents()
        #if DEBUG
        if let benchSource = debugBenchSource {
            guard isActive, isConnectedState else { return }
            let gen = epoch
            let loop = LiveEventsLoop(
                rooms: LiveEventsPolicy.rooms(task: liveFocusTask, runs: liveRuns, chat: false, threads: true, roadmap: false, updates: false),
                open: { rooms in try await benchSource.workspaceEvents(rooms: rooms) },
                onState: { [weak self] up in await self?.liveStateChanged(up, gen: gen) },
                onRefresh: { [weak self] target in await self?.liveRefresh(target, gen: gen) })
            liveEventsTask = Task { await loop.run() }
            return
        }
        #endif
        guard supportsLiveEvents, isActive, isConnectedState, let ticket = sessions.ticket() else { return }
        let gen = epoch
        let loop = LiveEventsLoop(
            rooms: LiveEventsPolicy.rooms(task: liveFocusTask, runs: liveRuns, chat: false, threads: macFeatures?.contains(DirectChat.liveFeature) == true, roadmap: supportsRoadmap, updates: supportsUpdates),
            open: { [weak self] rooms in
                guard let self else { throw CancellationError() }
                return try await self.openLiveEvents(ticket: ticket, rooms: rooms, gen: gen)
            },
            onState: { [weak self] up in await self?.liveStateChanged(up, gen: gen) },
            onRefresh: { [weak self] target in await self?.liveRefresh(target, gen: gen) })
        liveEventsTask = Task { await loop.run() }
    }

    private func stopLiveEvents() {
        liveEventsTask?.cancel()
        liveEventsTask = nil
        liveStreamUp = false
        pushesThreads = false
    }

    private func openLiveEvents(ticket: MacSessions.Ticket, rooms: [String], gen: Int) async throws -> AsyncThrowingStream<LiveRoomEvent, Error> {
        guard gen == epoch, isActive, isConnectedState else { throw OfflineError() }
        return try await fetch(ticket) { try await $0.workspaceEvents(rooms: rooms) }
    }

    private func liveStateChanged(_ up: Bool, gen: Int) {
        guard !Task.isCancelled, gen == epoch, liveEventsTask != nil else { return }
        if up && !liveStreamUp { threadRefresh &+= 1 }
        liveStreamUp = up
        if !up { pushesThreads = false }
        updates.liveStateChanged(up)
    }

    private func liveRefresh(_ target: LiveRefreshTarget, gen: Int) {
        guard !Task.isCancelled, gen == epoch, isActive else { return }
        if target == .phoneLocked {
            lockRevision &+= 1
            passkeyStatus = passkeyStatus?.with(freshUntil: nil)
            approvalsAccess = nil
            liveTerminals.clear()
            return
        }
        if target == .work, !archiveVisibility.pending.isEmpty {
            archiveWorkChanged = true
            return
        }
        let burst: LiveBurstTarget
        switch target {
        case .work:
            burst = .work
        case .threads(let pushed):
            pendingThreadsPushed = pushed
            burst = .threads
        case .run(let id):
            burst = .run(id)
        case .task(let id):
            burst = .task(id)
        case .roadmap:
            burst = .roadmap
        case .phoneLocked:
            return
        case .update(let status):
            updates.pendingUpdateStatus = status
            burst = .update
        case .chat:
            return
        case .everything:
            burst = .everything
        }
        liveCoalescer?.receive(burst)
    }

    private func flushLiveBurst(_ targets: Set<LiveBurstTarget>) async {
        guard !Task.isCancelled, isActive, !targets.isEmpty else { return }
        #if DEBUG
        DebugScrollBenchMetrics.mark("live_burst:\(targets.count)")
        #endif
        if targets.contains(.everything) {
            threadRefresh &+= 1
            liveInboxReads.refresh(.everything)
            refreshTick += 1
            roadmap.invalidate()
            if targets.contains(.update) {
                await updates.flushPush(app: self)
            } else {
                updates.invalidate()
            }
            return
        }
        let hasWork = targets.contains(.work)
        let hasThreads = targets.contains(.threads)
        let hasRoadmap = targets.contains(.roadmap)
        let hasUpdate = targets.contains(.update)
        var runs: [Int] = []
        var tasks: [String] = []
        for target in targets {
            switch target {
            case .run(let id): runs.append(id)
            case .task(let id): tasks.append(id)
            default: break
            }
        }
        if !runs.isEmpty || (hasWork && hasShelfHost) {
            for run in runs { liveFleetAgain.insert(run) }
            shelfFeed.fleet(pushed: true) { [weak self] usage in await self?.readFleet(usage: usage) }
        }
        if hasWork || hasThreads || !tasks.isEmpty {
            threadRefresh &+= 1
        }
        if hasWork {
            let coveredByAll = (leadChat.tab == .work && activeWorkView == .all)
                || (leadChat.tab == .threads && leadChat.threadPath.isEmpty)
            if !coveredByAll {
                liveInboxReads.refresh(.work)
            }
            liveWorkTick += 1
        }
        if hasThreads {
            if pushesThreads != pendingThreadsPushed { pushesThreads = pendingThreadsPushed }
            liveThreadsTick += 1
        }
        for id in tasks {
            store.bumpLiveTaskTick(id)
        }
        if hasRoadmap { roadmap.invalidate() }
        if hasUpdate { await updates.flushPush(app: self) }
    }

    private func noteLiveRuns(_ tiles: [LiveFleetTile]) {
        let runs = Array(Set(tiles.filter { $0.isActive && $0.runId > 0 }.map(\.runId)).sorted(by: >).prefix(LiveEventsPolicy.maxRunRooms))
        guard runs != liveRuns else { return }
        liveRuns = runs
        if liveEventsTask != nil { restartLiveEvents() }
    }

    func loadLiveFleet(quiet: Bool = true, afterAction: Bool = false, usage: Bool = false) async {
        if afterAction || !quiet { pendingFleetForced = true }
        await shelfFeed.fleet(pushed: afterAction, usage: usage) { [weak self] include in
            await self?.readFleet(usage: include)
        }.value
    }

    private func readFleet(usage: Bool) async {
        let runs = liveFleetAgain
        liveFleetAgain = []
        let forced = pendingFleetForced
        pendingFleetForced = false
        guard !isOffline else { return }
        let started = epoch, demo = isDemoMode, holdScope = currentScrollScope
        let seq = nextReadSequence()
        do {
            let (response, tiles, immediate) = try await fetch { [current = store.fleet.tiles] source in
                let response = try await (usage ? source.agentsLiveWithUsage() : source.agentsLive())
                let tiles = response.tiles.map(\.withoutUsage)
                return (response, tiles, forced || CompanionUrgentChange.fleetRequiresImmediateApply(current: current, next: tiles))
            }
            guard started == epoch, demo == isDemoMode else { return }
            if usage { usageTiles = response.tiles }
            let apply: @MainActor () -> Void = { [weak self] in
                guard let self, started == self.epoch, demo == self.isDemoMode else { return }
                let runBody = {
                    let lanes = tiles.compactMap(\.shelfLane)
                    if self.shelfTiles != lanes { self.shelfTiles = lanes }
                    let changed = self.store.applyLiveFleet(tiles)
                    self.noteLiveRuns(tiles)
                    self.noteSuccess(changed: changed)
                }
                #if DEBUG
                DebugScrollBenchMetrics.withSpan("fleet.apply") { runBody() }
                #else
                runBody()
                #endif
            }
            if immediate {
                scrollGate.applyImmediately(clearingKey: "fleet", version: seq, apply)
            } else {
                scrollGate.applyOrDefer(key: "fleet", scope: holdScope, version: seq, apply)
            }
        } catch {
            if usage && started == epoch { usageTiles = [] }
            return
        }
        for run in runs where started == epoch && store.runBox(run).diff.value != nil {
            if let task = store.fleet.byRun[run]?.taskId {
                await loadLiveRunDiff(runId: run, taskId: task, quiet: true)
            }
        }
    }

    func loadLiveRunDiff(runId: Int, taskId: String, quiet: Bool = false) async {
        let started = epoch, demo = isDemoMode, holdScope = currentScrollScope
        let seq = nextReadSequence()
        let box = store.runBox(runId)
        if !quiet { _ = box.setDiffPhase(.loading) }
        do {
            let live = try await fetch { try await $0.liveRunDiff(runId: runId) }
            guard started == epoch, demo == isDemoMode else { return }
            let immediate = !quiet || box.diff.phase != .loaded || box.diff.value?.excludingProgress != live.excludingProgress
            let apply: @MainActor () -> Void = { [weak self] in
                guard let self, started == self.epoch, demo == self.isDemoMode else { return }
                let changed = self.store.runBox(runId).setDiff(Loadable(value: live, phase: .loaded))
                self.noteSuccess(changed: changed)
            }
            if immediate {
                scrollGate.applyImmediately(clearingKey: "runDiff:\(runId)", version: seq, apply)
            } else {
                scrollGate.applyOrDefer(key: "runDiff:\(runId)", scope: holdScope, version: seq, apply)
            }
        } catch {
            guard started == epoch, demo == isDemoMode else { return }
            scrollGate.applyFailure(key: "runDiff:\(runId)", version: seq) {
                let box = store.runBox(runId)
                box.setDiffPhase(failurePhase(error, keeping: box.diff))
            }
        }
    }

    func pauseTask(taskId: String, run: Int) async throws -> TaskPauseResumeResult {
        guard canRunActions, let owner = actOwner() else { throw OfflineError() }
        let source = owner.source
        let res = try await ActionRetry.run(WorkAction.pause(task: taskId, run: run), keys: owner.workKeys) { key in
            try await source.pauseTask(TaskPauseRequest(task: taskId, run: run, idempotencyKey: key))
        }
        if owns(owner.ticket, owner.session) {
            await loadLiveFleet(afterAction: true)
            await loadTask(taskId, quiet: true, changed: true)
        }
        return res
    }

    func resumeLiveTask(taskId: String, run: Int) async throws -> TaskPauseResumeResult {
        guard canRunActions, let owner = actOwner() else { throw OfflineError() }
        let source = owner.source
        let res = try await withWorkProof {
            try await ActionRetry.run(WorkAction.liveResume(task: taskId, run: run), keys: owner.workKeys) { key in
                try await source.resumeLiveTask(TaskPauseRequest(task: taskId, run: run, idempotencyKey: key))
            }
        }
        if owns(owner.ticket, owner.session) {
            await loadLiveFleet(afterAction: true)
            await loadTask(taskId, quiet: true, changed: true)
        }
        return res
    }

    func refreshPasskeyStatus() async {
        let started = epoch, demo = isDemoMode
        if demo || isDebugFrozen { return }
        guard connection == .connected, let ticket = sessions.ticket(), let session = sessions.current(ticket) else { return }
        await sessions.payOwedLock(session) { try await $0.source.passkeyLock().confirmsLocked }
        guard isCurrent(ticket, session) else { return }
        let revision = lockRevision
        if let status = try? await session.source.passkeyStatus(), !session.lockOwed, revision == lockRevision, started == epoch, demo == isDemoMode, isCurrent(ticket, session) {
            passkeyStatus = status
        }
    }

    var onlyWhenNeeded = UserDefaults.standard.bool(forKey: "toolroll.onlyWhenNeeded") {
        didSet {
            UserDefaults.standard.set(onlyWhenNeeded, forKey: "toolroll.onlyWhenNeeded")
            pushPreferencePending = true
            Task { await syncPushTokens() }
        }
    }
    var notificationPreferences = NotificationStatePreferences.load() {
        didSet { notificationPreferences.save() }
    }
    var pushPreferencePending = false
    private var alertRegistration: MacSessions.Ticket?
    var alertsRegistered: Bool {
        connection == .connected && isCurrent(alertRegistration)
    }

    func resetAlertRegistration() {
        alertRegistration = nil
    }

    func sendPushRegistration(_ request: PushRegisterRequest) async {
        guard !isDemoMode, !isDebugFrozen, connection == .connected else { return }
        guard macFeatures?.contains(PushFeature.registerFlag) == true else { return }
        guard let ticket = sessions.ticket(), let session = sessions.current(ticket) else { return }
        if request.kind == .liveactivity && request.action == .register && macs.count != 1 { return }
        var request = request
        let alert = request.kind == .alert && request.action == .register
        if alert { request.onlyWhenNeeded = onlyWhenNeeded }
        let result = try? await session.source.registerPushToken(request)
        if alert, sessions.current(ticket) != nil, request.onlyWhenNeeded == onlyWhenNeeded,
           CompanionPushCoordinator.shared.isCurrent(request) {
            let registered = result?.ok == true && result?.registered == true && result?.kind == "alert"
            alertRegistration = registered ? ticket : nil
            pushPreferencePending = !registered || (result?.onlyWhenNeeded ?? false) != onlyWhenNeeded
        }
    }

    func syncPushTokens() async {
        guard !isDemoMode, !isDebugFrozen, connection == .connected else { return }
        guard macFeatures?.contains(PushFeature.registerFlag) == true else { return }
        guard let ticket = sessions.ticket() else { return }
        let push = CompanionPushCoordinator.shared
        let requests = await push.pendingRegistrations()
        for request in requests {
            guard isCurrent(ticket), !Task.isCancelled else { return }
            guard push.isCurrent(request) else { continue }
            await sendPushRegistration(request)
        }
    }

    func approvalsUnlockedUntil(now: Date) -> Date? {
        if isLoginOnlyPasskeys { return .distantFuture }
        guard !alwaysAsk, sessions.active?.lockOwed != true, let until = RelativeTime.date(passkeyStatus?.freshUntil), until > now else { return nil }
        return until
    }

    func expireApprovals(through deadline: Date) {
        guard let until = RelativeTime.date(passkeyStatus?.freshUntil), until <= deadline else { return }
        if case .unlocked = approvalsAccess { approvalsAccess = nil }
        passkeyStatus = passkeyStatus?.with(freshUntil: nil)
        Task { await reloadDecisions() }
    }

    private func clearApprovalState() {
        taskNotices = [:]
        noticeClear.values.forEach { $0.cancel() }
        noticeClear = [:]
        outcomeUnknownMessage = nil
        passkeyMessage = nil
        signingWording = nil
        demoDoneTasks = []
        putAsideTasks = []
        approvalsAccess = nil
        unlockProblem = nil
        approvalsSetup = nil
        workProject = nil
        workProjectChoices = []
    }

    @discardableResult
    func enrollPasskey() async -> Bool {
        guard !actionInFlight else { return false }
        passkeyMessage = nil
        guard !isDemoMode, !isDebugFrozen else {
            passkeyMessage = .init(isError: false, text: "The demo already has a passkey.")
            return false
        }
        guard canRunActions else {
            passkeyMessage = .init(isError: true, text: "Can't reach your Mac. Connect to set up a passkey.")
            return false
        }
        guard let ticket = sessions.ticket(), let session = sessions.current(ticket) else { return false }
        actionInFlight = true
        defer { actionInFlight = false }
        do {
            let begin = try await session.source.passkeyRegisterBegin()
            guard isCurrent(ticket, session) else { return false }
            let reg: PasskeyManager.RegistrationOutput
            do {
                presentingSystemUI = true
                defer { presentingSystemUI = false }
                reg = try await passkeyManager.register(
                    challengeB64Url: begin.challenge,
                    rpId: begin.rp.id,
                    userIdB64Url: begin.user.id,
                    userName: begin.user.displayName
                )
            } catch let error as PasskeyManager.PasskeyError {
                throw error.approvalError
            }
            let label = CompanionDeviceName.sanitized(deviceName) ?? CompanionDeviceName.current
            guard isCurrent(ticket, session) else { throw CompanionMacRoutingError.notActive }
            _ = try await session.source.passkeyRegisterFinish(
                challenge: begin.challenge,
                credentialId: reg.credentialId,
                clientDataJSON: reg.clientDataJSON,
                attestationObject: reg.attestationObject,
                label: label
            )
            guard isCurrent(ticket, session) else { return false }
            await refreshPasskeyStatus()
            guard isCurrent(ticket, session) else { return false }
            passkeyMessage = .init(isError: false, text: "Passkey added. You can approve from this \(CompanionDeviceName.current).")
            return true
        } catch let routing as CompanionMacRoutingError {
            guard isCurrent(ticket, session) else { return false }
            passkeyMessage = .init(isError: true, text: routing.message)
            return false
        } catch {
            guard isCurrent(ticket, session) else { return false }
            if let failure = ApprovalCopy.failure(error, verb: .approve) {
                passkeyMessage = .init(isError: true, text: failure.message)
            }
            return false
        }
    }

    @discardableResult
    func lockPasskeyApprovals() async -> Bool {
        liveTerminals.activeSurface?.lockInput()
        guard !actionInFlight else { return false }
        passkeyMessage = nil
        if isDemoMode || isDebugFrozen {
            passkeyStatus = passkeyStatus?.with(freshUntil: nil)
            if case .unlocked = approvalsAccess { approvalsAccess = nil }
            return true
        }
        oweLock()
        guard canRunActions else {
            passkeyMessage = .init(isError: true, text: "Locked here. Your Mac will lock when it reconnects.")
            return false
        }
        guard let ticket = sessions.ticket(), let session = sessions.current(ticket) else { return false }
        actionInFlight = true
        defer { actionInFlight = false }
        let locked = await sessions.payOwedLock(session) { try await $0.source.passkeyLock().confirmsLocked }
        guard isCurrent(ticket, session) else { return locked }
        passkeyStatus = passkeyStatus?.with(freshUntil: nil)
        if case .unlocked = approvalsAccess { approvalsAccess = nil }
        guard locked else {
            passkeyMessage = .init(isError: true, text: "Couldn't confirm approvals are locked on your Mac. They'll be locked when it answers; approvals ask for your passkey until then.")
            return false
        }
        await refreshPasskeyStatus()
        Task { await reloadDecisions() }
        return true
    }

    func needsUnlock(_ session: MacSession) async -> Bool {
        let safe = await windowSafe(session)
        return alwaysAsk || !safe
    }

    func windowSafe(_ session: MacSession?) async -> Bool {
        guard let session, !isDemoMode, !isDebugFrozen else { return true }
        return await sessions.settleLock(session) { try await $0.source.passkeyLock().confirmsLocked }
    }

    var approvalsNeedPasskey: Bool {
        !isDemoMode && !isLoginOnlyPasskeys && isPaired && connection == .connected && passkeyStatus?.registered == false && approvalsSetup == nil
    }

    func turnOnApprovals() async {
        guard let step = approvalsSetup, step != .running else { return }
        approvalsSetup = .running
        let ok = await enrollPasskey()
        guard approvalsSetup == .running else { return }
        if ok {
            approvalsReadyCount += 1
            refreshTick += 1
            await refreshPasskeyStatus()
            guard approvalsSetup == .running else { return }
            if let policy = passkeyStatus?.policy {
                approvalsSetup = .choosePolicy(policy.source == "phone" ? policy.minutes : PhoneApprovalPolicy.defaultMinutes, problem: nil)
            } else {
                approvalsSetup = nil
            }
        } else if let message = passkeyMessage, message.isError {
            approvalsSetup = .failed(message.text)
        } else {
            approvalsSetup = .offer
        }
    }

    func skipApprovalsSetup() {
        guard approvalsSetup != .running else { return }
        approvalsSetup = nil
        passkeyMessage = nil
    }

    private struct ApprovalOutcome {
        let result: ApprovalResult
        let source: any CompanionDataSource
        let workKeys: ActionKeyLedger<WorkAction>
        let ticket: MacSessions.Ticket?
        let session: MacSession?
        let demo: Bool
    }

    private func isApprovalOriginCurrent(_ outcome: ApprovalOutcome) -> Bool {
        if outcome.demo { return isDemoMode || isDebugFrozen }
        guard !isDemoMode && !isDebugFrozen, let session = outcome.session else { return false }
        return isCurrent(outcome.ticket, session)
    }

    @discardableResult
    func perform(_ intent: ApprovalIntent, shownTerms: ApprovalTerms? = nil, on page: String? = nil) async -> Bool {
        await performApprovalResult(intent, shownTerms: shownTerms, on: page) != nil
    }

    private func performApprovalResult(_ intent: ApprovalIntent, shownTerms: ApprovalTerms? = nil, on page: String? = nil) async -> ApprovalOutcome? {
        guard !actionInFlight else { return nil }
        let task = page ?? intent.task
        setNotice(nil, for: task)
        outcomeUnknownMessage = nil
        guard canRunActions else {
            setNotice(.init(kind: .failed, text: "Approvals are paused until your Mac is back. Nothing is queued."), for: task)
            return nil
        }
        let demo = isDemoMode || isDebugFrozen
        let ticket = sessions.ticket()
        let session = demo ? nil : sessions.current(ticket)
        guard demo || session != nil else { return nil }
        actionInFlight = true
        defer { actionInFlight = false }
        let source: any CompanionDataSource = session?.source ?? demoSource
        let approvalKeys = session?.approvals ?? demoApprovals
        let workKeys = session?.workKeys ?? demoWorkKeys
        let life = lifecycle, asked = isLoginOnlyPasskeys ? false : alwaysAsk
        func relockIfLeft() async {
            guard !isLoginOnlyPasskeys, let session, asked || alwaysAsk || Task.isCancelled || life != lifecycle || !isCurrent(ticket, session) else { return }
            await relockAfterLeaving(session, ticket: ticket)
        }
        do {
            let result: ApprovalResult
            do {
                let safe = isLoginOnlyPasskeys ? true : await windowSafe(session)
                let live = isLoginOnlyPasskeys ? false : (alwaysAsk || !safe)
                result = try await ApprovalRunner.run(intent, source: source, keys: approvalKeys, alwaysAsk: live) { challenge in
                    try await self.changeProof(challenge, session: session, demo: demo)
                }
            } catch {
                await relockIfLeft()
                throw error
            }
            await relockIfLeft()
            approvalKeys.settle(intent, error: nil)
            if demo { demoDoneTasks.insert(task) }
            let outcome = ApprovalOutcome(
                result: result,
                source: source,
                workKeys: workKeys,
                ticket: ticket,
                session: session,
                demo: demo
            )
            guard isApprovalOriginCurrent(outcome) else { return outcome }
            setNotice(.init(kind: .confirmed, text: ApprovalCopy.confirmation(result), at: Date()), for: task, clearAfter: .seconds(8))
            if !demo { await refreshAfterAction(task) }
            return outcome
        } catch {
            approvalKeys.settle(intent, error: error)
            guard demo || isCurrent(ticket, session!) else { return nil }
            if !demo { await refreshAfterAction(task) }
            guard demo || isCurrent(ticket, session!) else { return nil }
            guard let failure = ApprovalCopy.failure(error, verb: intent.verb) else { return nil }
            switch failure.kind {
            case .changed:
                setNotice(.init(kind: .changed, text: failure.message, shownTerms: shownTerms), for: task)
            case .outcomeUnknown:
                outcomeUnknownMessage = failure.message
            case .failed:
                setNotice(.init(kind: .failed, text: failure.message), for: task)
            }
            return nil
        }
    }

    var decideDeckState: Loadable<DecideDeckResponse> { store.decideDeck.state }
    @ObservationIgnored private var deckPages = 1

    var decksFollowList: Bool { usesDemoData || macFeatures?.contains(DecideDeckQuery.flag) == true }
    var showsDeck: Bool { workProject == nil || decksFollowList }

    private struct DeckTicket: Hashable {
        let epoch: Int, demo: Bool, project: String?, order: NeedsOrder
        let pairing: String?, generation: Int
    }
    private struct DeckRead: Hashable {
        let ticket: DeckTicket
        let pages: Int
    }
    private struct DeckStamp: Equatable {
        let live, refresh, mutation: Int
        let needs: Int?
    }
    @ObservationIgnored private var deckGeneration = 0
    @ObservationIgnored private var deckMutation = 0
    private let deckReads = CompanionReadFlights<DeckRead, DeckStamp>()
    private var deckTicket: DeckTicket { DeckTicket(epoch: epoch, demo: isDemoMode, project: workProject?.id, order: needsOrder, pairing: chatScope, generation: deckGeneration) }

    func isArchiving(_ card: DecideCard) -> Bool {
        let pending = archiveVisibility.pending
        return !pending.isEmpty && (card.listIds.contains(where: pending.contains) || pending.contains("ask:" + card.id + ":" + (card.at ?? "")))
    }

    func setAway(_ cards: [DecideCard]) {
        guard store.setAway(cards, demo: usesDemoData), workProject == nil, isActive, !usesDemoData, !isDebugFrozen, store.counts.alertBadge != nil else { return }
        CompanionPushCoordinator.shared.badgeWriter.submit(store.counts.visibleUnread)
    }

    func badge(pushed count: Int) -> Int { max(0, count - store.away.filter { $0.seen != true }.count) }

    private func readPutOff() {
        guard !usesDemoData, store.decideDeck.state.value == nil, store.decideDeck.state.phase == .idle else { return }
        decisions.follow(chatScope)
        guard decisions.hasPutOff else { return }
        Task { await loadDecideDeck(quiet: true) }
    }

    func loadMoreDecisions() async {
        guard decksFollowList, store.decideDeck.state.value?.nextCursor != nil else { return }
        let before = deckPages
        deckPages += 1
        if await !loadDecideDeck(quiet: true), deckPages == before + 1 { deckPages = before }
    }

    func reloadDecisions() async {
        if decideDeckState.value != nil { await loadDecideDeck(quiet: true, changed: true) }
    }

    @discardableResult
    func loadDecideDeck(quiet: Bool = false, changed: Bool = false) async -> Bool {
        let key = DeckRead(ticket: deckTicket, pages: deckPages)
        if changed { deckMutation &+= 1 }
        let stamp = DeckStamp(live: liveWorkTick, refresh: refreshTick, mutation: deckMutation, needs: needsCount)
        return await deckReads.request(key, revision: stamp) { [self] in
            guard key.ticket == deckTicket, key.pages == deckPages else { return false }
            return await readDecideDeck(key, stamp: stamp, quiet: quiet)
        }.value
    }

    private func readDecideDeck(_ key: DeckRead, stamp: DeckStamp, quiet: Bool) async -> Bool {
        let started = key.ticket
        let asked = decksFollowList ? DecideDeckQuery(project: started.project, order: started.order) : DecideDeckQuery()
        let seq = nextReadSequence()
        if !quiet { _ = store.decideDeck.setPhase(.loading) }
        do {
            let deck = try await asked.read(pages: key.pages) { [self] page in
                guard started == deckTicket else { throw CancellationError() }
                return try await fetch { try await $0.decideDeck(page) }
            }
            guard started == deckTicket, key.pages == deckPages, stamp.mutation == deckMutation else { return false }
            let apply: @MainActor () -> Void = { [weak self] in
                guard let self, started == self.deckTicket else { return }
                let changed = self.store.decideDeck.set(Loadable(value: deck, phase: .loaded))
                self.decisions.follow(self.chatScope)
                self.decisions.recount()
                self.noteSuccess(changed: changed)
            }
            scrollGate.applyImmediately(clearingKey: "decideDeck", version: seq, apply)
            return true
        } catch {
            guard started == deckTicket else { return false }
            if DecideDeckPolicy.endsAccess(error) {
                clearDeck()
                _ = store.decideDeck.setPhase(.failed(loadFailureMessage(error)))
            } else if !quiet || store.decideDeck.state.phase == .loading {
                _ = store.decideDeck.setPhase(failurePhase(error, keeping: store.decideDeck.state))
            }
            return false
        }
    }

    private func clearDeck() {
        deckGeneration &+= 1
        decisions.takeBack()
        deckPages = 1
        store.decideDeck.clear()
        decisions.recount()
    }

    func dismissHarnessProblem(needId: String) async -> (ok: Bool, message: String) {
        guard needId.hasPrefix("harness-problem:"),
              let id = Int(needId.dropFirst("harness-problem:".count)),
              id > 0 else {
            return (false, "Missing harness problem id.")
        }
        return await dismissHarnessProblem(id: id, idempotencyKey: UUID().uuidString.lowercased())
    }

    func dismissHarnessProblem(id: Int, idempotencyKey: String) async -> (ok: Bool, message: String) {
        guard let owner = actOwner() else { return (false, "Your Mac isn't connected.") }
        let request = HarnessProblemDismissRequest(id: id, idempotencyKey: idempotencyKey)
        let result = await request.submit(using: owner.source.dismissHarnessProblem)
        guard result.ok else { return result }
        await loadInbox(.needsYou, quiet: true)
        await loadDecideDeck(quiet: true, changed: true)
        return result
    }

    @ObservationIgnored private let deckKeys = ActionKeyLedger<DecideAct>()

    private func deckFailure(_ error: Error) -> DecideOutcome {
        if error is CancellationError { return .refused("Nothing was sent.") }
        if ApprovalKeyLedger.outcomeUnknownToPhone(error) { return .unknown }
        return .refused((error as? CompanionRPCError)?.message ?? (error as? ApprovalLocalRefusal)?.message ?? loadFailureMessage(error))
    }

    private func deckOutcome(_ ok: Bool, task: String, waiting: String?, done: String, failed: String) async -> DecideOutcome {
        await loadDecideDeck(quiet: true, changed: true)
        if ok { return .done(done) }
        if waiting != nil { return .unknown }
        if outcomeUnknownMessage != nil { outcomeUnknownMessage = nil; return .unknown }
        return .refused(taskNotices[task]?.text ?? failed)
    }

    func executeDeckChoice(card: DecideCard, choice: DecideChoice, scope: String, note: String? = nil) async -> DecideOutcome {
        guard !choice.destructive else { return .refused("Destructive actions can't be sent from the deck.") }
        guard scope == chatScope, let owner = actOwner() else { return .refused(DecideAnswers.takenBack) }
        guard canRunActions || isDemoMode else { return .refused("Your Mac isn't connected. Nothing was sent.") }
        let act = DecideAct(scope: scope, card: card, choice: choice, note: note)
        let clean = FeedbackNote(note ?? "").text

        func send(_ done: String, _ work: @escaping (String) async throws -> Void) async -> DecideOutcome {
            await finish(done) {
                try await ActionRetry.run(act, keys: self.deckKeys) { key in
                    guard self.owns(owner.ticket, owner.session) else { throw CompanionMacRoutingError.notActive }
                    try await work(key)
                }
            }
        }
        func finish(_ done: String, _ run: () async throws -> Void) async -> DecideOutcome {
            do {
                try await run()
                await loadDecideDeck(quiet: true, changed: true)
                return .done(done)
            } catch {
                await loadDecideDeck(quiet: true, changed: true)
                return deckFailure(error)
            }
        }

        switch choice.actKind {
        case "approve-plan":
            guard card.kind != "release", let taskId = choice.taskId, let digest = choice.digest else { return .refused("Open the card to approve this.") }
            let ok = await perform(.approve(task: taskId, digest: digest))
            return await deckOutcome(ok, task: taskId, waiting: nil, done: "Approved.", failed: "Approval was not completed.")

        case "accept-result":
            guard let taskId = choice.taskId, let digest = choice.digest else { return .refused("Open the card to accept this result.") }
            let ok = await perform(.accept(task: taskId, runId: choice.runId, receiptDigest: digest, note: nil, publish: false))
            return await deckOutcome(ok, task: taskId, waiting: nil, done: "Accepted.", failed: "Result was not accepted.")

        case "replan":
            guard let taskId = choice.taskId else { return .refused("Missing task id.") }
            guard !clean.isEmpty else { return .refused("Write a short note explaining what should change.") }
            let action = WorkAction.replan(task: taskId, note: clean)
            let ok = await runWorkControl(task: taskId, action: action, confirmMessage: "Sent back for a new plan.") { source, key in
                _ = try await source.replanTask(TaskReplanRequest(task: taskId, note: clean, idempotencyKey: key))
            }
            return await deckOutcome(ok, task: taskId, waiting: owner.workKeys.pendingKey(for: action), done: "Sent back for a new plan.", failed: "Couldn't send back this plan.")

        case "send-back-result":
            guard let taskId = choice.taskId, let runId = choice.runId else { return .refused("Open the result to send it back.") }
            guard !clean.isEmpty else { return .refused("Write a short note explaining what should change.") }
            let outcome = await send("Sent back for revision.") { key in
                _ = try await self.withWorkProof {
                    try await owner.source.reviseTask(
                        TaskReviseRequest(task: taskId, run: runId, source: choice.source ?? "", comments: [], note: clean, idempotencyKey: key)
                    )
                }
            }
            if case .done = outcome, !isDemoMode, owns(owner.ticket, owner.session) { await refreshAfterAction(taskId) }
            return outcome

        case "answer-decision":
            guard let taskId = choice.taskId, let decisionId = choice.decisionId, let optionId = choice.optionId else { return .refused("Open the question to answer.") }
            let words = clean.isEmpty ? nil : note?.trimmingCharacters(in: .whitespacesAndNewlines)
            let ok = await answerDecision(taskId: taskId, decisionId: decisionId, choice: optionId, label: choice.label, note: words, confirm: false)
            return await deckOutcome(ok, task: taskId, waiting: owner.workKeys.pendingKey(for: .answer(decision: decisionId, choice: optionId, note: words, confirm: false)),
                                     done: "Answered: \(choice.label).", failed: "Couldn't save your answer.")

        case "allow-step", "deny-step":
            return await answerStep(card: card, choice: choice, note: note, act: act)

        case "merge":
            guard let taskId = choice.taskId, let run = choice.runId, choice.digest != nil, choice.source != nil, choice.optionId != nil else { return .refused("Open the result to merge it.") }
            do {
                let prepared = try await prepareFinish(.ship(task: taskId, runId: run, anyway: false))
                guard owns(owner.ticket, owner.session) else { return .refused(DecideAnswers.takenBack) }
                guard choice.mergesExactly(prepared.terms) else {
                    await loadDecideDeck(quiet: true, changed: true)
                    return .refused(DecideDeckPolicy.changed)
                }
                let outcome = await confirmFinish(prepared)
                await loadDecideDeck(quiet: true, changed: true)
                switch outcome {
                case .done: return .done("Merged.")
                case .cancelled: return .refused("Not merged.")
                case .failed(let failure): return failure.kind == .outcomeUnknown ? .unknown : .refused(failure.message)
                }
            } catch {
                return .refused((error as? ApprovalLocalRefusal)?.message ?? loadFailureMessage(error))
            }

        case "unhold-task":
            guard let taskId = choice.taskId, let hold = choice.holdId, let cards = try? await owner.source.taskSteps(task: taskId), owns(owner.ticket, owner.session)
            else { return .refused("Couldn’t check this hold. Try again.") }
            guard cards.scopedHolds == true else {
                openUpdateRoute(.updates)
                return .refused("Check for updates before releasing this hold.")
            }
            guard cards.task.id == taskId, cards.scopedRelease?.id == hold, cards.held?.id == hold else { return .refused("This hold changed. Review the task again.") }
            let ok = await unholdTask(taskId: taskId, holdId: hold)
            return await deckOutcome(ok, task: taskId, waiting: owner.workKeys.pendingKey(for: .unhold(task: taskId, hold: hold)), done: "Hold released.", failed: "Couldn't release the hold.")

        case "retry-task":
            guard let taskId = choice.taskId else { return .refused("Missing task id.") }
            let ok = await requeueTask(taskId: taskId, run: choice.runId, digest: choice.digest, note: nil)
            return await deckOutcome(ok, task: taskId, waiting: owner.workKeys.pendingKey(for: .requeue(task: taskId, run: choice.runId, digest: choice.digest, note: nil)), done: "Retrying build.", failed: "Couldn't retry the build.")

        case "roadmap-move":
            guard let itemId = choice.roadmapItemId, let targetCol = choice.targetColumnId else { return .refused("Missing target column.") }
            return await send("Moved to \(choice.label).") { key in
                _ = try await owner.source.roadmapMove(
                    CompanionRoadmapMoveRequest(itemId: itemId, columnId: targetCol, version: choice.roadmapVersion, idempotencyKey: key)
                )
            }

        case "roadmap-archive":
            guard let itemId = choice.roadmapItemId else { return .refused("Missing Roadmap item id.") }
            return await send("Archived from Inbox.") { key in
                _ = try await owner.source.roadmapArchive(
                    CompanionRoadmapArchiveRequest(itemId: itemId, version: choice.roadmapVersion, fromSwipe: true, idempotencyKey: key)
                )
            }

        case "dismiss-harness-problem":
            let problemId: Int? = choice.incidentId ?? (card.id.hasPrefix("harness-problem:") ? Int(card.id.dropFirst("harness-problem:".count)) : nil)
            guard let problemId, problemId > 0 else { return .refused("Missing harness problem id.") }
            let outcome = await send("Dismissed.") { key in
                let reply = try await owner.source.dismissHarnessProblem(HarnessProblemDismissRequest(id: problemId, idempotencyKey: key))
                guard reply.ok, reply.id == problemId else { throw ApprovalLocalRefusal("Couldn't dismiss this report. Try again.") }
            }
            if case .done = outcome { await loadInbox(.needsYou, quiet: true) }
            return outcome

        case "roadmap-promote":
            guard let itemId = choice.roadmapItemId else { return .refused("Missing Roadmap item id.") }
            let outcome = await finish("Created unapproved task.") {
                try await ActionRetry.run(act, keys: self.deckKeys) {
                    let preview = try await owner.source.roadmapPromotePreview(itemId: itemId, repo: choice.digest ?? card.repo)
                    guard let repo = preview.repo, !repo.isEmpty else { throw ApprovalLocalRefusal("Open this item in Roadmap and choose a project under Turn into task.") }
                    if let expected = choice.roadmapVersion, preview.itemVersion != expected {
                        throw ApprovalLocalRefusal("This Roadmap item changed. Review it again before turning it into a task.")
                    }
                    return (preview, repo)
                } work: { (key: String, asked: (RoadmapPromotePreviewResponse, String)) in
                    guard self.owns(owner.ticket, owner.session) else { throw CompanionMacRoutingError.notActive }
                    let (preview, repo) = asked
                    _ = try await owner.source.roadmapPromote(
                        CompanionRoadmapPromoteRequest(
                            itemId: itemId,
                            itemVersion: preview.itemVersion,
                            proposalDigest: preview.proposalDigest,
                            repo: repo,
                            title: preview.title,
                            goal: preview.goal,
                            acceptance: preview.acceptance,
                            planning: preview.planning,
                            deliverable: preview.deliverable,
                            checks: preview.checks,
                            allowAdditionalTask: preview.allowAdditionalTask,
                            idempotencyKey: key
                        )
                    )
                }
            }
            if case .done = outcome { await loadInbox(.needsYou, quiet: true) }
            return outcome

        default:
            return .refused("Open the card to finish this decision.")
        }
    }

    private func answerStep(card: DecideCard, choice: DecideChoice, note: String?, act: DecideAct) async -> DecideOutcome {
        let allow = choice.actKind == "allow-step"
        guard case .direct(let chat) = CompanionPushWithdrawal.route(from: ["url": card.href]), card.id.hasPrefix("turbo:"),
              let id = Int(card.id.dropFirst("turbo:".count)), let digest = choice.digest else { return .refused("Open the chat to answer.") }
        let request: TurboRequest
        if let shown = card.request, shown.id == id, shown.digest == digest { request = shown }
        else { request = TurboRequest(id: id, digest: digest, title: card.title, reason: "", detail: "", hidden: true, askedAt: "") }
        guard !allow || request.displayInput != nil else { return .refused("Open the chat to read the whole request.") }
        let demo = usesDemoData, ticket = sessions.ticket(), asked = alwaysAsk
        let session = demo ? nil : sessions.current(ticket)
        guard demo || session != nil else { return .refused("Your Mac isn’t connected. Nothing was sent.") }
        do {
            try beginPhoneWrite()
            defer { finishPhoneWrite(session, ticket: ticket, asked: asked) }
            try await TurboAction.answer(request, allow ? .allow : .deny).perform(unlocked: {
                if demo { return true }
                guard await self.windowSafe(session), !self.alwaysAsk, session?.lockOwed != true else { return false }
                return self.approvalsUnlockedUntil(now: Date()) != nil
            }, unlock: {
                guard let session, self.isCurrent(ticket, session) else { throw CompanionMacRoutingError.notActive }
                if self.supportsPhoneActs {
                    guard await self.windowSafe(session) else { throw CancellationError() }
                } else {
                    try await self.unlockApprovalsNow(ticket: ticket, session: session)
                }
            }, send: { answer in
                if demo { try await self.demoSource.directTurbo(chat, action: answer); return }
                guard let session, self.isCurrent(ticket, session) else { throw CompanionMacRoutingError.notActive }
                try await session.source.directTurbo(chat, action: answer)
            })
        } catch {
            await loadDecideDeck(quiet: true, changed: true)
            return deckFailure(error)
        }
        var said = allow ? "Allowed once." : "Not allowed."
        if !allow, let note = FeedbackNote(note ?? "").optionalText {
            do {
                try await ActionRetry.run(act, keys: deckKeys) { key in
                    guard demo || session.map({ self.isCurrent(ticket, $0) }) == true else { throw CompanionMacRoutingError.notActive }
                    let source: any CompanionDataSource = session?.source ?? self.demoSource
                    _ = try await source.directSend(chat, message: note, key: key, asking: nil)
                }
            } catch {
                said = ApprovalKeyLedger.outcomeUnknownToPhone(error) ? "The step wasn’t allowed. Your message may not have been sent. Check the chat."
                    : "The step wasn’t allowed, but your message wasn’t sent. Send it in the chat."
                await loadDecideDeck(quiet: true, changed: true)
                return .done(said, tell: true)
            }
        }
        await loadDecideDeck(quiet: true, changed: true)
        await loadInbox(.needsYou, quiet: true)
        return .done(said)
    }

    func declineFromDeck(card: DecideCard, scope: String) async -> DecideOutcome {
        guard case let .decline(task, note)? = card.declineAction, scope == chatScope, let owner = actOwner() else { return .refused(DecideAnswers.takenBack) }
        await loadSteps(task, quiet: true)
        guard owns(owner.ticket, owner.session) else { return .refused(DecideAnswers.takenBack) }
        guard let cards = steps(task).value, let terms = cards.waitingTerms, cards.liveRun == nil,
              card.mainChoice?.actKind != "approve-plan" || card.mainChoice?.digest == terms.key else { return .refused(DecideDeckPolicy.changed(card)) }
        let ok = await declineDecision(taskId: task, cards: cards, note: note)
        return await deckOutcome(ok, task: task, waiting: owner.workKeys.pendingKey(for: .decline(task: task, note: FeedbackNote(note ?? "").optionalText)),
                                 done: "Declined.", failed: "Couldn’t decline this plan.")
    }

    var workKeys: ActionKeyLedger<WorkAction> {
        if isDemoMode || isDebugFrozen { return demoWorkKeys }
        return sessions.active?.workKeys ?? demoWorkKeys
    }

    func sessionTicket() -> MacSessions.Ticket? { sessions.ticket() }

    func isCurrent(_ ticket: MacSessions.Ticket?) -> Bool { sessions.current(ticket) != nil }

    func respond(_ response: TaskResponse, on page: String) async -> Bool {
        guard !actionInFlight, steps(page).value?.task.id == response.task else { return false }
        guard !usesDemoData else {
            setNotice(.init(kind: .failed, text: "This is a demo. Nothing was sent."), for: page)
            return false
        }
        guard canRunActions, let ticket = sessions.ticket(), let session = sessions.current(ticket) else {
            setNotice(.init(kind: .failed, text: "You’re offline. Nothing was sent."), for: page)
            return false
        }
        actionInFlight = true
        let asked = alwaysAsk
        defer { finishPhoneWrite(session, ticket: ticket, asked: asked) }
        clearNotice(for: page)
        outcomeUnknownMessage = nil
        do {
            try await session.submissions.submit(response, allowSession: { !self.alwaysAsk && !session.lockOwed }, challenge: {
                let request = try await session.source.taskChallenge(response)
                guard isCurrent(ticket, session) else { throw CompanionMacRoutingError.notActive }
                guard response.matches(request) else { throw ApprovalLocalRefusal("The task changed. Review it again.") }
                return request
            }, confirm: { challenge in
                guard self.isCurrent(ticket, session), self.isActive, !Task.isCancelled else { throw CancellationError() }
                return try await self.changeProof(challenge, session: session, demo: false)
            }) { signed in
                guard isCurrent(ticket, session), isActive, !Task.isCancelled else { throw CancellationError() }
                do {
                    try await fetch(ticket) { _ in
                        try await session.source.respond(response, challenge: signed.challenge, assertion: signed.assertion, key: signed.key)
                    }
                } catch is OfflineError {
                    throw CompanionConnectionError.closed
                }
            }
            guard isCurrent(ticket, session) else { return false }
            if response.action == "release-hold" { setNotice(.init(kind: .confirmed, text: "Hold released.", at: Date()), for: page, clearAfter: .seconds(8)) }
            await refreshAfterAction(page)
            return isCurrent(ticket, session)
        } catch {
            guard isCurrent(ticket, session) else { return false }
            await refreshAfterAction(page)
            guard isCurrent(ticket, session) else { return false }
            if let failure = ApprovalCopy.responseFailure(error) {
                if failure.kind == .outcomeUnknown { outcomeUnknownMessage = failure.message }
                else { setNotice(.init(kind: .failed, text: failure.message), for: page) }
            }
            return false
        }
    }

    @discardableResult
    func answerDecision(taskId: String, decisionId: Int, choice: String, label: String?, note: String?, confirm: Bool) async -> Bool {
        let clean = note?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? note?.trimmingCharacters(in: .whitespacesAndNewlines) : nil
        return await runWorkControl(task: taskId, action: .answer(decision: decisionId, choice: choice, note: clean, confirm: confirm),
                                    confirmMessage: label.map { "Answered: \($0)" } ?? "Answer sent.") { source, key in
            _ = try await source.answerDecision(DecisionAnswerRequest(decision: decisionId, choice: choice, note: clean, confirm: confirm ? true : nil, idempotencyKey: key))
        }
    }

    @discardableResult
    func unholdTask(taskId: String, holdId: Int?, on page: String? = nil) async -> Bool {
        await runWorkControl(task: page ?? taskId, action: .unhold(task: taskId, hold: holdId), confirmMessage: "Hold released. Back in queue.") { source, key in
            _ = try await source.unholdTask(TaskUnholdRequest(task: taskId, hold: holdId, idempotencyKey: key))
        }
    }

    func retryResult(_ cards: StepCards, on page: String) async {
        guard let ask = cards.resultAsk, let run = cards.review?.run, ask.run == run, steps(page).value == cards,
              ask.act == "review" || (ask.act == "checks" && cards.runChecks?.run == run),
              let kind = ask.act == "review" ? "review" : cards.runChecks?.level else { return }
        let task = cards.task.id
        _ = await runWorkControl(task: page, action: .resultRetry(task: task, run: run, kind: kind, ask: ask),
                                 confirmMessage: kind == "review" ? "Review queued." : "Checks queued.") { source, key in
            try await source.retryResult(task: task, run: run, kind: kind, ask: ask, key: key)
        }
    }

    @discardableResult
    func recoverTask(_ edit: TaskRecovery, on page: String) async -> Bool {
        guard steps(page).value?.recovery == edit.request else { return false }
        #if DEBUG
        if isDemoMode, page == CompanionDemoFixtures.reviewTask, edit.request.kind == "finding", debugPatches[page]?["findings"] != nil {
            if edit.request.finding == 2 { applyOneDebugState("decide-finding") }
            else { debugPatches[page] = nil }
            await loadSteps(page, quiet: true)
            return true
        }
        #endif
        return await runWorkControl(task: page, action: .recover(edit), confirmMessage: edit.request.confirmation) { source, key in
            try await source.recoverTask(edit, key: key)
        }
    }

    @discardableResult
    func requeueTask(taskId: String, run: Int?, digest: String?, note: String?, on page: String? = nil) async -> Bool {
        let trimmed = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        let clean = (trimmed?.isEmpty == false) ? trimmed : nil
        return await runWorkControl(task: page ?? taskId, action: .requeue(task: taskId, run: run, digest: digest, note: clean),
                                    confirmMessage: clean == nil ? "Retrying build." : "Retrying build with your note.") { source, key in
            _ = try await source.requeueTask(TaskRequeueRequest(task: taskId, run: run, digest: digest, note: clean, idempotencyKey: key))
        }
    }

    @discardableResult
    func planTaskAgain(taskId: String, incident: Int, on page: String? = nil) async -> Bool {
        await runWorkControl(task: page ?? taskId, action: .plan(task: taskId, incident: incident), confirmMessage: "Planning again.") { source, key in
            _ = try await source.planTaskAgain(TaskPlanAgainRequest(task: taskId, incident: incident, idempotencyKey: key))
        }
    }

    private var orderedWaitingTaskIds: [String] {
        let page = latestInbox(.needsYou).value ?? latestInbox(.all).value
        let rawRows = page?.rows ?? store.allLoadedRows
        let grouped = page?.groups
        let held = Set(grouped?.grouped ?? [])
        let first = (grouped?.groups ?? []).map(\.id)
        let waitingRows = rawRows.filter { $0.kind.isNeedsYou && !held.contains($0.id) && !demoDoneTasks.contains($0.id) }
        return first + NeedsEntry.sorted(tasks: waitingRows, asks: [], order: needsOrder).compactMap { entry in
            if case .task(let row) = entry { return row.id }
            return nil
        }
    }

    func nextWaiting(after taskId: String) async -> String? {
        if inbox(.needsYou).value == nil, !isOffline {
            await loadInbox(.needsYou, quiet: true)
        }
        let others = orderedWaitingTaskIds.filter { $0 != taskId }
        return others.first(where: { !putAsideTasks.contains($0) }) ?? others.first
    }

    func putAside(from taskId: String) async -> String? {
        if inbox(.needsYou).value == nil, !isOffline {
            await loadInbox(.needsYou, quiet: true)
        }
        let ids = orderedWaitingTaskIds
        let others = ids.filter { $0 != taskId }
        guard !others.isEmpty else { return nil }
        putAsideTasks.removeAll { $0 == taskId }
        putAsideTasks.append(taskId)
        let rotated: [String]
        if let index = ids.firstIndex(of: taskId) {
            rotated = (1..<ids.count).map { ids[(index + $0) % ids.count] }
        } else {
            rotated = others
        }
        if let unvisited = rotated.first(where: { !putAsideTasks.contains($0) }) {
            return unvisited
        }
        putAsideTasks = [taskId]
        return rotated.first
    }

    @discardableResult
    func approveAndBuild(taskId: String, terms: ApprovalTerms, note: String?) async -> Bool {
        let cleanNote = FeedbackNote(note ?? "").optionalText
        guard let outcome = await performApprovalResult(.approve(task: taskId, digest: terms.key, note: cleanNote), shownTerms: terms) else {
            return false
        }
        guard isApprovalOriginCurrent(outcome) else { return false }
        guard case .approved(let response, _) = outcome.result else { return true }
        actionInFlight = true
        let fallback = await ApprovalNoteFallback.run(
            taskId: taskId,
            note: cleanNote,
            response: response,
            source: outcome.source,
            workKeys: outcome.workKeys,
            canRunActions: { self.canRunActions },
            isOriginCurrent: { self.isApprovalOriginCurrent(outcome) },
            offlineMessage: loadFailureMessage(OfflineError()),
            formatError: { loadFailureMessage($0) }
        )
        actionInFlight = false
        switch fallback {
        case .droppedAfterSwitch:
            return false
        case .notNeeded:
            return isApprovalOriginCurrent(outcome)
        case .secondApproverNoteUnsaved:
            guard isApprovalOriginCurrent(outcome) else { return false }
            setNotice(.init(kind: .failed, text: "Vote recorded. Your note wasn't saved: a note is filed once the task is approved."), for: taskId)
            return false
        case .savedOnOriginalSession:
            guard isApprovalOriginCurrent(outcome) else { return false }
            if !outcome.demo { await loadTask(taskId, quiet: true, changed: true) }
            return isApprovalOriginCurrent(outcome)
        case .failedOnOriginalSession(let message):
            guard isApprovalOriginCurrent(outcome) else { return false }
            setNotice(.init(kind: .failed, text: "Approved, but couldn't save your note: \(message)"), for: taskId)
            return false
        }
    }

    @discardableResult
    func planDifferently(taskId: String, cards: StepCards, note: String?) async -> Bool {
        let cleanNote = FeedbackNote(note ?? "").optionalText
        if let stopped = cards.planStopped {
            if let cleanNote, canRunActions {
                guard let owner = actOwner() else {
                    setNotice(.init(kind: .failed, text: "Couldn't save your note: \(loadFailureMessage(OfflineError()))"), for: taskId)
                    return false
                }
                do {
                    _ = try await steerTask(taskId: taskId, run: nil, note: cleanNote, owner: owner)
                } catch CompanionMacRoutingError.notActive {
                    return false
                } catch {
                    guard owns(owner.ticket, owner.session) else { return false }
                    setNotice(.init(kind: .failed, text: "Couldn't save your note: \(loadFailureMessage(error))"), for: taskId)
                    return false
                }
                guard owns(owner.ticket, owner.session) else { return false }
            }
            return await planTaskAgain(taskId: taskId, incident: stopped.incident)
        }
        return await runWorkControl(
            task: taskId,
            action: .replan(task: taskId, note: cleanNote),
            confirmMessage: cleanNote == nil ? "Sent back to plan differently." : "Sent back to plan differently with your note."
        ) { source, key in
            _ = try await source.replanTask(TaskReplanRequest(task: taskId, note: cleanNote ?? "Plan this differently.", idempotencyKey: key))
        }
    }

    @discardableResult
    func declineDecision(taskId: String, cards: StepCards, note: String?) async -> Bool {
        let feedback = FeedbackNote(note ?? "")
        let cleanNote = feedback.optionalText
        if let run = cards.liveRun {
            if let cleanNote, canRunActions, let owner = actOwner() {
                _ = try? await steerTask(taskId: taskId, run: run, note: cleanNote, owner: owner)
                guard owns(owner.ticket, owner.session) else { return false }
            }
            return await runWorkControl(
                task: taskId,
                action: .stop(task: taskId, run: run),
                confirmMessage: "Stopping this task."
            ) { source, key in
                _ = try await source.stopTask(TaskStopRequest(task: taskId, run: run, idempotencyKey: key))
            }
        }
        guard feedback.fitsDecline else {
            setNotice(.init(kind: .failed, text: "Shorten the note to \(FeedbackNote.declineLimit) characters to decline."), for: taskId)
            return false
        }
        return await runWorkControl(
            task: taskId,
            action: .decline(task: taskId, note: cleanNote),
            confirmMessage: "Declined."
        ) { source, key in
            _ = try await source.declineTask(TaskDeclineRequest(task: taskId, note: cleanNote ?? DecideCard.declineReason, idempotencyKey: key))
        }
    }

    typealias ActOwner = (source: any CompanionDataSource, workKeys: ActionKeyLedger<WorkAction>, ticket: MacSessions.Ticket?, session: MacSession?)

    func actOwner() -> ActOwner? {
        if isDemoMode || isDebugFrozen { return (demoSource, demoWorkKeys, nil, nil) }
        guard let ticket = sessions.ticket(), let session = sessions.current(ticket) else { return nil }
        return (session.source, session.workKeys, ticket, session)
    }

    func owns(_ ticket: MacSessions.Ticket?, _ session: MacSession?) -> Bool {
        guard let session else { return isDemoMode || isDebugFrozen }
        return !isDemoMode && !isDebugFrozen && isCurrent(ticket, session)
    }

    func steerTask(taskId: String, run: Int?, note: String, typed: Bool = false) async throws -> TaskSteerResult {
        guard canRunActions, let owner = actOwner() else { throw OfflineError() }
        return try await steerTask(taskId: taskId, run: run, note: note, typed: typed, owner: owner)
    }

    private func steerTask(taskId: String, run: Int?, note: String, typed: Bool = false, owner: ActOwner) async throws -> TaskSteerResult {
        guard owns(owner.ticket, owner.session) else { throw CompanionMacRoutingError.notActive }
        let source = owner.source
        let words = typed && readsConversations ? note : nil
        let res = try await ActionRetry.run(WorkAction.steer(task: taskId, run: run, note: note), keys: owner.workKeys) { key in
            guard self.owns(owner.ticket, owner.session) else { throw CompanionMacRoutingError.notActive }
            return try await source.steerTask(TaskSteerRequest(task: taskId, run: run, note: note, idempotencyKey: key, typed: words))
        }
        if owner.session != nil, owns(owner.ticket, owner.session) { await loadTask(taskId, quiet: true, changed: true) }
        return res
    }

    func withWorkProof<T: Sendable>(_ send: () async throws -> T) async throws -> T {
        try beginPhoneWrite()
        let ticket = sessionTicket(), session = currentSession(ticket), asked = alwaysAsk
        defer { finishPhoneWrite(session, ticket: ticket, asked: asked) }
        guard supportsChangeSessions, let session else { return try await send() }
        if supportsPhoneActs {
            guard await windowSafe(session), isCurrent(ticket, session), !Task.isCancelled else { throw CancellationError() }
            return try await send()
        }
        if await needsUnlock(session) {
            try await unlockApprovalsNow(ticket: ticket, session: session)
        }
        guard isCurrent(ticket, session), !Task.isCancelled else { throw CancellationError() }
        do { return try await send() }
        catch let error as CompanionRPCError where error.code == ApprovalCopy.stepUpRequired && !asked {
            try await unlockApprovalsNow(ticket: ticket, session: session)
            return try await send()
        }
    }

    func stopTask(taskId: String, run: Int) async throws -> TaskStopResult {
        guard canRunActions, let owner = actOwner() else { throw OfflineError() }
        let source = owner.source
        let res = try await ActionRetry.run(WorkAction.stop(task: taskId, run: run), keys: owner.workKeys) { key in
            try await source.stopTask(TaskStopRequest(task: taskId, run: run, idempotencyKey: key))
        }
        if owner.session != nil, owns(owner.ticket, owner.session) { await refreshAfterAction(taskId) }
        return res
    }

    private func submitTaskProof(_ request: ApprovalChallengeResponse, session: MacSession, ticket: MacSessions.Ticket?,
                                 send: (WebAuthnAssertion) async throws -> Void) async throws {
        try await PhoneWriteGate.submit(request, confirm: { challenge in
            guard self.isCurrent(ticket, session), self.isActive, !Task.isCancelled else { throw CancellationError() }
            return try await self.changeProof(challenge, session: session, demo: false)
        }) { assertion in
            guard self.isCurrent(ticket, session), self.isActive, !Task.isCancelled else { throw CancellationError() }
            try await send(assertion)
        }
    }

    private func submitChange(_ edit: TaskChange, session: MacSession, ticket: MacSessions.Ticket?,
                              send: (TaskChange) async throws -> Void) async throws {
        let request = try await session.source.taskChangeChallenge(edit)
        try await submitTaskProof(request, session: session, ticket: ticket) { assertion in
            try await send(edit.confirmed(request, assertion: assertion))
        }
    }

    private func runWorkControl(task: String, action: WorkAction, confirmMessage: String, work: @escaping (any CompanionDataSource, String) async throws -> Void) async -> Bool {
        guard !actionInFlight else { return false }
        setNotice(nil, for: task)
        guard canRunActions, let owner = actOwner() else {
            setNotice(.init(kind: .failed, text: "Your Mac is offline. Nothing is queued."), for: task)
            return false
        }
        actionInFlight = true
        let asked = alwaysAsk
        defer { finishPhoneWrite(owner.session, ticket: owner.ticket, asked: asked) }
        let demo = owner.session == nil
        let source = owner.source, keys = owner.workKeys
        let key = keys.nextKey(for: action)
        var change: TaskChange?
        do {
            switch action {
            case .recover(let edit) where edit.request.usesTaskChallenge && supportsChangeSessions:
                change = try TaskChange(edit)
            case .filing(let task, let stamp, .archive) where supportsChangeSessions:
                change = TaskChange(archive: task, stamp: stamp)
            default: break
            }
            let needsSession: Bool
            switch action {
            case .answer, .requeue, .replan: needsSession = supportsChangeSessions || action.ridesApprovalsWindow
            default: needsSession = action.ridesApprovalsWindow
            }
            if let session = owner.session, let change {
                try await submitChange(change, session: session, ticket: owner.ticket) { signed in
                    keys.restore(action, key: key)
                    try await ActionRetry.run(action, keys: keys) { key in
                        guard self.owns(owner.ticket, session), self.isActive, !Task.isCancelled else { throw CancellationError() }
                        try await session.source.submit(signed, key: key)
                    }
                }
            } else {
                if case .stop = action {
                } else if let session = owner.session, supportsPhoneActs {
                    guard await windowSafe(session), owns(owner.ticket, session), !Task.isCancelled else { throw CancellationError() }
                } else if let session = owner.session, needsSession, await needsUnlock(session) {
                    guard owns(owner.ticket, session) else { return false }
                    try await unlockApprovalsNow(ticket: owner.ticket, session: session)
                    guard owns(owner.ticket, session) else { throw CompanionMacRoutingError.notActive }
                }
                keys.restore(action, key: key)
                try await ActionRetry.run(action, keys: keys) { key in try await work(source, key) }
            }
            if demo { demoDoneTasks.insert(task) }
            guard owns(owner.ticket, owner.session) else { return true }
            setNotice(.init(kind: .confirmed, text: confirmMessage, at: Date()), for: task, clearAfter: .seconds(8))
            if !demo { await refreshAfterAction(task) }
            return true
        } catch let rpc as CompanionRPCError where rpc.code == ApprovalCopy.stepUpRequired && !demo && !supportsPhoneActs && change == nil {
            guard let session = owner.session, owns(owner.ticket, session) else { return false }
            do {
                try await unlockApprovalsNow(ticket: owner.ticket, session: session)
                guard owns(owner.ticket, session) else { throw CompanionMacRoutingError.notActive }
                keys.restore(action, key: key)
                try await ActionRetry.run(action, keys: keys) { key in try await work(source, key) }
                guard owns(owner.ticket, session) else { return true }
                setNotice(.init(kind: .confirmed, text: confirmMessage, at: Date()), for: task, clearAfter: .seconds(8))
                await refreshAfterAction(task)
                return true
            } catch is CancellationError {
                keys.settle(action, error: CancellationError())
                return false
            } catch {
                guard owns(owner.ticket, session) else { return false }
                await refreshAfterAction(task)
                guard owns(owner.ticket, session) else { return false }
                setNotice(.init(kind: .failed, text: ApprovalCopy.failure(error, verb: .approve)?.message ?? loadFailureMessage(error)), for: task)
                return false
            }
        } catch is CancellationError {
            keys.settle(action, error: CancellationError())
            return false
        } catch {
            guard owns(owner.ticket, owner.session) else { return false }
            if !demo { await refreshAfterAction(task) }
            guard owns(owner.ticket, owner.session) else { return false }
            let message = (error as? CompanionRPCError)?.message ?? (error as? ApprovalLocalRefusal)?.message ?? loadFailureMessage(error)
            setNotice(.init(kind: .failed, text: message), for: task)
            return false
        }
    }

    func prepareFinish(_ request: FinishRequest, recoveryKey: String? = nil) async throws -> PreparedFinish {
        guard canRunActions else { throw ApprovalLocalRefusal("Your Mac is offline. Nothing is queued.") }
        let demo = isDemoMode || isDebugFrozen
        let ticket = sessions.ticket()
        let session = demo ? nil : sessions.current(ticket)
        guard demo || session != nil else { throw ApprovalLocalRefusal("Your Mac is offline. Nothing is queued.") }
        let source: any CompanionDataSource = session?.source ?? demoSource
        let challenge: ApprovalChallengeResponse
        if let recoveryKey { challenge = try await source.recoveryChallenge(task: request.task, key: recoveryKey) }
        else { challenge = try await source.finishChallenge(request) }
        let prepared = try PreparedFinish.make(request, challenge: challenge, recoveryKey: recoveryKey)
        guard demo || isCurrent(ticket, session!) else { throw ApprovalLocalRefusal(CompanionMacRoutingError.notActive.message) }
        preparedFinishes.append(MacAddressed(prepared, mac: session?.id ?? "demo"))
        if preparedFinishes.count > 4 { preparedFinishes.removeFirst(preparedFinishes.count - 4) }
        return prepared
    }

    func confirmFinish(_ prepared: PreparedFinish) async -> FinishOutcome {
        guard !actionInFlight else { return .cancelled }
        let task = prepared.intent.task
        setNotice(nil, for: task)
        guard canRunActions else {
            return .failed(ApprovalFailure(kind: .failed, message: "Your Mac is offline. Nothing is queued."))
        }
        let demo = isDemoMode || isDebugFrozen
        guard let addressed = preparedFinishes.last(where: { (try? $0.value(for: $0.mac)) == prepared }),
              (try? addressed.value(for: demo ? "demo" : sessions.active?.id)) != nil
        else {
            return .failed(ApprovalFailure(kind: .failed, message: CompanionMacRoutingError.notActive.message))
        }
        let ticket = sessions.ticket()
        let session = demo ? nil : sessions.current(ticket)
        guard demo || session != nil else {
            return .failed(ApprovalFailure(kind: .failed, message: CompanionMacRoutingError.notActive.message))
        }
        actionInFlight = true
        defer { actionInFlight = false }
        let source: any CompanionDataSource = session?.source ?? demoSource
        let approvalKeys = session?.approvals ?? demoApprovals
        do {
            let result = try await ApprovalRunner.runPrepared(prepared, source: source, keys: approvalKeys, alwaysAsk: alwaysAsk) { challenge in
                try await self.changeProof(challenge, session: session, demo: demo)
            }
            approvalKeys.settle(prepared.intent, error: nil)
            preparedFinishes.removeAll { (try? $0.value(for: $0.mac)) == prepared }
            guard demo || isCurrent(ticket, session!) else { return .done }
            setNotice(.init(kind: .confirmed, text: ApprovalCopy.confirmation(result), at: Date()), for: task, clearAfter: .seconds(12))
            if !demo { await refreshAfterAction(task) }
            return .done
        } catch {
            approvalKeys.settle(prepared.intent, error: error)
            guard demo || isCurrent(ticket, session!) else { return .cancelled }
            if !demo { await refreshAfterAction(task) }
            guard demo || isCurrent(ticket, session!) else { return .cancelled }
            guard let failure = ApprovalCopy.failure(error, verb: prepared.intent.verb) else { return .cancelled }
            return .failed(failure)
        }
    }

    func noteResultChanged(task: String) {
        setNotice(.init(kind: .changed, text: "The result changed while you were writing. Nothing was accepted."), for: task)
    }

    func notice(for task: String) -> TaskNotice? { taskNotices[task] }

    func clearNotice(for task: String) { setNotice(nil, for: task) }

    private func setNotice(_ notice: TaskNotice?, for task: String, clearAfter: Duration? = nil) {
        noticeClear[task]?.cancel()
        noticeClear[task] = nil
        taskNotices[task] = notice
        guard let clearAfter, let notice else { return }
        noticeClear[task] = Task { [weak self] in
            try? await Task.sleep(for: clearAfter)
            guard !Task.isCancelled, let self, self.taskNotices[task] == notice else { return }
            self.taskNotices[task] = nil
        }
    }

    private func refreshAfterAction(_ task: String) async {
        async let status: Void = refreshPasskeyStatus()
        async let detail: Void = loadTask(task, quiet: true, changed: true)
        async let inbox: Void = loadInbox(.needsYou, quiet: true)
        _ = await (status, detail, inbox)
    }

    func updateProof(_ challenge: ApprovalChallengeResponse) async throws -> WebAuthnAssertion {
        isLoginOnlyPasskeys ? .session : try await confirmWithPasskey(challenge, demo: false)
    }

    private func confirmWithPasskey(_ challenge: ApprovalChallengeResponse, demo: Bool) async throws -> WebAuthnAssertion {
        signingWording = challenge.wording
        defer { signingWording = nil }
        #if DEBUG
        if demo && challenge.binding?.action == "commands" {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                commandFixtureAnswer = { [weak self] answer in
                    guard let self, self.commandFixtureAnswer != nil else { return }
                    self.commandFixtureAnswer = nil
                    continuation.resume(with: answer)
                }
            }
            return WebAuthnAssertion(credentialId: "demo", clientDataJSON: "demo", authenticatorData: "demo", signature: "demo", userHandle: "demo")
        }
        #endif
        if demo {
            try await Task.sleep(for: .milliseconds(700))
            return WebAuthnAssertion(credentialId: "ZGVtbw", clientDataJSON: "ZGVtbw", authenticatorData: "ZGVtbw", signature: "ZGVtbw", userHandle: "ZGVtbw")
        }
        presentingSystemUI = true
        defer { presentingSystemUI = false }
        do {
            return try await passkeyManager.assert(
                challengeB64Url: challenge.challenge,
                rpId: challenge.rpId,
                allowCredentialIds: challenge.allowCredentials.map(\.id)
            )
        } catch let error as PasskeyManager.PasskeyError {
            throw error.approvalError
        }
    }

    var unlocksAutomatically: Bool { !isDebugFrozen }

    private func cover() {
        guard unlockOnOpen, pairedRecord != nil, !isDemoMode, !isDebugFrozen else { return }
        lockState = .covered
        lockGeneration += 1
        unlockProblem = nil
        approvalsAccess = nil
    }

    func unlock() async {
        guard lockState == .covered, !actionInFlight, isActive else { return }
        let life = lifecycle
        let ticket = sessions.ticket()
        let session = sessions.current(ticket)
        let owner = UnlockOwner(life: life, ticket: ticket, session: session)
        lockState = .unlocking
        unlockProblem = nil
        defer { if lockState == .unlocking, life == lifecycle { lockState = .covered } }
        let reachable = await reconnect(quiet: true)
        if reachable { await refreshPasskeyStatus() }
        guard stillOwns(owner) else { return restartUnlock(owner) }
        if isLoginOnlyPasskeys {
            await unlockAppOwner(owner: owner)
            return
        }
        if supportsChangeSessions, approvalsUnlockedUntil(now: .now) != nil, session?.lockOwed == false {
            lockState = .open
            return
        }
        let method = AppLockPolicy.method(
            enabled: unlockOnOpen, paired: pairedRecord != nil, demo: isDemoMode, reachable: reachable, alwaysAsk: alwaysAsk,
            passkeyRegistered: passkeyStatus?.registered, macWindow: passkeyStatus?.windowMinutes, chosenMinutes: supportsChangeSessions ? nil : unlockMinutes,
            macSupportsUnlock: session?.source.supportsApprovalsUnlock ?? false
        )
        switch method {
        case .none:
            lockState = .open
        case .deviceOwner(let reason):
            await unlockViewing(reason, owner: owner)
        case .passkey(let minutes):
            guard let session else { return }
            actionInFlight = true
            do {
                let response = try await openWindow(ticket: ticket, session: session, minutes: minutes)
                actionInFlight = false
                if let until = RelativeTime.date(response.freshUntil) {
                    passkeyStatus = passkeyStatus?.with(freshUntil: response.freshUntil)
                    approvalsAccess = .unlocked(until: until)
                } else {
                    approvalsAccess = .viewingOnly(.macAsksEveryTime)
                }
                lockState = .open
            } catch {
                actionInFlight = false
                if error is CancellationError || life != lifecycle { return }
                guard stillOwns(owner) else { return restartUnlock(owner) }
                if let reason = AppLockPolicy.fallback(after: error) {
                    await unlockViewing(reason, owner: owner)
                } else {
                    unlockProblem = ApprovalCopy.failure(error, verb: .approve)?.message
                }
            }
        }
    }

    private struct UnlockOwner {
        let life: Int
        let ticket: MacSessions.Ticket?
        let session: MacSession?
    }

    private func stillOwns(_ owner: UnlockOwner) -> Bool {
        guard owner.life == lifecycle else { return false }
        guard let session = owner.session else { return sessions.ticket() == nil || isDemoMode }
        return isCurrent(owner.ticket, session)
    }

    private func restartUnlock(_ owner: UnlockOwner) {
        guard owner.life == lifecycle, lockState != .open else { return }
        lockState = .covered
        lockGeneration += 1
    }

    private func unlockAppOwner(owner: UnlockOwner) async {
        let context = LAContext()
        var problem: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &problem) else {
            approvalsAccess = nil
            lockState = .open
            return
        }
        presentingSystemUI = true
        defer { presentingSystemUI = false }
        do {
            try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock Toolroll.")
            guard stillOwns(owner) else { return restartUnlock(owner) }
            approvalsAccess = nil
            lockState = .open
        } catch {
        }
    }

    private func unlockViewing(_ reason: ViewingOnlyReason, owner: UnlockOwner) async {
        let context = LAContext()
        var problem: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &problem) else {
            approvalsAccess = .viewingOnly(reason)
            lockState = .open
            return
        }
        presentingSystemUI = true
        defer { presentingSystemUI = false }
        do {
            try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock Toolroll to see your work.")
            guard stillOwns(owner) else { return restartUnlock(owner) }
            approvalsAccess = .viewingOnly(reason)
            lockState = .open
        } catch {
        }
    }

    private func lockOnLeave() async {
        guard pairedRecord != nil, !isDemoMode, !isDebugFrozen else { return }
        cover()
        oweLock()
        await payOwedLock()
    }

    private func oweLock() {
        lockRevision &+= 1
        decisions.lock(asked: true)
        passkeyStatus = passkeyStatus?.with(freshUntil: nil)
        if case .unlocked = approvalsAccess { approvalsAccess = nil }
        guard pairedRecord != nil, !isDemoMode, !isDebugFrozen else { return }
        sessions.active?.lockOwed = true
    }

    private func payOwedLock() async {
        guard pairedRecord != nil, !isDemoMode, !isDebugFrozen, let session = sessions.active else { return }
        await sessions.payOwedLock(session) { try await $0.source.passkeyLock().confirmsLocked }
    }

    private func relockAfterLeaving(_ session: MacSession, ticket: MacSessions.Ticket?) async {
        guard !isDemoMode, !isDebugFrozen, !session.retired else { return }
        session.lockOwed = true
        forgetApprovalsWindow(session, ticket: ticket)
        await sessions.payOwedLock(session) { try await $0.source.passkeyLock().confirmsLocked }
    }

    func forgetApprovalsWindow(_ session: MacSession, ticket: MacSessions.Ticket?) {
        guard isCurrent(ticket, session) else { return }
        passkeyStatus = passkeyStatus?.with(freshUntil: nil)
        if case .unlocked = approvalsAccess { approvalsAccess = nil }
    }

    func closeAskedWindow(_ session: MacSession, ticket: MacSessions.Ticket?) {
        guard !session.retired else { return }
        session.lockOwed = true
        forgetApprovalsWindow(session, ticket: ticket)
        Task { await sessions.payOwedLock(session) { try await $0.source.passkeyLock().confirmsLocked } }
    }

    private struct EmptyParams: Encodable, Sendable {}
    private struct RevokeResult: Decodable, Sendable {
        let ok: Bool?
        let revoked: Bool?
    }

    func unpairThisPhone() async {
        guard let id = activeMacID else { return }
        await removeMac(id)
    }

    @discardableResult
    func removeMac(_ id: String) async -> String {
        guard let mac = pairings.mac(id) else { return "" }
        let onScreen = id == activeMacID
        let terminal = onScreen ? isTerminal : macReach[id] == .refused
        var revokedOnMac = false
        if !terminal, !(isDemoMode && onScreen) {
            let session = sessions.session(for: mac)
            revokedOnMac = await withFirstAnswer(false, after: .seconds(5)) { @MainActor [weak self] in
                guard let self, !session.retired else { return false }
                if let ticket = self.sessions.ticket(), self.sessions.current(ticket) === session {
                    guard await self.reconnect(quiet: true), self.isCurrent(ticket, session) else { return false }
                } else {
                    guard await self.connectQuietly(session, mac: mac) else { return false }
                }
                let result = try? await session.client.call("device.self.revoke", params: EmptyParams(), as: RevokeResult.self, timeout: .seconds(5))
                return result?.revoked == true
            }
        }
        guard let current = pairings.mac(id), current.record == mac.record else { return "" }
        let several = macs.count > 1
        let message: String
        if terminal {
            message = several ? "Removed \(mac.displayLabel) from this \(CompanionDeviceName.current)." : "Removed from this \(CompanionDeviceName.current)."
        } else if revokedOnMac {
            message = several ? "Removed from this \(CompanionDeviceName.current) and \(mac.displayLabel)." : "Removed from this \(CompanionDeviceName.current) and your Mac."
        } else {
            message = several
                ? "Removed \(mac.displayLabel) from this \(CompanionDeviceName.current). Remove this \(CompanionDeviceName.current) on that Mac too: Settings → Phone."
                : "Removed from this \(CompanionDeviceName.current). Remove it on your Mac too: Settings → Phone."
        }
        forgetMac(id, notice: message)
        return message
    }

    private func forgetMac(_ id: String, notice message: String) {
        guard let mac = pairings.mac(id) else { return }
        guard id == activeMacID else {
            retire(mac)
            syncMacs()
            notice = message
            return
        }
        epoch += 1
        connectionGeneration &+= 1
        cancelPairing()
        cancelRetry()
        connectTask = nil
        retire(mac)
        DiffReviews.shared.clear()
        ResultImages.shared.clear()
        connectedPath = nil
        consoleUrl = nil
        macFeatures = nil
        releases = ReleaseCards()
        passkeyStatus = nil
        clearApprovalState()
        preparedFinishes = []
        preparedCards = []
        lockState = .open
        localNetworkDenied = false
        liveStore.reset()
        lastWrittenSnapshot = nil
        demoStore.reset()
        lastUpdated = nil
        activeMacID = nil
        syncMacs()
        SystemRouter.shared.cancelAlert()
        notice = message
        if let next = pairings.active ?? macs.max(by: { $0.lastUsedAt < $1.lastUsedAt }) {
            activate(next)
            Task { if await reconnect(quiet: false) { refreshTick += 1 } }
        } else {
            liveTerminals.clear()
            sessions.deactivate()
            pairedRecord = nil
            workspaceLabel = "Your Mac"
            connection = .unpaired
        }
    }

    private func watchSessionEnds(_ session: MacSession) {
        let owner = WeakOwner(self), id = session.id, client = session.client
        Task {
            await client.setSessionEndHandler { end in
                Task { @MainActor in await owner.value?.sessionEnded(end, mac: id) }
            }
            await client.setReconnectReplayHandler { result in
                await owner.value?.replayUpdatesInBackground(mac: id, result: result)
            }
        }
    }

    private func replayUpdatesInBackground(mac: String, result: CompanionConnectResult) async {
        guard !isDemoMode, !isDebugFrozen, !isTerminal, isActive, mac == activeMacID else { return }
        if connection != .connected {
            await Task.yield()
            guard !Task.isCancelled, !isDemoMode, !isDebugFrozen, !isTerminal, isActive, mac == activeMacID else { return }
        }
        guard connection == .connected else { return }
        let started = epoch
        async let inboxAll: Void = loadInbox(.all, quiet: true)
        async let fleet: Void = loadLiveFleet(afterAction: true)
        async let direct: Void = leadChat.readDirectList(pushed: true)
        _ = await (inboxAll, fleet, direct)
        guard started == epoch, !Task.isCancelled else { return }
    }

    private func syncMacs() {
        macs = pairings.macs
    }

    var hasSeveralMacs: Bool { macs.count > 1 && !isDemoMode }

    var macSummaries: [CompanionMacSummary] {
        let ordered = macs.sorted { ($0.id == activeMacID ? 0 : 1, $1.lastUsedAt) < ($1.id == activeMacID ? 0 : 1, $0.lastUsedAt) }
        var reach = macReach
        if let id = activeMacID {
            switch connection {
            case .connected: reach[id] = .reachable
            case .unreachable: reach[id] = .unreachable
            case .refused: reach[id] = .refused
            default: break
            }
        }
        return CompanionMacSummaries.make(macs: ordered, snapshots: macSnapshots, reach: reach)
    }

    private func activate(_ mac: PairedMac, launching: Bool = false) {
        liveTerminals.clear()
        epoch += 1
        connectionGeneration &+= 1
        cancelRetry()
        connectTask = nil
        sessions.activate(mac)
        stopLiveEvents()
        activeMacID = mac.id
        pairings.setActive(mac.id)
        syncMacs()
        pairedRecord = mac.record
        workspaceLabel = mac.displayLabel
        liveTerminals = PhoneTerminalStore(app: self)
        connectedPath = nil
        consoleUrl = nil
        macFeatures = nil
        releases = ReleaseCards()
        passkeyStatus = nil
        clearApprovalState()
        preparedFinishes = []
        preparedCards = []
        DiffReviews.shared.clear()
        ResultImages.shared.clear()
        liveStore.reset()
        lastWrittenSnapshot = nil
        lastUpdated = nil
        localNetworkDenied = false
        connection = macReach[mac.id] == .refused ? .refused(reason: "device_revoked") : .connecting
        if !launching {
            restoreSnapshot(for: mac.record)
            leadChat.macChanged()
            publishSurfaces()
        }
    }

    private func flushBeforeLeavingMac() {
        guard let record = pairedRecord, !usesDemoData, !isTerminal else { return }
        scrollGate.dropDeferred(key: "appBadge")
        scrollGate.releaseAllSurfacesAndFlush()
        leadChat.flushBeforeLeaving()
        DiffReviews.shared.flush()
        if snapshotTask != nil || snapshotWriteTask != nil {
            writeSnapshot(record: record, synchronous: true)
        }
    }

    private func leaveActiveMac() {
        guard let session = sessions.active, !isDemoMode, !isDebugFrozen else { return }
        oweLock()
        Task { [weak self] in
            guard let self else { return }
            await self.sessions.payOwedLock(session) { try await $0.source.passkeyLock().confirmsLocked }
            guard self.sessions.active !== session else { return }
            await session.client.disconnect()
        }
    }

    func switchMac(to id: String, then route: CompanionSystemRoute? = nil, forAlert: Bool = false) {
        if !forAlert { SystemRouter.shared.cancelAlert() }
        guard pairing == .idle, !isDemoMode else { return }
        guard id != activeMacID else {
            if let route { SystemRouter.shared.route(route) }
            return
        }
        guard let mac = pairings.mac(id) else { return }
        flushBeforeLeavingMac()
        leaveActiveMac()
        activate(mac)
        startBackgroundReconnect()
        if let route { SystemRouter.shared.route(route) }
    }

    func openUpdateRoute(_ route: CompanionSystemRoute) {
        let decision = CompanionUpdateRoute.resolve(
            route: route,
            activeMac: activeMacID,
            pairedMacs: Set(macs.map(\.id)),
            canSwitch: pairing == .idle && !isDemoMode
        )
        switch decision {
        case .open(let mac):
            guard activeMacID == mac else { return }
            updateSheetMac = mac
        case .switchAndOpen(let mac):
            switchMac(to: mac)
            guard activeMacID == mac else { return }
            updateSheetMac = mac
        case .ignore:
            break
        }
    }

    func open(_ route: CompanionSystemRoute) {
        switch route {
        case .macTask(let mac, let task):
            guard pairings.mac(mac) != nil else { return }
            switchMac(to: mac, then: .task(task))
        case .macRoadmapItem(let mac, let item):
            guard pairings.mac(mac) != nil else { return }
            switchMac(to: mac, then: .roadmapItem(item))
        case .macUpdates, .updates:
            openUpdateRoute(route)
        default:
            SystemRouter.shared.route(route)
        }
    }

    private func retire(_ mac: PairedMac) {
        if let session = sessions.retire(mac.id) {
            Task { await session.client.disconnect() }
        }
        preparedFinishes.removeAll { $0.mac == mac.id }
        preparedCards.removeAll { $0.mac == mac.id }
        glanceReadAt[mac.id] = nil
        dropData(for: mac)
        macReach[mac.id] = nil
        pairings.remove(mac.id)
        publishSurfaces()
    }

    private func connectQuietly(_ session: MacSession, mac: PairedMac) async -> Bool {
        guard sessions.active !== session, !session.retired, UIApplication.shared.isProtectedDataAvailable, !isDebugFrozen else { return false }
        let connected = await session.client.isConnected
        guard !Task.isCancelled, sessions.active !== session, !session.retired,
              pairings.mac(mac.id)?.record == mac.record else { return false }
        if connected { return true }
        let keyOutcome = await pairings.loadKeys(for: mac.id)
        await installConfirmation(session)
        guard !Task.isCancelled, UIApplication.shared.isProtectedDataAvailable,
              sessions.active !== session, !session.retired, pairings.mac(mac.id)?.record == mac.record,
              case .present(let keys) = keyOutcome else { return false }
        do {
            let result = try await session.client.connect(record: mac.record, devicePsk: keys[0], phoneNoisePriv: keys[1], deviceRelayPriv: keys[2])
            guard !session.retired, sessions.active !== session, pairings.mac(mac.id)?.record == mac.record,
                  CompanionMacPin(record: result.record) == session.pin else { return false }
            pairings.updateRecord(mac.id, result.record)
            if let label = result.hello.workspaceLabel, !label.isEmpty { pairings.setLabel(mac.id, label) }
            syncMacs()
            macReach[mac.id] = .reachable
            return true
        } catch {
            guard !session.retired, let current = pairings.mac(mac.id) else { return false }
            switch CompanionConnectionPolicy.verdict(for: error) {
            case .refused(let reason):
                if sessions.active === session, !isDemoMode {
                    becomeTerminal(.refused(reason: reason))
                } else {
                    macReach[mac.id] = .refused
                    dropData(for: current)
                }
            case .damaged, .unreachable:
                macReach[mac.id] = .unreachable
            case .superseded:
                break
            }
            return false
        }
    }

    func refreshOtherMacs(force: Bool = false) {
        guard isActive, !isDemoMode, !isDebugFrozen, pairing == .idle else { return }
        let now = Date()
        for mac in macs where mac.id != activeMacID {
            if !force, let last = glanceReadAt[mac.id], now.timeIntervalSince(last) < 60 { continue }
            let session = sessions.session(for: mac)
            guard session.glance == nil else { continue }
            glanceReadAt[mac.id] = now
            session.glance = Task { [weak self] in
                await self?.readGlance(mac, session: session)
                session.glance = nil
            }
        }
    }

    private func readGlance(_ mac: PairedMac, session: MacSession) async {
        guard await connectQuietly(session, mac: mac) else { return }
        await sessions.payOwedLock(session) { try await $0.source.passkeyLock().confirmsLocked }
        do {
            async let needs = session.source.workRows(view: .needsYou, cursor: nil)
            async let running = session.source.workRows(view: .running, cursor: nil)
            let (n, r) = try await (needs, running)
            await restoringSnapshots?.value
            guard !session.retired, let current = pairings.mac(mac.id), macReach[mac.id] != .refused else { return }
            var snapshot = macSnapshots[mac.id]
            if snapshot?.machineId != current.record.machineId || snapshot?.deviceId != current.record.deviceId {
                snapshot = CompanionSnapshot(machineId: current.record.machineId, deviceId: current.record.deviceId, savedAt: Date(), workspaceLabel: current.displayLabel)
            }
            guard var snapshot else { return }
            let savedAt = Date()
            snapshot.inbox[WorkView.needsYou.rawValue] = InboxPage(firstPage: n)
            snapshot.inbox[WorkView.running.rawValue] = InboxPage(rows: r.rows, otherNeeds: [], next: r.next)
            var savedMap = snapshot.inboxSavedAt ?? [:]
            savedMap[WorkView.needsYou.rawValue] = savedAt
            savedMap[WorkView.running.rawValue] = savedAt
            snapshot.inboxSavedAt = savedMap
            snapshot.needsCount = n.askingCount
            snapshot.savedAt = savedAt
            snapshot.workspaceLabel = current.displayLabel
            if activeMacID != mac.id {
                macSnapshots[mac.id] = snapshot
                publishSurfaces()
                let store = snapshots
                let rev = store.nextRevision(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
                Task.detached(priority: .utility) { _ = try? store.save(snapshot, revision: rev) }
            }
        } catch {
            if case .refused(let reason) = CompanionConnectionPolicy.verdict(for: error), !session.retired, let current = pairings.mac(mac.id) {
                if sessions.active === session, !isDemoMode {
                    becomeTerminal(.refused(reason: reason))
                } else {
                    macReach[mac.id] = .refused
                    dropData(for: current)
                }
            }
        }
        if sessions.active !== session { await session.client.disconnect() }
    }

    private func disconnectAll() {
        let clients = sessions.all.map(\.client)
        for session in sessions.all { session.glance?.cancel() }
        Task { for client in clients { await client.disconnect() } }
    }

    private func disconnectAllNow() async {
        for session in sessions.all {
            session.glance?.cancel()
            await session.client.disconnect()
        }
    }

    private func withFirstAnswer(_ fallback: Bool, after deadline: Duration, _ work: @escaping @MainActor () async -> Bool) async -> Bool {
        let answer = FirstAnswer<Bool>()
        return await withCheckedContinuation { continuation in
            answer.set(continuation)
            Task { @MainActor in answer.give(await work()) }
            Task {
                try? await Task.sleep(for: deadline)
                answer.give(fallback)
            }
        }
    }

    #if DEBUG
    private func applyDebugState(_ states: String) {
        lockState = .open
        for state in states.split(separator: ",").map(String.init) { applyOneDebugState(state) }
        debugFrozen = true
    }

    private func debugPatched(_ steps: StepCards) -> StepCards {
        guard let patch = debugPatches[steps.task.id],
              let data = try? JSONEncoder().encode(steps),
              var object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return steps }
        for (key, value) in patch { object[key] = value }
        guard let patched = try? JSONSerialization.data(withJSONObject: object),
              let decoded = try? JSONDecoder().decode(StepCards.self, from: patched) else { return steps }
        return decoded
    }

    private static let reviewLines = ["Part 3 of 14", "Reading Account.swift", "Running a check", "Writing findings",
                                      "2 possible problems so far", "Part 4 of 14", "Reading Settings.swift, Session.swift"]

    private func applyOneDebugState(_ state: String) {
        let record = PairedWorkspaceRecord(
            workspaceId: "ws-debug", workspaceLabel: "Studio Mac", machineId: "m-debug",
            paths: [CompanionPath(kind: .direct, url: "ws://192.168.1.20:4199/v1/direct")],
            macStaticPubBase64Url: CompanionRelayAuth.base64UrlEncode(Data(repeating: 9, count: 32)),
            deviceId: "dev-debug", recoveryGeneration: String(repeating: "0", count: 32), pairedAt: Date()
        )
        let parts = state.split(separator: ":").map(String.init)
        func useRecord() {
            epoch += 1
            pairedRecord = record
            workspaceLabel = "Studio Mac"
            consoleUrl = "http://127.0.0.1:4180"
            if let rows = try? CompanionDemoFixtures.workRows() {
                let needs = rows.rows.filter { $0.rank == 0 }
                _ = liveStore.applyInbox(
                    .needsYou,
                    page: InboxPage(rows: needs, otherNeeds: rows.needs.flatMap(\.rows), next: nil),
                    phase: .loaded,
                    updatedAt: nil,
                    needsCount: rows.needsCount,
                    alertBadge: rows.alertBadge,
                    updateCounts: true,
                    demo: true
                )
                _ = liveStore.applyInbox(
                    .all,
                    page: InboxPage(rows: rows.rows, otherNeeds: [], next: nil),
                    phase: .loaded,
                    updatedAt: nil,
                    needsCount: rows.needsCount,
                    alertBadge: rows.alertBadge,
                    updateCounts: false,
                    demo: true
                )
                for row in rows.rows {
                    let box = liveStore.taskBox(row.id)
                    if let steps = try? CompanionDemoFixtures.steps(task: row.id) { _ = box.setSteps(Loadable(value: steps, phase: .loaded), asked: HomeSample.current == nil ? row.need?.asked : nil) }
                    if let diff = try? CompanionDemoFixtures.diff(task: row.id) { _ = box.setDiff(Loadable(value: diff, phase: .loaded)) }
                }
            }
            lastUpdated = Date().addingTimeInterval(-3600)
        }
        switch parts.first {
        case "refused":
            useRecord()
            connection = .refused(reason: "device_revoked")
        case "refused-account":
            useRecord()
            connection = .refused(reason: "account_revoked")
        case "damaged":
            useRecord()
            connection = .damaged
        case "unreachable":
            useRecord()
            let hints: [String: CompanionUnreachableHint] = [
                "generic": .generic, "different": .differentMachine, "offline": .macOffline, "clock": .clockSkew,
                "nopath": .noPath, "keychain": .keychainUnavailable,
            ]
            connection = .unreachable(hint: hints[parts.count > 1 ? parts[1] : "generic"] ?? .generic)
        case "connected":
            useRecord()
            lastUpdated = Date()
            passkeyStatus = DemoCompanionSource.demoPasskeyStatus
            connection = .connected
        case "idle" where parts.count == 2:
            demoIdle = TimeInterval(parts[1])
        case "unlocked":
            demoIdle = parts.count > 1 ? TimeInterval(parts[1]) : nil
            let until = ISO8601DateFormatter().string(from: Date().addingTimeInterval(demoIdle ?? 15 * 60))
            passkeyStatus = (passkeyStatus ?? DemoCompanionSource.demoPasskeyStatus).with(freshUntil: until)
        case "locked":
            lockState = .covered
        case "unlock-cancelled":
            lockState = .covered
            unlockProblem = nil
        case "notice" where parts.count >= 3:
            let task = parts[2]
            switch parts[1] {
            case "confirmed":
                taskNotices[task] = TaskNotice(kind: .confirmed, text: "Approved with passkey · build started", at: Date())
            case "changed":
                var shown: ApprovalTerms?
                if let terms = (try? CompanionDemoFixtures.steps(task: task))?.waitingTerms {
                    shown = ApprovalTerms(
                        key: terms.key, revision: terms.revision,
                        rows: terms.rows.map { $0.label == "Done when" ? .init(label: $0.label, words: "Something older", lines: $0.lines) : $0 },
                        warnings: terms.warnings, usualLabel: terms.usualLabel, usual: terms.usual
                    )
                }
                taskNotices[task] = TaskNotice(kind: .changed, text: ApprovalCopy.changedMessage(.approve), shownTerms: shown)
            default:
                taskNotices[task] = TaskNotice(kind: .failed, text: "Your Mac couldn't verify that passkey. Try again, or add a new passkey in Settings.")
            }
        case "reviewing":
            let task = "t-live-watch"
            if let steps = try? CompanionDemoFixtures.steps(task: task), let data = try? JSONEncoder().encode(steps),
               let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], var cards = object["cards"] as? [[String: Any]],
               var review = cards.first(where: { $0["key"] as? String == "build" }) {
                let start = ISO8601DateFormatter().string(from: Date.now.addingTimeInterval(-480))
                for i in cards.indices where ["build", "checks"].contains(cards[i]["key"] as? String ?? "") {
                    cards[i]["state"] = "done"
                    cards[i]["mark"] = "done"
                    cards[i]["runs"] = [Int]()
                    cards[i]["sentence"] = cards[i]["key"] as? String == "checks" ? "Quick check passed · 42 s" : "Built the changes"
                }
                review.merge(["key": "review", "label": "Review", "sentence": "Reviewing, part 4 of 14",
                              "startedAt": start, "latestStartedAt": start, "agent": ["provider": "codex"]]) { _, new in new }
                cards.insert(review, at: cards.firstIndex { $0["key"] as? String == "ready" } ?? cards.count)
                debugPatches[task] = ["headline": "Reviewing", "cards": cards,
                    "steer": ["canSteer": false, "pause": false, "stopRun": 41, "stopLabel": "Stop"] as [String: Any],
                    "liveProgress": ["title": "Reviewing · part 4 of 14", "detail": Self.reviewLines.last ?? "",
                                     "startedAt": start, "changes": false] as [String: Any]]
            }
        case "failed-check" where parts.count >= 2:
            debugFailedChecks.insert(parts[1])
            if let steps = try? CompanionDemoFixtures.steps(task: parts[1]), let data = try? JSONEncoder().encode(steps),
               let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], var cards = object["cards"] as? [[String: Any]] {
                for index in cards.indices where cards[index]["key"] as? String == "checks" { cards[index]["sentence"] = "1 of 42 checks failed" }
                debugPatches[parts[1], default: [:]]["cards"] = cards
            }
        case "commands-on", "commands-off":
            let on = state == "commands-on"
            let commands = CommandSettings(on: on, projects: on ? [.init(id: "shop", name: "Storefront and checkout", on: false)] : [])
            passkeyStatus = PasskeyStatus(registered: true, count: 1, enrollmentOpen: false, rpId: "toolroll.dev", commands: commands)
        case "policy":
            let minutes = parts.count > 1 ? Int(parts[1]) ?? 60 : 60
            passkeyStatus = PasskeyStatus(registered: true, count: 1, enrollmentOpen: false, rpId: "toolroll.dev", windowMinutes: minutes,
                                          policy: PhoneApprovalPolicy(minutes: minutes, source: "phone", words: ""))
        case "live-question", "closed-question":
            let closed = state == "closed-question"
            let task = closed ? "t-frame-limits" : "t-live-watch"
            var ask: [String: Any] = ["id": 7, "run": closed ? 38 : 41, "agent": "Codex", "digest": "fixture",
                "text": closed ? "Should large replies use the same limit for each account?" : "Keep the lock or re-enable recall?"]
            if closed { ask["closed"] = "The build ended without an answer." }
            debugPatches[task, default: [:]]["agentQuestion"] = ask
        case "checked-out":
            debugPatches[CompanionDemoFixtures.doneTask] = ["landing": NSNull(), "finish": [
                "step": "land", "canAct": true, "branch": "main", "canLand": false,
                "kept": ["branch": "main", "commit": "3f2a1c9d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39"]
            ] as [String: Any]]
        case "slow-pictures":
            slowPictures = true
        case "review-running":
            debugPatches[CompanionDemoFixtures.reviewTask] = ["review": NSNull(), "cards": [],
                "resultAsk": ["act": "wait", "label": "", "sentence": "The automatic review is running."]]
        case "decide-finding", "two-findings", "gone-finding":
            let task = CompanionDemoFixtures.reviewTask
            let id = state == "two-findings" ? 2 : 1
            let gone = state == "gone-finding"
            let rows: [[String: Any]] = (1...id).reversed().map { n in
                ["id": n, "source": "build-review", "from": "Reviewer", "severity": "High", "state": "with-person",
                 "file": gone ? "src/old-reader.ts" : "src/framing.ts", "line": n * 24,
                 "summary": n == 2 ? "A long reply could make other messages wait." : "A reply at the size limit could lose its last character."]
            }
            let reply = id == 2 ? "Large replies now share the link with other messages." : "The last character is included in the byte count."
            var ask = ["act": "decide", "label": "Decide", "sentence": "The reviewer and builder couldn’t agree, so decide whether this needs a fix.", "reply": reply]
            if gone { ask["changed"] = "The file this points to is gone in this version." }
            let recovery: [String: Any] = ["kind": "finding", "task": task, "finding": id, "round": 2, "run": 38,
                "head": "1276aaf", "digest": "fixture", "summary": (rows[0]["summary"] as? String ?? "") + "\n\n" + reply]
            debugPatches[task] = ["resultAsk": ask, "recovery": recovery, "findings": rows, "earlier": gone ? [id] : []]
        case "unsent-answer" where isDemoMode:
            let key = AnswerDraftID(task: "t-frame-limits", run: 38, kind: .live, id: 7, digest: "fixture")
            answersByPairing["demo"] = [key: "Use the same limit for every account, including shared accounts."]
        case "held-task":
            debugPatches["t-auth-refresh"] = ["cards": [], "scopedHolds": true, "releasable": ["id": 4, "reason": "Paused until the cookie settings are confirmed.", "digest": "fixture"] as [String: Any]]
        case "blocked-task":
            debugPatches["t-auth-refresh"] = ["recovery": [
                "kind": "route", "task": "t-auth-refresh", "digest": "fixture",
                "summary": "Choose a builder for this task. You’ll review the plan before it starts.",
                "choices": [["id": "claude|claude-opus-5-6", "label": "Claude · claude-opus-5-6"]],
            ] as [String: Any]]
        case "protected" where parts.count >= 2:
            debugPatches[parts[1], default: [:]]["passkey"] = [
                "protectedWork": true, "release": false, "protectedPaths": ["src/companion/framing.ts"],
            ]
        case "exception" where parts.count >= 2:
            if let review = (try? CompanionDemoFixtures.steps(task: parts[1]))?.review {
                debugPatches[parts[1], default: [:]]["review"] = [
                    "run": review.run, "receipt": review.receipt, "source": review.source,
                    "accept": ["owed": "exception", "blockers": ["e2e · login-flow", "lint · 3 warnings as errors"], "needs": NSNull()],
                ] as [String: Any]
            }
        case "two-macs":
            useRecord()
            let a = PairedMac(id: "debug00000000000a", record: record, label: "Studio Mac", keyPrefix: "debug.a.", lastUsedAt: Date())
            let bRecord = PairedWorkspaceRecord(
                workspaceId: "ws-debug-2", workspaceLabel: "Build Mac", machineId: "m-debug-2",
                paths: [CompanionPath(kind: .direct, url: "ws://192.168.1.21:4199/v1/direct")],
                macStaticPubBase64Url: CompanionRelayAuth.base64UrlEncode(Data(repeating: 8, count: 32)),
                deviceId: "dev-debug-2", recoveryGeneration: String(repeating: "0", count: 32), pairedAt: Date()
            )
            let b = PairedMac(id: "debug00000000000b", record: bRecord, label: "Build Mac", keyPrefix: "debug.b.", lastUsedAt: Date().addingTimeInterval(-600))
            macs = [a, b]
            activeMacID = a.id
            var snapA = CompanionSnapshot(machineId: record.machineId, deviceId: record.deviceId, savedAt: Date(), workspaceLabel: "Studio Mac",
                                          needsCount: liveStore.counts.needsCount)
            for view in WorkView.allCases { if let page = liveStore.inboxBox(view).latestPage { snapA.inbox[view.rawValue] = page } }
            macSnapshots[a.id] = snapA
            if let rows = try? CompanionDemoFixtures.workRows() {
                let needs = Array(rows.rows.filter { $0.rank == 0 }.suffix(1))
                let running = Array(rows.rows.filter { $0.rank == 1 }.prefix(1))
                macSnapshots[b.id] = CompanionSnapshot(
                    machineId: bRecord.machineId, deviceId: bRecord.deviceId, savedAt: Date().addingTimeInterval(-240), workspaceLabel: "Build Mac",
                    needsCount: needs.count,
                    inbox: [WorkView.needsYou.rawValue: InboxPage(rows: needs, otherNeeds: [], next: nil),
                            WorkView.running.rawValue: InboxPage(rows: running, otherNeeds: [], next: nil)]
                )
            }
            macReach = [a.id: .reachable, b.id: .reachable]
        case "approvals-setup":
            approvalsSetup = parts.count > 1 && parts[1] == "failed"
                ? .failed("Your Mac couldn't verify that passkey. Try again, or add a new passkey in Settings.") : .offer
        case "no-passkey":
            passkeyStatus = PasskeyStatus(registered: false, count: 0, enrollmentOpen: parts.count > 1 && parts[1] == "open", rpId: "toolroll.dev", windowMinutes: 15)
        case "outcome-unknown":
            outcomeUnknownMessage = "Your Mac didn't confirm whether that went through. Check the task before trying again."
        case "pairing-code":
            _ = pairingGate.begin()
            _ = pairingGate.codeReady("HFX-2B0", attempt: pairingGate.current)
        case "pairing-contacting":
            _ = pairingGate.begin()
        case "pairing-finishing":
            let attempt = pairingGate.begin()
            _ = pairingGate.finishing(attempt: attempt)
        case "pairing-error":
            let kinds: [String: CompanionPairingError] = [
                "cancelled": .cancelled, "expired": .expired, "contested": .contested, "failed": .failed, "interrupted": .interrupted,
            ]
            let error = kinds[parts.count > 1 ? parts[1] : "failed"] ?? .failed
            pairingErrorTitle = error.title
            pairingError = error.userMessage
        default:
            break
        }
    }
    #endif
}

enum ApprovalsSetupStep: Equatable {
    case offer
    case running
    case failed(String)
    case choosePolicy(Int, problem: String?)
}

struct TaskNotice: Equatable {
    enum Kind: Equatable {
        case confirmed
        case changed
        case failed
    }

    let id = UUID()
    let kind: Kind
    let text: String
    var at: Date?
    var shownTerms: ApprovalTerms?
}

struct PasskeyMessage: Equatable {
    let isError: Bool
    let text: String
}

extension PasskeyManager.PasskeyError {
    var approvalError: Error {
        switch self {
        case .cancelled: return CancellationError()
        case .invalidChallenge: return ApprovalLocalRefusal("Your Mac sent a passkey request this \(CompanionDeviceName.current) can't read. Update Toolroll on both.")
        case .noWindow: return ApprovalLocalRefusal("Couldn't show the passkey sheet. Try again.")
        case .missingUserHandle, .unsupportedResponse: return ApprovalLocalRefusal("iOS didn't return a usable passkey. Try again.")
        case .authorizationFailed: return ApprovalLocalRefusal("Your passkey couldn't be used. Try again, or add a passkey in Settings.")
        }
    }
}

enum LocalNetworkAccess {
    nonisolated(unsafe) private static var promptBrowser: NWBrowser?
    private static let queue = DispatchQueue(label: "dev.toolroll.companion.local-network")

    @MainActor
    static func requestPrompt() {
        guard promptBrowser == nil else { return }
        let browser = NWBrowser(for: .bonjour(type: CompanionWire.bonjourService, domain: nil), using: .tcp)
        promptBrowser = browser
        browser.start(queue: queue)
        queue.asyncAfter(deadline: .now() + 30) { browser.cancel() }
    }

    static func isLocal(_ host: String) -> Bool {
        let parts = host.split(separator: ".").compactMap { UInt8($0) }
        guard parts.count == 4 else { return false }
        return parts[0] == 10 || (parts[0] == 172 && (16...31).contains(parts[1])) || (parts[0] == 192 && parts[1] == 168)
    }

    static func isDenied(host: String, port: UInt16) async -> Bool {
        guard let endpointPort = NWEndpoint.Port(rawValue: port) else { return false }
        let connection = NWConnection(host: NWEndpoint.Host(host), port: endpointPort, using: .tcp)
        let answer = FirstAnswer<Bool>()
        return await withCheckedContinuation { continuation in
            answer.set(continuation)
            connection.stateUpdateHandler = { state in
                switch state {
                case .waiting, .failed, .ready:
                    answer.give(connection.currentPath?.unsatisfiedReason == .localNetworkDenied)
                    connection.cancel()
                default:
                    break
                }
            }
            connection.start(queue: queue)
            queue.asyncAfter(deadline: .now() + 1.5) {
                answer.give(false)
                connection.cancel()
            }
        }
    }
}

private final class FirstAnswer<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Value, Never>?

    func set(_ continuation: CheckedContinuation<Value, Never>) { lock.withLock { self.continuation = continuation } }

    func give(_ value: Value) {
        let pending: CheckedContinuation<Value, Never>? = lock.withLock {
            defer { continuation = nil }
            return continuation
        }
        pending?.resume(returning: value)
    }
}

enum CardApprovalOutcome {
    case done(ApprovalResult)
    case failed(ApprovalFailure)
}

extension CompanionAppState {
    func unlockApprovalsNow() async throws {
        guard !isDemoMode, !isDebugFrozen else { return }
        guard let ticket = sessionTicket(), let session = currentSession(ticket) else { throw CompanionMacRoutingError.notActive }
        try await unlockApprovalsNow(ticket: ticket, session: session)
    }
}

extension CompanionAppState {
    func currentSession(_ ticket: MacSessions.Ticket?) -> MacSession? { sessions.current(ticket) }

    func unlockApprovalsNow(ticket: MacSessions.Ticket?, session: MacSession) async throws {
        guard isCurrent(ticket, session) else { throw CompanionMacRoutingError.notActive }
        if supportsPhoneActs && (alwaysAsk || passkeyStatus?.windowMinutes == 0) {
            guard await windowSafe(session) else { throw CancellationError() }
            return
        }
        let minutes = passkeyStatus?.windowMinutes ?? 0
        guard minutes > 0 else { throw ApprovalLocalRefusal("This \(CompanionDeviceName.current) asks for your passkey every time, so approvals can't stay unlocked. Change it in Settings, or do this on your Mac.") }
        let response = try await openWindow(ticket: ticket, session: session, minutes: minutes)
        if let until = RelativeTime.date(response.freshUntil) {
            passkeyStatus = passkeyStatus?.with(freshUntil: response.freshUntil)
            approvalsAccess = .unlocked(until: until)
        }
    }

    private func openWindow(ticket: MacSessions.Ticket?, session: MacSession, minutes: Int) async throws -> ApprovalsUnlockResponse {
        let life = currentLifecycle, revision = lockRevision, modern = supportsChangeSessions
        guard await windowSafe(session) else { throw CompanionMacRoutingError.notActive }
        return try await ApprovalsUnlockFlow.run(
            stillOwns: { life == self.currentLifecycle && revision == self.lockRevision && self.appIsActive && self.isCurrent(ticket, session) },
            notOwned: CompanionMacRoutingError.notActive,
            challenge: {
                if modern { return try await session.source.sessionChallenge(minutes: minutes) }
                return try await session.source.approvalsUnlockChallenge(minutes: minutes)
            },
            assert: { try await self.confirmWithPasskey($0, demo: false) },
            unlock: { challenge, assertion in
                if modern {
                    let answer = try await session.source.openSession(minutes: minutes, challenge: challenge.challenge, assertion: assertion)
                    guard answer.unlocked == true, RelativeTime.date(answer.freshUntil) != nil else { throw CompanionMacRoutingError.notActive }
                    return answer
                }
                return try await session.source.approvalsUnlock(minutes: minutes, challenge: challenge.challenge, assertion: assertion)
            }, relock: { await self.relockAfterLeaving(session, ticket: ticket) })
    }

    private func installConfirmation(_ session: MacSession) async {
        await session.client.setConfirmation { [weak self, weak session] method, body, live in
            guard let self, let session else { throw CancellationError() }
            return try await self.confirmAct(session, method, body, live)
        }
    }

    private func confirmAct(_ session: MacSession, _ method: String, _ body: String, _ live: Bool) async throws -> CompanionRelayClient.SignedAct? {
        if isLoginOnlyPasskeys { return nil }
        let ticket = sessions.ticket(), revision = lockRevision, life = currentLifecycle
        func current() -> Bool {
            isCurrent(ticket, session) && revision == lockRevision && life == currentLifecycle && isActive && !Task.isCancelled
        }
        guard current(), UIApplication.shared.isProtectedDataAvailable, await windowSafe(session), current() else { throw CancellationError() }
        if !live && !alwaysAsk {
            let status = try await session.source.passkeyStatus()
            guard current(), !alwaysAsk else { throw CancellationError() }
            passkeyStatus = status
            if (status.windowMinutes ?? 0) > 0 {
                try await unlockApprovalsNow(ticket: ticket, session: session)
                guard current(), !alwaysAsk else { throw CancellationError() }
                return nil
            }
        }
        let salt = UUID().uuidString
        let digest = SHA256.hash(data: Data([salt, method, body].joined(separator: "\n").utf8)).map { String(format: "%02x", $0) }.joined()
        let challenge: ApprovalChallengeResponse = try await session.client.call("approval.challenge",
            params: ["verb": "policy", "action": "phone", "digest": digest])
        guard current(), challenge.binding?.action == "phone", challenge.binding?.digest == digest else { throw CancellationError() }
        let assertion = try await confirmWithPasskey(challenge, demo: false)
        guard current() else { throw CancellationError() }
        return .init(body: body, salt: salt, challenge: challenge.challenge, assertion: assertion)
    }

    func secretProof(_ method: String, _ fields: [String: String], source: LiveCompanionSource) async throws -> String? {
        guard supportsChangeSessions, !isLoginOnlyPasskeys else { return nil }
        struct Proof: Encodable { let salt: String, challenge: String, assertion: WebAuthnAssertion }
        let salt = UUID().uuidString, ticket = sessions.ticket(), revision = lockRevision
        let request = try await source.secretChallenge(method: method, fields: fields, salt: salt)
        guard isCurrent(ticket), revision == lockRevision else { throw CancellationError() }
        let signed = try await confirmWithPasskey(request, demo: false)
        guard isCurrent(ticket), revision == lockRevision, isActive, !Task.isCancelled else { throw CancellationError() }
        return String(decoding: try JSONEncoder().encode(Proof(salt: salt, challenge: request.challenge, assertion: signed)), as: UTF8.self)
    }

    func changeProof(_ challenge: ApprovalChallengeResponse, session: MacSession?, demo: Bool) async throws -> WebAuthnAssertion {
        if let session, !demo, session !== sessions.active { throw CancellationError() }
        if !demo, isLoginOnlyPasskeys { return .session }
        guard !demo, supportsChangeSessions, !alwaysAsk, challenge.sessionEligible ?? (challenge.verb == "terminal"),
              let session, session === sessions.active else { return try await confirmWithPasskey(challenge, demo: demo) }
        let ticket = sessions.ticket(), revision = lockRevision
        guard await windowSafe(session) else { throw CompanionMacRoutingError.notActive }
        let status = try await session.source.passkeyStatus()
        guard isCurrent(ticket, session), revision == lockRevision, !alwaysAsk, isActive, !Task.isCancelled else { throw CancellationError() }
        passkeyStatus = status
        return try await PhoneWriteGate.proof(eligible: challenge.sessionEligible ?? (challenge.verb == "terminal"),
            alwaysAsk: alwaysAsk, minutes: status.windowMinutes, unlocked: status.sessionOpen == true && approvalsUnlockedUntil(now: .now) != nil,
            unlock: { try await self.unlockApprovalsNow(ticket: ticket, session: session) },
            live: { try await self.confirmWithPasskey(challenge, demo: false) })
    }

    func prepareCardApproval(card: Int, act: PhoneApprovalAct) async throws -> PreparedCardApproval {
        guard canRunActions else { throw ApprovalLocalRefusal("Your Mac is offline. Nothing is queued.") }
        let demo = isDemoMode || isDebugFrozen
        let ticket = sessions.ticket()
        let session = demo ? nil : sessions.current(ticket)
        guard demo || session != nil else { throw ApprovalLocalRefusal("Your Mac is offline. Nothing is queued.") }
        let source: any CompanionDataSource = session?.source ?? demoSource
        let safe = isLoginOnlyPasskeys ? true : await windowSafe(session)
        let live = isLoginOnlyPasskeys ? false : (alwaysAsk || !safe)
        let prepared = try await ApprovalRunner.prepareCard(card: card, act: act, source: source, alwaysAsk: live)
        guard demo || isCurrent(ticket, session!) else { throw ApprovalLocalRefusal(CompanionMacRoutingError.notActive.message) }
        preparedCards.append(MacAddressed(prepared, mac: session?.id ?? "demo"))
        if preparedCards.count > 4 { preparedCards.removeFirst(preparedCards.count - 4) }
        return prepared
    }

    func confirmCardApproval(_ prepared: PreparedCardApproval) async -> CardApprovalOutcome? {
        guard !actionInFlight else { return nil }
        let intent = prepared.act.intent
        guard canRunActions else { return .failed(ApprovalFailure(kind: .failed, message: "Your Mac is offline. Nothing is queued.")) }
        let demo = isDemoMode || isDebugFrozen
        guard let addressed = preparedCards.last(where: { (try? $0.value(for: $0.mac)) == prepared }),
              (try? addressed.value(for: demo ? "demo" : sessions.active?.id)) != nil
        else { return .failed(ApprovalFailure(kind: .failed, message: CompanionMacRoutingError.notActive.message)) }
        let ticket = sessions.ticket()
        let session = demo ? nil : sessions.current(ticket)
        guard demo || session != nil else { return .failed(ApprovalFailure(kind: .failed, message: CompanionMacRoutingError.notActive.message)) }
        actionInFlight = true
        defer { actionInFlight = false }
        let source: any CompanionDataSource = session?.source ?? demoSource
        let approvalKeys = session?.approvals ?? demoApprovals
        let life = lifecycle
        do {
            let safe = isLoginOnlyPasskeys ? true : await windowSafe(session)
            let live = isLoginOnlyPasskeys ? false : (alwaysAsk || !safe)
            let result = try await LeaveRelock.run({
                try await ApprovalRunner.runPreparedCard(prepared, source: source, keys: approvalKeys, alwaysAsk: live) { challenge in
                    try await self.changeProof(challenge, session: session, demo: demo)
                }
            }, left: { [unowned self] in !isLoginOnlyPasskeys && session != nil && (live || alwaysAsk || Task.isCancelled || life != lifecycle || !isCurrent(ticket, session!)) },
               relock: { if let session { await self.relockAfterLeaving(session, ticket: ticket) } })
            approvalKeys.settle(intent, error: nil)
            preparedCards.removeAll { (try? $0.value(for: $0.mac)) == prepared }
            if demo { demoDoneTasks.insert(intent.task) }
            guard demo || isCurrent(ticket, session!) else { return nil }
            setNotice(.init(kind: .confirmed, text: ApprovalCopy.confirmation(result), at: Date()), for: intent.task, clearAfter: .seconds(8))
            if !demo { await refreshAfterAction(intent.task) }
            return .done(result)
        } catch {
            approvalKeys.settle(intent, error: error)
            guard demo || isCurrent(ticket, session!) else { return nil }
            if !demo { await refreshAfterAction(intent.task) }
            guard demo || isCurrent(ticket, session!) else { return nil }
            guard let failure = ApprovalCopy.failure(error, verb: intent.verb) else { return nil }
            return .failed(failure)
        }
    }

    func setApprovalPolicy(minutes: Int) async -> String? {
        guard !isDemoMode, !isDebugFrozen else { return nil }
        guard canRunActions, let ticket = sessions.ticket(), let session = sessions.current(ticket) else {
            return "Your Mac is offline. Change this when it's back."
        }
        let current = passkeyStatus?.policy ?? PhoneApprovalPolicy(minutes: passkeyStatus?.windowMinutes ?? 0, source: "workspace")
        do {
            if PhoneApprovalPolicy.loosens(from: current, to: minutes) {
                let challenge = try await session.source.policyChallenge(minutes: minutes)
                guard isCurrent(ticket, session) else { return nil }
                let assertion = try await confirmWithPasskey(challenge, demo: false)
                guard isCurrent(ticket, session) else { return nil }
                _ = try await session.source.setApprovalPolicy(minutes: minutes, challenge: challenge.challenge, assertion: assertion)
            } else {
                _ = try await session.source.setApprovalPolicy(minutes: minutes, challenge: nil, assertion: nil)
            }
            guard isCurrent(ticket, session) else { return nil }
            await refreshPasskeyStatus()
            return nil
        } catch is CancellationError {
            return nil
        } catch {
            guard isCurrent(ticket, session) else { return nil }
            return ApprovalCopy.failure(error, verb: .approve)?.message
        }
    }

    func dismissCommandNotice(_ notice: String) async -> String? {
        guard passkeyStatus?.commands?.notice == notice else { return nil }
        guard !usesDemoData, !actionInFlight, let ticket = sessions.ticket(),
              let session = sessions.current(ticket) else { return "Reconnect and try again." }
        actionInFlight = true
        defer { actionInFlight = false }
        try? await session.source.dismissCommandNotice(notice)
        guard isCurrent(ticket, session) else { return nil }
        await refreshPasskeyStatus()
        guard isCurrent(ticket, session), passkeyStatus?.commands?.notice == notice else { return nil }
        return "Couldn’t dismiss the notice. Try again."
    }

    func changeCommands(_ change: CommandChange, title: String, pairing: String?) async -> String? {
        let demo = isDebugFrozen && isDemoMode
        let ticket = sessions.ticket()
        let session = usesDemoData ? nil : sessions.current(ticket)
        guard !actionInFlight, pairing != nil, pairing == chatScope, let settings = passkeyStatus?.commands,
              settings.canEnable != false || (!change.on && change.project == "all"),
              demo || (canRunActions && session != nil) else {
            return "Reconnect to change this setting."
        }
        actionInFlight = true
        defer { actionInFlight = false }
        func current() -> Bool {
            pairing == chatScope && (demo ? isDemoMode && isDebugFrozen : session.map { isCurrent(ticket, $0) } == true)
        }
        do {
            var challenge: String?
            var assertion: WebAuthnAssertion?
            if change.on && !isLoginOnlyPasskeys {
                guard passkeyStatus?.registered == true else { return "Set up a passkey in Approvals and safety." }
                let ask: ApprovalChallengeResponse
                if let session { ask = try await session.source.commandChallenge(change) }
                else {
                    #if DEBUG
                    ask = ApprovalChallengeResponse(challenge: "demo", rpId: "fixture", allowCredentials: [], userVerification: "required",
                        verb: "policy", wording: change.wording(title), expiresAt: "demo", binding: ChallengeBinding(verb: "policy",
                            project: change.project, title: title, on: true, action: "commands", inherit: change.inherit))
                    #else
                    return nil
                    #endif
                }
                guard current(), change.matches(ask, title: title) else {
                    throw ApprovalLocalRefusal("Settings changed. Choose again.")
                }
                challenge = ask.challenge
                assertion = try await confirmWithPasskey(ask, demo: demo)
            }
            guard current(), isActive, !Task.isCancelled else { return nil }
            if let session {
                try await session.source.saveCommands(change, challenge: challenge, assertion: assertion)
                let status = try await session.source.passkeyStatus()
                guard current() else { return nil }
                passkeyStatus = status
            }
            #if DEBUG
            if demo {
                var projects = settings.projects.filter { $0.id != change.project }
                if change.project != "all" && !change.inherit { projects.append(.init(id: change.project, name: title, on: change.on)) }
                passkeyStatus = PasskeyStatus(registered: true, count: 1, enrollmentOpen: false, rpId: "fixture",
                    commands: .init(on: change.project == "all" ? change.on : settings.on, projects: projects))
            }
            #endif
            guard let updated = passkeyStatus?.commands else { return "This setting is no longer available." }
            let saved = updated.projects.first { $0.id == change.project }?.on
            let matches = change.project == "all" ? updated.on == change.on : saved == (change.inherit ? nil : change.on)
            return matches ? nil : "Settings changed. Choose again."
        } catch {
            guard current(), !(error is CancellationError) else { return nil }
            await refreshPasskeyStatus()
            guard current() else { return nil }
            if error is CompanionConnectionError { return "Reconnect and check the setting." }
            if let rpc = error as? CompanionRPCError, rpc.code == ApprovalCopy.notFound { return "Project unavailable." }
            return ApprovalCopy.failure(error, verb: .approve)?.message ?? "Couldn’t save the change. Try again."
        }
    }

    func changeFast(on: Bool, digest: String) async -> String? {
        guard !isDemoMode, !isDebugFrozen, canRunActions, let ticket = sessions.ticket(), let session = sessions.current(ticket) else {
            return "Reconnect to your Mac to change Fast."
        }
        do {
            let challenge = try await session.source.fastChallenge(on: on, digest: digest)
            guard isCurrent(ticket, session) else { return nil }
            guard challenge.verb == "policy", challenge.binding?.action == "fast", challenge.binding?.on == on,
                  challenge.binding?.digest == digest, (isLoginOnlyPasskeys || challenge.freshApproved != true) else {
                return "Settings changed. Review Fast again."
            }
            let assertion = isLoginOnlyPasskeys ? WebAuthnAssertion.session : try await confirmWithPasskey(challenge, demo: false)
            guard isCurrent(ticket, session) else { return nil }
            let result = try await session.source.changeFast(on: on, digest: digest, challenge: challenge.challenge, assertion: assertion)
            guard isCurrent(ticket, session) else { return nil }
            await refreshPasskeyStatus()
            return result.ok && passkeyStatus?.fast?.on == on ? nil : "Check Fast in Settings → Approvals and safety."
        } catch is CancellationError {
            return nil
        } catch {
            guard isCurrent(ticket, session) else { return nil }
            await refreshPasskeyStatus()
            return ApprovalCopy.failure(error, verb: .approve)?.message ?? "Couldn’t change Fast. Try again."
        }
    }

    func finishApprovalsSetup(minutes: Int) async {
        guard case .choosePolicy = approvalsSetup else { return }
        let ticket = sessions.ticket()
        if passkeyStatus?.policy?.minutes != minutes, let problem = await setApprovalPolicy(minutes: minutes) {
            guard sessions.current(ticket) != nil, case .choosePolicy = approvalsSetup else { return }
            approvalsSetup = .choosePolicy(minutes, problem: problem)
            return
        }
        guard sessions.current(ticket) != nil || isDemoMode else { return }
        approvalsSetup = nil
    }
}

extension CompanionAppState {
    var supportsLists: Bool { usesDemoData || macFeatures?.contains("lists.v1") == true }
    var lists: ListPreferences { store.lists.preferences }

    func loadLists(quiet: Bool = false) async {
        guard supportsLists, !usesDemoData, canRunActions else { return }
        await listReads.request { [weak self] in
            guard let self, self.supportsLists, !self.usesDemoData, self.canRunActions else { return }
            self.store.invalidateListReads()
            let scope = self.canvasSession, ticket = self.store.listRevision, holdScope = self.currentScrollScope
            let seq = self.nextReadSequence()
            do {
                let saved = try await self.fetch { try await $0.listPreferences() }
                guard scope == self.canvasSession, ticket == self.store.listRevision else { return }
                self.actOwner()?.workKeys.settleArchivedItems(in: saved)
                let immediate = !quiet || CompanionUrgentChange.listsRequiresImmediateApply(current: self.store.lists.preferences, next: saved)
                let apply: @MainActor () -> Void = {
                    guard scope == self.canvasSession else { return }
                    let runBody = {
                        if self.store.applyLists(saved, demo: self.usesDemoData, ticket: ticket) { self.scheduleSnapshot() }
                    }
                    #if DEBUG
                    DebugScrollBenchMetrics.withSpan("lists.apply") { runBody() }
                    #else
                    runBody()
                    #endif
                }
                if immediate {
                    self.scrollGate.applyImmediately(clearingKey: "lists", version: seq, apply)
                } else {
                    self.scrollGate.applyOrDefer(key: "lists", scope: holdScope, version: seq, apply)
                }
            } catch {
                guard !quiet, scope == self.canvasSession, !Task.isCancelled else { return }
                self.notice = loadFailureMessage(error)
            }
        }.value
    }

    func setListItem(_ id: String, to state: ListState) async throws {
        guard canRunActions, let owner = actOwner() else { throw OfflineError() }
        if owner.session != nil {
            try await owner.source.setListItem(id, state: state, key: UUID().uuidString.lowercased())
        }
        owner.workKeys.settle(.archiveListItem(id), error: nil)
        guard owns(owner.ticket, owner.session) else { return }
        scrollGate.applyImmediately(clearingKey: "lists") {
            if self.store.setListItem(id, to: state, demo: self.usesDemoData) {
                self.scheduleSnapshot()
            }
        }
    }

    var canSelectThreads: Bool {
        UIDevice.current.userInterfaceIdiom == .phone && canRunActions && supportsLists && !archiveVisibility.running && lockState == .open
    }

    func archiveThreads(_ items: [ArchiveItem]) {
        guard canSelectThreads, !items.isEmpty, let owner = actOwner() else { return }
        let scope = canvasSession, life = lifecycle, generation = connectionGeneration, ask = alwaysAsk
        archiveWorkChanged = false
        store.invalidateListReads()
        scrollGate.dropDeferred(key: "lists")
        archiveVisibility.begin(items)
        let bound = supportsChangeSessions
        let exclusive = archiveVisibility.hasTasks
        var holding = false
        let release: @MainActor () -> Void = {
            if holding { holding = false; self.actionInFlight = false }
        }
        let batch = archiveVisibility.batch
        let current: @MainActor () -> Bool = {
            self.canvasSession == scope && self.archiveVisibility.batch == batch && self.owns(owner.ticket, owner.session)
        }
        let connected: @MainActor () -> Bool = {
            self.canRunActions && self.lockState == .open && self.isActive &&
                life == self.lifecycle && generation == self.connectionGeneration && ask == self.alwaysAsk
        }
        let available: @MainActor () -> Bool = { connected() && !self.archiveVisibility.projectChanged }
        Task {
            while exclusive && actionInFlight && current() && available() { try? await Task.sleep(for: .milliseconds(50)) }
            if exclusive, current(), available() { (holding, actionInFlight) = (true, true) }
            defer { release() }
            let result = await ArchiveBatch.run(items, keys: owner.workKeys, owns: current, available: available,
                latest: { item in
                    if case .list(let key) = item, key.hasPrefix("direct:") {
                        let id = String(key.dropFirst("direct:".count))
                        guard let chat = self.leadChat.directList?.first(where: { $0.id == id }), chat.threadStatus.canArchiveChat,
                              self.inbox(.all).value?.otherNeeds.contains(where: { $0.turboThread == id }) != true else { return nil }
                    }
                    guard case .task(let id, _) = item else { return item }
                    guard let row = self.row(id), row.archived == nil, let stamp = row.familyStamp, !stamp.isEmpty else { return nil }
                    return .task(id, stamp: stamp)
                }, boundChanges: bound, alwaysAsk: ask, windowSafe: { await self.windowSafe(owner.session) }, unlock: {
                    guard let session = owner.session else { throw CancellationError() }
                    try await self.unlockApprovalsNow(ticket: owner.ticket, session: session)
                }, relock: {
                    if let session = owner.session { self.closeAskedWindow(session, ticket: owner.ticket) }
                }, send: { item, key in
                    guard current(), available() else { throw CancellationError() }
                    guard owner.session != nil else {
                        #if DEBUG
                        if self.isDemoMode && self.failDemoArchive {
                            self.failDemoArchive = false
                            throw CompanionRPCError(code: "stale_task", message: "The task changed. Refresh For you and try again.")
                        }
                        #endif
                        return
                    }
                    switch item {
                    case .task(let task, let stamp):
                        if bound, let session = owner.session {
                            try await self.submitChange(TaskChange(archive: task, stamp: stamp), session: session, ticket: owner.ticket) { signed in
                                guard current(), available(), self.row(task)?.familyStamp == stamp else { throw CancellationError() }
                                try await session.source.submit(signed, key: key)
                            }
                        } else {
                            try await owner.source.fileTask(task, stamp: stamp, operation: .archive, key: key)
                        }
                    case .list(let id):
                        try await owner.source.setListItem(id, state: .archived, key: key)
                    }
                }, reload: { result in
                    release()
                    let tasks = self.archiveVisibility.hasTasks
                    self.store.invalidateListReads()
                    self.scrollGate.dropDeferred(key: "lists")
                    let requestedViews = Set(self.store.loadedInboxViews)
                    var idleAfter: Set<WorkView> = []
                    for item in result.items where result.archived.contains(item.id) {
                        if case .list(let id) = item { _ = self.store.setListItem(id, to: .archived, demo: self.usesDemoData) }
                    }
                    for view in WorkView.allCases where tasks {
                        let box = self.store.inboxBox(view)
                        if view != .archived { _ = box.removeArchived(result.archived) }
                        if box.phase == .loading {
                            let loaded = box.latestPage != nil
                            _ = box.setPhase(loaded ? .loaded : .idle)
                            if !loaded { idleAfter.insert(view) }
                        } else if box.phase == .idle && requestedViews.contains(view) {
                            idleAfter.insert(view)
                        }
                    }
                    let loadedViews = Set(WorkView.allCases.filter { self.store.inboxBox($0).latestPage != nil })
                    self.archiveVisibility.reconcile()
                    defer {
                        if current(), tasks {
                            for view in idleAfter where self.store.inboxBox(view).phase == .idle {
                                _ = self.store.inboxBox(view).setPhase(.failed("Couldn’t refresh. Try again."))
                            }
                        }
                    }
                    guard owner.session != nil else { return }
                    self.scheduleSnapshot()
                    guard connected() else { return }
                    let project = self.workProject?.id
                    let reads = ArchiveVisibility.inboxReads(requested: requestedViews, loaded: loadedViews)
                    for read in reads where tasks && !read.quiet {
                        guard current(), connected(), project == self.workProject?.id else { return }
                        await self.readInbox(read.view, quiet: false)
                    }
                    guard current(), connected() else { return }
                    await self.loadLists(quiet: true)
                    guard current(), tasks || self.archiveWorkChanged else { return }
                    for read in reads where !tasks || read.quiet {
                        guard current(), connected(), project == self.workProject?.id else { return }
                        await self.readInbox(read.view, quiet: read.quiet)
                    }
                    if current(), connected() { await self.loadLiveFleet(afterAction: true) }
                    if tasks, current(), connected() { await self.refreshPasskeyStatus() }
                })
            guard current() else { return }
            archiveVisibility.finishRefresh()
            guard !archiveVisibility.projectChanged else { return }
            if result.failed.isEmpty {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                UIAccessibility.post(notification: .announcement, argument: "Archived \(items.count)")
            } else {
                archiveFailure = result
            }
        }
    }

    func fileTask(_ task: String, stamp: String?, operation: TaskFiling) async throws {
        if usesDemoData {
            try await setListItem("task:" + task, to: operation == .restore ? .normal : operation == .delete ? .deleted : .archived)
            return
        }
        guard let stamp else { throw ApprovalLocalRefusal("Refresh For you and try again.") }
        let scope = canvasSession
        while actionInFlight {
            try await Task.sleep(for: .milliseconds(50))
            guard scope == canvasSession else { throw CancellationError() }
        }
        let result = await runWorkControl(task: task, action: .filing(task: task, stamp: stamp, operation: operation),
                                          confirmMessage: operation == .restore ? "Restored." : operation == .delete ? "Deleted." : "Archived.") { source, key in
            try await source.fileTask(task, stamp: stamp, operation: operation, key: key)
        }
        guard scope == canvasSession else { return }
        guard result else {
            if let failure = notice(for: task), failure.kind == .failed { throw ApprovalLocalRefusal(failure.text) }
            throw CancellationError()
        }
        for view in WorkView.allCases where (view == .archived) == (operation == .restore) {
            _ = store.inboxBox(view).removeTask(task)
        }
        for view in WorkView.allCases where view != .needsYou && store.inboxBox(view).latestPage != nil && (view == .archived) != (operation == .restore) {
            await loadInbox(view, quiet: true)
            guard scope == canvasSession else { return }
        }
    }

    func phoneURL(_ path: String) -> URL? {
        guard let url = listURL(path), url.scheme == "https", let host = url.host?.lowercased(),
              !host.hasPrefix("127."), !["localhost", "::1", "[::1]"].contains(host) else { return nil }
        return url
    }

    func listURL(_ path: String) -> URL? {
        guard path.hasPrefix("/"), !path.hasPrefix("//"), !path.contains("\\"),
              let origin = handoffURL(task: "item"),
              let url = URL(string: path, relativeTo: origin)?.absoluteURL, url.host == origin.host,
              url.scheme == origin.scheme, url.port == origin.port, url.user == nil, url.password == nil else { return nil }
        return url
    }
}

struct DirectMove: Identifiable {
    let id = UUID()
    let source: String
    let target: PairedMac
    let thread: String
    let project: String

    struct Review: Decodable, Sendable {
        let digest, base, provider, model, project: String
        let files: [String]
        let commits, turns: Int
        let dirty, sealed: Bool
    }
    struct Target: Decodable, Sendable { let destination: String }
    struct Check: Decodable, Sendable { let ready: Bool }
    struct Packet: Decodable, Sendable { let data: String }
    struct Receipt: Decodable, Sendable { let threadId: String; let started: Bool }
    struct Problem: LocalizedError {
        let errorDescription: String?
        init(_ text: String) { errorDescription = text }
    }
}

extension CompanionAppState {
    private func moveTarget(_ move: DirectMove) throws -> PairedMac {
        guard directMove?.id == move.id, pairing == .idle, !isDemoMode, !isTerminal,
              let mac = macs.first(where: { $0.id == move.target.id }),
              CompanionMacPin(record: mac.record) == CompanionMacPin(record: move.target.record),
              mac.record.recoveryGeneration == move.target.record.recoveryGeneration,
              mac.scope != move.source else { throw DirectMove.Problem("Pairing changed. Choose the Mac again.") }
        return mac
    }

    func reviewMove(_ move: DirectMove) async throws -> (String, DirectMove.Review) {
        guard let ticket = sessions.ticket(), let source = sessions.current(ticket), source.scope == move.source else {
            throw CancellationError()
        }
        let mac = try moveTarget(move)
        let other = sessions.session(for: mac)
        if let glance = other.glance { await glance.value }
        guard isCurrent(ticket, source), await connectQuietly(other, mac: try moveTarget(move)),
              isCurrent(ticket, source), !other.retired else { throw DirectMove.Problem("Can’t reach the other Mac. Check its connection.") }
        defer {
            if sessions.active !== other {
                Task { @MainActor in
                    if self.sessions.active !== other && other.glance == nil { await other.client.disconnect() }
                }
            }
        }
        let route: DirectMove.Target = try await other.client.call("chat.direct.move.target", params: ["project": move.project])
        guard isCurrent(ticket, source), !other.retired else { throw CancellationError() }
        let review: DirectMove.Review = try await source.client.call("chat.direct.move.preview",
            params: ["threadId": move.thread, "destination": route.destination])
        guard review.project == move.project, isCurrent(ticket, source), !other.retired else { throw CancellationError() }
        let check: DirectMove.Check = try await other.client.call("chat.direct.move.check",
            params: ["project": move.project, "destination": route.destination, "provider": review.provider,
                     "base": review.base, "model": review.model, "source": move.thread])
        guard check.ready, isCurrent(ticket, source), !other.retired else { throw CancellationError() }
        _ = try moveTarget(move)
        return (route.destination, review)
    }

    func sealMove(_ move: DirectMove, destination: String, review: DirectMove.Review) async throws -> String {
        _ = try moveTarget(move)
        guard let ticket = sessions.ticket(), let source = sessions.current(ticket), source.scope == move.source,
              leadChat.composerFiles.values.allSatisfy(\.isEmpty),
              leadChat.book.drafts["direct:" + move.thread] == nil else {
            throw DirectMove.Problem("Send or clear your draft and attachments first.")
        }
        let packet: DirectMove.Packet = try await source.client.call("chat.direct.move.seal",
            params: ["threadId": move.thread, "destination": destination, "digest": review.digest])
        guard isCurrent(ticket, source),
              SHA256.hash(data: Data(packet.data.utf8)).map({ String(format: "%02x", $0) }).joined() == review.digest else {
            throw DirectMove.Problem("Couldn’t confirm the saved move. Retry from the original chat.")
        }
        return packet.data
    }

    func finishMove(_ move: DirectMove, data: String, digest: String) async throws -> DirectMove.Receipt {
        let target = try moveTarget(move)
        guard chatScope == move.source || chatScope == target.scope else { throw CancellationError() }
        if chatScope != target.scope { switchMac(to: target.id) }
        guard let ticket = sessions.ticket(), let session = sessions.current(ticket), session.scope == target.scope,
              await reconnect(quiet: false), isCurrent(ticket, session), session.pin == CompanionMacPin(record: target.record)
        else { throw DirectMove.Problem("Can’t connect. Retry when the receiving Mac is online.") }
        _ = try moveTarget(move)
        let received: DirectMove.Receipt = try await session.client.call("chat.direct.move.receive",
            params: ["data": data, "digest": digest])
        guard isCurrent(ticket, session), directMove?.id == move.id else { throw CancellationError() }
        return received
    }
}

extension UpdateCoordinator {
    func reportUnconfirmedUpdate() {
        updateError = "Lost the connection to your Mac before it confirmed. Check Updates before trying again."
    }
}
