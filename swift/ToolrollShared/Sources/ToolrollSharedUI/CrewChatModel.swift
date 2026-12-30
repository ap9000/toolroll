import Foundation
import Observation
import ToolrollShared

public enum CrewFilter: String, CaseIterable, Sendable {
    case all = "All", decisions = "Decisions", failures = "Problems", intents = "Plans"
    func accepts(_ kind: String) -> Bool {
        switch self {
        case .all: true
        case .decisions: kind == "decision"
        case .failures: kind == "failure"
        case .intents: kind == "intent" || kind == "claim"
        }
    }
}

struct CrewRow: Identifiable, Sendable {
    var id: Int { post.id }
    let post: LeadCrewPost
    let job: String?
    let name: String
    let face: String
    let task: String?
    let label: String
    let time: String
    let direct: String?
    let replies: String?
    let agent: LeadCrewTask?
    let overlaps: [Clash]
    struct Clash: Sendable {
        let path: String
        let post: Int
        let other: String
        let first: String
    }
}

func crewName(_ provider: String) -> String { provider.prefix(1).uppercased() + provider.dropFirst() }

private struct Prepared: Sendable {
    var rows: [Int:[CrewRow]] = [:]
    var replies: [CrewRow] = []
    var root: CrewRow?
    var spend: String?
    var costs: [String] = []
    var empty = true

    static func build(posts: [Int:LeadCrewPost], titles: [Int:String], jobs: [CrewJob], agents: [LeadCrewTask],
                      meters: [LeadCrewMeter], anchors: [(Int,String)], filter: CrewFilter,
                      thread: Int?, replies: [LeadCrewPost]) async -> Self {
        var output = Self()
        let costs = meters.compactMap(\.totalMicrousd)
        if !costs.isEmpty && costs.count == meters.count && (jobs.isEmpty || jobs.count { $0.enabled == true } == costs.count) {
            func money(_ values: [Int]) -> String {
                (values.reduce(0.0) { $0 + Double($1) } / 1_000_000).formatted(.currency(code: "USD"))
            }
            output.spend = money(costs)
            let work = meters.compactMap(\.taskMicrousd), chat = meters.compactMap(\.chatterMicrousd)
            if work.count == costs.count && chat.count == costs.count {
                output.costs = ["Work \(money(work))", "Chat \(money(chat))"]
                if meters.count == 1, let context = meters[0].contextPercent { output.costs.append("Context \(Int(context.rounded()))% full") }
            }
        }
        let parser = ISO8601DateFormatter()
        parser.formatOptions.insert(.withFractionalSeconds)
        let clock = DateFormatter()
        clock.timeStyle = .short
        func make(_ post: LeadCrewPost, job: String? = nil) -> CrewRow {
            let members = jobs.first { $0.board == post.board }?.members
            func known(_ task: String) -> String? {
                agents.first { $0.board == post.board && $0.task == task }?.provider ?? members?.first { $0.task == task }?.provider
            }
            func provider(_ task: String) -> String { crewName(known(task) ?? task) }
            var task: String?
            let name: String, face: String
            switch post.author {
            case .lane(let id): task = id; name = provider(id); face = known(id) ?? "agent"
            case .person(let person): name = person; face = "person"
            case .workflow(_,let step): name = step; face = "workflow"
            case .lead: name = "Lead"; face = "lead"
            case .other: name = "Agent"; face = "agent"
            }
            let count = post.replies
            let direct = post.threadRoot == nil ? post.toLane.map {
                "\(count >= 50 ? "50+" : String(count+1)) direct message\(count == 0 ? "" : "s") · \(name) → \(provider($0))"
            } : nil
            let label = ["intent":"Plan","claim":"Plan","decision":"Decision","finding":"Finding","question":"Question",
                         "failure":"Problem","control":"Update"][post.kind] ?? "Status"
            let clashes = post.overlaps.compactMap { overlap -> CrewRow.Clash? in
                guard overlap.post < post.id, posts[overlap.post]?.activeFiles.contains(overlap.path) == true else { return nil }
                let own = post.activeFiles.first { $0 == overlap.path || $0.hasPrefix(overlap.path) || overlap.path.hasPrefix($0) }
                if post.kind == "claim" && own == nil { return nil }
                return .init(path: own ?? overlap.path, post: own == nil ? overlap.post : post.id,
                             other: provider(overlap.lane), first: own == nil ? name : provider(overlap.lane))
            }
            return CrewRow(post: post, job: job, name: name, face: face, task: task,
                           label: label, time: parser.date(from: post.at).map(clock.string) ?? post.at, direct: direct,
                           replies: count == 0 ? nil : count == 1 ? "1 reply" : "\(count > 50 ? "50+" : String(count)) replies",
                           agent: agents.first { $0.board == post.board && $0.task == task }, overlaps: clashes)
        }
        var lastJob: Int?
        var index = 0
        var anchor = 0
        for post in posts.values.sorted(by: { $0.id < $1.id }) where post.threadRoot == nil {
            if thread == post.id { output.root = make(post) }
            guard filter.accepts(post.kind) else { continue }
            while index < anchors.count && anchors[index].1 <= post.at {
                anchor = anchors[index].0
                lastJob = nil
                index += 1
            }
            let finished = jobs.first { $0.board == post.board }?.finished == true
            let title = titles[post.board].map { finished ? $0 + " · Finished" : $0 }
            output.rows[anchor, default: []].append(make(post, job: post.board == lastJob ? nil : title))
            output.empty = false
            lastJob = post.board
        }
        output.replies = replies.map { make($0) }
        return output
    }
}

