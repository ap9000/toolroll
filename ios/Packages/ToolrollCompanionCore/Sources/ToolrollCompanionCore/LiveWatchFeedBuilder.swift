import Foundation
import ToolrollShared

/// One indexed record in a live watch stream.
public struct LiveWatchEntry: Equatable, Sendable, Identifiable {
    public let id: Int
    public let record: LiveRecord

    public init(id: Int, record: LiveRecord) {
        self.id = id
        self.record = record
    }
}

/// A paired terminal command/edit step with its streamed output lines and completion state.
public struct LiveWatchCommandBlock: Equatable, Sendable {
    public enum Status: Equatable, Sendable {
        case running
        case passed
        case failed
        case stopped
    }

    public let id: Int
    public let stepId: String?
    public let kind: String
    public let target: String
    public var lines: [String]
    public var status: Status
    public var once = false

    public init(
        id: Int,
        stepId: String?,
        kind: String,
        target: String,
        lines: [String],
        status: Status
    ) {
        self.id = id
        self.stepId = stepId
        self.kind = kind
        self.target = target
        self.lines = lines
        self.status = status
    }
}

public enum LiveWatchNoteTone: Equatable, Sendable {
    case plain
    case done
    case failed
    case muted
}

public struct LiveWatchNoteBlock: Equatable, Sendable {
    public let id: Int
    public let text: String
    public let author: String?
    public let tone: LiveWatchNoteTone
    var sessionStart = false

    public init(id: Int, text: String, tone: LiveWatchNoteTone, author: String? = nil, sessionStart: Bool = false) {
        self.sessionStart = sessionStart
        self.author = author
        self.id = id
        self.text = text
        self.tone = tone
    }
}

public enum LiveWatchDisplayBlock: Equatable, Sendable, Identifiable {
    case timestamp(id: String, label: String)
    case command(LiveWatchCommandBlock)
    case note(LiveWatchNoteBlock)

    public var id: String {
        switch self {
        case .timestamp(let id, _): return id
        case .command(let cmd): return "cmd-\(cmd.id)"
        case .note(let note): return "note-\(note.id)"
        }
    }
}

/// One subagent helper stream (`file=sub`) grouped by its stream identifier.
public struct LiveWatchHelperGroup: Equatable, Sendable, Identifiable {
    public let stream: Int
    public let desc: String
    public let status: LiveWatchCommandBlock.Status
    public let latestLine: String?
    public let blocks: [LiveWatchDisplayBlock]

    public var id: Int { stream }
    public var isActive: Bool { status == .running }

    public init(
        stream: Int,
        desc: String,
        status: LiveWatchCommandBlock.Status,
        latestLine: String?,
        blocks: [LiveWatchDisplayBlock]
    ) {
        self.stream = stream
        self.desc = desc
        self.status = status
        self.latestLine = latestLine
        self.blocks = blocks
    }
}

/// Power-of-two circular ring buffer providing strict O(1) front/back pushes and removals with zero array shifts.
internal struct CircularDeque<Element> {
    private var storage: [Element?]
    private var head: Int = 0
    public private(set) var count: Int = 0

    init(minimumCapacity: Int = 8) {
        var cap = 8
        while cap < minimumCapacity { cap <<= 1 }
        storage = Array(repeating: nil, count: cap)
    }

    var isEmpty: Bool { count == 0 }
    var first: Element? { count > 0 ? storage[head] : nil }
    var last: Element? { count > 0 ? storage[(head + count - 1) & (storage.count - 1)] : nil }

    subscript(index: Int) -> Element {
        get {
            precondition(index >= 0 && index < count, "CircularDeque index out of range")
            return storage[(head + index) & (storage.count - 1)]!
        }
        set {
            precondition(index >= 0 && index < count, "CircularDeque index out of range")
            storage[(head + index) & (storage.count - 1)] = newValue
        }
    }

    mutating func append(_ element: Element) {
        if count == storage.count { grow() }
        storage[(head + count) & (storage.count - 1)] = element
        count += 1
    }

    mutating func prepend(_ element: Element) {
        if count == storage.count { grow() }
        head = (head - 1) & (storage.count - 1)
        storage[head] = element
        count += 1
    }

    @discardableResult
    mutating func popFirst() -> Element? {
        guard count > 0 else { return nil }
        let element = storage[head]
        storage[head] = nil
        head = (head + 1) & (storage.count - 1)
        count -= 1
        return element
    }

    mutating func removeAll(keepingCapacity: Bool = true) {
        if keepingCapacity {
            let mask = storage.count - 1
            for i in 0..<count { storage[(head + i) & mask] = nil }
        } else {
            storage = Array(repeating: nil, count: 8)
        }
        head = 0
        count = 0
    }

