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

/// An agent's last message can still need an answer, however many replies it has.
public enum CrewState: Sendable {
    case working, question, problem

    public var word: String {
        switch self {
        case .working: "Working"
        case .question: "Question"
        case .problem: "Problem"
        }
    }
}

func crewName(_ provider: String) -> String { provider.prefix(1).uppercased() + provider.dropFirst() }

private struct Prepared: Sendable {
    var active = false
    var agents: [LeadCrewTask] = []
    var reach: [LeadMessageCrew] = []
    var rows: [Int:[CrewRow]] = [:]
    var replies: [CrewRow] = []
    var root: CrewRow?
    var spend: String?
    var costs: [String] = []
    var states: [Int:CrewState] = [:]
    var unchecked: [LeadCrewPost] = []
    var empty = true

    static func build(posts: [Int:LeadCrewPost], titles: [Int:String], jobs: [CrewJob], agents: [LeadCrewTask],
                      meters: [LeadCrewMeter], anchors: [(Int,String)], filter: CrewFilter,
                      thread: Int?, replies: [LeadCrewPost], checked: Set<Int>) async -> Self {
        var output = Self(active: !titles.isEmpty || !meters.isEmpty, agents: agents)
        let boards = Set(agents.map(\.board))
        output.reach = meters.filter { $0.everyone == true && boards.contains($0.board) }
            .map { LeadMessageCrew(board: $0.board, job: titles[$0.board] ?? $0.job) }.sorted { $0.board > $1.board }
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
        var answered = [Int: Int]()
        var openReplies = Set<Int>()
        var counts = [Int: Int]()
        var latest = [Int: [String: Int]]()
        let ordered = posts.values.sorted { $0.id < $1.id }
        for post in ordered {
            if case .lane(let task) = post.author, post.kind != "status", post.kind != "control" {
                latest[post.board, default: [:]][task] = post.id
            }
            guard let root = post.threadRoot else { continue }
            counts[root, default: 0] += 1
            switch post.author {
            case .person, .lead: answered[root] = max(answered[root] ?? 0, post.id)
            default: break
            }
        }
        for post in posts.values {
            guard case .lane(let task) = post.author, latest[post.board]?[task] == post.id,
                  post.kind == "failure" || (post.kind == "question" && post.toLane == nil) else { continue }
            let root = post.threadRoot ?? post.id
            guard post.settled != true, (answered[root] ?? 0) < post.id else { continue }
            if post.settled == nil {
                guard let first = posts[root] else { continue }
                if first.replies > (counts[root] ?? 0) || (first.replies > 50 && !checked.contains(root)) {
                    if first.replies <= 20, !output.unchecked.contains(where: { $0.id == root }) {
                        output.unchecked.append(first)
                    }
                    continue
                }
            }
            if post.threadRoot != nil { openReplies.insert(post.id) }
            guard let agent = agents.first(where: { $0.board == post.board && $0.task == task }) else { continue }
            output.states[agent.run] = post.kind == "failure" ? .problem : .question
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
        for post in ordered where post.threadRoot == nil || openReplies.contains(post.id) {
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
    public var agents: [LeadCrewTask] { prepared.agents }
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
    public var active: Bool { prepared.active }
    public var spend: String { prepared.spend ?? "Cost unknown" }
    var knowsSpend: Bool { prepared.spend != nil }
    /// The agents, whoever needs a look last: the pile shows its end in front.
    public var pile: [LeadCrewTask] {
        let calm = agents.filter { state($0) == .working }, asking = agents.filter { state($0) == .question }
        return calm + asking + agents.filter { state($0) == .problem }
    }
    public func state(_ agent: LeadCrewTask) -> CrewState { prepared.states[agent.run] ?? .working }
    /// The conversation's second title line. Trouble comes first, so no color has to say it.
    public var line: String? {
        guard active else { return nil }
        if offline { return "Offline" }
        if let notice { return notice }
        let problems = agents.count { state($0) == .problem }, questions = agents.count { state($0) == .question }
        if problems > 0 { return problems == 1 ? "1 problem" : "\(problems) problems" }
        if questions > 0 { return questions == 1 ? "1 question" : "\(questions) questions" }
        if agents.isEmpty { return jobs.isEmpty ? nil : jobs.allSatisfy { $0.finished == true } ? "Finished" : "No one is working" }
        return "\(agents.count) working"
    }
    /// Agents asked to stop that still run.
    private(set) var stopping = Set<Int>()
    /// The pile is open: the agents stand side by side in the header.
    public var fanned = false
    @ObservationIgnored var restorePileFocus = false
    @ObservationIgnored private var focusRun: Int?

    func openFan(voiceOver: Bool) {
        focusRun = voiceOver ? agents.first?.run : nil
        restorePileFocus = false
        fanned = !agents.isEmpty
    }

    func takeAgentFocus(_ run: Int) -> Bool {
        guard fanned, run == focusRun else { return false }
        focusRun = nil
        return true
    }

    func closeFan(voiceOver: Bool) {
        focusRun = nil
        restorePileFocus = voiceOver
        fanned = false
    }
    /// The jobs a message to everyone can go to: those with agents at work. The one the box names stays first, so new
    /// work elsewhere never changes who gets a message that is being written.
    public var reach: [LeadMessageCrew] { prepared.reach }
    /// Who the person chose for the next message, in place of everyone.
    public private(set) var choice: CrewChoice?
    private var hasDraft = false
    /// The Mac has answered who works here, for this Lead chat.
    private var known = false
    /// Words from before this chat opened wait for a choice, but only while there is more than the Lead to choose.
    var mustChoose: Bool { choice == .undecided && !(known && !offline && !moreJobs && reach.isEmpty && agents.isEmpty) }
    /// Counts the choices, so the message box takes the keyboard.
    public private(set) var chosen = 0
    /// The last message an agent got from the person. The box empties if it still holds these words.
    public private(set) var told: CrewTold?
    public func choose(_ next: CrewChoice?) {
        if case .agent(let agent) = next, !works(agent) { return }
        if next != choice { dropRedirect() }
        choice = next
        chosen += 1
        fanned = false
    }
    /// The next message goes to everyone again.
    public func sentToCrew() {
        dropRedirect()
        hasDraft = false
        choice = nil
    }

    private func dropRedirect() {
        boxFailure = nil
        if pending?.params.note != nil || refusedRedirect { edited() }
    }
    /// Words changed after a failed send to an agent are a new message.
    public func typed(_ text: String) {
        hasDraft = !text.isEmpty
        if !hasDraft, case .job = choice, to == nil { choice = nil }
        if !hasDraft && choice == .undecided { choice = nil }
        if composer == nil, failure != nil || boxFailure != nil,
           boxFailure?.request.params.note != text.trimmingCharacters(in: .whitespacesAndNewlines) {
            dropRedirect()
        }
    }
    func repeating(_ call: CrewCall) -> CrewCall {
        guard let pending = boxFailure?.request ?? pending else { return call }
        var again = call
        again.params.idempotencyKey = pending.params.idempotencyKey
        return again == pending ? pending : call
    }
    var costs: [String] { prepared.costs }
    public var empty: Bool { prepared.empty }
    var root: CrewRow? { prepared.root }
    var replies: [CrewRow] { prepared.replies }
    public func hasRows(after id: Int) -> Bool { !rows(after: id).isEmpty }
    func rows(after id: Int) -> [CrewRow] { prepared.rows[id] ?? [] }
    private var prepared = Prepared()
    @ObservationIgnored private var running = [LeadCrewTask]()
    private var titles = [Int:String]()
    private var meters = [LeadCrewMeter]()
    private var posts = [Int:LeadCrewPost]()
    private var replyPosts = [LeadCrewPost]()
    private var checkedThreads = Set<Int>()
    private var anchors = [(Int,String)]()
    private var pending: CrewCall?
    private var refusedRedirect = false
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
    private var boxFailure: (request: CrewCall, reason: String)?
    private(set) var composer: CrewDraft?

    func compose(_ draft: CrewDraft?) {
        guard var draft else {
            composer = nil
            return
        }
        guard !sending else { return }
        edited()
        if let saved = boxFailure, draft.matches(saved.request), let note = saved.request.params.note {
            draft.text = note
            draft.request = saved.request
            pending = saved.request
            failure = saved.reason
        }
        composer = draft
    }

    private func boxNames(_ p: CrewCall.Fields) -> Bool {
        guard case .agent(let agent) = choice else { return false }
        return agent.board == p.board && agent.task == p.task && agent.run == p.run
    }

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
            titles = [:]; jobs = []; running = []; meters = []; prepared = Prepared()
            forget(); moreJobs = false; jobCursor = nil; filter = .all; fanned = false; restorePileFocus = false; stopping = []
            closeThread(); composer = nil; edited(); notice = nil; sending = false
            choice = hasDraft && !id.isEmpty ? .undecided : nil
            known = false
            told = nil; boxFailure = nil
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
        posts = [:]; checkedThreads = []; latest = 0; more = false; before = nil; earlier = false
    }

    private func merge(_ page: LeadCrew, replace: Bool, messages: Bool = true) {
        guard page.leadId == lead else { return }
        if replace { meters = []; running = [] }
        meters += page.meters
        running += page.running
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
        var value = await Prepared.build(posts: posts, titles: titles, jobs: jobs, agents: running,
                                         meters: meters, anchors: anchors, filter: filter, thread: thread, replies: replyPosts, checked: checkedThreads)
        guard stamp == revision else { return }
        if hasMoreJobs { value.spend = nil; value.costs = [] }
        if let kept = reach.first, let index = value.reach.firstIndex(where: { $0.board == kept.board }) {
            let first = value.reach.remove(at: index)
            value.reach.insert(first, at: 0)
        } else if hasDraft, choice == nil {
            if let kept = reach.first { choice = .job(kept) }
            else if !value.reach.isEmpty { choice = .lead }
        }
        prepared = value
        if choice == .lead, reach.isEmpty, !hasDraft { choice = nil }
        stopping.formIntersection(agents.map(\.run))
        if agents.isEmpty { closeFan(voiceOver: false) }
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
                        meters = []; running = []; forget(); jobCursor = nil
                        offline = false; await prepare()
                        if token == session { known = true }
                        return
                    }
                }
            }
            try await page(job: nil, token: token)
            for _ in 0..<9 where more && token == session { try await page(job: nil, token: token) }
            if feedOnly, token == session, jobCursor == nil {
                // Every job still shared has a meter, so what belongs to any other one goes.
                let shared = Set(meters.map(\.board)).union(running.map(\.board))
                titles = titles.filter { shared.contains($0.key) }
                posts = posts.filter { shared.contains($0.value.board) }
                if let thread, posts[thread] == nil { closeThread() }
                await prepare()
            }
            for _ in 0..<5 where earlier && !posts.values.contains(where: { $0.threadRoot == nil }) && token == session { try await older(token: token) }
            offline = false
            if token == session { known = true }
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
        if !feedOnly && token == session { await checkReplies(token: token) }
    }

    private func page(job: Int?, token: Int) async throws {
        var feed = CrewCall("feed")
        feed.params.leadId = lead
        if latest > 0 { feed.params.crewCursor = latest }
        feed.params.jobCursor = job ?? 0
        guard let data = try await call?(feed).crew, data.leadId == lead else { throw URLError(.badServerResponse) }
        guard token == session else { return }
        // Meter pages are independent of message pages. Keep the same post cursor while filling the visible jobs.
        var extraPages: [LeadCrew] = []
        var cursor = data.nextJob
        var previous = job ?? 0
        for _ in 0..<9 {
            guard let next = cursor, next > previous else { break }
            previous = next
            feed.params.jobCursor = next
            guard let extra = try await call?(feed).crew, extra.leadId == lead, token == session else { return }
            extraPages.append(extra)
            cursor = extra.nextJob
        }
        let incoming = data.groups.flatMap(\.posts)
        var added = [Int: Int]()
        for post in incoming where post.id > latest && posts[post.id] == nil {
            if let root = post.threadRoot, posts[root] != nil { added[root, default: 0] += 1 }
        }
        merge(data, replace: job == nil)
        for extra in extraPages {
            meters += extra.meters
            running += extra.running
        }
        jobCursor = cursor
        // A reply changes its first message (the count, or an overlap that a decision settled), so read that one again.
        for (id, count) in added { countReplies(to: id, added: count) }
        for id in Set(incoming.compactMap(\.threadRoot)) where !feedOnly {
            guard let old = posts[id] else { continue }
            var read = CrewCall("read", board: old.board)
            read.params.cursor = old.seq - 1
            read.params.limit = 1
            guard let updated = try? await call?(read).posts?.first, updated.id == id, token == session else { continue }
            posts[id] = updated
        }
        guard token == session else { return }
        await prepare()
        if !feedOnly && token == session { await checkReplies(token: token) }
        guard token == session else { return }
        if let thread, !moreReplies, data.groups.contains(where: { $0.posts.contains { $0.threadRoot == thread } }) {
            await nextReplies()
        }
    }

    private func checkReplies(token: Int) async {
        var changed = false
        for first in prepared.unchecked where token == session && !Task.isCancelled {
            var read = CrewCall("thread", board: first.board)
            read.params.thread = first.id
            read.params.cursor = 0
            read.params.limit = 20
            guard let page = try? await call?(read).posts, token == session, posts[first.id] != nil else { continue }
            for reply in page where reply.board == first.board && reply.threadRoot == first.id {
                posts[reply.id] = reply
                changed = true
            }
        }
        if changed && token == session { await prepare() }
    }

    // New replies cannot fill a gap that predates the cursor.
    private func countReplies(to id: Int, added: Int) {
        guard let old = posts[id] else { return }
        let count = old.replies >= 51 ? old.replies : old.replies + added
        posts[id] = .init(replies: count, activeFiles: old.activeFiles, settled: old.settled, id: id,
                          board: old.board, seq: old.seq, kind: old.kind, body: old.body, files: old.files,
                          threadRoot: old.threadRoot, toLane: old.toLane, at: old.at, author: old.author, overlaps: old.overlaps)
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
            for reply in page where reply.threadRoot == thread && reply.board == post.board { posts[reply.id] = reply }
            moreReplies = page.count == 20 && (result.next ?? 0) > threadCursor
            if !moreReplies && page.count < 20 { checkedThreads.insert(thread) }
            threadCursor = result.next ?? threadCursor
            await prepare()
        } catch { if threadSession == token { offline = true } }
    }

    func noticeRead() { notice = nil }

    func edited() {
        failure = nil
        pending = nil
        refusedRedirect = false
    }

    private func accepts(_ p: CrewCall.Fields) -> Bool {
        if p.enabled != nil { return jobs.contains { $0.board == p.board && $0.sweep == p.sweep && $0.finished != true } }
        if p.note != nil { return agents.contains { $0.run == p.run && $0.task == p.task && $0.board == p.board && works($0) } }
        return p.card != nil || writable(p.board ?? 0)
    }

    var canRetry: Bool {
        guard failure != nil, let pending, canWrite else { return false }
        if let composer {
            guard composer.matches(pending) else { return false }
        } else if pending.params.note != nil && !boxNames(pending.params) { return false }
        return accepts(pending.params)
    }

    public func retry() async {
        if canRetry, let pending { await send(pending) }
    }

    public func send(_ request: CrewCall) async {
        guard canWrite, !sending, let call, request.params.idempotencyKey != nil else { return }
        let p = request.params
        guard accepts(p) else {
            guard p.note != nil else { return }
            pending = nil
            refusedRedirect = true
            failure = "This agent has finished or is stopping. Choose another recipient."
            return
        }
        let fromBox = composer == nil || boxFailure?.request == request
        let current = lifetime
        sending = true
        pending = request
        refusedRedirect = false
        failure = nil
        notice = nil
        defer { if current == lifetime { sending = false } }
        do {
            let receipt = try await call(request)
            guard current == lifetime else { return }
            if let said = receipt.said {
                if pending == request {
                    pending = nil
                    refusedRedirect = p.note != nil
                    failure = said
                }
                return
            }
            pending = nil
            composer = nil
            if receipt.stopping == true {
                notice = "Stop requested"
                if let run = p.run { stopping.insert(run) }
            }
            else if let note = p.note {
                notice = "Redirect sent"
                if fromBox && boxNames(p) {
                    boxFailure = nil
                    told = CrewTold(id: p.idempotencyKey ?? "", text: note)
                    choice = nil
                }
            }
            else if p.enabled != nil {
                forget(); titles = [:]
                settingsRevision += 1
            }
            else if p.card != nil { notice = "Sent again" }
            else if p.post != nil { notice = "Decision sent" }
            else { notice = "Message sent" }
            guard current == lifetime else { return }
            await reload()
        } catch {
            if current == lifetime, pending == request {
                let reason = (error as? LocalizedError)?.errorDescription ?? (p.body == nil ? "Couldn’t confirm the change." : "Couldn’t confirm it was sent.")
                failure = reason
                if fromBox && p.note != nil && boxNames(p) { boxFailure = (request, reason) }
            }
        }
    }
}

public struct CrewTold: Equatable, Sendable {
    public let id, text: String
}

struct CrewDraft: Identifiable {
    let id = UUID()
    let title: String
    var request: CrewCall
    var text = ""

    func matches(_ call: CrewCall) -> Bool {
        let p = request.params, other = call.params
        return request.method == call.method && p.board == other.board && p.task == other.task
            && p.run == other.run && p.replyTo == other.replyTo
    }
}

#if DEBUG
extension CrewChatModel {
    /// Sample posts stand alone, except in the card state, where they join the sample conversation.
    public var hidesChat: Bool { isDemo && !CrewSample.inChat(scope) }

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
