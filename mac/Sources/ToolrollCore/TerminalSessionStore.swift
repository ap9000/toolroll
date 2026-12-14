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
        guard reuseExisting else { return false }
        let paneOwned = paneOwnedTerminalIds
        let normalizedTask = taskId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !normalizedTask.isEmpty {
            if summaries.contains(where: {
                !paneOwned.contains($0.id) && $0.endedAt == nil && $0.program == program && $0.task == normalizedTask
                    && (runId == nil || $0.run == nil || $0.run == runId)
            }) {
                return true
            }
            if sessions.contains(where: {
                !paneOwned.contains($0.key) && $0.value.isLive && $0.value.program == program && $0.value.taskId == normalizedTask
            }) {
                return true
            }
            if runId != nil {
                return false
            }
        }
        guard let project, !project.isEmpty else { return false }
        let projectLower = project.lowercased()
        let projectBase = URL(fileURLWithPath: project).lastPathComponent.lowercased()
        return summaries.contains(where: {
            !paneOwned.contains($0.id) && $0.endedAt == nil && $0.program == program && $0.task == nil
                && ($0.project.lowercased() == projectLower || $0.project.lowercased() == projectBase)
        })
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
                if summary.endedAt != nil && !session.isExited {
                    session.markExited(code: summary.exit?.code, signal: summary.exit?.signal)
                }
            } else if !id.hasPrefix("demo-term-") && !session.isAttached {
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
        sessionGeneration &+= 1
        hasClientBinding = true
        boundClient = client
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
        let request: URLRequest
        do {
            request = try await client.webSocketRequest(terminalId: started.id)
        } catch {
            guard isCurrent(generation: generation, client: client) else {
                return nil
            }
            throw error
        }
        guard isCurrent(generation: generation, client: client) else {
            return nil
        }
        let session = try attach(
            request: request,
            terminalId: started.id,
            taskId: taskId,
            project: project,
            program: started.program,
            branch: started.branch,
            makeActive: makeActive
        )
        return (started, session)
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
        let request = try await client.webSocketRequest(terminalId: terminalId)
        guard isCurrent(generation: generation, client: client) else {
            throw TerminalSessionStoreError.staleSession
        }
        return try attach(
            request: request,
            terminalId: terminalId,
            taskId: taskId,
            project: project,
            program: program,
            branch: branch,
            makeActive: makeActive
        )
    }

    @discardableResult
    public func attach(
        request: URLRequest,
        terminalId: String,
        taskId: String? = nil,
        project: String = "",
        program: String = "shell",
        branch: String = "",
        makeActive: Bool = true
    ) throws -> LiveTerminalSession {
        try enforceCapIfNew(terminalId: terminalId)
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
        sessions[terminalId]?.detach()
    }

    public func detachAll(except keepIds: Set<String> = []) {
        for (id, session) in sessions where !keepIds.contains(id) && session.isAttached {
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
        let request = try await client.webSocketRequest(terminalId: terminalId)
        guard isCurrent(generation: generation, client: client) else {
            throw TerminalSessionStoreError.staleSession
        }
        let session = getOrCreateSession(terminalId: terminalId)
        session.attach(
            request: request,
            terminalId: terminalId,
            taskId: meta.taskId,
            project: meta.project,
            program: meta.program,
            branch: meta.branch
        )
        if makeActive {
            activeTerminalId = terminalId
        }
        return session
    }

    @discardableResult
    public func reattach(
        terminalId: String,
        request: URLRequest,
        makeActive: Bool = false
    ) throws -> LiveTerminalSession {
        let meta = try metadataForReattach(terminalId: terminalId)
        let session = getOrCreateSession(terminalId: terminalId)
        session.attach(
            request: request,
            terminalId: terminalId,
            taskId: meta.taskId,
            project: meta.project,
            program: meta.program,
            branch: meta.branch
        )
        if makeActive {
            activeTerminalId = terminalId
        }
        return session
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
        summaries.removeAll()
        summariesById.removeAll()
        threadTerminalBindings.removeAll()
        threadTerminalProjects.removeAll()
        activeTerminalId = nil
        splitTerminalId = nil
    }

    /// Binds a terminal to one thread or pane. A pane owns its terminal outright: a pane terminal is never bound to
    /// another key, and a pane never takes a terminal another key holds. Returns false when the binding is refused.
    @discardableResult
    public func bind(terminalId: String, toThreadKey key: String, project: String? = nil) -> Bool {
        let owners = threadTerminalBindings.filter { $0.value == terminalId && $0.key != key }.map(\.key)
        if Self.isPaneKey(key) ? !owners.isEmpty : owners.contains(where: Self.isPaneKey) {
            return false
        }
        if Self.isPaneKey(key), let previous = threadTerminalBindings[key], previous != terminalId {
            sessions[previous]?.detach()
        }
        threadTerminalBindings[key] = terminalId
        if let project, !project.isEmpty {
            threadTerminalProjects[key] = project
        } else {
            threadTerminalProjects.removeValue(forKey: key)
        }
        return true
    }

    public func unbind(threadKey key: String) {
        threadTerminalBindings.removeValue(forKey: key)
        threadTerminalProjects.removeValue(forKey: key)
    }

    public func boundTerminalId(forThreadKey key: String) -> String? {
        guard let id = threadTerminalBindings[key] else { return nil }
        guard summariesById[id] != nil || sessions[id] != nil else { return nil }
        if let expected = threadTerminalProjects[key] {
            let actual = summariesById[id]?.project ?? sessions[id]?.project ?? ""
            guard actual.isEmpty || Self.projectsMatch(expected, actual) else { return nil }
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
        if let project, let expected = threadTerminalProjects[key], !Self.projectsMatch(expected, project) {
            return nil
        }
        return boundTerminalId(forThreadKey: key)
    }

    /// Lets go of terminals whose pane closed: detach the live view and drop the binding. The terminal itself keeps
    /// running on the console and comes back as an ordinary terminal thread in the sidebar.
    public func releasePaneTerminals(keeping paneIds: Set<UUID>) {
        let keepKeys = Set(paneIds.map(Self.paneThreadKey))
        for (key, id) in threadTerminalBindings where Self.isPaneKey(key) && !keepKeys.contains(key) {
            sessions[id]?.detach()
            if activeTerminalId == id { activeTerminalId = nil }
            if splitTerminalId == id { splitTerminalId = nil }
            unbind(threadKey: key)
        }
    }

    public nonisolated static func projectsMatch(_ lhs: String, _ rhs: String) -> Bool {
        let a = lhs.trimmingCharacters(in: .whitespacesAndNewlines)
        let b = rhs.trimmingCharacters(in: .whitespacesAndNewlines)
        if a.caseInsensitiveCompare(b) == .orderedSame { return true }
        let baseA = URL(fileURLWithPath: a).lastPathComponent
        let baseB = URL(fileURLWithPath: b).lastPathComponent
        return !baseA.isEmpty && baseA.caseInsensitiveCompare(baseB) == .orderedSame
    }

    public func terminalSummary(forTaskId taskId: String) -> TerminalSummary? {
        if let boundId = boundTerminalId(forThreadKey: Self.taskThreadKey(taskId)),
           let summary = summariesById[boundId] {
            return summary
        }
        return summaries.first(where: { $0.task == taskId && $0.endedAt == nil })
            ?? summaries.first(where: { $0.task == taskId })
    }

    public func terminalId(forTaskId taskId: String) -> String? {
        if let boundId = boundTerminalId(forThreadKey: Self.taskThreadKey(taskId)) {
            return boundId
        }
        if let summary = terminalSummary(forTaskId: taskId) {
            return summary.id
        }
        if let live = sessions.values.first(where: { $0.taskId == taskId && $0.isLive })?.terminalId {
            return live
        }
        return sessions.values.first(where: { $0.taskId == taskId })?.terminalId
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
        let alreadyKnownLive = liveTerminalIds.contains(terminalId)
        let alreadyTracked = sessions[terminalId] != nil || summariesById[terminalId] != nil
        if !alreadyKnownLive && liveTerminalCount >= maxLiveTerminals {
            throw TerminalSessionStoreError.liveLimitReached(limit: maxLiveTerminals)
        }
        if !alreadyTracked && keptTerminalCount >= maxKeptTerminals {
            throw TerminalSessionStoreError.keptLimitReached(limit: maxKeptTerminals)
        }
    }

    private func getOrCreateSession(terminalId: String) -> LiveTerminalSession {
        if let existing = sessions[terminalId] {
            return existing
        }
        let created = LiveTerminalSession(
            surface: surfaceFactory(),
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
