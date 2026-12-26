import Foundation

public struct WorkflowLength: Equatable, Sendable {
    public private(set) var amount: String
    public private(set) var unit: Int
    public private(set) var minutes: Int
    private static let longest = 43_200

    public init(minutes: Int) {
        self.minutes = minutes
        unit = minutes > 0 ? [1_440, 60].first { minutes.isMultiple(of: $0) } ?? 1 : 1_440
        amount = minutes > 0 ? String(minutes / unit) : ""
    }

    public mutating func enter(_ text: String) {
        let digits = text.filter { $0.isASCII && $0.isNumber }
        let most = Self.longest / unit
        let count = digits.isEmpty ? 0 : Int(digits) ?? .max
        amount = count > most ? String(most) : digits
        minutes = min(count, most) * unit
    }

    public mutating func choose(_ unit: Int) {
        self.unit = max(1, unit)
        enter(amount)
    }

    public mutating func reload(_ minutes: Int) {
        if minutes != self.minutes { self = Self(minutes: minutes) }
    }
}

public struct WorkflowPairs: Equatable, Sendable {
    public private(set) var rows: [[String]]
    public private(set) var value: WorkflowValue

    public init(_ value: WorkflowValue?) {
        self.value = value ?? .object([:])
        guard case .object(let map) = value else { rows = []; return }
        rows = map.keys.sorted().map { [$0, map[$0]?.text ?? ""] }
    }

    public mutating func add() { rows.append(["", ""]) }

    public mutating func set(_ text: String, row: Int, part: Int) {
        guard rows.indices.contains(row), rows[row].indices.contains(part) else { return }
        rows[row][part] = text
        write()
    }

    public mutating func remove(_ row: Int) {
        guard rows.indices.contains(row) else { return }
        rows.remove(at: row)
        write()
    }

    private mutating func write() {
        value = .object(Dictionary(rows.filter { !$0[0].isEmpty }.map { ($0[0], .string($0[1])) }) { _, last in last })
    }
}
