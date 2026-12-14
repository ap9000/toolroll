import Foundation
import Observation

public enum TerminalSessionStoreError: Error, LocalizedError, Equatable, Sendable {
    case liveLimitReached(limit: Int)
    case keptLimitReached(limit: Int)
    case sessionNotFound(String)
    case staleSession

    public var errorDescription: String? {
        switch self {
        case .liveLimitReached(let limit):
            return "You already have \(limit) live terminals running. Close one before starting another."
        case .keptLimitReached(let limit):
            return "You already have \(limit) terminals kept. Remove an ended terminal before starting another."
        case .sessionNotFound(let id):
            return "No terminal session found for \(id)."
        case .staleSession:
            return "Workspace changed while connecting to the terminal."
        }
    }
}

public struct ThreadTerminalLiveState: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case liveAttached
        case liveDetached
        case connecting
        case exited(code: Int?)
        case disconnected
    }

    public let terminalId: String
    public let program: String
    public let branch: String
    public let phase: Phase
    public let isControlling: Bool
    public let controller: String?

    public init(
        terminalId: String,
        program: String,
        branch: String,
        phase: Phase,
        isControlling: Bool,
        controller: String?
    ) {
        self.terminalId = terminalId
        self.program = program
        self.branch = branch
        self.phase = phase
        self.isControlling = isControlling
        self.controller = controller
    }

    public var isRunning: Bool {
        switch phase {
        case .liveAttached, .liveDetached, .connecting:
            return true
        case .exited, .disconnected:
            return false
        }
    }

    public var shortLabel: String {
        switch phase {
        case .liveAttached:
            return isControlling ? "Live" : "Observing"
        case .liveDetached:
            return "Running"
        case .connecting:
            return "Connecting"
        case .exited(let code):
            if let code, code != 0 {
                return "Exit \(code)"
            }
            return "Ended"
        case .disconnected:
            return "Offline"
        }
    }
}

@MainActor
@Observable
public final class TerminalSessionStore {
    public nonisolated static let defaultMaxLiveTerminals = 8
    public nonisolated static let defaultMaxKeptTerminals = 16

    public let maxLiveTerminals: Int
    public let maxKeptTerminals: Int

    public private(set) var sessions: [String: LiveTerminalSession] = [:]
    public private(set) var summaries: [TerminalSummary] = []
    public private(set) var summariesById: [String: TerminalSummary] = [:]
    public private(set) var threadTerminalBindings: [String: String] = [:]
    /// The project each binding was made for. A binding only resolves while the terminal still runs in that project.
    public private(set) var threadTerminalProjects: [String: String] = [:]
    public var activeTerminalId: String? = nil
    public var splitTerminalId: String? = nil
    public private(set) var sessionGeneration: UInt64 = 0
    public private(set) weak var boundClient: ToolrollClient?
    private var hasClientBinding: Bool = false
    private var pendingAttachments: [String: UUID] = [:]
    private var repositories: [String: String] = [:]

    private let surfaceFactory: @MainActor () -> any TerminalSurfaceProtocol
    private let socketFactory: TerminalSocketFactory?

    public init(
        maxLiveTerminals: Int = TerminalSessionStore.defaultMaxLiveTerminals,
        maxKeptTerminals: Int = TerminalSessionStore.defaultMaxKeptTerminals,
        surfaceFactory: @escaping @MainActor () -> any TerminalSurfaceProtocol = { SwiftTermSurface(cols: 100, rows: 28) },
        socketFactory: TerminalSocketFactory? = nil
    ) {
        self.maxLiveTerminals = max(1, maxLiveTerminals)
        self.maxKeptTerminals = max(self.maxLiveTerminals, maxKeptTerminals)
        self.surfaceFactory = surfaceFactory
        self.socketFactory = socketFactory
    }

    public var activeSession: LiveTerminalSession? {
        activeTerminalId.flatMap { sessions[$0] }
    }

