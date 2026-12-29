import Foundation

public struct TerminalSettings: Decodable, Equatable, Sendable {
    public static let feature = "terminal.settings.v1"

    public enum Choice: String, Codable, Sendable, CaseIterable {
        case inherit, off, watch, control

        public var label: String {
            switch self {
            case .inherit: "Use default"
            case .off: "Off"
            case .watch: "Watch"
            case .control: "Watch and type"
            }
        }
    }

    public struct Project: Decodable, Equatable, Sendable, Identifiable {
        public let id, name: String
        public let choice: Choice
        public let away: Bool
    }

    public let device, principal: String
    public let revision: Int
    public let level: Choice
    public let relay: String
    public let approvedRelay: String?
    public let projects: [Project]

    public struct Edit: Codable, Equatable, Sendable {
        public let device, principal: String
        public let revision: Int
        public let before: Choice
        public let previousRelay: String
        public var level: Choice
        public var relay: String
        public var exceptions: [String: Choice]
    }

    public var draft: Edit {
        Edit(device: device, principal: principal, revision: revision, before: level, previousRelay: relay,
             level: level, relay: relay == approvedRelay ? relay : "", exceptions: [:])
    }

    public func accepts(_ edit: Edit) -> Bool {
        device == edit.device && principal == edit.principal && revision == edit.revision &&
        level == edit.before && relay == edit.previousRelay && edit.level != .inherit &&
        (edit.relay.isEmpty || (edit.level != .off && edit.relay == approvedRelay)) &&
        Set(edit.exceptions.keys).isSubset(of: Set(projects.map(\.id)))
    }

    #if DEBUG
    public static let example = TerminalSettings(
        device: "demo", principal: "demo", revision: 1, level: .off, relay: "", approvedRelay: "wss://relay.example.test",
        projects: [.init(id: "atlas", name: "Atlas", choice: .inherit, away: false),
                   .init(id: "orchard", name: "Orchard customer portal and subscription management", choice: .off, away: false)])
    #endif
}

public enum TerminalListState: Equatable, Sendable {
    case sessions, empty, off, macSettings, unreachable

    public init(list: PhoneTerminalList?, supportsSettings: Bool) {
        guard let list else { self = .unreachable; return }
        if !list.terminals.isEmpty { self = .sessions }
        else if list.accessOff ?? list.projects.isEmpty { self = supportsSettings ? .off : .macSettings }
        else { self = .empty }
    }
}
