import Foundation

public struct SessionInfoModel: Equatable, Sendable {
    public enum Group: Equatable, Sendable {
        case timing, agent, usage, access, place
    }

    public struct Fact: Equatable, Sendable, Identifiable {
        public enum Kind: Equatable, Sendable {
            case text, provider, code, elapsed, count(Int), process(Int), missing
        }

        public let group: Group
        public let label: String
        public let value: String
        public let kind: Kind

        public init(_ group: Group, _ label: String, _ value: String, _ kind: Kind = .text) {
            self.group = group
            self.label = label
            let unsafe = value.unicodeScalars.contains { $0.properties.generalCategory == .control || $0.properties.isBidiControl }
            self.value = unsafe ? "Hidden" : value
            self.kind = unsafe ? .missing : kind
        }

        public var id: String {
            if case .process(let pid) = kind { return "pid-\(pid)" }
            return label
        }

        public var copyValue: String? {
            switch kind {
            case .count(let n), .process(let n): String(n)
            case .missing: nil
            default: value
            }
        }
    }

    public let live: Bool
    public let facts: [Fact]

    public init(_ info: SessionInfo, grouped: Bool = false) {
        live = info.live
        var rows: [Fact] = []
        func add(_ group: Group, _ label: String, _ value: String?, _ kind: Fact.Kind = .text) {
            guard let value, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            rows.append(Fact(group, label, value, kind))
        }

        add(.agent, grouped ? "Provider" : "Agent", info.provider.map(Self.agent), .provider)
        add(.agent, "Model", info.model, .code)
        add(.agent, "Effort", info.effort?.capitalized)
        if info.requestedEffort != info.effort {
            add(.agent, "Requested effort", info.requestedEffort?.capitalized)
        }
        add(.timing, "Started", Self.date(info.startedAt))
        if !info.live { add(.timing, info.threadId == nil ? "Finished" : "Last reply ended", Self.date(info.finishedAt)) }
        if let ms = info.elapsedMs, ms >= 0 {
            let label = info.latestTurnOnly == true ? "Last turn" : info.threadId == nil ? "Elapsed" : "Time working"
            let duration = Duration.milliseconds(ms).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .abbreviated))
            add(.timing, label, ms > 0 && ms < 1000 ? "Under a second" : duration, .elapsed)
        }

        for (label, count) in [("Input tokens", info.tokensIn), ("Output tokens", info.tokensOut),
                               ("Cache reads", info.cacheRead), ("Cache writes", info.cacheWrite)] {
            if let count, count >= 0 { add(.usage, label, count.formatted(), .count(count)) }
        }
        if grouped && !rows.contains(where: { $0.group == .usage }) {
            add(.usage, "Tokens", "Not reported", .missing)
        }
        let amount = info.costUsd.flatMap(Self.dollars)
        if info.coveredByPlan == true {
            add(.usage, "Cost", amount.map { "Covered by plan (\($0) equivalent)" } ?? "Covered by plan")
        } else if let amount {
            add(.usage, "Cost", amount)
        } else if grouped {
            add(.usage, "Cost", "Not reported", .missing)
        }

        add(.agent, "Session ID", info.providerSessionId, .code)
        add(.place, "Project", info.project)
        add(.place, "Folder", info.folder, .code)
        add(.place, "Branch", info.branch, .code)
        add(.access, grouped ? "Computer" : "Access", info.access)
        switch info.network {
        case "open": add(.access, "Network", "Unrestricted")
        case "allowlist": add(.access, "Network", "Approved hosts only")
        default: break
        }

        if info.live {
            for process in info.processes ?? [] {
                var parts = [String(process.pid)]
                if let cpu = process.cpuPercent {
                    parts.append(cpu.formatted(.number.precision(.fractionLength(0...1))) + "% CPU")
                }
                if let bytes = process.rssBytes {
                    parts.append(bytes.formatted(.byteCount(style: .memory)))
                }
                add(.place, process.group ? "Process group" : "Process", parts.joined(separator: " · "), .process(process.pid))
            }
            if info.moreProcesses == true { add(.place, "Processes", "Partial list") }
        }
        facts = rows
    }

    private static func agent(_ id: String) -> String {
        switch id {
        case "openrouter": "OpenRouter"
        case "opencode": "OpenCode"
        default: id.capitalized
        }
    }

    private static func date(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let date = (try? Date(raw, strategy: .iso8601.time(includingFractionalSeconds: true)))
            ?? (try? Date(raw, strategy: .iso8601))
        return date?.formatted(date: .abbreviated, time: .standard)
    }

    private static func dollars(_ value: Double) -> String? {
        guard value.isFinite, value >= 0 else { return nil }
        if value > 0 && value < 0.000001 { return "Under $0.000001" }
        return value.formatted(.currency(code: "USD").precision(.fractionLength(2...6)))
    }
}
