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
/// - Looks up out-of-order `.done` steps by `stepId` in O(1) via dictionary instead of linear scan.
/// - Enforces the exact rolling window (`keep`, default 500 records) while keeping parity with full builds.
public struct LiveWatchFeedBuilder: Sendable {
    public static let defaultKeep = 500

    public let keep: Int
    public private(set) var blocks: [LiveWatchDisplayBlock] = []
    public private(set) var recordCount: Int = 0
    public private(set) var lastEntryId: Int?

    private var entries: [LiveWatchEntry] = []
    private var activeStepIndex: Int?
    private var stepBlockIndex: [String: Int] = [:]
    private var lastMinute: String?
    private var stampCache: MinuteStampCache

    public init(
        keep: Int = defaultKeep,
        formatMinute: @escaping @Sendable (Date) -> String = { $0.formatted(date: .omitted, time: .shortened) }
    ) {
        self.keep = max(1, keep)
        self.stampCache = MinuteStampCache(formatMinute: formatMinute)
    }

    public mutating func replace(with source: [LiveWatchEntry]) {
        let trimmed = source.count > keep ? Array(source.suffix(keep)) : source
        entries = trimmed
        recordCount = trimmed.count
        lastEntryId = trimmed.last?.id
        rebuildFromEntries()
    }

    public mutating func append(_ entry: LiveWatchEntry) {
        append(contentsOf: CollectionOfOne(entry))
    }

    public mutating func append<S: Sequence>(contentsOf incoming: S) where S.Element == LiveWatchEntry {
        var needsRebuild = false
        var addedAny = false
        for entry in incoming {
            addedAny = true
            entries.append(entry)
            lastEntryId = entry.id
            if entries.count > keep {
                let evicted = entries.removeFirst()
                if evicted.record.kind != .other {
                    needsRebuild = true
                }
            }
            if !needsRebuild {
                applyIncremental(entry)
            }
        }
        guard addedAny else { return }
        recordCount = entries.count
        if needsRebuild {
            rebuildFromEntries()
        }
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

    private mutating func rebuildFromEntries() {
        blocks.removeAll(keepingCapacity: true)
        activeStepIndex = nil
        stepBlockIndex.removeAll(keepingCapacity: true)
        lastMinute = nil
        for entry in entries {
            applyIncremental(entry)
        }
    }

    private mutating func flushActiveStep() {
        guard let idx = activeStepIndex else { return }
        if case .command(let step) = blocks[idx], let sid = step.stepId {
            stepBlockIndex[sid] = idx
        }
        activeStepIndex = nil
    }

    private mutating func minuteStamp(for iso: String?) -> String? {
        guard let formatted = stampCache.label(for: iso) else { return nil }
        if formatted == lastMinute { return nil }
        lastMinute = formatted
        return formatted
    }

    private mutating func applyIncremental(_ entry: LiveWatchEntry) {
        let rec = entry.record
        guard rec.kind != .other else { return }
        switch rec.kind {
        case .step:
            flushActiveStep()
            if let stamp = minuteStamp(for: rec.at) {
                blocks.append(.timestamp(id: "ts-\(entry.id)", label: stamp))
            }
            let block = LiveWatchCommandBlock(
                id: entry.id,
                stepId: rec.stepId,
                kind: rec.stepKind ?? "step",
                target: rec.target ?? "",
                lines: [],
                status: .running
            )
            activeStepIndex = blocks.count
            blocks.append(.command(block))

        case .say where activeStepIndex != nil:
            guard let idx = activeStepIndex, case .command(var step) = blocks[idx] else { return }
            let lines = (rec.text ?? []).filter { !$0.isEmpty }
            if !lines.isEmpty {
                step.lines.append(contentsOf: lines)
                blocks[idx] = .command(step)
            }

        case .done:
            let outLines = (rec.out ?? []).filter { !$0.isEmpty }
            let nextStatus: LiveWatchCommandBlock.Status = rec.ok == false ? .failed : .passed
            if let idx = activeStepIndex,
               case .command(var step) = blocks[idx],
               rec.stepId == nil || step.stepId == nil || step.stepId == rec.stepId {
                step.lines.append(contentsOf: outLines)
                step.status = nextStatus
                blocks[idx] = .command(step)
                if let sid = step.stepId { stepBlockIndex[sid] = idx }
                activeStepIndex = nil
            } else if let targetId = rec.stepId,
                      let idx = stepBlockIndex[targetId],
                      case .command(var matched) = blocks[idx] {
                matched.lines.append(contentsOf: outLines)
                matched.status = nextStatus
                blocks[idx] = .command(matched)
            } else if let idx = activeStepIndex,
                      case .command(var step) = blocks[idx] {
                step.lines.append(contentsOf: outLines)
                step.status = nextStatus
                blocks[idx] = .command(step)
                if let sid = step.stepId { stepBlockIndex[sid] = idx }
                activeStepIndex = nil
            } else {
                if let stamp = minuteStamp(for: rec.at) {
                    blocks.append(.timestamp(id: "ts-\(entry.id)", label: stamp))
                }
                let summary = outLines.isEmpty
                    ? (rec.ok == false ? "Step failed" : "Step finished")
                    : outLines.joined(separator: "\n")
                blocks.append(.note(LiveWatchNoteBlock(
                    id: entry.id,
                    text: summary,
                    tone: rec.ok == false ? .failed : .done
                )))
            }

        default:
            flushActiveStep()
            if let stamp = minuteStamp(for: rec.at) {
                blocks.append(.timestamp(id: "ts-\(entry.id)", label: stamp))
            }
            let text = Self.noteText(for: rec)
            if !text.isEmpty {
                blocks.append(.note(LiveWatchNoteBlock(
                    id: entry.id,
                    text: text,
                    tone: Self.noteTone(for: rec)
                )))
            }
        }
    }
}

/// Incremental builder for `LiveWatchView` helper groups (`file=sub`):
/// updates only the stream touched by each incoming record in O(1) and caches `activeCount`,
/// avoiding repeated full rebuilds on every SwiftUI `body` pass.
public struct LiveWatchHelperBuilder: Sendable {
    private struct StreamState: Sendable {
        let stream: Int
        var desc: String
        var hasChildDesc: Bool
        var status: LiveWatchCommandBlock.Status
        var latestLine: String?
        var feed: LiveWatchFeedBuilder

