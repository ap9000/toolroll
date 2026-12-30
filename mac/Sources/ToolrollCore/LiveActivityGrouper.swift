import struct ToolrollShared.WatchEntry
import struct ToolrollShared.HelperShelf
import struct ToolrollShared.LiveRecord
import struct ToolrollShared.WatchActivity
import Foundation

public enum LiveStepStatus: String, Sendable, Equatable {
    case running
    case succeeded
    case failed
    case completed
}

public enum LiveActivityItem: Identifiable, Sendable, Equatable {
    case message(id: String, text: String)
    case reviewNote(id: String, author: String, text: String)
    case step(id: String, kind: String, summary: String, status: LiveStepStatus, outputPreview: [String])
    case hiddenSteps(id: String, kind: String, count: Int, failedCount: Int, runningCount: Int)
    case output(id: String, ok: Bool, lines: [String])

    public var id: String {
        switch self {
        case .message(let id, _), .reviewNote(let id, _, _): return id
        case .step(let id, _, _, _, _): return id
        case .hiddenSteps(let id, _, _, _, _): return id
        case .output(let id, _, _): return id
        }
    }

    public static func hiddenStepLabel(kind: String, count: Int, failedCount: Int, runningCount: Int) -> String {
        let base: String
        if kind == "command" {
            return WatchActivity.commands(count, failed: failedCount, running: runningCount)
        } else {
            if runningCount > 0 {
                base = count == 1 ? "Running \(kind)…" : "\(count) \(kind) steps (running)…"
            } else {
                base = count == 1 ? "1 \(kind) step" : "\(count) \(kind) steps"
            }
        }
        if failedCount > 0 {
            return "\(base) · \(failedCount) failed"
        }
        return base
    }
}

public struct LiveActivityTimeline: Sendable, Equatable {
    public let items: [LiveActivityItem]
    public let hasHiddenCommands: Bool

    public init(items: [LiveActivityItem], hasHiddenCommands: Bool) {
        self.items = items
        self.hasHiddenCommands = hasHiddenCommands
    }

    public static func build(from records: [LiveAgentRecord], isLive: Bool = false) -> LiveActivityTimeline {
        var doneByStepId: [String: LiveAgentRecord] = [:]
        var runEnded = false
        for rec in records {
            if rec.k == "end" || rec.k == "over" {
                runEnded = true
            } else if rec.k == "done", let sid = rec.stepId, !sid.isEmpty {
                doneByStepId[sid] = rec
            }
        }

        let runActive = isLive && !runEnded
        var items: [LiveActivityItem] = []
        var consumedDoneIds: Set<String> = []
        var hasHiddenCommands = false

        struct PendingHidden {
            let id: String
            let kind: String
            var count: Int
            var failedCount: Int
            var runningCount: Int
        }
        var pending: PendingHidden?

        func flushPending() {
            guard let p = pending else { return }
            items.append(.hiddenSteps(
                id: p.id,
                kind: p.kind,
                count: p.count,
                failedCount: p.failedCount,
                runningCount: p.runningCount
            ))
            pending = nil
        }

        for (idx, rec) in records.enumerated() {
            switch rec.k {
            case "open":
                if rec.detail?.lowercased() == "base" {
                    continue
                }
            case "say", "progress", "reviewer":
                let text = rec.textLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { continue }
                flushPending()
                let id = "msg-\(idx)-\(rec.at ?? "")"
                if rec.k == "say" {
                    items.append(.message(id: id, text: text))
                } else {
                    items.append(.reviewNote(id: id, author: rec.k == "progress" ? "Toolroll" : "Reviewer", text: text))
                }

            case "step":
                let rawKind = (rec.kind ?? "tool").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                let hidden = WatchActivity.hiddenCommand(kind: rawKind, target: rec.target?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
                let kind = hidden ? "command" : rawKind.isEmpty ? "tool" : rawKind
                let summary = [rec.target, rec.detail, rec.desc]
                    .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .first(where: { !$0.isEmpty }) ?? ""

                let doneRec: LiveAgentRecord?
                if let sid = rec.stepId, !sid.isEmpty, let matched = doneByStepId[sid] {
                    doneRec = matched
                    consumedDoneIds.insert(sid)
                } else {
                    doneRec = nil
                }

                let status: LiveStepStatus
                if let doneRec {
                    status = (doneRec.ok == false) ? .failed : .succeeded
                } else {
                    status = runActive && rec.once != true ? .running : .completed
                }

                let wireStepKey = rec.stepId ?? ""
                if !hidden && !summary.isEmpty {
                    flushPending()
                    let preview = (doneRec?.out ?? [])
                        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .filter { !$0.isEmpty }
                    items.append(.step(
                        id: "step-\(wireStepKey)-\(idx)-\(rec.at ?? "")",
                        kind: kind,
                        summary: summary,
                        status: status,
                        outputPreview: Array(preview.prefix(2))
                    ))
                } else {
                    if kind == "command" {
                        hasHiddenCommands = true
                    }
                    if var current = pending, current.kind == kind {
                        current.count += 1
                        if status == .failed { current.failedCount += 1 }
                        if status == .running { current.runningCount += 1 }
                        pending = current
                    } else {
                        flushPending()
                        pending = PendingHidden(
                            id: "hidden-\(kind)-\(idx)-\(rec.at ?? "")",
                            kind: kind,
                            count: 1,
                            failedCount: status == .failed ? 1 : 0,
                            runningCount: status == .running ? 1 : 0
                        )
                    }
                }

            case "done":
                if let sid = rec.stepId, consumedDoneIds.contains(sid) {
                    continue
                }
                let lines = rec.out
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                guard !lines.isEmpty else { continue }
                flushPending()
                let wireDoneKey = rec.stepId ?? ""
                items.append(.output(
                    id: "out-\(wireDoneKey)-\(idx)-\(rec.at ?? "")",
                    ok: rec.ok != false,
                    lines: Array(lines.prefix(2))
                ))

            default:
                continue
            }
        }

        flushPending()
        return LiveActivityTimeline(items: items, hasHiddenCommands: hasHiddenCommands)
    }
}

public enum LiveSubagentGroup {
    public static func build(from records: [LiveAgentRecord], isLive: Bool = false) -> HelperShelf {
        HelperShelf(entries: records.compactMap {
            guard $0.k != "over" else { return nil }
            return WatchEntry(LiveRecord(kind: .init(rawValue: $0.k) ?? .other, at: $0.at, text: $0.textLines, stepId: $0.stepId,
                       stepKind: $0.kind, target: $0.target, once: $0.once, ok: $0.ok, out: $0.out, stream: $0.subIndex,
                       detail: $0.detail, parent: $0.parent, via: $0.via, desc: $0.desc), id: $0.id)
        }, live: isLive, includeUnnumbered: true, fallbackTitle: { $0 == 0 ? "Helper agent" : "Helper agent \($0)" })
    }
}