    func toArray() -> [Element] {
        guard count > 0 else { return [] }
        var out: [Element] = []
        out.reserveCapacity(count)
        let mask = storage.count - 1
        for i in 0..<count {
            if let el = storage[(head + i) & mask] { out.append(el) }
        }
        return out
    }

    private mutating func grow() {
        let oldCount = count
        let oldMask = storage.count - 1
        var next = Array<Element?>(repeating: nil, count: storage.count << 1)
        for i in 0..<oldCount {
            next[i] = storage[(head + i) & oldMask]
        }
        storage = next
        head = 0
    }
}

extension CircularDeque: Sendable where Element: Sendable {}

/// Bounded pending queue for live watch records held while scrolling.
/// Caps both `main` and `sub` buffers at `limit` (default 500) in circular storage and tracks exact
/// dropped counts so draining preserves skipped counts outside the rolling window.
public struct LiveWatchPendingBuffer: Sendable {
    public let limit: Int
    public private(set) var droppedMain: Int = 0
    public private(set) var droppedSub: Int = 0
    private var droppedSubByStream: [Int: Int] = [:]
    private var mainRing = CircularDeque<LiveWatchEntry>()
    private var subRing = CircularDeque<LiveWatchEntry>()
    private var nextID = 0

    public var pendingMainCount: Int { mainRing.count }
    public var pendingSubCount: Int { subRing.count }

    public init(limit: Int = LiveWatchFeedBuilder.defaultKeep) {
        self.limit = max(1, limit)
    }

    // Number arrivals before separating the logs so a deferred helper keeps its place relative to main.
    mutating func makeEntry(_ record: LiveRecord) -> LiveWatchEntry {
        defer { nextID += 1 }
        return LiveWatchEntry(id: nextID, record: record)
    }

    public mutating func appendMain(_ record: LiveRecord) {
        let entry = makeEntry(record)
        mainRing.append(entry)
        if mainRing.count > limit, let evicted = mainRing.popFirst()?.record {
            droppedMain += evicted.kind == .cut ? max(1, evicted.dropped ?? 1) : 1
        }
    }

    public mutating func appendSub(_ record: LiveRecord) {
        let entry = makeEntry(record)
        subRing.append(entry)
        if subRing.count > limit, let evicted = subRing.popFirst()?.record {
            let increment = evicted.kind == .cut ? max(1, evicted.dropped ?? 1) : 1
            droppedSub += increment
            if let stream = evicted.stream, droppedSubByStream.count < limit || droppedSubByStream[stream] != nil {
                droppedSubByStream[stream, default: 0] += increment
            }
        }
    }

    /// Drains retained main records alongside the exact skipped count so callers can apply the skip
    /// banner outside a full rolling window without entry #500 evicting it.
    mutating func takeMainEntries() -> (dropped: Int, entries: [LiveWatchEntry]) {
        let dropped = droppedMain
        droppedMain = 0
        let records = mainRing.toArray()
        mainRing.removeAll(keepingCapacity: true)
        return (dropped, records)
    }

    /// Drains retained subagent records alongside per-stream skipped counts.
    mutating func takeSubEntries() -> (droppedByStream: [Int: Int], entries: [LiveWatchEntry]) {
        let dropped = droppedSubByStream
        droppedSubByStream.removeAll(keepingCapacity: true)
        droppedSub = 0
        let records = subRing.toArray()
        subRing.removeAll(keepingCapacity: true)
        return (dropped, records)
    }

    public mutating func takeMainBatch() -> (dropped: Int, records: [LiveRecord]) {
        let batch = takeMainEntries()
        return (batch.dropped, batch.entries.map(\.record))
    }

    public mutating func takeSubBatch() -> (droppedByStream: [Int: Int], records: [LiveRecord]) {
        let batch = takeSubEntries()
        return (batch.droppedByStream, batch.entries.map(\.record))
    }

    public mutating func takeMain() -> [LiveRecord] {
        let batch = takeMainBatch()
        guard batch.dropped > 0 || !batch.records.isEmpty else { return [] }
        var out: [LiveRecord] = []
        out.reserveCapacity(batch.records.count + (batch.dropped > 0 ? 1 : 0))
        if batch.dropped > 0 {
            out.append(LiveRecord(kind: .cut, dropped: batch.dropped))
        }
        out.append(contentsOf: batch.records)
        return out
    }

    public mutating func takeSub() -> [LiveRecord] {
        let batch = takeSubBatch()
        guard !batch.droppedByStream.isEmpty || !batch.records.isEmpty else { return [] }
        var out: [LiveRecord] = []
        out.reserveCapacity(batch.records.count + batch.droppedByStream.count)
        for (stream, dropped) in batch.droppedByStream.sorted(by: { $0.key < $1.key }) {
            out.append(LiveRecord(kind: .cut, stream: stream, dropped: dropped))
        }
        out.append(contentsOf: batch.records)
        return out
    }