@MainActor @Observable
public final class CrewChatModel {
    public typealias Transport = @MainActor (CrewCall) async throws -> CrewResult
    public private(set) var lead = ""
    public private(set) var latest = 0
    public private(set) var settingsRevision = 0
    public private(set) var more = false
    public private(set) var earlier = false
    public private(set) var offline = false
    public private(set) var loading = false
    public private(set) var jobs: [CrewJob] = []
    public private(set) var agents: [LeadCrewTask] = []
    public private(set) var canWrite = false
    public private(set) var sending = false
    public private(set) var failure: String?
    public private(set) var notice: String?
    public private(set) var filter = CrewFilter.all
    public private(set) var thread: Int?
    public private(set) var moreReplies = false
    /// Some of this thread's replies aren't in the feed this session may read.
    public private(set) var repliesElsewhere = false
    public private(set) var readingThread = false
    public private(set) var moreJobs = false
    public var active: Bool { !titles.isEmpty || !meters.isEmpty }
    public var spend: String { prepared.spend ?? "Cost unknown" }
    var knowsSpend: Bool { prepared.spend != nil }
    var costs: [String] { prepared.costs }
    public var empty: Bool { prepared.empty }
    var root: CrewRow? { prepared.root }
    var replies: [CrewRow] { prepared.replies }
    func rows(after id: Int) -> [CrewRow] { prepared.rows[id] ?? [] }
    private var prepared = Prepared()
    private var titles = [Int:String]()
    private var meters = [LeadCrewMeter]()
    private var posts = [Int:LeadCrewPost]()
    private var replyPosts = [LeadCrewPost]()
    private var anchors = [(Int,String)]()
    private var pending: CrewCall?
    private var revision = 0
    private var session = 0
    private var scope = ""
    private var lifetime = 0
    private var cursor = 0
    private var sweepCursor = 0
    private var jobCursor: Int?
    private var before: Int?
    private var threadCursor = 0
    private var threadSession = 0
    private var call: Transport?
    /// A read-only session is given the feed and nothing else: no list of jobs, and no single thread.
    private var feedOnly = false
    var composer: CrewDraft?
    public private(set) var isDemo = false
    #if DEBUG
    var sample: CrewDemo?
    #endif
    public init() {}

    public func writable(_ board: Int) -> Bool {
        canWrite && jobs.contains { $0.board == board && $0.enabled == true && $0.finished != true }
    }

