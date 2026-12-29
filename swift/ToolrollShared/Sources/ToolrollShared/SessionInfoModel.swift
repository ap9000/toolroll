import Foundation

public struct SessionInfoModel: Equatable, Sendable {
    public struct Fact: Equatable, Sendable {
        public let label: String
        public let value: String
    }

    public let live: Bool
    public let facts: [Fact]

    public init(_ info: SessionInfo) {
        live = info.live
        var rows: [Fact] = []
        func add(_ label: String, _ value: String?) {
            guard let value, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            rows.append(Fact(label: label, value: value))
        }

        add("Agent", info.provider.map(Self.agent))
        add("Model", info.model)
        add("Effort", info.effort?.capitalized)
        if info.requestedEffort != info.effort {
            add("Requested effort", info.requestedEffort?.capitalized)
        }
        add("Started", Self.date(info.startedAt))
        if !info.live { add(info.threadId == nil ? "Finished" : "Last reply ended", Self.date(info.finishedAt)) }
        if let ms = info.elapsedMs, ms >= 0 {
            let label = info.latestTurnOnly == true ? "Last turn" : info.threadId == nil ? "Elapsed" : "Time working"
            let duration = Duration.milliseconds(ms).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .abbreviated))
            add(label, ms > 0 && ms < 1000 ? "Under a second" : duration)
        }

        add("Input tokens", info.tokensIn?.formatted())
        add("Output tokens", info.tokensOut?.formatted())
        add("Cache reads", info.cacheRead?.formatted())
        add("Cache writes", info.cacheWrite?.formatted())
        let amount = info.costUsd.flatMap(Self.dollars)
        if info.coveredByPlan == true {
            add("Cost", amount.map { "Covered by plan (\($0) equivalent)" } ?? "Covered by plan")
        } else {
            add("Cost", amount)
        }

        add("Session ID", info.providerSessionId)
        add("Project", info.project)
        add("Folder", info.folder)
        add("Branch", info.branch)
        add("Access", info.access)
        switch info.network {
        case "open": add("Network", "Unrestricted")
        case "allowlist": add("Network", "Approved hosts only")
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
                add(process.group ? "Process group" : "Process", parts.joined(separator: " · "))
            }
            if info.moreProcesses == true { add("Processes", "Partial list") }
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
