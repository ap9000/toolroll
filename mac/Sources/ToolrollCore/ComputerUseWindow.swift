import Foundation

struct ComputerUseTarget: Codable, Equatable {
    let uid: UInt32
    let sessionId, bundleId, codeRequirement: String
    let windowId: UInt32
    var launchId: String?
    var grantId: String?

    var selection: Self {
        var copy = self
        copy.launchId = nil
        copy.grantId = nil
        return copy
    }

    var fields: [String: Any] {
        var data: [String: Any] = ["uid": uid, "sessionId": sessionId, "bundleId": bundleId,
                                   "codeRequirement": codeRequirement, "windowId": windowId]
        data["launchId"] = launchId
        data["grantId"] = grantId
        return data
    }
}

package struct ComputerUseWindow: Equatable, Identifiable {
    let target: ComputerUseTarget
    let pid: pid_t
    let started: Date
    let hash: Data
    package let title: String
    package var thumbnail: Data?
    package var id: UInt32 { target.windowId }
    package var app: String { Self.applications[target.bundleId] ?? "" }
    package var bundle: String { target.bundleId }
    func verify(code: String, hash: Data) throws {
        guard code == target.codeRequirement, hash == self.hash else { throw ComputerUseCause.owner }
    }

    static let applications = ["com.figma.Desktop": "Figma", "com.apple.iphonesimulator": "iOS Simulator"]
}

package struct ComputerUseConsent: Decodable {
    let window: ComputerUseTarget
    let decisionId: String
    package let launchId, heading, notice, exposure, allowed, accept, cancel: String
    package let durations: [String: String]
}

struct ComputerUsePhoto {
    let png: Data
    let width, height: Int
}

enum ComputerUseCause: String, Error {
    case input = "human_input", secure = "secure_field", excluded = "excluded_app", focus = "focus_changed"
    case sleep, locked, takeover, decision = "decision_open", lost = "heartbeat_lost", lease = "lease_lost"
    case permissions = "permissions_changed", owner = "owner_changed", gone = "window_gone"
    case session = "session_mismatch", stopped, switchUser = "user_switch"

    var revokes: Bool {
        switch self {
        case .permissions, .owner, .gone, .session, .stopped, .switchUser: true
        default: false
        }
    }

    var message: String {
        switch self {
        case .input: "You used the mouse or keyboard."
        case .secure: "A password field is on screen."
        case .excluded: "An excluded app came to the front."
        case .focus: "Another window came to the front."
        case .sleep: "Your Mac went to sleep."
        case .locked: "Your Mac locked."
        case .takeover: "You’re in control."
        case .decision: "Waiting for your answer."
        case .lost: "Connection lost"
        case .lease: "Toolroll restarted."
        case .permissions: "Permissions changed"
        case .owner, .gone: "The approved window changed"
        case .session, .switchUser: "The Mac user changed."
        case .stopped: "Computer control stopped"
        }
    }
}

@MainActor
protocol ComputerUseMac: AnyObject {
    var permitted: Bool { get }
    func windows(_ bundle: String) async throws -> [ComputerUseWindow]
    func validateSelection(_ window: ComputerUseWindow) throws
    func validate(_ window: ComputerUseWindow, focus: Bool) throws
    func watch(_ window: ComputerUseWindow, event: @escaping @MainActor (ComputerUseCause) -> Void) -> Bool
    func end()
    func photo(_ window: ComputerUseWindow) async throws -> ComputerUsePhoto
    func tree(_ window: ComputerUseWindow) async throws -> [[String: Any]]
}