    public var splitSession: LiveTerminalSession? {
        splitTerminalId.flatMap { sessions[$0] }
    }

    public var attachedTerminalIds: Set<String> {
        Set(sessions.compactMap { $0.value.isAttached ? $0.key : nil })
    }

    public var renderingTerminalIds: Set<String> {
        Set(sessions.compactMap { $0.value.isRendering ? $0.key : nil })
    }

    public var liveTerminalIds: Set<String> {
        var ids = Set<String>()
        for (id, summary) in summariesById where summary.endedAt == nil {
            if sessions[id]?.isExited != true {
                ids.insert(id)
            }
        }
        for (id, session) in sessions where session.isLive {
            if let summary = summariesById[id], summary.endedAt != nil {
                continue
            }
            ids.insert(id)
        }
        return ids
    }

    public var liveTerminalCount: Int {
        liveTerminalIds.count
    }

    public var keptTerminalIds: Set<String> {
        Set(summariesById.keys).union(sessions.keys)
    }

    public var keptTerminalCount: Int {
        keptTerminalIds.count
    }

    public var canStartNewTerminal: Bool {
        liveTerminalCount < maxLiveTerminals && keptTerminalCount < maxKeptTerminals
    }

    public var hasActiveControllingSession: Bool {
        sessions.values.contains { $0.isAttached && $0.isControlling }
    }

    public nonisolated static func validateTerminalCap(
        summaries: [TerminalSummary],
        maxLive: Int = defaultMaxLiveTerminals,
        maxKept: Int = defaultMaxKeptTerminals
    ) throws {
        let liveCount = summaries.filter { $0.endedAt == nil }.count
        if liveCount >= maxLive {
            throw TerminalSessionStoreError.liveLimitReached(limit: maxLive)
        }
        if summaries.count >= maxKept {
            throw TerminalSessionStoreError.keptLimitReached(limit: maxKept)
        }
    }

    public func validateCanStartNewTerminal() throws {
        if liveTerminalCount >= maxLiveTerminals {
            throw TerminalSessionStoreError.liveLimitReached(limit: maxLiveTerminals)
        }
        if keptTerminalCount >= maxKeptTerminals {
            throw TerminalSessionStoreError.keptLimitReached(limit: maxKeptTerminals)
        }
    }

    public func hasReusableLiveTerminal(
        taskId: String?,
        runId: Int?,
        project: String?,
        program: String,
        reuseExisting: Bool
    ) -> Bool {
        guard reuseExisting, let taskId, !taskId.isEmpty,
              let id = terminalId(forTaskId: taskId),
              !paneOwnedTerminalIds.contains(id), sessions[id]?.isExited != true else { return false }
        if let summary = summariesById[id] {
            return summary.endedAt == nil && summary.program == program && summary.task == taskId
                && (runId == nil || summary.run == runId)
        }
        return runId == nil && sessions[id]?.program == program && sessions[id]?.isLive == true
    }

    public func validateCanStartOrReuseTerminal(
        taskId: String?,
        runId: Int?,
        project: String?,
        program: String,
        reuseExisting: Bool
    ) throws {
        if hasReusableLiveTerminal(
            taskId: taskId,
            runId: runId,
            project: project,
            program: program,
            reuseExisting: reuseExisting
        ) {
            return
        }
        try validateCanStartNewTerminal()
    }

    public func session(for terminalId: String) -> LiveTerminalSession? {
        sessions[terminalId]
    }