    public mutating func clearMain() {
        mainRing.removeAll(keepingCapacity: true)
        droppedMain = 0
    }

    public mutating func clearSub() {
        subRing.removeAll(keepingCapacity: true)
        droppedSub = 0
        droppedSubByStream.removeAll(keepingCapacity: true)
    }

    public mutating func clear() {
        clearMain()
        clearSub()
    }
}

/// Caches ISO-8601 minute-stamp parsing and localized short-time formatting with bounded capacity on
/// both UTC-prefix and epoch-minute maps.
private struct MinuteStampCache: Sendable {
    static let maxEntries = 256

    private let formatMinute: @Sendable (Date) -> String
    private var byZPrefix: [String: String] = [:]
    private var byMinuteEpoch: [Int64: String] = [:]

    var counts: (utc: Int, epoch: Int) { (byZPrefix.count, byMinuteEpoch.count) }

    init(formatMinute: @escaping @Sendable (Date) -> String) {
        self.formatMinute = formatMinute
    }

    mutating func label(for iso: String?) -> String? {
        guard let iso, !iso.isEmpty else { return nil }
        if let zPrefix = Self.utcMinutePrefix(iso) {
            if let cached = byZPrefix[zPrefix] { return cached }
            guard let date = RelativeTime.date(iso) else { return nil }
            let formatted = cachedEpochMinute(for: date)
            if byZPrefix.count >= Self.maxEntries { byZPrefix.removeAll(keepingCapacity: true) }
            byZPrefix[zPrefix] = formatted
            return formatted
        }
        guard let date = RelativeTime.date(iso) else { return nil }
        return cachedEpochMinute(for: date)
    }

    private mutating func cachedEpochMinute(for date: Date) -> String {
        let minute = Int64(floor(date.timeIntervalSince1970 / 60.0))
        if let cached = byMinuteEpoch[minute] { return cached }
        if byMinuteEpoch.count >= Self.maxEntries { byMinuteEpoch.removeAll(keepingCapacity: true) }
        let formatted = formatMinute(date)
        byMinuteEpoch[minute] = formatted
        return formatted
    }

    /// Extracts `YYYY-MM-DDTHH:MM` for standard UTC ISO-8601 strings ending in `Z`.
    private static func utcMinutePrefix(_ iso: String) -> String? {
        let bytes = Array(iso.utf8)
        guard bytes.count >= 20, bytes.last == UInt8(ascii: "Z"),
              bytes[4] == UInt8(ascii: "-"),
              bytes[7] == UInt8(ascii: "-"),
              bytes[10] == UInt8(ascii: "T"),
              bytes[13] == UInt8(ascii: ":"),
              bytes[16] == UInt8(ascii: ":") else {
            return nil
        }
        return String(decoding: bytes[0..<16], as: UTF8.self)
    }
}

/// Incremental builder for `LiveWatchView` activity blocks:
/// - Appends and evicts records past the 500-record window in strict O(1) via circular deques.
/// - Preserves skipped-record counts outside the rolling window so draining a full window never
///   evicts the skipped-records banner.
/// - Looks up out-of-order `.done` steps by `stepId` in O(1).
public struct LiveWatchFeedBuilder: Sendable {
    public static let defaultKeep = 500
    public static let skippedNoteId = -1

    private struct BlockMeta: Sendable {
        let entryId: Int
        let minuteLabel: String?
        var attachedEntryIds: [Int]
    }

    public let keep: Int
    public private(set) var lastEntryId: Int?
    public private(set) var skippedBeforeWindow: Int = 0
    /// Exposed to unit tests to prove full-window streaming performs zero full rebuilds.
    internal private(set) var fullRebuildCount: Int = 0
    internal var minuteCacheCounts: (utc: Int, epoch: Int) { stampCache.counts }

    public var recordCount: Int { entries.count }

    public var blocks: [LiveWatchDisplayBlock] {
        let base = blockDeque.toArray()
        guard skippedBeforeWindow > 0 else { return base }
        let note = LiveWatchNoteBlock(
            id: Self.skippedNoteId,
            text: "\(skippedBeforeWindow) lines skipped to keep up",
            tone: .muted
        )
        return [.note(note)] + base
    }

