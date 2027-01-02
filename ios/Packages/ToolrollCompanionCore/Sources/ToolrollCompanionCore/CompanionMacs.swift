import Foundation

extension CompanionMacRoutingError {
    public var message: String {
        switch self {
        case .otherMac, .pinned: return "That was meant for another Mac. Nothing was sent."
        case .notActive: return "You switched Macs, so nothing was sent. Open it on the Mac it belongs to."
        }
    }
}

/// A value that belongs to one Mac (a prepared finish, a challenge, an upload): it can be used only for that Mac.
public struct MacAddressed<Value: Sendable>: Sendable {
    public let mac: String
    private let value: Value

    public init(_ value: Value, mac: String) {
        self.mac = mac
        self.value = value
    }

    /// The value, when `target` is the Mac it belongs to; otherwise `notActive`.
    public func value(for target: String?) throws -> Value {
        guard let target, target == mac else { throw CompanionMacRoutingError.notActive }
        return value
    }
}

extension MacAddressed: Equatable where Value: Equatable {}

// MARK: - All Macs (read-only)

/// One Mac's line in "All Macs": counts and what needs you there, from what this iPhone last read from it.
public struct CompanionMacSummary: Equatable, Sendable, Identifiable {
    public enum Reach: Equatable, Sendable {
        /// Never read yet.
        case unknown
        case reachable
        case unreachable
        /// The Mac removed this iPhone (or the account): only Pair again / Remove.
        case refused
    }

    public let id: String
    public let label: String
    public let reach: Reach
    public let savedAt: Date?
    public let needsCount: Int
    public let runningCount: Int
    /// Rows that wait on a person, newest-first as the Mac sent them (at most `CompanionMacSummaries.maxRows`).
    public let needs: [WorkRow]
    /// Waiting asks that are no task row.
    public let otherNeeds: [NeedRow]
}

public enum CompanionMacSummaries {
    public static let maxRows = 12

    /// One summary per Mac, in `macs` order. `snapshots[mac.id]` is what was last read from it (nil if nothing).
    public static func make(
        macs: [PairedMac], snapshots: [String: CompanionSnapshot], reach: [String: CompanionMacSummary.Reach]
    ) -> [CompanionMacSummary] {
        macs.map { mac in
            let snapshot = snapshots[mac.id].flatMap { $0.machineId == mac.record.machineId && $0.deviceId == mac.record.deviceId ? $0 : nil }
            let state = reach[mac.id] ?? .unknown
            guard state != .refused, let snapshot else {
                return CompanionMacSummary(
                    id: mac.id, label: mac.displayLabel, reach: state, savedAt: nil, needsCount: 0, runningCount: 0,
                    needs: [], otherNeeds: []
                )
            }
            let needsPage = snapshot.inbox[WorkView.needsYou.rawValue]
            let allPage = snapshot.inbox[WorkView.all.rawValue]
            let source = needsPage ?? allPage
            let needs = source?.waitingRows ?? []
            let other = source?.otherNeeds ?? []
            let running = snapshot.inbox[WorkView.running.rawValue]?.rows.filter { $0.rank == 1 }
                ?? (allPage?.rows ?? []).filter { $0.rank == 1 }
            return CompanionMacSummary(
                id: mac.id, label: mac.displayLabel, reach: state, savedAt: snapshot.savedAt,
                needsCount: source?.forYou.map { snapshot.needsCount ?? $0.count } ?? max(snapshot.needsCount ?? 0, needs.count + other.count),
                runningCount: running.count,
                needs: Array(needs.prefix(maxRows)), otherNeeds: Array(other.prefix(maxRows))
            )
        }
    }
}