    public func syncSummaries(_ incoming: [TerminalSummary]) {
        summaries = incoming
        var nextById: [String: TerminalSummary] = [:]
        for item in incoming {
            nextById[item.id] = item
        }
        summariesById = nextById

        let incomingIds = Set(nextById.keys)
        for (id, session) in sessions {
            if let summary = nextById[id] {
                // Attached sockets deliver output and exit in order. A concurrent
                // state refresh must never truncate the end of the stream.
                if summary.endedAt != nil && !session.isExited && !session.isAttached {
                    session.markExited(code: summary.exit?.code, signal: summary.exit?.signal)
                }
            } else if !id.hasPrefix("demo-term-") && !session.isAttached {
                session.disconnect(clearOutput: true)
                repositories.removeValue(forKey: id)
                sessions.removeValue(forKey: id)
            }
        }

        if let active = activeTerminalId,
           !active.hasPrefix("demo-term-"),
           !incomingIds.contains(active),
           sessions[active]?.isAttached != true {
            activeTerminalId = nil
        }
        if let split = splitTerminalId,
           !split.hasPrefix("demo-term-"),
           !incomingIds.contains(split),
           sessions[split]?.isAttached != true {
            splitTerminalId = nil
        }

        for (key, boundId) in threadTerminalBindings {
            if !boundId.hasPrefix("demo-term-"), !incomingIds.contains(boundId), sessions[boundId] == nil {
                unbind(threadKey: key)
            }
        }
    }

    public func bindClient(_ client: ToolrollClient?) {
        reset(for: client)
    }

    public func isCurrent(generation: UInt64, client: ToolrollClient) -> Bool {
        guard generation == sessionGeneration else { return false }
        if hasClientBinding {
            return boundClient === client
        }
        return true
    }

    public func startAndAttach(
        client: ToolrollClient,
        expectedGeneration: UInt64? = nil,
        taskId: String? = nil,
        project: String = "",
        makeActive: Bool = true,
        start: (ToolrollClient) async throws -> StartRemoteTerminalResponse
    ) async throws -> (started: StartRemoteTerminalResponse, session: LiveTerminalSession)? {
        let generation = expectedGeneration ?? sessionGeneration
        guard isCurrent(generation: generation, client: client) else {
            return nil
        }
        let started: StartRemoteTerminalResponse
        do {
            started = try await start(client)
        } catch {
            guard isCurrent(generation: generation, client: client) else {
                return nil
            }
            throw error
        }
        guard isCurrent(generation: generation, client: client) else {
            return nil
        }
        guard started.ok, !paneOwnedTerminalIds.contains(started.id),
              started.reused || sessions[started.id] == nil else {
            throw TerminalSessionStoreError.staleSession
        }
        do {
            let session = try await attach(client: client, terminalId: started.id, taskId: taskId,
                                           project: project, program: started.program, branch: started.branch,
                                           makeActive: makeActive, expectedGeneration: generation)
            return (started, session)
        } catch {
            guard isCurrent(generation: generation, client: client) else { return nil }
            throw error
        }
    }

    @discardableResult
    public func attach(
        client: ToolrollClient,
        terminalId: String,
        taskId: String? = nil,
        project: String = "",
        program: String = "shell",
        branch: String = "",
        makeActive: Bool = true,
        expectedGeneration: UInt64? = nil
    ) async throws -> LiveTerminalSession {
        let generation = expectedGeneration ?? sessionGeneration
        guard isCurrent(generation: generation, client: client) else {
            throw TerminalSessionStoreError.staleSession
        }
        try enforceCapIfNew(terminalId: terminalId)
        let ticket = UUID()
        pendingAttachments[terminalId] = ticket
        defer {
            if pendingAttachments[terminalId] == ticket { pendingAttachments.removeValue(forKey: terminalId) }
        }
        let admission = try await client.terminalAdmission(terminalId)
        guard isCurrent(generation: generation, client: client), pendingAttachments[terminalId] == ticket,
              !Task.isCancelled, sessions[terminalId]?.isSetup != true else {
            throw TerminalSessionStoreError.staleSession
        }
        try enforceCapIfNew(terminalId: terminalId)
        let session = getOrCreateSession(terminalId: terminalId, setup: admission.setup)
        if let repo = admission.repo { repositories[terminalId] = repo }
        session.attach(request: admission.request, terminalId: terminalId, taskId: taskId,
                       project: project, program: program, branch: branch, client: client, setup: admission.setup, account: admission.account)
        if makeActive { activeTerminalId = terminalId }
        return session
    }

