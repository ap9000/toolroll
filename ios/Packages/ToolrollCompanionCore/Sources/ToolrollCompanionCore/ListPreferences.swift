import Foundation
import CryptoKit

public enum TaskFiling: String, Hashable, Sendable {
    case archive, delete, restore
}

public enum ListState: String, Codable, Sendable {
    case normal, pinned, archived, deleted
    public var hidden: Bool { self == .archived || self == .deleted }
}

public struct ListPreferences: Codable, Equatable, Sendable {
    private var items: [String: ListState]
    public init() { items = [:] }

    private static let hex = Array("0123456789abcdef".utf8)

    public static func digest(_ id: String) -> String {
        var bytes = [UInt8]()
        bytes.reserveCapacity(64)
        for byte in SHA256.hash(data: Data(id.utf8)) {
            bytes.append(hex[Int(byte >> 4)])
            bytes.append(hex[Int(byte & 15)])
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    public subscript(_ id: String) -> ListState {
        get {
            guard !items.isEmpty else { return .normal }
            return items[Self.digest(id)] ?? .normal
        }
        set { items[Self.digest(id)] = newValue == .normal ? nil : newValue }
    }

    /// Stable partition keeps the Mac's order within both groups.
    public func ordered<T>(_ rows: [T], id: (T) -> String) -> [T] {
        var pinned = [T](), others = [T]()
        for row in rows {
            if self[id(row)] == .pinned { pinned.append(row) } else { others.append(row) }
        }
        return pinned + others
    }

    /// Returns `true` when any item changed hidden visibility (archived/deleted vs visible).
    public func hasVisibilityChange(comparedTo other: ListPreferences) -> Bool {
        for (key, state) in items where state.hidden != (other.items[key]?.hidden ?? false) {
            return true
        }
        for (key, state) in other.items where state.hidden != (items[key]?.hidden ?? false) {
            return true
        }
        return false
    }
}

public extension CompanionDataSource {
    func listPreferences() async throws -> ListPreferences { throw Self.workUnsupported }
    func setListItem(_ item: String, state: ListState, key: String) async throws { throw Self.workUnsupported }
    func fileTask(_ task: String, stamp: String, operation: TaskFiling, key: String) async throws { throw Self.workUnsupported }
}

extension LiveCompanionSource {
    private struct Change: Encodable { let item: String; let state: ListState; let idempotencyKey: String }
    private struct Filing: Encodable { let task: String; let stamp: String; let idempotencyKey: String }
    private struct Reply: Decodable { let ok: Bool }

    public func listPreferences() async throws -> ListPreferences {
        try await client.call("list.preferences", params: [String: String]())
    }

    public func setListItem(_ item: String, state: ListState, key: String) async throws {
        let result: Reply = try await client.call("list.set", params: Change(item: ListPreferences.digest(item), state: state, idempotencyKey: key))
        guard result.ok else { throw Self.workUnsupported }
    }

    public func fileTask(_ task: String, stamp: String, operation: TaskFiling, key: String) async throws {
        let result: Reply = try await client.call("task.\(operation.rawValue)", params: Filing(task: task, stamp: stamp, idempotencyKey: key))
        guard result.ok else { throw Self.workUnsupported }
    }
}
