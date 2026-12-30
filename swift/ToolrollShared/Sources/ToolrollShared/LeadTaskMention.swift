import Foundation

public struct LeadTaskMention: Identifiable, Equatable, Sendable {
    public let id: Int
    public let task: String
    public let title: String
    public let headline: String
    public let sentence: String?
    public let action: String
    public let destination: Destination

    public enum Destination: Equatable, Sendable {
        case agents, signIn, builders, questions, task, waiting, page(String), record(Int)
        case question(Int?), finding(Int?), result(Int?), diff(Int?)
    }

    public init(id: Int, task: String, title: String, headline: String, need: LeadTaskNeed?, href: String? = nil, tab: String? = nil, phone: Bool = false) {
        self.id = id
        self.task = task
        self.title = title
        self.headline = headline
        if let need {
            switch need.destination {
            case "waiting", "approve-card": destination = .waiting
            case "sign-in": destination = .signIn
            case "select-agent": destination = phone ? .waiting : .agents
            case "start-worker": destination = phone ? .waiting : .builders
            case "inspect-decisions": destination = .questions
            case "answer-decision": destination = .question(need.decision)
            case "inspect-findings": destination = phone ? .waiting : .finding(need.finding)
            case "open-result": destination = .result(need.run)
            case "diff": destination = .diff(need.run)
            case "recheck-stopped", "inspect-hold", "unhold", "write-scope", "repair-dependency",
                 "repair-capability", "place-task", "reconcile-run", "retry-task", "task-page":
                destination = phone ? .waiting : .page(Self.taskPage(task, need))
            case nil, "approve-scope", "inspect-task": destination = .task
            default: destination = .waiting
            }
        } else {
            let link = href.flatMap(URLComponents.init(string:))
            let run = link?.queryItems?.first { $0.name == "run" || $0.name == "result" }?.value.flatMap(Int.init)
            let changes = link?.queryItems?.contains { ["section", "tab"].contains($0.name) && $0.value == "changes" } == true
            if tab == "diff" || changes || link?.path.hasSuffix("/diff") == true { destination = .diff(run) }
            else if link?.fragment == "findings" { destination = .finding(nil) }
            else if let run, run > 0 { destination = .record(run) }
            else { destination = .task }
        }
        let verb = need?.action.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let words = need?.sentence.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        action = destination == .waiting ? "Open task" : phone && destination == .signIn ? "Check again" : verb.isEmpty ? "Review" : verb
        let unsupported = destination == .waiting && need?.destination != "waiting"
        sentence = unsupported || words.isEmpty || words == title || words == action ? nil : words
    }

    private static func taskPage(_ task: String, _ need: LeadTaskNeed) -> String {
        let path = "/t/" + (task.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")
        switch need.destination {
        case "recheck-stopped": return path + "#recheck-stopped"
        case "inspect-hold": return path + "#holds"
        case "unhold": return path + "#task-actions"
        case "write-scope": return path + "#scope"
        case "repair-dependency": return path + "#run-status"
        case "reconcile-run": return need.run.map { "/r/\($0)" } ?? path
        default: return path
        }
    }

    public var showsAction: Bool { destination != .waiting }

    public var spokenLabel: String {
        [headline, title, sentence].compactMap { $0 }.joined(separator: ", ")
    }

    public static func newest(_ visible: [Self]) -> Set<Int> {
        var seen = Set<String>()
        return Set(visible.reversed().compactMap { seen.insert($0.task).inserted ? $0.id : nil })
    }

    public func needsAttention(in newest: Set<Int>?) -> Bool {
        headline == WorkStatusKind.needsYou.title && (newest?.contains(id) ?? true)
    }

    public static func ordered(_ mentions: [Self], newest: Set<Int>?, keeping order: [Int] = []) -> [Self] {
        if !order.isEmpty {
            let byID = Dictionary(mentions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            return order.compactMap { byID[$0] } + mentions.filter { !order.contains($0.id) }
        }
        let current = newest ?? Self.newest(mentions)
        return mentions.filter { $0.needsAttention(in: current) } + mentions.filter { !$0.needsAttention(in: current) }
    }
}