    @discardableResult
    func attach(
        request: URLRequest,
        terminalId: String,
        taskId: String? = nil,
        project: String = "",
        program: String = "shell",
        branch: String = "",
        makeActive: Bool = true
    ) throws -> LiveTerminalSession {
        try enforceCapIfNew(terminalId: terminalId)
        pendingAttachments.removeValue(forKey: terminalId)
        let session = getOrCreateSession(terminalId: terminalId)
        session.attach(
            request: request,
            terminalId: terminalId,
            taskId: taskId,
            project: project,
            program: program,
            branch: branch
        )
        if makeActive {
            activeTerminalId = terminalId
        }
        return session
    }

    @discardableResult
    public func attachDemo(
        terminalId: String,
        taskId: String? = nil,
        project: String = "",
        program: String = "shell",
        branch: String = "",
        controller: String? = "sam",
        me: String = "alex",
        makeActive: Bool = true
    ) throws -> LiveTerminalSession {
        try enforceCapIfNew(terminalId: terminalId)
        pendingAttachments.removeValue(forKey: terminalId)
        let session = getOrCreateSession(terminalId: terminalId)
        session.attachDemo(
            terminalId: terminalId,
            taskId: taskId,
            project: project,
            program: program,
            branch: branch,
            controller: controller,
            me: me
        )
        if makeActive {
            activeTerminalId = terminalId
        }
        return session
    }

    public func detach(terminalId: String) {
        pendingAttachments.removeValue(forKey: terminalId)
        sessions[terminalId]?.detach()
    }

    public func detachAll(except keepIds: Set<String> = []) {
        pendingAttachments = pendingAttachments.filter { keepIds.contains($0.key) }
        for (id, session) in sessions where !keepIds.contains(id) && (session.isAttached || session.isReconnecting) {
            session.detach()
        }
    }

    @discardableResult
    public func reattach(
        terminalId: String,
        client: ToolrollClient,
        makeActive: Bool = false,
        expectedGeneration: UInt64? = nil
    ) async throws -> LiveTerminalSession {
        let generation = expectedGeneration ?? sessionGeneration
        guard isCurrent(generation: generation, client: client) else {
            throw TerminalSessionStoreError.staleSession
        }
        let meta = try metadataForReattach(terminalId: terminalId)
        return try await attach(client: client, terminalId: terminalId, taskId: meta.taskId,
                                project: meta.project, program: meta.program, branch: meta.branch,
                                makeActive: makeActive, expectedGeneration: generation)
    }

    @discardableResult
    func reattach(
        terminalId: String,
        request: URLRequest,
        makeActive: Bool = false
    ) throws -> LiveTerminalSession {
        let meta = try metadataForReattach(terminalId: terminalId)
        return try attach(request: request, terminalId: terminalId, taskId: meta.taskId,
                          project: meta.project, program: meta.program, branch: meta.branch, makeActive: makeActive)
    }

    @discardableResult
    public func reattachDemo(terminalId: String, makeActive: Bool = false) throws -> LiveTerminalSession {
        guard let session = sessions[terminalId] else {
            throw TerminalSessionStoreError.sessionNotFound(terminalId)
        }
        session.reattachDemo()
        if makeActive {
            activeTerminalId = terminalId
        }
        return session
    }

    public func markExited(terminalId: String, code: Int? = nil, signal: Int? = nil) {
        pendingAttachments.removeValue(forKey: terminalId)
        sessions[terminalId]?.markExited(code: code, signal: signal)
        if let existing = summariesById[terminalId], existing.endedAt == nil {
            let ended = TerminalSummary(
                id: existing.id,
                repo: existing.repo,
                project: existing.project,
                program: existing.program,
                branch: existing.branch,
                startedAt: existing.startedAt,
                endedAt: ISO8601DateFormatter().string(from: Date()),
                exit: TermExit(code: code, signal: signal),
                cleanup: existing.cleanup,
                task: existing.task,
                run: existing.run
            )
            summariesById[terminalId] = ended
            summaries = summaries.map { $0.id == terminalId ? ended : $0 }
        }
    }

