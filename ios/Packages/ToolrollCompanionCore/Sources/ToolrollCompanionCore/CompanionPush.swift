import Foundation
import CryptoKit

/// Feature flag advertised in `device.hello` when the paired Mac accepts APNs alert and Live Activity tokens.
public enum PushFeature {
    public static let registerFlag = "push.register.v1"
}

public enum CompanionPushTokenKind: String, Codable, Equatable, Sendable {
    case alert
    case liveactivity
}

public enum CompanionPushAction: String, Codable, Equatable, Sendable {
    case register
    case unregister
}

/// Payload for the `push.register.v1` Noise RPC.
public struct PushRegisterRequest: Encodable, Equatable, Sendable {
    public let action: CompanionPushAction
    public let kind: CompanionPushTokenKind
    public let tokenHex: String?
    public let activityId: String?
    public var onlyWhenNeeded: Bool? = nil
    public let sandbox: Bool?

    public init(
        action: CompanionPushAction = .register,
        kind: CompanionPushTokenKind,
        tokenHex: String? = nil,
        activityId: String? = nil,
        sandbox: Bool? = nil
    ) {
        self.action = action
        self.kind = kind
        self.tokenHex = tokenHex
        self.activityId = activityId
        self.sandbox = sandbox
    }
}

/// Response from the `push.register.v1` Noise RPC (never echoes raw tokens).
public struct PushRegisterResponse: Decodable, Equatable, Sendable {
    public let ok: Bool
    public let registered: Bool
    public let kind: String
    public let activityId: String?
    public let sandbox: Bool?
    public var onlyWhenNeeded: Bool? = nil
    public let removed: Int?

    public init(ok: Bool, registered: Bool, kind: String, activityId: String? = nil, sandbox: Bool? = nil, removed: Int? = nil) {
        self.ok = ok
        self.registered = registered
        self.kind = kind
        self.activityId = activityId
        self.sandbox = sandbox
        self.removed = removed
    }
}

/// Pure lowercase hex encoder for APNs device and ActivityKit push tokens (never logged).
public enum CompanionPushHex {
    private static let digits: [UInt8] = Array("0123456789abcdef".utf8)

    public static func hexString(from data: Data) -> String {
        var out = [UInt8]()
        out.reserveCapacity(data.count * 2)
        for byte in data {
            out.append(digits[Int(byte >> 4)])
            out.append(digits[Int(byte & 0x0f)])
        }
        return String(decoding: out, as: UTF8.self)
    }
}

/// Pure helpers for parsing APNs silent withdrawal pushes and notification tap routes.
public enum CompanionPushWithdrawal {
    public static func withdrawId(from userInfo: [AnyHashable: Any]) -> String? {
        if let id = userInfo["withdrawId"] as? String {
            let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        if let num = userInfo["withdrawId"] as? Int {
            return String(num)
        }
        return nil
    }

    public static func notificationId(from userInfo: [AnyHashable: Any]) -> String? {
        if let id = userInfo["notificationId"] as? String {
            let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        if let num = userInfo["notificationId"] as? Int {
            return String(num)
        }
        return nil
    }

    public static func badge(from userInfo: [AnyHashable: Any]) -> Int? {
        guard let aps = userInfo["aps"] as? [AnyHashable: Any] else { return nil }
        return aps["badge"] as? Int
    }

    /// Identifiers to pass to `removeDeliveredNotifications(withIdentifiers:)`.
    public static func candidateIdentifiers(for withdrawId: String) -> [String] {
        var out: [String] = [withdrawId]
        for prefixed in ["toolroll-\(withdrawId)", "so-\(withdrawId)"] where !out.contains(prefixed) {
            out.append(prefixed)
        }
        return out
    }

    public static func scope(device: String, id: Int) -> String {
        CompanionPushHex.hexString(from: Data(SHA256.hash(data: Data("\(device):\(id)".utf8)).prefix(12)))
    }

    /// Where tapping an APNs alert should land inside the app.
    public static func route(from userInfo: [AnyHashable: Any]) -> CompanionSystemRoute {
        let number = notificationId(from: userInfo).flatMap { raw -> Int? in
            guard let id = Int(raw), raw == String(id), id > 0, raw.count <= 15 else { return nil }
            return id
        }
        if let supplied = userInfo["taskScope"] ?? userInfo["alertScope"] {
            guard let scope = supplied as? String, let id = number, scope.utf8.count == 24,
                  scope.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
            else { return .needsYou }
            if userInfo["taskScope"] != nil {
                guard userInfo["alertScope"] == nil, let task = CompanionTaskId.valid(userInfo["taskId"] as? String) else { return .needsYou }
                return .taskAlert(task: task, id: id, scope: scope)
            }
            return .alert(id: id, scope: scope)
        }
        if let rawTask = userInfo["taskId"] as? String, let taskId = CompanionTaskId.valid(rawTask) {
            return .taskAlert(task: taskId, id: number ?? 0)
        }
        if let rawUrl = userInfo["url"] as? String, let taskId = CompanionTaskId.fromHref(rawUrl), rawUrl == "/t/" + taskId {
            return .taskAlert(task: taskId, id: number ?? 0)
        }
        if let raw = userInfo["url"] as? String {
            let prefix = "/direct-chats/"
            if raw.hasPrefix(prefix) {
                let id = String(raw.dropFirst(prefix.count))
                if CompanionSystemRoute.validChat(id) { return .direct(id) }
            } else if let url = URL(string: raw), let route = CompanionSystemRoute(url: url) {
                switch route {
                case .threads, .direct: return route
                case .task(let task): return .taskAlert(task: task, id: number ?? 0)
                default: break
                }
            }
        }
        return .needsYou
    }
}

/// The icon is shared by all sessions. Only one system write may be outstanding, including across a switch.
@MainActor
public final class CompanionBadgeWriter {
    public typealias Completion = @MainActor @Sendable (Bool) -> Void
    private let write: @MainActor (Int, @escaping Completion) -> Void
    private var generation: UInt64 = 0
    private var applied: Int?
    private var pending: Int?
    private var writing = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    // A silent notification must finish its badge update before returning control to iOS.
    public func waitForWrites() async {
        guard writing else { return }
        await withCheckedContinuation { waiting.append($0) }
    }

    public init(write: @escaping @MainActor (Int, @escaping Completion) -> Void) {
        self.write = write
    }

    public func reset() {
        generation &+= 1
        applied = nil
        pending = nil
    }

    public func submit(_ count: Int) {
        pending = max(0, count)
        drain()
    }

    private func drain() {
        guard !writing, let count = pending else { return }
        pending = nil
        guard count != applied else { return }
        writing = true
        let started = generation
        write(count) { [weak self] success in
            guard let self else { return }
            self.writing = false
            if started == self.generation { self.applied = success ? count : nil }
            self.drain()
            if !self.writing {
                for waiter in self.waiting { waiter.resume() }
                self.waiting.removeAll()
            }
        }
    }
}