    public func open(leadId: String?, seed: LeadCrew?, allowed: Bool, stale: Bool, feedOnly: Bool = false,
                     messages: [(Int,String)], scope: String = "", transport: @escaping Transport) async {
        let id = leadId ?? seed?.leadId ?? ""
        session += 1
        let token = session
        if id != lead || scope != self.scope {
            lifetime += 1
            revision += 1
            loading = false
            self.scope = scope
            isDemo = false
            lead = id
            titles = [:]; jobs = []; agents = []; meters = []; prepared = Prepared()
            forget(); moreJobs = false; jobCursor = nil; filter = .all
            closeThread(); composer = nil; failure = nil; notice = nil; pending = nil; sending = false
        }
        canWrite = allowed && !stale
        offline = stale
        anchors = messages
        call = transport
        self.feedOnly = feedOnly
        guard !id.isEmpty else { return }
        if let seed {
            // A long absence leaves a gap between what is loaded and the latest page. Reload fills it in order.
            let gap = !posts.isEmpty && (seed.before ?? 0) > latest
            merge(seed, replace: true, messages: !gap)
            await prepare()
        }
        if !stale && session == token { await reload() }
    }

    /// The messages now on screen, in order. A post belongs under the nearest one before it, so one that moved into an
    /// answer, or still waits to be sent, must not be named here.
    public func follow(_ messages: [(Int,String)]) async {
        guard !messages.elementsEqual(anchors, by: ==) else { return }
        anchors = messages
        await prepare()
    }

    private func forget() {
        posts = [:]; latest = 0; more = false; before = nil; earlier = false
    }

    private func merge(_ page: LeadCrew, replace: Bool, messages: Bool = true) {
        guard page.leadId == lead else { return }
        if replace { meters = []; agents = [] }
        meters += page.meters
        agents += page.running
        jobCursor = page.nextJob
        for group in page.groups { titles[group.board] = group.job }
        guard messages else { return }
        let first = posts.isEmpty
        for post in page.groups.flatMap(\.posts) { posts[post.id] = post }
        if first { before = page.before }
        earlier = before != nil
        if page.next >= latest { latest = page.next; more = page.more }
    }

    private func prepare() async {
        revision += 1
        let stamp = revision
        let value = await Prepared.build(posts: posts, titles: titles, jobs: jobs, agents: agents,
                                         meters: meters, anchors: anchors, filter: filter, thread: thread, replies: replyPosts)
        if stamp == revision {
            prepared = value
            if hasMoreJobs { prepared.spend = nil; prepared.costs = [] }
        }
    }

    public func select(_ value: CrewFilter) async {
        filter = value
        await prepare()
        for _ in 0..<5 where empty && earlier && !loading && !offline && filter == value { await showEarlier() }
    }

    public func reload() async {
        guard !lead.isEmpty, let call else { return }
        session += 1
        let token = session
        loading = true
        defer { if token == session { loading = false } }
        do {
            if !feedOnly, let id = Int(lead.dropFirst(5)), lead.hasPrefix("lead:") {
                var list = CrewCall("list")
                list.params.thread = id
                let result = try await call(list)
                guard token == session else { return }
                setJobs(result, replace: true)
                if !moreJobs {
                    let enabled = Set(jobs.filter { $0.enabled == true }.compactMap(\.board))
                    titles = titles.filter { enabled.contains($0.key) }
                    posts = posts.filter { enabled.contains($0.value.board) }
                    if let thread, posts[thread] == nil { closeThread() }
                    if enabled.isEmpty {
                        meters = []; agents = []; forget(); jobCursor = nil
                        offline = false; await prepare(); return
                    }
                }
            }
            try await page(job: nil, token: token)
            for _ in 0..<9 where more && token == session { try await page(job: nil, token: token) }
            if feedOnly, token == session, jobCursor == nil {
                // Every job still shared has a meter, so what belongs to any other one goes.
                let shared = Set(meters.map(\.board)).union(agents.map(\.board))
                titles = titles.filter { shared.contains($0.key) }
                posts = posts.filter { shared.contains($0.value.board) }
                if let thread, posts[thread] == nil { closeThread() }
                await prepare()
            }
            for _ in 0..<5 where earlier && !posts.values.contains(where: { $0.threadRoot == nil }) && token == session { try await older(token: token) }
            offline = false
        } catch {
            if session == token && !Task.isCancelled { offline = true }
        }
    }

