import Foundation
import ToolrollShared

public enum SessionPreview: String, CaseIterable, Sendable {
    case selection = "Selection", run = "Live run", chat = "Live chat", finished = "Finished"
    case minimal = "Limited data", remote = "Remote viewer", offline = "Offline"
    case loading = "Loading", older = "Older server", empty = "No session", error = "Read failure"

    public func target(_ selected: SessionInfoTarget?) -> SessionInfoTarget? {
        switch self {
        case .selection: selected
        case .chat: DemoFixtures.turboChats.first.map { .directChat($0.id) }
        case .finished: .run(14)
        case .empty, .older: nil
        default: .run(15)
        }
    }

    public func sample(_ target: SessionInfoTarget, chats: [AgentChatThread], at date: Date) -> SessionInfo {
        if self == .minimal { return SessionInfo(run: 15, live: true, provider: "pi", elapsedMs: 65_000) }
        let run: Int?
        let thread: String?
        switch target {
        case .run(let id): run = id; thread = nil
        case .directChat(let id): run = nil; thread = id
        }
        let chat = chats.first { $0.id == thread }
        let live = chat?.running ?? (run == 15)
        let elapsed = live ? 965 : 312
        let provider = chat?.provider ?? (live ? .claude : .codex)
        return SessionInfo(
            run: run, threadId: thread, live: live, provider: provider.id,
            model: chat?.modelId ?? provider.defaultModelId, effort: chat == nil ? "high" : nil,
            requestedEffort: chat?.effort, startedAt: date.addingTimeInterval(-Double(elapsed)).ISO8601Format(),
            finishedAt: live ? nil : date.ISO8601Format(), elapsedMs: elapsed * 1000,
            tokensIn: 24_180, tokensOut: 3_420, cacheRead: 142_600, costUsd: 0.142,
            coveredByPlan: provider == .claude, providerSessionId: "e901f861-81af-43ef-9b9e-5b99a914dbdd",
            project: chat?.projectName ?? "toolroll",
            folder: self == .remote ? nil : "/Users/alex/Developer/toolroll-work/candidate/review/sign-in-settings",
            branch: chat?.branch ?? "tr/t-handoff-rebase/c-8a2f",
            access: "Files and commands, except Toolroll’s data", network: "open",
            processes: live && self != .remote ? [.init(pid: 4200001, group: true, cpuPercent: 12.5, rssBytes: 52_428_800)] : nil
        )
    }
}
