import Foundation

public struct LiveControls: Sendable {
    public let pause: Bool
    public let canSteer: Bool
    public let stopRun: Int?
    public let changes: Bool

    public init(run: Int, pause: Bool?, canSteer: Bool?, stopRun: Int?, changes: Bool? = nil) {
        self.pause = pause ?? true
        self.canSteer = canSteer ?? true
        // Servers before stop targets also omitted pause. They stopped the watched run.
        self.stopRun = stopRun ?? (pause == nil ? run : nil)
        self.changes = changes ?? true
    }

    public init(run: Int, steer: StepSteer?, changes: Bool? = nil) {
        self.init(run: run, pause: steer?.pause, canSteer: steer?.canSteer, stopRun: steer?.stopRun, changes: changes)
    }
}

public extension LiveRecordKind {
    var author: String? {
        switch self {
        case .progress: "Toolroll"
        case .reviewer: "Reviewer"
        default: nil
        }
    }
}

public struct WatchEntry: Identifiable, Sendable {
    public let id: UUID
    public let record: LiveRecord
    public let stamp: String?

    public init(_ record: LiveRecord, id: UUID = UUID(), stamp: String? = nil) {
        self.id = id
        self.record = record
        self.stamp = stamp
    }

    public static func appendHelper(_ record: LiveRecord, to entries: inout [Self], limit: Int) {
        entries.append(Self(record))
        if entries.count > limit {
            let first = entries.firstIndex { $0.record.kind != .child && $0.record.kind != .end }
            entries.remove(at: first ?? 0)
        }
    }
}

// These windows only append, trim the front or restart with fresh IDs. A draft edit never changes the tail.
public final class WatchCache<Row: Identifiable, Model> {
    private var cached: (last: Row.ID?, count: Int, live: Bool, model: Model)?
    private let build: ([Row], Bool) -> Model

    public init(_ build: @escaping ([Row], Bool) -> Model) { self.build = build }

    public func value(_ rows: [Row], live: Bool) -> Model {
        let last = rows.last?.id
        if let cached, cached.last == last, cached.count == rows.count, cached.live == live { return cached.model }
        let model = build(rows, live)
        cached = (last, rows.count, live, model)
        return model
    }
}

public struct WatchActivity: Identifiable, Sendable {
    public enum Status: String, Sendable { case working, finished, failed, stopped }
    public let entry: WatchEntry
    public var id: UUID { entry.id }
    public var record: LiveRecord { entry.record }
    public let latestAt: String?
    public let status: Status?
    public let lines: [String]
    public let text: String
    public let folded: Bool

    public var latestLine: String {
        let last = text.split(separator: "\n").last.map(String.init) ?? text
        return record.kind.author.map { "\($0) · \(last)" } ?? last
    }

    public static func hiddenCommand(kind: String, target: String) -> Bool {
        ["command", "bash", "shell"].contains(kind.lowercased()) && (target.isEmpty || target == "[hidden]" || target == "command")
    }

    public static func commands(_ count: Int, failed: Int, running: Int) -> String {
        let ran = count - running
        var label = ran == 0 ? "" : "Ran \(ran) command\(ran == 1 ? "" : "s")"
        if running > 0 { label += ran == 0 ? "Running \(running) command\(running == 1 ? "" : "s")" : " · \(running) running" }
        if failed > 0 { label += " · \(failed) failed" }
        return label
    }