    private func setJobs(_ result: CrewResult, replace: Bool) {
        if replace { jobs = [] }
        jobs += (result.jobs ?? []) + (result.available ?? [])
        cursor = result.next ?? 0
        sweepCursor = result.nextSweep ?? 0
        moreJobs = result.more ?? ((result.jobs?.count ?? 0) >= 20 || (result.available?.count ?? 0) >= 20)
    }

    private func older(token: Int) async throws {
        guard let before else { return }
        var feed = CrewCall("feed")
        feed.params.leadId = lead
        feed.params.crewBefore = before
        guard let data = try await call?(feed).crew, data.leadId == lead else { throw URLError(.badServerResponse) }
        guard token == session else { return }
        for group in data.groups {
            titles[group.board] = group.job
            for post in group.posts { posts[post.id] = post }
        }
        self.before = data.before
        earlier = data.before != nil
        await prepare()
    }

    private func page(job: Int?, token: Int) async throws {
        var feed = CrewCall("feed")
        feed.params.leadId = lead
        if latest > 0 { feed.params.crewCursor = latest }
        feed.params.jobCursor = job ?? 0
        guard let data = try await call?(feed).crew, data.leadId == lead else { throw URLError(.badServerResponse) }
        guard token == session else { return }
        merge(data, replace: job == nil)
        // Meter pages are independent of message pages. Keep the same post cursor while filling the visible jobs.
        var previous = job ?? 0
        for _ in 0..<9 {
            guard let next = jobCursor, next > previous else { break }
            previous = next
            feed.params.jobCursor = next
            guard let extra = try await call?(feed).crew, extra.leadId == lead, token == session else { return }
            meters += extra.meters
            agents += extra.running
            jobCursor = extra.nextJob
        }
        // A reply changes its first message (the count, or an overlap that a decision settled), so read that one again.
        let targets = feedOnly ? [] : Set(data.groups.flatMap(\.posts).compactMap(\.threadRoot))
        if feedOnly {
            for id in Set(data.groups.flatMap(\.posts).compactMap(\.threadRoot)) { countReplies(to: id) }
        }
        for id in targets {
            guard let old = posts[id] else { continue }
            var read = CrewCall("read", board: old.board)
            read.params.cursor = old.seq - 1
            read.params.limit = 1
            guard let updated = try await call?(read).posts?.first, updated.id == id, token == session else { continue }
            posts[id] = updated
        }
        guard token == session else { return }
        await prepare()
        if let thread, !moreReplies, data.groups.contains(where: { $0.posts.contains { $0.threadRoot == thread } }) {
            await nextReplies()
        }
    }

    /// Without reading the first message again, its count is at least the replies already here.
    private func countReplies(to id: Int) {
        guard let old = posts[id] else { return }
        posts[id] = .init(replies: max(old.replies, posts.values.count { $0.threadRoot == id }), activeFiles: old.activeFiles, id: id,
                          board: old.board, seq: old.seq, kind: old.kind, body: old.body, files: old.files, threadRoot: old.threadRoot,
                          toLane: old.toLane, at: old.at, author: old.author, overlaps: old.overlaps)
    }

    public var hasMoreJobs: Bool { moreJobs || jobCursor != nil }

    public func nextPage(jobsOnly: Bool = false) async {
        guard !loading, let call else { return }
        let token = session
        loading = true
        defer { if token == session { loading = false } }
        do {
            if jobsOnly && moreJobs {
                var list = CrewCall("list")
                list.params.thread = Int(lead.dropFirst(5))
                list.params.cursor = cursor
                list.params.sweepCursor = sweepCursor
                let result = try await call(list)
                guard token == session else { return }
                setJobs(result, replace: false)
            }
            try await page(job: jobsOnly ? jobCursor : nil, token: token)
        } catch { if token == session { offline = true } }
    }

