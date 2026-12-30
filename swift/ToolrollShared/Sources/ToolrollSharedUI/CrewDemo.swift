#if DEBUG
import Foundation
import ToolrollShared

@MainActor public final class CrewDemo {
    private static func argument(_ name: String) -> String? {
        let input = ProcessInfo.processInfo.arguments
        guard let i = input.firstIndex(of: name), input.indices.contains(i+1) else { return nil }
        return input[i+1]
    }

    public static var selected: String? { CrewSample.selected }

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
    private let redraw = CrewSample.redraw
    private let second = CrewSample.emptyStates
    private let secondRun = 9

    public init(_ state: String) {
        self.state = state
        enabled = state != "crew-off" && state != "crew-card"
        if state == "crew-line" {
            for change in CrewSample.changes where change.crew.stopped == true {
                if let index = members.firstIndex(where: { $0.task == change.crew.task }) {
                    stopped.insert(index + 1)
                }
            }
        }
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
        posts.append(.init(replies: 0, activeFiles: files, id: id, board: redraw.board, seq: id, kind: kind, body: body, files: files,
                           threadRoot: root, toLane: to, at: "2026-12-29T17:0\(min(id,9)):00.000Z", author: author, overlaps: overlaps))
    }

    public var seed: LeadCrew { page() }

    private func page(_ cursor: Int? = nil, before: Int? = nil) -> LeadCrew {
        let agents: [LeadCrewTask] = members.enumerated().compactMap { index, m in
            guard state != "crew-finished", !stopped.contains(index+1) else { return nil }
            return .init(board: redraw.board, task: m.task, run: index+1, provider: m.provider ?? "", title: redraw.job)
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
        var running = enabled ? agents : []
        var meters: [LeadCrewMeter] = []
        if enabled {
            meters.append(.init(board: redraw.board, job: redraw.job, totalMicrousd: state == "crew-unknown" ? nil : 1_840_000,
                                taskMicrousd: 1_320_000, chatterMicrousd: 520_000, contextPercent: 62,
                                everyone: agents.isEmpty ? nil : true))
            if state == "crew-two" {
                let active = !stopped.contains(secondRun)
                if active {
                    running.append(.init(board: second.board, task: "empty", run: secondRun, provider: "claude", title: second.job))
                }
                meters.append(.init(board: second.board, job: second.job, everyone: active ? true : nil))
            }
        }
        return LeadCrew(leadId: "lead:4", next: next, more: more, before: rest,
                        groups: enabled ? [.init(board: redraw.board, job: redraw.job, posts: rows.map(counted))] : [],
                        running: running, meters: meters)
    }

    func turnOn() { enabled = true }

    private func counted(_ post: LeadCrewPost) -> LeadCrewPost {
        var settled: Bool?
        if case .lane = post.author, post.kind == "failure" || (post.kind == "question" && post.toLane == nil) {
            settled = posts.contains { later in
                guard later.id > post.id && later.board == post.board else { return false }
                switch later.author {
                case .person, .lead: return later.threadRoot == (post.threadRoot ?? post.id)
                default: return later.author == post.author && later.kind != "status" && later.kind != "control"
                }
            }
        }
        return .init(replies: posts.count { $0.threadRoot == post.id }, activeFiles: post.activeFiles, settled: settled, id: post.id, board: post.board,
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
            result.jobs = [CrewJob(board: redraw.board, title: redraw.job, enabled: enabled, finished: state == "crew-finished", members: members)]
                + (state == "crew-two" ? [CrewJob(board: second.board, title: second.job, enabled: true, finished: false, members: [.init("empty", "claude")])] : [])
        case "lead.crew.read": result.crew = page(p.crewCursor, before: p.crewBefore)
        case "crew.board.thread", "crew.board.read":
            result.posts = Array(posts.lazy.filter { $0.seq > (p.cursor ?? 0) && (p.thread == nil || $0.threadRoot == p.thread) }.prefix(p.limit ?? 20)).map(counted)
            result.next = result.posts?.last?.seq ?? p.cursor
        case "crew.board.configure": enabled = p.enabled == true; result.enabled = enabled; result.board = redraw.board
        case "crew.board.stop":
            stopped.insert(p.run ?? 0)
            result.stopping = true
        case "crew.board.redirect": result.run = p.run
        case "crew.note.again": break
        default:
            let target = p.post ?? p.replyTo
            if let id = p.post {
                let old = posts[id-1]
                posts[id-1] = .init(replies: 0, id: id, board: redraw.board, seq: id, kind: old.kind,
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
