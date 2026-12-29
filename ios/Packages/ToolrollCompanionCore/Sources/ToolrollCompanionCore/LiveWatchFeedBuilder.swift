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
    }

    public let id: Int
    public let stepId: String?
    public let kind: String
    public let target: String
    public var lines: [String]
    public var status: Status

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
    public let tone: LiveWatchNoteTone

    public init(id: Int, text: String, tone: LiveWatchNoteTone) {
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

/// Bounded pending queue for live watch records held while scrolling.
/// Caps both `main` and `sub` buffers at `limit` (default 500) and tracks exact dropped counts so
/// draining emits explicit `.cut(dropped:)` records before the newest retained records.
public struct LiveWatchPendingBuffer: Sendable {
    public let limit: Int
    public private(set) var droppedMain: Int = 0
    public private(set) var droppedSub: Int = 0
    private var droppedSubByStream: [Int: Int] = [:]
    private var mainRing: [LiveRecord] = []
    private var mainHead = 0
    private var subRing: [LiveRecord] = []
    private var subHead = 0

    public var pendingMainCount: Int { mainRing.count - mainHead }
    public var pendingSubCount: Int { subRing.count - subHead }

    public init(limit: Int = LiveWatchFeedBuilder.defaultKeep) {
        self.limit = max(1, limit)
    }

    public mutating func appendMain(_ record: LiveRecord) {
        mainRing.append(record)
        if pendingMainCount > limit {
            let evicted = mainRing[mainHead]
            mainHead += 1
            if evicted.kind == .cut, let count = evicted.dropped {
                droppedMain += max(1, count)
            } else {
                droppedMain += 1
            }
            if mainHead >= limit {
                mainRing.removeFirst(mainHead)
                mainHead = 0
            }
        }
    }

    public mutating func appendSub(_ record: LiveRecord) {
        subRing.append(record)
        if pendingSubCount > limit {
            let evicted = subRing[subHead]
            subHead += 1
            let increment = (evicted.kind == .cut ? max(1, evicted.dropped ?? 1) : 1)
            droppedSub += increment
            if let stream = evicted.stream {
                droppedSubByStream[stream, default: 0] += increment
            }
            if subHead >= limit {
                subRing.removeFirst(subHead)
                subHead = 0
            }
        }
    }

    public mutating func takeMain() -> [LiveRecord] {
        let count = pendingMainCount
        guard count > 0 || droppedMain > 0 else { return [] }
        var out: [LiveRecord] = []
        out.reserveCapacity(count + (droppedMain > 0 ? 1 : 0))
        if droppedMain > 0 {
            out.append(LiveRecord(kind: .cut, dropped: droppedMain))
            droppedMain = 0
        }
        if count > 0 {
            out.append(contentsOf: mainRing[mainHead...])
            mainRing.removeAll(keepingCapacity: true)
            mainHead = 0
        }
        return out
    }

    public mutating func takeSub() -> [LiveRecord] {
        let count = pendingSubCount
        guard count > 0 || droppedSub > 0 else { return [] }
        var out: [LiveRecord] = []
        out.reserveCapacity(count + droppedSubByStream.count)
        if !droppedSubByStream.isEmpty {
            for (stream, dropped) in droppedSubByStream.sorted(by: { $0.key < $1.key }) {
                out.append(LiveRecord(kind: .cut, stream: stream, dropped: dropped))
            }
            droppedSubByStream.removeAll(keepingCapacity: true)
        }
        droppedSub = 0
        if count > 0 {
            out.append(contentsOf: subRing[subHead...])
            subRing.removeAll(keepingCapacity: true)
            subHead = 0
        }
        return out
    }

    public mutating func clearMain() {
        mainRing.removeAll(keepingCapacity: true)
        mainHead = 0
        droppedMain = 0
    }

    public mutating func clearSub() {
        subRing.removeAll(keepingCapacity: true)
        subHead = 0
        droppedSub = 0
        droppedSubByStream.removeAll(keepingCapacity: true)
    }

    public mutating func clear() {
        clearMain()
        clearSub()
    }
}

/// Caches ISO-8601 minute-stamp parsing and localized short-time formatting so repeated timestamps
/// within the same minute avoid re-running date parsers and formatters on every record.
private struct MinuteStampCache: Sendable {
    private let formatMinute: @Sendable (Date) -> String
    private var byZPrefix: [String: String] = [:]
    private var byMinuteEpoch: [Int64: String] = [:]

    init(formatMinute: @escaping @Sendable (Date) -> String) {
        self.formatMinute = formatMinute
    }

    mutating func label(for iso: String?) -> String? {
        guard let iso, !iso.isEmpty else { return nil }
        if let zPrefix = Self.utcMinutePrefix(iso) {
            if let cached = byZPrefix[zPrefix] {
                return cached
            }
            guard let date = RelativeTime.date(iso) else { return nil }
            let minute = Int64(floor(date.timeIntervalSince1970 / 60.0))
            let formatted = byMinuteEpoch[minute] ?? {
                let value = formatMinute(date)
                byMinuteEpoch[minute] = value
                return value
            }()
            if byZPrefix.count > 256 { byZPrefix.removeAll(keepingCapacity: true) }
            byZPrefix[zPrefix] = formatted
            return formatted
        }
        guard let date = RelativeTime.date(iso) else { return nil }
        let minute = Int64(floor(date.timeIntervalSince1970 / 60.0))
        if let cached = byMinuteEpoch[minute] { return cached }
        if byMinuteEpoch.count > 256 { byMinuteEpoch.removeAll(keepingCapacity: true) }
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
/// - Appends new records in O(1) without rebuilding prior blocks or re-parsing prior timestamps.
/// - Evicts expired records past the 500-record window incrementally in O(1) using logical block
///   slots so full-window streaming stays as fast as short windows.
/// - Looks up out-of-order `.done` steps by `stepId` in O(1) via dictionary instead of linear scan.
public struct LiveWatchFeedBuilder: Sendable {
    public static let defaultKeep = 500

    private struct BlockMeta: Sendable {
        let entryId: Int
        let minuteLabel: String?
        var attachedEntryIds: [Int]
    }

    public let keep: Int
    public private(set) var blocks: [LiveWatchDisplayBlock] = []
    public private(set) var lastEntryId: Int?
    /// Exposed to unit tests to prove full-window streaming performs zero full rebuilds.
    internal private(set) var fullRebuildCount: Int = 0

    public var recordCount: Int { entries.count - entriesHead }

    private var entries: [LiveWatchEntry] = []
    private var entriesHead: Int = 0
    private var blockMeta: [BlockMeta] = []
    /// Logical slot of `blocks[0]`, allowing O(1) front eviction without re-indexing `stepBlockIndex`.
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
        case .over, .end, .cut, .cap:
            return true
        case .done where record.ok == false:
            return true
        default:
            return false
        }
    }

    public mutating func replace(with source: [LiveWatchEntry]) {
        let trimmed = source.count > keep ? Array(source.suffix(keep)) : source
        entries = trimmed
        entriesHead = 0
        lastEntryId = trimmed.last?.id
        rebuildFromEntries(countAsRebuild: false)
    }

    public mutating func append(_ entry: LiveWatchEntry) {
        append(contentsOf: CollectionOfOne(entry))
    }

    public mutating func append<S: Sequence>(contentsOf incoming: S) where S.Element == LiveWatchEntry {
        for entry in incoming {
            if recordCount >= keep {
                evictOldestEntry()
            }
            entries.append(entry)
            lastEntryId = entry.id
            applyIncremental(entry)
        }
    }

    /// Evicts the single oldest retained entry incrementally without rebuilding unaffected blocks.
    @discardableResult
    internal mutating func evictOldestEntry() -> LiveWatchEntry? {
        guard entriesHead < entries.count else { return nil }
        let evicted = entries[entriesHead]
        entriesHead += 1
        if entriesHead >= keep {
            entries.removeFirst(entriesHead)
            entriesHead = 0
        }
        if entriesHead == entries.count {
            entries.removeAll(keepingCapacity: true)
            entriesHead = 0
            lastEntryId = nil
        }

        let rec = evicted.record
        guard rec.kind != .other else { return evicted }

        // Drop leading timestamp created by the evicted entry, if present.
        if case .timestamp(let id, _) = blocks.first, id == "ts-\(evicted.id)" {
            popFrontBlock()
        }

        switch rec.kind {
        case .step:
            guard case .command(let cmd) = blocks.first, cmd.id == evicted.id else {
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
            // to this evicted step (normally 0-3 entries right at `entriesHead`).
            let attachedSet = Set(meta.attachedEntryIds)
            var prefixEntries: [LiveWatchEntry] = []
            if !attachedSet.isEmpty {
                var idx = entriesHead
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
                // Rare out-of-order `.done` sitting deep in the window after later steps:
                // fall back to full rebuild to guarantee 100% parity.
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
                let prefixBlocks = mini.blocks
                let prefixMeta = mini.blockMeta
                let prefixLastMinute = mini.lastMinute

                reconcileLeadingTimestamp(afterPrefixMinute: prefixLastMinute)
                if !prefixBlocks.isEmpty {
                    blocks.insert(contentsOf: prefixBlocks, at: 0)
                    blockMeta.insert(contentsOf: prefixMeta, at: 0)
                    blockBaseSlot -= prefixBlocks.count
                }
                if blocks.count == prefixBlocks.count {
                    lastMinute = prefixLastMinute
                }
            } else {
                reconcileLeadingTimestamp(afterPrefixMinute: nil)
                if blocks.isEmpty {
                    lastMinute = nil
                }
            }

        default:
            if case .note(let note) = blocks.first, note.id == evicted.id {
                popFrontBlock()
            } else if blocks.first != nil && !Self.noteText(for: rec).isEmpty {
                // Non-step record didn't match the front note (e.g., an empty/merged record).
                // Only rebuild if this entry wasn't already merged or suppressed.
            }
            reconcileLeadingTimestamp(afterPrefixMinute: nil)
            if blocks.isEmpty {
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
        case .say, .you: return (record.text ?? []).joined(separator: "\n")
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
        guard !blocks.isEmpty else { return }
        blocks.removeFirst()
        blockMeta.removeFirst()
        blockBaseSlot += 1
    }

    private mutating func reconcileLeadingTimestamp(afterPrefixMinute prefixMinute: String?) {
        guard let first = blocks.first, let meta = blockMeta.first else { return }
        if case .timestamp(_, let label) = first {
            if let prefixMinute, label == prefixMinute {
                popFrontBlock()
            }
            return
        }
        if let label = meta.minuteLabel, label != prefixMinute {
            blocks.insert(.timestamp(id: "ts-\(meta.entryId)", label: label), at: 0)
            blockMeta.insert(BlockMeta(entryId: meta.entryId, minuteLabel: label, attachedEntryIds: []), at: 0)
            blockBaseSlot -= 1
        }
    }

    private mutating func rebuildFromEntries(countAsRebuild: Bool) {
        if countAsRebuild {
            fullRebuildCount += 1
        }
        blocks.removeAll(keepingCapacity: true)
        blockMeta.removeAll(keepingCapacity: true)
        blockBaseSlot = 0
        activeStepSlot = nil
        stepBlockSlot.removeAll(keepingCapacity: true)
        lastMinute = nil
        for i in entriesHead..<entries.count {
            applyIncremental(entries[i])
        }
    }

    private mutating func flushActiveStep() {
        guard let slot = activeStepSlot else { return }
        let idx = slot - blockBaseSlot
        if idx >= 0 && idx < blocks.count, case .command(let step) = blocks[idx], let sid = step.stepId {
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
        blocks.append(block)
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
            let block = LiveWatchCommandBlock(
                id: entry.id,
                stepId: rec.stepId,
                kind: rec.stepKind ?? "step",
                target: rec.target ?? "",
                lines: [],
                status: .running
            )
            activeStepSlot = blockBaseSlot + blocks.count
            appendBlock(.command(block), entryId: entry.id, minuteLabel: stamp.label)

        case .say where activeStepSlot != nil:
            guard let slot = activeStepSlot else { return }
            let idx = slot - blockBaseSlot
            guard idx >= 0 && idx < blocks.count, case .command(var step) = blocks[idx] else { return }
            let lines = (rec.text ?? []).filter { !$0.isEmpty }
            blockMeta[idx].attachedEntryIds.append(entry.id)
            if !lines.isEmpty {
                step.lines.append(contentsOf: lines)
                blocks[idx] = .command(step)
            }

        case .done:
            let outLines = (rec.out ?? []).filter { !$0.isEmpty }
            let nextStatus: LiveWatchCommandBlock.Status = rec.ok == false ? .failed : .passed
            if let slot = activeStepSlot,
               slot - blockBaseSlot >= 0, slot - blockBaseSlot < blocks.count,
               case .command(var step) = blocks[slot - blockBaseSlot],
               rec.stepId == nil || step.stepId == nil || step.stepId == rec.stepId {
                let idx = slot - blockBaseSlot
                step.lines.append(contentsOf: outLines)
                step.status = nextStatus
                blocks[idx] = .command(step)
                blockMeta[idx].attachedEntryIds.append(entry.id)
                if let sid = step.stepId { stepBlockSlot[sid] = slot }
                activeStepSlot = nil
            } else if let targetId = rec.stepId,
                      let slot = stepBlockSlot[targetId],
                      slot - blockBaseSlot >= 0, slot - blockBaseSlot < blocks.count,
                      case .command(var matched) = blocks[slot - blockBaseSlot] {
                let idx = slot - blockBaseSlot
                matched.lines.append(contentsOf: outLines)
                matched.status = nextStatus
                blocks[idx] = .command(matched)
                blockMeta[idx].attachedEntryIds.append(entry.id)
            } else if let slot = activeStepSlot,
                      slot - blockBaseSlot >= 0, slot - blockBaseSlot < blocks.count,
                      case .command(var step) = blocks[slot - blockBaseSlot] {
                let idx = slot - blockBaseSlot
                step.lines.append(contentsOf: outLines)
                step.status = nextStatus
                blocks[idx] = .command(step)
                blockMeta[idx].attachedEntryIds.append(entry.id)
                if let sid = step.stepId { stepBlockSlot[sid] = slot }
                activeStepSlot = nil
            } else {
                let stamp = minuteStamp(for: rec.at)
                if stamp.shouldEmit, let label = stamp.label {
                    appendBlock(.timestamp(id: "ts-\(entry.id)", label: label), entryId: entry.id, minuteLabel: label)
                }
                let summary = outLines.isEmpty
                    ? (rec.ok == false ? "Step failed" : "Step finished")
                    : outLines.joined(separator: "\n")
                appendBlock(
                    .note(LiveWatchNoteBlock(
                        id: entry.id,
                        text: summary,
                        tone: rec.ok == false ? .failed : .done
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
                        tone: Self.noteTone(for: rec)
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
        var childDescs: [String?] = []
        var endOks: [Bool?] = []
        var totalEntries: Int = 0
        var latestLine: String?
        var feed: LiveWatchFeedBuilder

        var desc: String {
            childDescs.first.flatMap { $0 } ?? "Helper #\(stream)"
        }

        var status: LiveWatchCommandBlock.Status {
            guard let lastEndOk = endOks.last else { return .running }
            return lastEndOk == false ? .failed : .passed
        }

        init(stream: Int, keep: Int, formatMinute: @escaping @Sendable (Date) -> String) {
            self.stream = stream
            self.feed = LiveWatchFeedBuilder(keep: keep, formatMinute: formatMinute)
        }

        mutating func append(_ entry: LiveWatchEntry) {
            totalEntries += 1
            let rec = entry.record
            if rec.kind == .child {
                childDescs.append(rec.desc)
                return
            }
            if rec.kind == .end {
                endOks.append(rec.ok)
                return
            }
            feed.append(entry)
            latestLine = Self.computeLatestLine(from: feed.blocks)
        }

        mutating func evictOldest(_ entry: LiveWatchEntry) {
            totalEntries = max(0, totalEntries - 1)
            let rec = entry.record
            if rec.kind == .child {
                if !childDescs.isEmpty { childDescs.removeFirst() }
                return
            }
            if rec.kind == .end {
                if !endOks.isEmpty { endOks.removeFirst() }
                return
            }
            _ = feed.evictOldestEntry()
            latestLine = Self.computeLatestLine(from: feed.blocks)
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

        static func computeLatestLine(from blocks: [LiveWatchDisplayBlock]) -> String? {
            for block in blocks.reversed() {
                switch block {
                case .command(let cmd):
                    return cmd.target.isEmpty ? cmd.kind : "\(cmd.kind): \(cmd.target)"
                case .note(let note):
                    return note.text
                case .timestamp:
                    continue
                }
            }
            return nil
        }
    }

    public let keep: Int
    public private(set) var groups: [LiveWatchHelperGroup] = []
    public private(set) var activeCount: Int = 0
    internal private(set) var fullRebuildCount: Int = 0

    private let formatMinute: @Sendable (Date) -> String
    private var entries: [LiveWatchEntry] = []
    private var entriesHead: Int = 0
    private var states: [StreamState] = []
    private var indexByStream: [Int: Int] = [:]

    public var recordCount: Int { entries.count - entriesHead }

    public init(
        keep: Int = LiveWatchFeedBuilder.defaultKeep,
        formatMinute: @escaping @Sendable (Date) -> String = { $0.formatted(date: .omitted, time: .shortened) }
    ) {
        self.keep = max(1, keep)
        self.formatMinute = formatMinute
    }

    public mutating func replace(with source: [LiveWatchEntry]) {
        let trimmed = source.count > keep ? Array(source.suffix(keep)) : source
        entries = trimmed
        entriesHead = 0
        rebuildAll(countAsRebuild: false)
    }

    public mutating func append(_ entry: LiveWatchEntry) {
        append(contentsOf: CollectionOfOne(entry))
    }

    public mutating func append<S: Sequence>(contentsOf incoming: S) where S.Element == LiveWatchEntry {
        var touchedStreams: Set<Int> = []
        for entry in incoming {
            if recordCount >= keep {
                let evicted = entries[entriesHead]
                entriesHead += 1
                if entriesHead >= keep {
                    entries.removeFirst(entriesHead)
                    entriesHead = 0
                }
                if let evictedStream = evicted.record.stream, let idx = indexByStream[evictedStream] {
                    let wasActive = states[idx].status == .running
                    states[idx].evictOldest(evicted)
                    if states[idx].totalEntries == 0 {
                        if wasActive { activeCount -= 1 }
                        states.remove(at: idx)
                        if idx < groups.count {
                            groups.remove(at: idx)
                        }
                        rebuildIndexByStream()
                        touchedStreams.remove(evictedStream)
                    } else {
                        let isActiveNow = states[idx].status == .running
                        if wasActive != isActiveNow {
                            activeCount += isActiveNow ? 1 : -1
                        }
                        touchedStreams.insert(evictedStream)
                    }
                }
            }
            entries.append(entry)
            if let stream = entry.record.stream {
                let idx = ensureStream(stream)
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
        for i in entriesHead..<entries.count {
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
