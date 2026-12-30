#if DEBUG
import Foundation
import ToolrollShared

@MainActor public final class CrewDemo {
    private static func argument(_ name: String) -> String? {
        let input = ProcessInfo.processInfo.arguments
        guard let i = input.firstIndex(of: name), input.indices.contains(i+1) else { return nil }
        return input[i+1]
    }

    public static var selected: String? {
        argument("--debug-state").flatMap { $0.hasPrefix("crew") ? $0 : nil }
    }

    public static var phoneWidth: CGFloat? { argument("--crew-width").flatMap(Double.init).map { CGFloat($0) } }

    private let state: String
    private(set) var enabled = true
    private var stopped = Set<Int>()
    private var receipts = [String:CrewResult]()
    private var lost = false
    private var posts = [LeadCrewPost]()
    private let members = [CrewJob.Member("ios", "codex"), .init("review", "gemini"), .init("safety", "claude")]
    public private(set) var calls = [CrewCall]()
    private let path = "ios/ThreadList.swift"
    private let title = "List redraw"

    public init(_ state: String) {
        self.state = state
        enabled = state != "crew-off" && state != "crew-card"
        guard state != "crew-empty" && state != "crew-loading" else { return }
        add(.lead, "decision", "Keep the selected message in view when a reply arrives.")
        add(.lane(lane: "ios"), "claim", "I’m updating how the list remembers row heights.", files: [path])
        add(.lane(lane: "safety"), "claim", "I’m checking the same file for session changes.", files: [path],
            overlaps: [.init(lane: "ios", path: path, post: 2)])
        add(.lane(lane: "ios"), "failure", "Rows jump when a message arrives.")
        add(.lane(lane: "review"), "finding", "Use the message ID instead of the row index.", root: 4)
        add(.lane(lane: "review"), "question", "Can you check this on a small phone?", to: "ios")
        if state == "crew-long" || state == "crew-scroll" || state == "crew-earlier" {
            for i in 1...500 {
                add(.lane(lane: "review"), "finding", "Checked message \(i) after resizing the list.", root: state == "crew-long" ? 4 : nil)
            }
        }
    }

    private func add(_ author: LeadCrewAuthor, _ kind: String, _ body: String, files: [String] = [],
                     overlaps: [LeadCrewOverlap] = [], root: Int? = nil, to: String? = nil) {
        let id = posts.count + 1
        posts.append(.init(replies: 0, activeFiles: files, id: id, board: 7, seq: id, kind: kind, body: body, files: files,
                           threadRoot: root, toLane: to, at: "2026-12-29T17:0\(min(id,9)):00.000Z", author: author, overlaps: overlaps))
    }

    public var seed: LeadCrew { page() }

    private func page(_ cursor: Int? = nil, before: Int? = nil) -> LeadCrew {
        let agents: [LeadCrewTask] = members.enumerated().compactMap { index, m in
            guard state != "crew-finished", !stopped.contains(index+1) else { return nil }
            return .init(board: 7, task: m.task, run: index+1, provider: m.provider ?? "", title: title)
        }
        var rows: [LeadCrewPost], next: Int, more = false, rest: Int?
        if let cursor {
            rows = Array(posts.dropFirst(cursor).prefix(20))
            next = cursor + rows.count
            more = next < posts.count
        } else {
            let scan = posts.prefix((before ?? .max) - 1)
            rows = Array(scan.filter { $0.threadRoot == nil }.suffix(state == "crew-scroll" ? .max : 20))
            next = scan.count
            if let first = rows.first?.id, scan.prefix(first - 1).contains(where: { $0.threadRoot == nil }) { rest = first }
        }
        return LeadCrew(leadId: "lead:4", next: next, more: more, before: rest,
                        groups: enabled ? [.init(board: 7, job: title, posts: rows.map(counted))] : [],
                        running: enabled ? agents : [],
                        meters: enabled ? [.init(board: 7, job: title, totalMicrousd: state == "crew-unknown" ? nil : 1_840_000,
                                                 taskMicrousd: 1_320_000, chatterMicrousd: 520_000, contextPercent: 62)] : [])
    }

    func turnOn() { enabled = true }

    private func counted(_ post: LeadCrewPost) -> LeadCrewPost {
        .init(replies: posts.count { $0.threadRoot == post.id }, activeFiles: post.activeFiles, id: post.id, board: post.board,
              seq: post.seq, kind: post.kind, body: post.body, files: post.files, threadRoot: post.threadRoot,
              toLane: post.toLane, at: post.at, author: post.author, overlaps: post.overlaps)
    }

    public func call(_ request: CrewCall) async throws -> CrewResult {
        calls.append(request)
        let p = request.params
        if let key = p.idempotencyKey, let receipt = receipts[key] { return receipt }
        var result = CrewResult()
        switch request.method {
        case "crew.board.list":
            result.jobs = [CrewJob(board: 7, title: title, enabled: enabled, finished: state == "crew-finished", members: members)]
        case "lead.crew.read": result.crew = page(p.crewCursor, before: p.crewBefore)
        case "crew.board.thread", "crew.board.read":
            result.posts = Array(posts.lazy.filter { $0.seq > (p.cursor ?? 0) && (p.thread == nil || $0.threadRoot == p.thread) }.prefix(p.limit ?? 20)).map(counted)
            result.next = result.posts?.last?.seq ?? p.cursor
        case "crew.board.configure": enabled = p.enabled == true; result.enabled = enabled; result.board = 7
        case "crew.board.stop":
            stopped.insert(p.run ?? 0)
            result.stopping = true
        case "crew.board.redirect": result.run = p.run
        default:
            let target = p.post ?? p.replyTo
            if let id = p.post {
                let old = posts[id-1]
                posts[id-1] = .init(replies: 0, id: id, board: 7, seq: id, kind: old.kind,
                                     body: old.body, files: old.files, at: old.at, author: old.author)
            }
            let parent = posts.first { $0.id == target }
            add(.person(name: "Sam"), p.post == nil ? "question" : "decision", p.body ?? "", root: parent?.threadRoot ?? target)
            result.id = posts.count
        }
        if let key = p.idempotencyKey {
            receipts[key] = result
            if state == "crew-failed" && !lost { lost = true; throw URLError(.networkConnectionLost) }
        }
        return result
    }
}
#endif