    public func remove(terminalId: String) {
        pendingAttachments.removeValue(forKey: terminalId)
        repositories.removeValue(forKey: terminalId)
        sessions[terminalId]?.disconnect(clearOutput: true)
        sessions.removeValue(forKey: terminalId)
        summariesById.removeValue(forKey: terminalId)
        summaries.removeAll { $0.id == terminalId }
        if activeTerminalId == terminalId {
            activeTerminalId = nil
        }
        if splitTerminalId == terminalId {
            splitTerminalId = nil
        }
        for (key, boundId) in threadTerminalBindings where boundId == terminalId {
            unbind(threadKey: key)
        }
    }

    public func reset(for client: ToolrollClient? = nil) {
        sessionGeneration &+= 1
        hasClientBinding = true
        boundClient = client
        for session in sessions.values {
            session.disconnect(clearOutput: true)
        }
        sessions.removeAll()
        pendingAttachments.removeAll()
        repositories.removeAll()
        summaries.removeAll()
        summariesById.removeAll()
        threadTerminalBindings.removeAll()
        threadTerminalProjects.removeAll()
        activeTerminalId = nil
        splitTerminalId = nil
    }

    /// A terminal has one presentation owner. Changing owners requires an
    /// explicit move so a delayed start cannot steal a pane's terminal.
    @discardableResult
    public func bind(terminalId: String, toThreadKey key: String, project: String? = nil) -> Bool {
        guard !threadTerminalBindings.contains(where: { $0.value == terminalId && $0.key != key }),
              accepts(terminalId, project: project) else { return false }
        if Self.isPaneKey(key), let previous = threadTerminalBindings[key], previous != terminalId {
            guard sessions[previous]?.isExited == true || summariesById[previous]?.endedAt != nil else { return false }
            detach(terminalId: previous)
        }
        setBinding(terminalId, key: key, project: project)
        return true
    }

    /// A nil source means the unbound sidebar row. Check the source, target
    /// and repository before changing either binding or the active view.
    @discardableResult
    public func transfer(terminalId: String, fromThreadKey source: String?, toPane pane: UUID,
                         project: String? = nil) -> Bool {
        let target = Self.paneThreadKey(pane)
        guard threadTerminalBindings[target] == nil,
              threadTerminalBindings.first(where: { $0.value == terminalId })?.key == source,
              accepts(terminalId, project: project) else { return false }
        if let source {
            guard boundTerminalId(forThreadKey: source) == terminalId else { return false }
            unbind(threadKey: source)
        }
        setBinding(terminalId, key: target, project: project)
        if activeTerminalId == terminalId { activeTerminalId = nil }
        if splitTerminalId == terminalId { splitTerminalId = nil }
        return true
    }

    private func setBinding(_ id: String, key: String, project: String?) {
        if Self.isPaneKey(key), threadTerminalBindings[key] != id {
            pendingAttachments.removeValue(forKey: id)
            sessions[id]?.movedToPane()
        }
        threadTerminalBindings[key] = id
        threadTerminalProjects[key] = repository(id) ?? project
    }

    private func repository(_ id: String) -> String? {
        summariesById[id]?.repo ?? repositories[id]
    }

    private func accepts(_ id: String, project: String?) -> Bool {
        guard sessions[id]?.isSetup != true, summariesById[id] != nil || sessions[id] != nil else { return false }
        guard let project, !project.isEmpty else { return true }
        let label = summariesById[id]?.project ?? sessions[id]?.project
        if let repo = repository(id) {
            if project == repo { return true }
            guard !project.contains("/"), label == project else { return false }
            return !summaries.contains { $0.project == project && $0.repo != repo }
        }
        return label == project || (id.hasPrefix("demo-term-") && label == URL(fileURLWithPath: project).lastPathComponent)
    }

