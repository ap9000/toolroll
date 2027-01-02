public struct ByteBudget<Key: Hashable & Sendable>: Sendable {
    private let limit: Int
    private var entries: [Key: (cost: Int, access: UInt64)] = [:]
    private var clock: UInt64 = 0
    public private(set) var bytes = 0

    public init(limit: Int) { self.limit = max(0, limit) }

    public mutating func touch(_ key: Key) {
        clock &+= 1
        entries[key]?.access = clock
    }

    public mutating func record(_ key: Key, cost: Int) {
        bytes -= entries.removeValue(forKey: key)?.cost ?? 0
        guard cost > 0 else { return }
        clock &+= 1
        entries[key] = (cost, clock)
        bytes += cost
    }

    public mutating func trim(pinned: Set<Key> = [], pressure: Bool = false) -> [Key] {
        let target = pressure ? 0 : limit
        guard bytes > target else { return [] }
        var evicted: [Key] = []
        for (key, entry) in entries.sorted(by: { $0.value.access < $1.value.access }) where !pinned.contains(key) {
            entries[key] = nil
            bytes -= entry.cost
            evicted.append(key)
            if bytes <= target { break }
        }
        return evicted
    }
}