    public func latestActivity(live: Bool) -> WatchActivity? {
        func hidden(_ record: LiveRecord) -> Bool {
            record.kind == .step && WatchActivity.hiddenCommand(kind: record.stepKind ?? "",
                target: record.target?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
        }
        for index in (0..<entries.count).reversed() {
            let record = entries[index].record
            guard [.step, .say, .progress, .reviewer].contains(record.kind) else { continue }
            if hidden(record) {
                // Include the group's outcomes so finished commands don't still say "Running".
                var start = index
                while start > 0 {
                    let previous = entries[start - 1].record
                    guard previous.kind == .done || hidden(previous) else { break }
                    start -= 1
                }
                let group = (start..<entries.count).map { WatchEntry(entries[$0].record) }
                return WatchActivity.rows(group, live: live).last { $0.folded }
            }
            if let row = WatchActivity.rows([WatchEntry(record)], live: live).first { return row }
        }
        return nil
    }

    public func displayBlocks(live: Bool) -> [LiveWatchDisplayBlock] {
        var rows: [LiveWatchDisplayBlock] = []
        var count = 0, failed = 0, running = 0, first = 0
        var timestamp: LiveWatchDisplayBlock?
        for block in blocks {
            if case .timestamp = block { timestamp = block; continue }
            if case .note(let note) = block, note.sessionStart { continue }
            if let stamp = timestamp { rows.append(stamp); timestamp = nil; count = 0; failed = 0; running = 0 }
            guard case .command(let command) = block,
                  WatchActivity.hiddenCommand(kind: command.kind, target: command.target.trimmingCharacters(in: .whitespacesAndNewlines)) else {
                rows.append(block)
                count = 0
                failed = 0
                running = 0
                continue
            }
            if count == 0 { first = command.id } else { rows.removeLast() }
            count += 1
            if command.status == .failed { failed += 1 }
            if live && !command.once && command.status == .running { running += 1 }
            let text = WatchActivity.commands(count, failed: failed, running: running)
            rows.append(.note(LiveWatchNoteBlock(id: first, text: text, tone: failed > 0 ? .failed : .muted)))
        }
        return rows
    }

    internal var latestDisplayLine: String? {
        var i = blockDeque.count - 1
        while i >= 0 {
            switch blockDeque[i] {
            case .command(let cmd):
                return cmd.target.isEmpty ? cmd.kind : "\(cmd.kind): \(cmd.target)"
            case .note(let note):
                return note.text
            case .timestamp:
                i -= 1
            }
        }
        if skippedBeforeWindow > 0 {
            return "\(skippedBeforeWindow) lines skipped to keep up"
        }
        return nil
    }

    private var entries = CircularDeque<LiveWatchEntry>()
    private var blockDeque = CircularDeque<LiveWatchDisplayBlock>()
    private var blockMeta = CircularDeque<BlockMeta>()
    /// Logical slot of `blockDeque[0]`, allowing O(1) front eviction without re-indexing `stepBlockSlot`.
    private var blockBaseSlot: Int = 0
    private var activeStepSlot: Int?
    private var stepBlockSlot: [String: Int] = [:]
    private var lastMinute: String?
    private var stampCache: MinuteStampCache
    private let formatMinute: @Sendable (Date) -> String

    public init(
        keep: Int = defaultKeep,
        formatMinute: @escaping @Sendable (Date) -> String = { $0.formatted(date: .omitted, time: .shortened) }
    ) {
        self.keep = max(1, keep)
        self.formatMinute = formatMinute
        self.stampCache = MinuteStampCache(formatMinute: formatMinute)
    }

    /// Returns `true` for stop/failure/truncation records that should flush immediately even while scrolling.
    public static func recordRequiresImmediateFlush(_ record: LiveRecord) -> Bool {
        switch record.kind {
        case .over, .end, .cut, .cap, .you, .other:
            return true
        case .done where record.ok == false:
            return true
        default:
            return false
        }
    }

    /// Records skipped lines outside the rolling window so draining a full 500-record window never evicts the note.
    public mutating func noteSkipped(_ count: Int) {
        guard count > 0 else { return }
        skippedBeforeWindow += count
    }

    public mutating func replace(with source: [LiveWatchEntry]) {
        skippedBeforeWindow = 0
        entries.removeAll(keepingCapacity: true)
        let start = max(0, source.count - keep)
        for i in start..<source.count {
            entries.append(source[i])
        }
        lastEntryId = entries.last?.id
        rebuildFromEntries(countAsRebuild: false)
    }

    public mutating func append(_ entry: LiveWatchEntry) {
        append(contentsOf: CollectionOfOne(entry))
    }

    public mutating func append<S: Sequence>(contentsOf incoming: S) where S.Element == LiveWatchEntry {
        for entry in incoming {
            if entries.count >= keep {
                evictOldestEntry()
            }
            entries.append(entry)
            lastEntryId = entry.id
            applyIncremental(entry)
        }
    }

    /// Evicts the single oldest retained entry in O(1) without rebuilding unaffected blocks.
    @discardableResult
    internal mutating func evictOldestEntry() -> LiveWatchEntry? {
        guard let evicted = entries.popFirst() else { return nil }
        if entries.isEmpty { lastEntryId = nil }

        let rec = evicted.record
        guard rec.kind != .other else { return evicted }

        // Preserve any skipped-record count from an evicted `.cut` marker outside the rolling window.
        if rec.kind == .cut {
            skippedBeforeWindow += max(1, rec.dropped ?? 1)
        }

        // Drop leading timestamp created by the evicted entry, if present.
        if case .timestamp(let id, _) = blockDeque.first, id == "ts-\(evicted.id)" {
            popFrontBlock()
        }

        switch rec.kind {
        case .step:
            guard case .command(let cmd) = blockDeque.first, cmd.id == evicted.id else {
                rebuildFromEntries(countAsRebuild: true)
                return evicted
            }
            let meta = blockMeta[0]
            if let sid = cmd.stepId, stepBlockSlot[sid] == blockBaseSlot {
                stepBlockSlot.removeValue(forKey: sid)
            }
            if activeStepSlot == blockBaseSlot {
                activeStepSlot = nil
            }
            popFrontBlock()

            // Re-materialize only the tiny adjacent prefix of `.say`/`.done` entries that belonged
            // to this evicted step (normally 0-3 entries right at the front of `entries`).
            let attachedSet = Set(meta.attachedEntryIds)
            var prefixEntries: [LiveWatchEntry] = []
            if !attachedSet.isEmpty {
                var idx = 0
                var matched = 0
                while idx < entries.count && matched < attachedSet.count {
                    let candidate = entries[idx]
                    if candidate.record.kind == .other {
                        idx += 1
                        continue
                    }
                    if attachedSet.contains(candidate.id) {
                        prefixEntries.append(candidate)
                        matched += 1
                        idx += 1
                    } else {
                        break
                    }
                }
                if matched < attachedSet.count {
                    rebuildFromEntries(countAsRebuild: true)
                    return evicted
                }
            }

            if !prefixEntries.isEmpty {
                var mini = LiveWatchFeedBuilder(keep: max(1, prefixEntries.count), formatMinute: formatMinute)
                mini.stampCache = stampCache
                for item in prefixEntries {
                    mini.applyIncremental(item)
                }
                stampCache = mini.stampCache
                let prefixLastMinute = mini.lastMinute

                reconcileLeadingTimestamp(afterPrefixMinute: prefixLastMinute)
                let prefixCount = mini.blockDeque.count
                if prefixCount > 0 {
                    var i = prefixCount - 1
                    while i >= 0 {
                        blockDeque.prepend(mini.blockDeque[i])
                        blockMeta.prepend(mini.blockMeta[i])
                        i -= 1
                    }
                    blockBaseSlot -= prefixCount
                }
                if blockDeque.count == prefixCount {
                    lastMinute = prefixLastMinute
                }
            } else {
                reconcileLeadingTimestamp(afterPrefixMinute: nil)
                if blockDeque.isEmpty {
                    lastMinute = nil
                }
            }

        default:
            if case .note(let note) = blockDeque.first, note.id == evicted.id {
                popFrontBlock()
            }
            reconcileLeadingTimestamp(afterPrefixMinute: nil)
            if blockDeque.isEmpty {
                lastMinute = nil
            }
        }
        return evicted
    }

    /// Pure one-shot builder producing identical blocks to incremental appends over the same window.
    public static func buildBlocks(
        from entries: [LiveWatchEntry],
        keep: Int = defaultKeep,
        formatMinute: @escaping @Sendable (Date) -> String = { $0.formatted(date: .omitted, time: .shortened) }
    ) -> [LiveWatchDisplayBlock] {
        var builder = LiveWatchFeedBuilder(keep: keep, formatMinute: formatMinute)
        builder.replace(with: entries)
        return builder.blocks
    }

    public static func noteText(for record: LiveRecord) -> String {
        switch record.kind {
        case .say, .you, .progress, .reviewer: return (record.text ?? []).joined(separator: "\n")
        case .open, .start: return "Session started"
        case .cut: return record.dropped.map { "\($0) lines skipped to keep up" } ?? "Some lines were skipped"
        case .cap: return "Output limit reached; later lines aren't shown"
        case .child: return record.desc ?? "A helper agent started"
        case .end: return "A helper agent finished"
        case .over: return "The run finished"
        default: return ""
        }
    }

    public static func noteTone(for record: LiveRecord) -> LiveWatchNoteTone {
        switch record.kind {
        case .over, .end: return .done
        case .cut, .cap: return .muted
        default: return .plain
        }
    }

    private mutating func popFrontBlock() {
        guard blockDeque.popFirst() != nil else { return }
        _ = blockMeta.popFirst()
        blockBaseSlot += 1
    }

    private mutating func reconcileLeadingTimestamp(afterPrefixMinute prefixMinute: String?) {
        guard let first = blockDeque.first, let meta = blockMeta.first else { return }
        if case .timestamp(_, let label) = first {
            if let prefixMinute, label == prefixMinute {
                popFrontBlock()
            }
            return
        }
        if let label = meta.minuteLabel, label != prefixMinute {
            blockDeque.prepend(.timestamp(id: "ts-\(meta.entryId)", label: label))
            blockMeta.prepend(BlockMeta(entryId: meta.entryId, minuteLabel: label, attachedEntryIds: []))
            blockBaseSlot -= 1
        }
    }

    private mutating func rebuildFromEntries(countAsRebuild: Bool) {
        if countAsRebuild {
            fullRebuildCount += 1
        }
        blockDeque.removeAll(keepingCapacity: true)
        blockMeta.removeAll(keepingCapacity: true)
        blockBaseSlot = 0
        activeStepSlot = nil
        stepBlockSlot.removeAll(keepingCapacity: true)
        lastMinute = nil
        for i in 0..<entries.count {
            applyIncremental(entries[i])
        }
    }

    private mutating func flushActiveStep() {
        guard let slot = activeStepSlot else { return }
        let idx = slot - blockBaseSlot
        if idx >= 0 && idx < blockDeque.count, case .command(let step) = blockDeque[idx], let sid = step.stepId {
            stepBlockSlot[sid] = slot
        }
        activeStepSlot = nil
    }

    private mutating func minuteStamp(for iso: String?) -> (label: String?, shouldEmit: Bool) {
        guard let formatted = stampCache.label(for: iso) else { return (nil, false) }
        if formatted == lastMinute { return (formatted, false) }
        lastMinute = formatted
        return (formatted, true)
    }

    private mutating func appendBlock(_ block: LiveWatchDisplayBlock, entryId: Int, minuteLabel: String?) {
        blockDeque.append(block)
        blockMeta.append(BlockMeta(entryId: entryId, minuteLabel: minuteLabel, attachedEntryIds: []))
    }

    private mutating func applyIncremental(_ entry: LiveWatchEntry) {
        let rec = entry.record
        guard rec.kind != .other else { return }
        switch rec.kind {
        case .step:
            flushActiveStep()
            let stamp = minuteStamp(for: rec.at)
            if stamp.shouldEmit, let label = stamp.label {
                appendBlock(.timestamp(id: "ts-\(entry.id)", label: label), entryId: entry.id, minuteLabel: label)
            }
            var block = LiveWatchCommandBlock(
                id: entry.id,
                stepId: rec.stepId,
                kind: rec.stepKind ?? "step",
                target: rec.target ?? "",
                lines: [],
                status: .running
            )
            block.once = rec.once == true
            activeStepSlot = blockBaseSlot + blockDeque.count
            appendBlock(.command(block), entryId: entry.id, minuteLabel: stamp.label)

        case .say where activeStepSlot != nil:
            guard let slot = activeStepSlot else { return }
            let idx = slot - blockBaseSlot
            guard idx >= 0 && idx < blockDeque.count, case .command(var step) = blockDeque[idx] else { return }
            let lines = (rec.text ?? []).filter { !$0.isEmpty }
            blockMeta[idx].attachedEntryIds.append(entry.id)
            if !lines.isEmpty {
                step.lines.append(contentsOf: lines)
                blockDeque[idx] = .command(step)
            }

        case .done:
            let outLines = (rec.out ?? []).filter { !$0.isEmpty }
            let nextStatus: LiveWatchCommandBlock.Status = rec.ok.map { $0 ? .passed : .failed } ?? .stopped
            if let slot = activeStepSlot,
               slot - blockBaseSlot >= 0, slot - blockBaseSlot < blockDeque.count,
               case .command(var step) = blockDeque[slot - blockBaseSlot],
               rec.stepId == nil || step.stepId == nil || step.stepId == rec.stepId {
                let idx = slot - blockBaseSlot
                step.lines.append(contentsOf: outLines)
                step.status = nextStatus
                blockDeque[idx] = .command(step)
                blockMeta[idx].attachedEntryIds.append(entry.id)
                if let sid = step.stepId { stepBlockSlot[sid] = slot }
                activeStepSlot = nil
            } else if let targetId = rec.stepId,
                      let slot = stepBlockSlot[targetId],
                      slot - blockBaseSlot >= 0, slot - blockBaseSlot < blockDeque.count,
                      case .command(var matched) = blockDeque[slot - blockBaseSlot] {
                let idx = slot - blockBaseSlot
                matched.lines.append(contentsOf: outLines)
                matched.status = nextStatus
                blockDeque[idx] = .command(matched)
                blockMeta[idx].attachedEntryIds.append(entry.id)
            } else if let slot = activeStepSlot,
                      slot - blockBaseSlot >= 0, slot - blockBaseSlot < blockDeque.count,
                      case .command(var step) = blockDeque[slot - blockBaseSlot] {
                let idx = slot - blockBaseSlot
                step.lines.append(contentsOf: outLines)
                step.status = nextStatus
                blockDeque[idx] = .command(step)
                blockMeta[idx].attachedEntryIds.append(entry.id)
                if let sid = step.stepId { stepBlockSlot[sid] = slot }
                activeStepSlot = nil
            } else {
                let stamp = minuteStamp(for: rec.at)
                if stamp.shouldEmit, let label = stamp.label {
                    appendBlock(.timestamp(id: "ts-\(entry.id)", label: label), entryId: entry.id, minuteLabel: label)
                }
                let summary = outLines.isEmpty
                    ? (rec.ok.map { $0 ? "Step finished" : "Step failed" } ?? "Step stopped")
                    : outLines.joined(separator: "\n")
                appendBlock(
                    .note(LiveWatchNoteBlock(
                        id: entry.id,
                        text: summary,
                        tone: rec.ok.map { $0 ? .done : .failed } ?? .muted
                    )),
                    entryId: entry.id,
                    minuteLabel: stamp.label
                )
            }

        default:
            flushActiveStep()
            let stamp = minuteStamp(for: rec.at)
            if stamp.shouldEmit, let label = stamp.label {
                appendBlock(.timestamp(id: "ts-\(entry.id)", label: label), entryId: entry.id, minuteLabel: label)
            }
            let text = Self.noteText(for: rec)
            if !text.isEmpty {
                appendBlock(
                    .note(LiveWatchNoteBlock(
                        id: entry.id,
                        text: text,
                        tone: Self.noteTone(for: rec), author: rec.kind.author,
                        sessionStart: rec.kind == .open || rec.kind == .start
                    )),
                    entryId: entry.id,
                    minuteLabel: stamp.label
                )
            }
        }
    }
}

/// Incremental builder for `LiveWatchView` helper groups (`file=sub`):
/// updates and evicts only the single stream touched by each incoming/expired record in O(1),
/// avoiding full rebuilds across all helper streams even past the 500-record cap.
public struct LiveWatchHelperBuilder: Sendable {
    private struct StreamState: Sendable {
        let stream: Int
        var childDescs = CircularDeque<String?>()
        var status: LiveWatchCommandBlock.Status = .running
        var totalEntries: Int = 0
        var latestLine: String?
        var feed: LiveWatchFeedBuilder