    public static func rows(_ entries: [WatchEntry], live: Bool) -> [Self] {
        var results = [String: LiveRecord]()
        var steps = Set<String>()
        for entry in entries {
            let rec = entry.record
            guard let id = rec.stepId else { continue }
            if rec.kind == .done { results[id] = rec }
            if rec.kind == .step { steps.insert(id) }
        }
        var rows = [Self]()
        var count = 0, failed = 0, running = 0
        var previous: LiveRecordKind?
        for entry in entries {
            let rec = entry.record
            var status: Status?
            var lines = [String]()
            let text: String
            switch rec.kind {
            case .step:
                let done = rec.stepId.flatMap { results[$0] }
                status = done?.ok.map { $0 ? .finished : .failed }
                    ?? (rec.once == true ? nil : live && done == nil ? .working : .stopped)
                let kind = rec.stepKind ?? "step"
                let target = rec.target?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if hiddenCommand(kind: kind, target: target) {
                    let first = count == 0 ? nil : rows.popLast()
                    count += 1
                    if status == .failed { failed += 1 }
                    if status == .working { running += 1 }
                    let label = commands(count, failed: failed, running: running)
                    rows.append(Self(entry: first?.entry ?? entry, latestAt: rec.at, status: failed > 0 ? .failed : nil,
                                     lines: [], text: label, folded: true))
                    previous = rec.kind
                    continue
                }
                text = target.isEmpty ? kind : "\(kind): \(target)"
                lines = done?.out ?? []
            case .done:
                if let key = rec.stepId, steps.contains(key) { continue }
                let state: Status = rec.ok.map { $0 ? .finished : .failed } ?? .stopped
                status = state
                let output = (rec.out ?? []).joined(separator: "\n")
                text = output.isEmpty ? "Step \(state.rawValue)" : output
            case .say, .you, .progress, .reviewer:
                text = (rec.text ?? []).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            case .open, .start:
                if previous == .open && rec.kind == .start { continue }
                text = "Session started"
            case .cap: text = "Output limit reached. Later lines aren’t shown."
            case .cut: text = rec.dropped.map { "\($0) lines skipped to keep up" } ?? "Some lines were skipped"
            case .over: text = "The run finished"
            default: continue
            }
            guard !text.isEmpty else { continue }
            previous = rec.kind
            count = 0; failed = 0; running = 0
            rows.append(Self(entry: entry, latestAt: rec.at, status: status, lines: lines, text: text, folded: false))
        }
        return rows
    }
}

public struct HelperShelf: Sendable {
    public struct Helper: Identifiable, Sendable {
        public let id: Int
        public let via: Int?
        public let title: String
        public let status: WatchActivity.Status
        public let rows: [WatchActivity]
        public var latestLine: String? { rows.last?.latestLine }
    }
    public enum Selection: Equatable, Sendable {
        case folded, list, steps(Int)
        public func expanded(compact: Bool) -> Bool { !compact && self != .folded }
    }
    public let helpers: [Helper]
    public let summary: String
    public let latestActivity: WatchActivity?
    public var latest: String? {
        switch status {
        case .failed: helpers.first { $0.status == .failed }?.title
        case .working: latestActivity?.latestLine
        case .finished, .stopped: nil
        }
    }
    public let status: WatchActivity.Status

    // Rolling off a busy sibling’s steps must not erase a helper’s name or outcome.
    public static func tail<T>(_ records: [T], limit: Int, pinned: (T) -> Bool) -> [T] {
        guard records.count > limit else { return records }
        var remove = records.count - limit
        return Array(records.filter {
            guard remove > 0, !pinned($0) else { return true }
            remove -= 1
            return false
        }.suffix(limit))
    }

    public init(_ records: [LiveRecord], live: Bool) {
        self.init(entries: records.map { WatchEntry($0) }, live: live)
    }

    public init(entries records: [WatchEntry], live: Bool) {
        self.init(entries: records, live: live, fallbackTitle: { "Helper #\($0)" })
    }

    public init(entries records: [WatchEntry], live: Bool, includeUnnumbered: Bool = false, fallbackTitle: (Int) -> String) {
        var groups = [Int: [WatchEntry]]()
        for entry in records {
            let id = entry.record.stream ?? 0
            guard id > 0 || (id == 0 && includeUnnumbered) else { continue }
            groups[id, default: []].append(entry)
        }
        let items = groups.keys.sorted().map { id in
            let entries = groups[id] ?? []
            let child = entries.first { $0.record.kind == .child }?.record
            let end = entries.last { $0.record.kind == .end }?.record
            let state: WatchActivity.Status = end?.ok.map { $0 ? .finished : .failed }
                ?? (live && end == nil ? .working : .stopped)
            let title = child?.desc?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return Helper(id: id, via: child?.via, title: title.isEmpty ? fallbackTitle(id) : title, status: state,
                          rows: WatchActivity.rows(entries, live: state == .working))
        }
        helpers = items
        latestActivity = records.last { [.step, .say, .progress, .reviewer].contains($0.record.kind) }
            .flatMap { entry in items.first { $0.id == entry.record.stream }?.rows.last { [.step, .say, .progress, .reviewer].contains($0.record.kind) } }
        let state = [WatchActivity.Status.failed, .working, .stopped].first { state in items.contains { $0.status == state } } ?? .finished
        status = state
        let count = items.filter { $0.status == state }.count
        summary = "\(count) helper\(count == 1 ? "" : "s") \(state.rawValue)"
    }
}
