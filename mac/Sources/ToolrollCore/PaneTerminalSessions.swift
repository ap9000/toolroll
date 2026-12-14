import Foundation

public struct PaneTerminalBinding: Sendable, Equatable {
    public let paneId: UUID
    public let program: String
    public let project: String?

    public init(paneId: UUID, program: String, project: String?) {
        self.paneId = paneId
        self.program = program
        self.project = project
    }

    public init?(pane: WorkbenchPane) {
        guard case .terminal(let program, let project) = pane.content else { return nil }
        self.init(paneId: pane.id, program: program, project: project)
    }
}

@MainActor
public final class PaneTerminalSessions {
    private var sessions: [UUID: (binding: PaneTerminalBinding, session: LiveTerminalSession)] = [:]
    private let makeSession: () -> LiveTerminalSession

    public init(makeSession: @escaping () -> LiveTerminalSession = { LiveTerminalSession() }) {
        self.makeSession = makeSession
    }

    public func session(for binding: PaneTerminalBinding) -> LiveTerminalSession {
        if let existing = sessions[binding.paneId] {
            if existing.binding == binding { return existing.session }
            existing.session.disconnect(clearOutput: true)
        }
        let session = makeSession()
        sessions[binding.paneId] = (binding, session)
        return session
    }

    public func binding(for paneId: UUID) -> PaneTerminalBinding? {
        sessions[paneId]?.binding
    }

    public var paneIds: Set<UUID> { Set(sessions.keys) }

    public func retain(paneIds keep: Set<UUID>) {
        for (id, entry) in sessions where !keep.contains(id) {
            entry.session.disconnect(clearOutput: true)
            sessions[id] = nil
        }
    }
}