        init(stream: Int, keep: Int, formatMinute: @escaping @Sendable (Date) -> String) {
            self.stream = stream
            self.desc = "Helper #\(stream)"
            self.hasChildDesc = false
            self.status = .running
            self.latestLine = nil
            self.feed = LiveWatchFeedBuilder(keep: keep, formatMinute: formatMinute)
        }

        mutating func apply(_ entry: LiveWatchEntry) {
            let rec = entry.record
            if rec.kind == .child {
                if !hasChildDesc, let d = rec.desc {
                    desc = d
                    hasChildDesc = true
                }
                return
            }
            if rec.kind == .end {
                status = rec.ok == false ? .failed : .passed
                return
            }
            feed.append(entry)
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

    private let formatMinute: @Sendable (Date) -> String
    private var entries: [LiveWatchEntry] = []
    private var states: [StreamState] = []
    private var indexByStream: [Int: Int] = [:]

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
        rebuildAll()
    }

    public mutating func append(_ entry: LiveWatchEntry) {
        append(contentsOf: CollectionOfOne(entry))
    }

    public mutating func append<S: Sequence>(contentsOf incoming: S) where S.Element == LiveWatchEntry {
        var needsRebuild = false
        var touchedIndices: Set<Int> = []
        for entry in incoming {
            entries.append(entry)
            if entries.count > keep {
                let evicted = entries.removeFirst()
                if evicted.record.stream != nil {
                    needsRebuild = true
                }
            }
            if !needsRebuild, let stream = entry.record.stream {
                let idx = ensureStream(stream)
                let wasActive = states[idx].status == .running
                states[idx].apply(entry)
                let isActiveNow = states[idx].status == .running
                if wasActive != isActiveNow {
                    activeCount += isActiveNow ? 1 : -1
                }
                touchedIndices.insert(idx)
            }
        }
        if needsRebuild {
            rebuildAll()
        } else if !touchedIndices.isEmpty {
            if groups.count < states.count {
                for i in groups.count..<states.count {
                    groups.append(states[i].makeGroup())
                    touchedIndices.remove(i)
                }
            }
            for idx in touchedIndices {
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

    private mutating func rebuildAll() {
        states.removeAll(keepingCapacity: true)
        indexByStream.removeAll(keepingCapacity: true)
        groups.removeAll(keepingCapacity: true)
        activeCount = 0
        for entry in entries {
            guard let stream = entry.record.stream else { continue }
            let idx = ensureStream(stream)
            let wasActive = states[idx].status == .running
            states[idx].apply(entry)
            let isActiveNow = states[idx].status == .running
            if wasActive != isActiveNow {
                activeCount += isActiveNow ? 1 : -1
            }
        }
        groups = states.map { $0.makeGroup() }
    }
}