    public func unbind(threadKey key: String) {
        threadTerminalBindings.removeValue(forKey: key)
        threadTerminalProjects.removeValue(forKey: key)
    }

    public func boundTerminalId(forThreadKey key: String) -> String? {
        guard let id = threadTerminalBindings[key] else { return nil }
        guard summariesById[id] != nil || sessions[id] != nil else { return nil }
        if let expected = threadTerminalProjects[key] {
            guard accepts(id, project: expected) else { return nil }
        }
        return id
    }

    // MARK: Pane terminals

    public nonisolated static func paneThreadKey(_ paneId: UUID) -> String {
        "pane:\(paneId.uuidString.lowercased())"
    }

    public nonisolated static func isPaneKey(_ key: String) -> Bool {
        key.hasPrefix("pane:")
    }

    /// Terminals a split pane owns. They are shown only in their pane: never reused, listed or re-bound elsewhere.
    public var paneOwnedTerminalIds: Set<String> {
        Set(threadTerminalBindings.compactMap { Self.isPaneKey($0.key) ? $0.value : nil })
    }

    public func terminalId(forPane paneId: UUID, project: String?) -> String? {
        let key = Self.paneThreadKey(paneId)
        guard let id = boundTerminalId(forThreadKey: key), accepts(id, project: project) else { return nil }
        return id
    }

    /// Lets go of terminals whose pane closed: detach the live view and drop the binding. The terminal itself keeps
    /// running on the console and comes back as an ordinary terminal thread in the sidebar.
    public func releasePaneTerminals(keeping paneIds: Set<UUID>) {
        let keepKeys = Set(paneIds.map(Self.paneThreadKey))
        for (key, id) in threadTerminalBindings where Self.isPaneKey(key) && !keepKeys.contains(key) {
            detach(terminalId: id)
            if activeTerminalId == id { activeTerminalId = nil }
            if splitTerminalId == id { splitTerminalId = nil }
            unbind(threadKey: key)
        }
    }

    public nonisolated static func projectsMatch(_ lhs: String, _ rhs: String) -> Bool {
        !lhs.isEmpty && lhs == rhs
    }

    public func terminalSummary(forTaskId taskId: String) -> TerminalSummary? {
        terminalId(forTaskId: taskId).flatMap { summariesById[$0] }
    }

    public func terminalId(forTaskId taskId: String) -> String? {
        let key = Self.taskThreadKey(taskId)
        if threadTerminalBindings[key] != nil { return boundTerminalId(forThreadKey: key) }
        // A task association comes from the server. Never pick the first
        // matching run when several IDs exist or borrow another key's ID.
        let owned = Set(threadTerminalBindings.values)
        var candidates = Set(summaries.filter { $0.task == taskId }.map(\.id))
        for (id, session) in sessions where summariesById[id] == nil && session.taskId == taskId {
            candidates.insert(id)
        }
        let live = candidates.filter { summariesById[$0]?.endedAt == nil && sessions[$0]?.isExited != true }
        let choices = live.isEmpty ? candidates : live
        guard choices.count == 1, let id = choices.first, !owned.contains(id) else { return nil }
        return id
    }

    public func terminalId(forChatThreadId threadId: String) -> String? {
        boundTerminalId(forThreadKey: Self.chatThreadKey(threadId))
    }