        var desc: String {
            childDescs.first.flatMap { $0 } ?? "Helper #\(stream)"
        }

        init(stream: Int, keep: Int, formatMinute: @escaping @Sendable (Date) -> String) {
            self.stream = stream
            self.feed = LiveWatchFeedBuilder(keep: keep, formatMinute: formatMinute)
        }

        mutating func noteSkipped(_ count: Int) {
            feed.noteSkipped(count)
            if latestLine == nil { latestLine = feed.latestDisplayLine }
        }

        mutating func append(_ entry: LiveWatchEntry) {
            totalEntries += 1
            let rec = entry.record
            if rec.kind == .child {
                childDescs.append(rec.desc)
                return
            }
            if rec.kind == .end {
                status = rec.ok == false ? .failed : .passed
                return
            }
            feed.append(entry)
            latestLine = feed.latestDisplayLine
        }

        mutating func evictOldest(_ entry: LiveWatchEntry) {
            totalEntries = max(0, totalEntries - 1)
            let rec = entry.record
            if rec.kind == .child {
                _ = childDescs.popFirst()
                return
            }
            if rec.kind == .end { return }
            _ = feed.evictOldestEntry()
            latestLine = feed.latestDisplayLine
        }

        func makeGroup() -> LiveWatchHelperGroup {
            LiveWatchHelperGroup(
                stream: stream,
                desc: desc,
                status: status,
                latestLine: latestLine,
                blocks: feed.blocks
            )
        }
    }