    public func showEarlier() async {
        guard !loading, earlier else { return }
        let token = session
        loading = true
        defer { if token == session { loading = false } }
        do { try await older(token: token) } catch { if token == session { offline = true } }
    }

    public func closeThread() {
        threadSession += 1
        thread = nil; replyPosts = []; threadCursor = 0; moreReplies = false; readingThread = false; repliesElsewhere = false
    }

    public func openThread(_ id: Int) async {
        closeThread()
        guard posts[id] != nil else { return }
        thread = id
        await prepare()
        await nextReplies()
    }

    public func nextReplies() async {
        guard let thread, let post = posts[thread], !readingThread, let call else { return }
        if feedOnly {
            replyPosts = posts.values.filter { $0.threadRoot == thread }.sorted { $0.id < $1.id }
            repliesElsewhere = replyPosts.count < post.replies
            await prepare()
            return
        }
        var read = CrewCall("thread", board: post.board)
        read.params.thread = thread
        read.params.cursor = threadCursor
        read.params.limit = 20
        let token = threadSession
        readingThread = true
        defer { if threadSession == token { readingThread = false } }
        do {
            let result = try await call(read)
            guard threadSession == token, let page = result.posts else { return }
            offline = false
            replyPosts += page
            moreReplies = page.count == 20 && (result.next ?? 0) > threadCursor
            threadCursor = result.next ?? threadCursor
            await prepare()
        } catch { if threadSession == token { offline = true } }
    }

    func noticeRead() { notice = nil }

    func edited() {
        failure = nil
        pending = nil
    }

    public func retry() async {
        if let pending { await send(pending) }
    }

    public func send(_ request: CrewCall) async {
        guard canWrite, !sending, let call, request.params.idempotencyKey != nil else { return }
        let p = request.params
        if p.enabled != nil {
            guard jobs.contains(where: { $0.board == p.board && $0.sweep == p.sweep && $0.finished != true }) else { return }
        } else if !writable(p.board ?? 0) { return }
        let current = lifetime
        sending = true
        pending = request
        failure = nil
        notice = nil
        defer { if current == lifetime { sending = false } }
        do {
            let receipt = try await call(request)
            guard current == lifetime else { return }
            if let said = receipt.said { failure = said; return }
            pending = nil
            composer = nil
            if receipt.stopping == true { notice = "Stop requested" }
            else if p.note != nil { notice = "Redirect sent" }
            else if p.enabled != nil {
                forget(); titles = [:]
                settingsRevision += 1
            }
            else if p.post != nil { notice = "Decision sent" }
            else { notice = "Message sent" }
            guard current == lifetime else { return }
            await reload()
        } catch {
            if current == lifetime {
                failure = (error as? LocalizedError)?.errorDescription ?? (p.body == nil ? "Couldn’t confirm the change." : "Couldn’t confirm it was sent.")
            }
        }
    }
}

struct CrewDraft: Identifiable {
    let id = UUID()
    let title: String
    var request: CrewCall
    var text = ""
}

#if DEBUG
extension CrewChatModel {
    /// Sample posts stand alone, except in the card state, where they join the sample conversation.
    public var hidesChat: Bool { isDemo && scope != "crew-card" }

    public func demo(_ state: String, messages: [(Int,String)] = [], cardOn: Bool = false) async {
        if scope == state && (sample?.enabled == true || !cardOn) { return }
        let demo = scope == state ? sample ?? CrewDemo(state) : CrewDemo(state)
        sample = demo
        if cardOn { demo.turnOn() }
        await open(leadId: "lead:4", seed: demo.seed, allowed: state != "crew-viewer",
                   stale: state == "crew-offline", messages: messages, scope: state, transport: demo.call)
        isDemo = true
        if state == "crew-loading" { loading = true }
    }
}
#else
extension CrewChatModel { public var hidesChat: Bool { false } }
#endif