    public func terminalState(forTerminalId terminalId: String) -> ThreadTerminalLiveState? {
        let session = sessions[terminalId]
        let summary = summariesById[terminalId]
        guard session != nil || summary != nil else { return nil }

        let program = session?.program ?? summary?.program ?? "shell"
        let branch = !(session?.branch.isEmpty ?? true) ? (session?.branch ?? "") : (summary?.branch ?? "")

        if let summary, summary.endedAt != nil {
            return ThreadTerminalLiveState(
                terminalId: terminalId,
                program: program,
                branch: branch,
                phase: .exited(code: summary.exit?.code),
                isControlling: false,
                controller: nil
            )
        }

        if let session {
            switch session.connectionState {
            case .connected:
                return ThreadTerminalLiveState(
                    terminalId: terminalId,
                    program: program,
                    branch: branch,
                    phase: session.isAttached ? .liveAttached : .liveDetached,
                    isControlling: session.isControlling,
                    controller: session.controller
                )
            case .connecting:
                return ThreadTerminalLiveState(
                    terminalId: terminalId,
                    program: program,
                    branch: branch,
                    phase: .connecting,
                    isControlling: false,
                    controller: session.controller
                )
            case .detached, .idle:
                return ThreadTerminalLiveState(
                    terminalId: terminalId,
                    program: program,
                    branch: branch,
                    phase: .liveDetached,
                    isControlling: false,
                    controller: nil
                )
            case .exited(let code, _):
                return ThreadTerminalLiveState(
                    terminalId: terminalId,
                    program: program,
                    branch: branch,
                    phase: .exited(code: code),
                    isControlling: false,
                    controller: nil
                )
            case .disconnected:
                return ThreadTerminalLiveState(
                    terminalId: terminalId,
                    program: program,
                    branch: branch,
                    phase: .disconnected,
                    isControlling: false,
                    controller: nil
                )
            }
        }

        return ThreadTerminalLiveState(
            terminalId: terminalId,
            program: program,
            branch: branch,
            phase: .liveDetached,
            isControlling: false,
            controller: nil
        )
    }

    public func terminalState(forTaskId taskId: String) -> ThreadTerminalLiveState? {
        guard let id = terminalId(forTaskId: taskId) else { return nil }
        return terminalState(forTerminalId: id)
    }

    public func terminalState(forChatThreadId threadId: String) -> ThreadTerminalLiveState? {
        guard let id = terminalId(forChatThreadId: threadId) else { return nil }
        return terminalState(forTerminalId: id)
    }

    public static func taskThreadKey(_ taskId: String) -> String {
        "task:\(taskId)"
    }

    public static func chatThreadKey(_ threadId: String) -> String {
        "chat:\(threadId)"
    }

    private func enforceCapIfNew(terminalId: String) throws {
        let alreadyTracked = sessions[terminalId] != nil || summariesById[terminalId] != nil
        if !alreadyTracked && liveTerminalCount >= maxLiveTerminals {
            throw TerminalSessionStoreError.liveLimitReached(limit: maxLiveTerminals)
        }
        if !alreadyTracked && keptTerminalCount >= maxKeptTerminals {
            throw TerminalSessionStoreError.keptLimitReached(limit: maxKeptTerminals)
        }
    }

    private func getOrCreateSession(terminalId: String, setup: Bool = false) -> LiveTerminalSession {
        if let existing = sessions[terminalId] {
            return existing
        }
        let created = LiveTerminalSession(
            surface: setup ? SwiftTermSurface(cols: 100, rows: 28) : surfaceFactory(),
            socketFactory: socketFactory
        )
        sessions[terminalId] = created
        return created
    }

    private func metadataForReattach(terminalId: String) throws -> (taskId: String?, project: String, program: String, branch: String) {
        if let summary = summariesById[terminalId] {
            return (
                taskId: summary.task ?? sessions[terminalId]?.taskId,
                project: summary.project.isEmpty ? (sessions[terminalId]?.project ?? "") : summary.project,
                program: summary.program,
                branch: summary.branch
            )
        }
        if let existing = sessions[terminalId] {
            return (
                taskId: existing.taskId,
                project: existing.project,
                program: existing.program,
                branch: existing.branch
            )
        }
        throw TerminalSessionStoreError.sessionNotFound(terminalId)
    }
}