    public let keep: Int
    public private(set) var groups: [LiveWatchHelperGroup] = []
    public private(set) var activeCount: Int = 0
    internal private(set) var fullRebuildCount: Int = 0

    private let formatMinute: @Sendable (Date) -> String
    private var entries = CircularDeque<LiveWatchEntry>()
    private var states: [StreamState] = []
    private var indexByStream: [Int: Int] = [:]
    private var pendingSkips: [Int: Int] = [:]

    public var recordCount: Int { entries.count }

    public init(
        keep: Int = LiveWatchFeedBuilder.defaultKeep,
        formatMinute: @escaping @Sendable (Date) -> String = { $0.formatted(date: .omitted, time: .shortened) }
    ) {
        self.keep = max(1, keep)
        self.formatMinute = formatMinute
    }

    public mutating func noteSkipped(_ count: Int, stream: Int) {
        guard count > 0 else { return }
        // A stream with only skipped lines must not create a running helper.
        if pendingSkips.count < keep || pendingSkips[stream] != nil {
            pendingSkips[stream, default: 0] += count
        }
    }

    public mutating func replace(with source: [LiveWatchEntry]) {
        pendingSkips.removeAll()
        entries.removeAll(keepingCapacity: true)
        let start = max(0, source.count - keep)
        for i in start..<source.count {
            entries.append(source[i])
        }
        rebuildAll(countAsRebuild: false)
    }

    public mutating func append(_ entry: LiveWatchEntry) {
        append(contentsOf: CollectionOfOne(entry))
    }

    public mutating func append<S: Sequence>(contentsOf incoming: S) where S.Element == LiveWatchEntry {
        var touchedStreams: Set<Int> = []
        for entry in incoming {
            if entries.count >= keep, let evicted = entries.popFirst() {
                if let evictedStream = evicted.record.stream, let idx = indexByStream[evictedStream] {
                    let wasActive = states[idx].status == .running
                    states[idx].evictOldest(evicted)
                    if states[idx].totalEntries == 0 && entry.record.stream != evictedStream {
                        if wasActive { activeCount -= 1 }
                        states.remove(at: idx)
                        if idx < groups.count {
                            groups.remove(at: idx)
                        }
                        rebuildIndexByStream()
                        touchedStreams.remove(evictedStream)
                    } else {
                        touchedStreams.insert(evictedStream)
                    }
                }
            }
            entries.append(entry)
            if let stream = entry.record.stream {
                let idx = ensureStream(stream)
                if let skipped = pendingSkips.removeValue(forKey: stream) {
                    states[idx].noteSkipped(skipped)
                }
                let wasActive = states[idx].status == .running
                states[idx].append(entry)
                let isActiveNow = states[idx].status == .running
                if wasActive != isActiveNow {
                    activeCount += isActiveNow ? 1 : -1
                }
                touchedStreams.insert(stream)
            }
        }
        guard !touchedStreams.isEmpty else { return }
        if groups.count < states.count {
            for i in groups.count..<states.count {
                groups.append(states[i].makeGroup())
                touchedStreams.remove(states[i].stream)
            }
        }
        for stream in touchedStreams {
            if let idx = indexByStream[stream], idx < groups.count {
                groups[idx] = states[idx].makeGroup()
            }
        }
    }

    public static func buildHelperGroups(
        from entries: [LiveWatchEntry],
        keep: Int = LiveWatchFeedBuilder.defaultKeep,
        formatMinute: @escaping @Sendable (Date) -> String = { $0.formatted(date: .omitted, time: .shortened) }
    ) -> [LiveWatchHelperGroup] {
        var builder = LiveWatchHelperBuilder(keep: keep, formatMinute: formatMinute)
        builder.replace(with: entries)
        return builder.groups
    }

    private mutating func ensureStream(_ stream: Int) -> Int {
        if let existing = indexByStream[stream] {
            return existing
        }
        let idx = states.count
        states.append(StreamState(stream: stream, keep: keep, formatMinute: formatMinute))
        indexByStream[stream] = idx
        activeCount += 1
        return idx
    }

    private mutating func rebuildIndexByStream() {
        indexByStream.removeAll(keepingCapacity: true)
        for (i, state) in states.enumerated() {
            indexByStream[state.stream] = i
        }
    }

    private mutating func rebuildAll(countAsRebuild: Bool) {
        if countAsRebuild {
            fullRebuildCount += 1
        }
        states.removeAll(keepingCapacity: true)
        indexByStream.removeAll(keepingCapacity: true)
        groups.removeAll(keepingCapacity: true)
        activeCount = 0
        for i in 0..<entries.count {
            let entry = entries[i]
            guard let stream = entry.record.stream else { continue }
            let idx = ensureStream(stream)
            let wasActive = states[idx].status == .running
            states[idx].append(entry)
            let isActiveNow = states[idx].status == .running
            if wasActive != isActiveNow {
                activeCount += isActiveNow ? 1 : -1
            }
        }
        groups = states.map { $0.makeGroup() }
    }
}
