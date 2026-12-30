import Foundation

extension ConversationItem {
    /// The same thing keeps its key on every page. Nil for a kind this app doesn't know.
    public var key: String? {
        switch self {
        case .request(let key, _, _, _, _, _, _), .message(let key, _, _, _, _, _, _, _, _, _), .agent(let key, _, _, _, _, _),
             .step(let key, _, _, _, _, _, _, _, _, _), .question(let key, _, _, _, _, _, _, _), .answer(let key, _, _, _, _, _, _, _, _),
             .plan(let key, _, _, _, _, _, _, _), .files(let key, _, _, _, _, _, _), .revision(let key, _, _, _, _),
             .started(let key, _, _, _, _, _, _), .ended(let key, _, _, _, _, _), .gone(let key, _, _, _, _):
            key
        case .other: nil
        }
    }

    /// As it reads once the newest page no longer covers it: what may have changed since is left unsaid.
    fileprivate var settled: ConversationItem {
        switch self {
        case .message(let key, let at, let text, let cut, let by, let mine, let from, let context, let replyTo, let receipt)
            where receipt == "sent" || receipt == "received":
            .message(key: key, at: at, text: text, cut: cut, by: by, mine: mine, from: from, context: context, replyTo: replyTo, receipt: "")
        case .question(let key, let at, let run, let ask, let id, let text, let cut, "open"):
            .question(key: key, at: at, run: run, ask: ask, id: id, text: text, cut: cut, state: "")
        case .step(let key, let at, let run, let tool, let target, let webSearch, let why, nil, let ok, _):
            .step(key: key, at: at, run: run, tool: tool, target: target, webSearch: webSearch, why: why, endedAt: nil, ok: ok, live: nil)
        default: self
        }
    }
}

extension TaskConversation {
    /// To store: what it shows, without the Mac's places. They end when it restarts, and only its account may use them.
    public var toStore: TaskConversation {
        TaskConversation(version: version, task: task, root: root, items: items, agent: agent, live: live.map { ConversationLive(run: $0.run) })
    }
}

/// A task as one chat (`task.conversation.read`): the pages read so far, and after them the running agent's live records.
/// Live records carry no key, so they stay in a tail of their own. Reading the newest page again drops the tail and never
/// matches the two by their text.
public struct TaskChat: Equatable, Sendable {
    public static let feature = "task.conversation.v1"
    /// Live records kept before the newest page is read again.
    public static let tailLimit = 200

    public private(set) var items: [ConversationItem] = []
    public private(set) var older: String?
    public private(set) var agent: ConversationAgent?
    public private(set) var live: ConversationLive?
    public private(set) var tail: [LiveRecord] = []
    /// The attempt at work in what is on screen, also in a copy: the one a message begun now is for.
    public private(set) var attempt: Int?
    private var root: String?
    /// Shown from this app's own copy, until the Mac has said what is true now.
    public private(set) var isCopy = false
    /// Its places no longer exist on the Mac.
    private var expired = false

    public init() {}

    /// Changes with what the chat ends with, not with what is added before it.
    public var end: String { "\(items.last?.key ?? "")#\(tail.count)" }

    /// What was read last time, to show while the newest page is on its way. What may have changed since is left unsaid.
    public var copy: TaskChat {
        var copy = self
        copy.items = items.map(\.settled)
        copy.live = nil
        copy.tail = []
        copy.isCopy = true
        return copy
    }

    /// Its places are gone from the Mac, as after a log was replaced. What is read stays, and nothing is read on from it.
    public mutating func expire() {
        self = copy
        older = nil
        expired = true
    }

    /// A page that was stored: it can be read, and nothing is read on from it.
    public init(stored page: TaskConversation) {
        self.init(page)
        expire()
    }

    /// The Mac's newest page is what shows, and this attempt works in it.
    public func shows(attempt run: Int) -> Bool { !isCopy && live?.run == run }

    public var tailIsFull: Bool { tail.count >= Self.tailLimit }

    /// A chat that is only its newest page.
    public init(_ page: TaskConversation) {
        items = page.items.filter { $0.key != nil }
        older = page.older
        root = page.root
        agent = page.agent
        live = page.live
        attempt = page.live?.run
    }

    /// The newest page, read again. Older pages stay while the new page still reaches them.
    public mutating func show(_ page: TaskConversation) { take(TaskChat(page)) }

    /// The newest page, read again right after the pages before it. One that still shows nothing takes nothing away.
    public mutating func showAgain(_ page: TaskConversation) {
        guard root == page.root, !page.items.contains(where: { $0.key != nil }) else { return show(page) }
        agent = page.agent
        live = page.live
        attempt = page.live?.run
        tail = []
    }

    /// Whether the newest pages follow on from what is here, so that nothing between is missing. Where the places here are
    /// gone they take its place whole, so they must reach its beginning.
    public func joins(_ newest: TaskChat) -> Bool {
        if items.isEmpty || root != newest.root { return true }
        if newest.older == nil || newest.items.contains(where: { $0.key == items.first?.key }) { return true }
        if expired { return false }
        guard let first = newest.items.first?.key else { return false }
        return items.contains { $0.key == first }
    }

    /// The newest pages, read again. What is here before them stays when they join it, and goes when they don't.
    public mutating func take(_ newest: TaskChat) {
        var kept: [ConversationItem] = []
        if !expired, root == newest.root, let first = newest.items.first?.key, let at = items.firstIndex(where: { $0.key == first }) {
            let incoming = Set(newest.items.compactMap(\.key))
            kept = items[..<at].filter { item in item.key.map { !incoming.contains($0) } ?? false }.map(\.settled)
        }
        let before = kept.isEmpty ? newest.older : older
        self = newest
        items = kept + newest.items
        older = before
        tail = []
    }

    /// The page says why this run's steps are missing, so there is no log to wait for.
    public func hasNoLog(_ run: Int) -> Bool {
        items.contains { if case .gone(_, _, run, _, _) = $0 { true } else { false } }
    }

    /// The agent of a run, for who says its words. Nil when nothing here names it.
    public func agentName(run: Int?) -> String? {
        for case .started(_, _, let started, _, _, let name, _) in items where started == run { return name }
        return run == nil || run == live?.run ? agent?.name : nil
    }

    /// The page before the oldest one here. One that answers an earlier question is left out.
    @discardableResult
    public mutating func addOlder(_ page: TaskConversation, before cursor: String) -> Bool {
        guard cursor == older, root == page.root else { return false }
        let known = Set(items.compactMap(\.key))
        items = page.items.filter { $0.key.map { !known.contains($0) } ?? false }.map(\.settled) + items
        older = page.older
        return true
    }

    public mutating func append(_ record: LiveRecord) {
        guard live != nil else { return }
        tail.append(record)
    }
}

@MainActor
public final class TaskChatScrollWait {
    public private(set) var isScrolling = false
    private var readers: [UUID: CheckedContinuation<Void, Error>] = [:]

    public init() {}

    public func setScrolling(_ active: Bool) {
        isScrolling = active
        if !active { finish(.success(())) }
    }

    public func leave() {
        isScrolling = false
        finish(.failure(CancellationError()))
    }

    private func finish(_ result: Result<Void, Error>) {
        let waiting = readers.values
        readers.removeAll()
        for reader in waiting { reader.resume(with: result) }
    }

    public func rest() async throws {
        try Task.checkCancellation()
        while isScrolling {
            let id = UUID()
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { reader in
                    readers[id] = reader
                }
            } onCancel: {
                Task { @MainActor in
                    self.readers.removeValue(forKey: id)?.resume(throwing: CancellationError())
                }
            }
            try Task.checkCancellation()
        }
    }
}

/// Keeps what someone is reading in place while an older page goes in above it.
public enum TaskChatPlace {
    /// A row on screen: how far its top is below the top of the scroll view, and its height.
    public struct Row: Equatable, Sendable {
        public let id: String
        public let top: Double
        public let height: Double

        public init(id: String, top: Double, height: Double) {
            self.id = id
            self.top = top
            self.height = height
        }
    }

    /// A reply and a decision can have the same number. The question in the form is absent from these rows.
    public static func question(_ id: Int, ask: String, in rows: [TaskChatRow]) -> Row? {
        for case .item(let key, .question(_, _, _, let kind, let number, _, _, "open")) in rows
            where kind == ask && number == id {
            return Row(id: key, top: 0, height: 0)
        }
        return nil
    }

    /// The row to hold: the first one whose beginning is on screen, else the one that fills it.
    public static func row(of rows: [Row], viewport: Double) -> Row? {
        let shown = rows.filter { $0.top < viewport && $0.top + $0.height > 0 }
        return shown.filter { $0.top >= 0 }.min { $0.top < $1.top } ?? shown.max { $0.top < $1.top }
    }

    /// The row that holds it now. Steps added before a line of steps join it, and the line is named by its first one.
    public static func id(of old: String, in rows: [TaskChatRow]) -> String? {
        rows.first { row in
            guard case .steps(let group) = row else { return row.id == old }
            return group.steps.contains { "steps:" + $0.id == old }
        }?.id
    }

    /// The anchor that puts a row's top back where it was: scrolling to `a` brings the row's own `a` to the viewport's.
    public static func anchor(_ row: Row, viewport: Double) -> Double {
        let room = viewport - row.height
        return abs(room) < 1 ? 0 : row.top / room
    }
}

/// A task's chat kept for the next time it is opened: with every page read when someone was reading further up, and where.
public struct SavedTaskChat: Equatable, Sendable {
    public let chat: TaskChat
    /// Nil at its end.
    public let place: TaskChatPlace.Row?

    public init(chat: TaskChat, place: TaskChatPlace.Row? = nil) {
        self.chat = chat
        self.place = place
    }
}

/// Steps the agent took one after another, on one line.
public struct TaskChatSteps: Equatable, Sendable {
    public struct Step: Equatable, Sendable, Identifiable {
        public let id: String
        public let tool: String
        public let target: String?
        public let webSearch: Bool
        public let why: String?
        public let startedAt: String
        public internal(set) var endedAt: String?
        public internal(set) var ok: Bool?
        /// Still working: its run is live and it hasn't ended.
        public internal(set) var working: Bool

        public var symbol: String { TaskChatSteps.symbol(tool) }

        public var words: String {
            let name = target.flatMap { $0.isEmpty ? nil : $0 }
            switch tool {
            case "read": return name.map { "Read \($0)" } ?? "Read a file"
            case "edit": return name.map { "Edited \($0)" } ?? "Edited a file"
            case "command": return name.map { "Ran \($0)" } ?? "Ran a command"
            case "search": return name.map { "Searched for \($0)" } ?? "Searched the project"
            case "lookup": return webSearch ? (name.map { "Searched the web for \($0)" } ?? "Searched the web") : (name.map { "Looked up \($0)" } ?? "Looked online")
            case "plan": return "Updated its plan"
            // A helper's own steps stay in Live output.
            case "delegate": return (name.map { "Started a helper: \($0)" } ?? "Started a helper") + ". Its steps are in Live output."
            default: return "Used a tool"
            }
        }

        fileprivate var workingWords: String {
            let name = target.flatMap { $0.isEmpty ? nil : $0 }
            switch tool {
            case "read": return name.map { "Reading \($0)" } ?? "Reading a file"
            case "edit": return name.map { "Editing \($0)" } ?? "Editing a file"
            case "command": return name.map { "Running \($0)" } ?? "Running a command"
            case "search": return "Searching the project"
            case "lookup": return webSearch ? "Searching the web" : "Looking online"
            case "plan": return "Updating its plan"
            case "delegate": return "A helper is working"
            default: return "Using a tool"
            }
        }
    }

    public let id: String
    public let run: Int
    public internal(set) var steps: [Step]

    public var working: Bool { steps.contains(where: \.working) }
    public var failed: Int { steps.count { $0.ok == false } }

    /// "Read 6 files, ran 2 commands"; while a step works, that step.
    public var words: String {
        if let now = steps.last(where: \.working) { return now.workingWords }
        if steps.count == 1, let only = steps.first, only.tool != "delegate" { return only.words }
        var order: [String] = [], groups: [String: [Step]] = [:]
        for step in steps {
            let tool = Self.known.contains(step.tool) ? step.tool : "tool"
            if groups[tool] == nil { order.append(tool) }
            groups[tool, default: []].append(step)
        }
        let all = order.map { Self.summary($0, groups[$0] ?? []) }.joined(separator: ", ")
        return String(all.prefix(1)).uppercased() + String(all.dropFirst())
    }

    /// The kind of most of its steps; the first one when several are equal.
    public var symbol: String {
        var counts: [String: Int] = [:]
        for step in steps { counts[step.tool, default: 0] += 1 }
        let most = counts.values.max() ?? 0
        return Self.symbol(steps.first { counts[$0.tool] == most }?.tool ?? "tool")
    }

    /// From its first step's start to its last ending, "12s". Nil under a second, or when an ending is missing.
    public func duration(now: Date) -> String? {
        guard let start = steps.compactMap({ RelativeTime.date($0.startedAt) }).min() else { return nil }
        let last: Date? = working ? now : steps.compactMap { RelativeTime.date($0.endedAt) }.max()
        guard let end = last else { return nil }
        let seconds = Int(max(0, end.timeIntervalSince(start)))
        return switch seconds {
        case ..<1: nil
        case ..<60: "\(seconds)s"
        case ..<3600: "\(seconds / 60)m \(seconds % 60)s"
        default: "\(seconds / 3600)h \(seconds % 3600 / 60)m"
        }
    }

    private static let known: Set<String> = ["read", "edit", "command", "search", "lookup", "plan", "delegate", "tool"]

    private static func summary(_ tool: String, _ steps: [Step]) -> String {
        func count(_ number: Int, _ one: String, _ many: String) -> String { number == 1 ? "1 \(one)" : "\(number) \(many)" }
        // The same file read twice is one file. A step without a name counts by itself.
        let named = Set(steps.compactMap(\.target)).count + steps.count { $0.target == nil }
        return switch tool {
        case "read": "read \(count(named, "file", "files"))"
        case "edit": "edited \(count(named, "file", "files"))"
        case "command": "ran \(count(steps.count, "command", "commands"))"
        case "search": steps.count == 1 ? "searched once" : "searched \(steps.count) times"
        case "lookup": "looked online"
        case "plan": "updated its plan"
        case "delegate": "started \(count(steps.count, "helper", "helpers"))"
        default: "used \(count(steps.count, "tool", "tools"))"
        }
    }

    static func symbol(_ tool: String) -> String {
        switch tool {
        case "read": "doc.text"
        case "edit": "pencil"
        case "command": "terminal"
        case "search": "magnifyingglass"
        case "lookup": "globe"
        case "plan": "checklist"
        case "delegate": "person.2"
        default: "wrench.and.screwdriver"
        }
    }
}

public enum TaskChatRow: Equatable, Sendable, Identifiable {
    case item(id: String, ConversationItem)
    case steps(TaskChatSteps)
    /// The running agent's words, not on a page yet.
    case said(id: String, text: String)

    public var id: String {
        switch self {
        case .item(let id, _), .said(let id, _): id
        case .steps(let group): "steps:" + group.id
        }
    }
}

extension TaskChat {
    /// What the rest of the screen already shows in full, so the chat doesn't say it twice.
    public struct Elsewhere: Equatable, Sendable {
        /// The question being answered below: `ask` is `decision` or `reply`.
        public var ask: String?
        public var question: Int?
        /// The runs whose written result and changed files are below.
        public var result: Int?
        public var files: Int?

        public init(ask: String? = nil, question: Int? = nil, result: Int? = nil, files: Int? = nil) {
            self.ask = ask
            self.question = question
            self.result = result
            self.files = files
        }

        /// The part of the page below the chat. Several of them show no result and no files, so the chat keeps those.
        public enum Page: Sendable {
            case decision, moved, review, other
        }

        /// Leaves a run's result and files to the page below only where that page really shows them.
        public mutating func leave(result: Int?, files: Int?, to page: Page, waiting: Bool) {
            guard page == .review || page == .other else { return }
            if page == .review || !waiting { self.result = result }
            self.files = files
        }

        func shows(_ item: ConversationItem) -> Bool {
            switch item {
            case .question(_, _, _, let ask, let id, _, _, _): self.ask == ask && question == id
            case .agent(_, _, let run, _, _, true?): result == run
            case .files(_, _, let run, _, _, _, _): files == run
            default: false
            }
        }
    }

    /// The chat as drawn: steps in a row share one line, and the live records follow the last page.
    public func rows(elsewhere: Elsewhere = Elsewhere()) -> [TaskChatRow] {
        var rows: [TaskChatRow] = []
        var group: TaskChatSteps?
        func close() {
            if let done = group { rows.append(.steps(done)) }
            group = nil
        }
        func add(_ step: TaskChatSteps.Step, run: Int) {
            if group?.run != run { close() }
            if group == nil { group = TaskChatSteps(id: step.id, run: run, steps: []) }
            group?.steps.append(step)
        }
        // A step the page saw begin may end in the tail.
        var endings: [String: LiveRecord] = [:]
        for record in tail where record.kind == .done {
            if let id = record.stepId, endings[id] == nil { endings[id] = record }
        }
        func ended(_ step: inout TaskChatSteps.Step, _ id: String?) {
            guard let id, let ending = endings[id] else { return }
            step.endedAt = ending.at
            step.ok = ending.ok
            step.working = false
        }

        for item in items where !elsewhere.shows(item) {
            guard let key = item.key else { continue }
            if case .step(_, let at, let run, let tool, let target, let webSearch, let why, let endedAt, let ok, let liveID) = item {
                var step = TaskChatSteps.Step(id: key, tool: tool, target: target, webSearch: webSearch == true, why: why, startedAt: at,
                                              endedAt: endedAt, ok: ok, working: endedAt == nil && liveID != nil && live?.run == run)
                if live?.run == run { ended(&step, liveID) }
                add(step, run: run)
            } else {
                close()
                rows.append(.item(id: key, item))
            }
        }
        if let run = live?.run {
            for (index, record) in tail.enumerated() {
                let id = "live:\(run):\(index)"
                switch record.kind {
                case .step where record.stepKind != "session" && record.stepKind != "message":
                    let at = record.at ?? ""
                    var step = TaskChatSteps.Step(id: id, tool: record.stepKind ?? "tool", target: record.target, webSearch: false, why: nil,
                                                  startedAt: at, endedAt: record.once == true ? at : nil, ok: nil, working: record.once != true)
                    if record.once != true { ended(&step, record.stepId) }
                    add(step, run: run)
                case .say, .reviewer:
                    let text = (record.text ?? []).joined(separator: "\n")
                    guard !text.isEmpty else { continue }
                    close()
                    rows.append(.said(id: id, text: text))
                case .cap:
                    close()
                    rows.append(.item(id: id, .gone(key: id, at: record.at ?? "", run: run, reason: "limit")))
                default: continue
                }
            }
        }
        close()
        return rows
    }
}

/// A message being written, for the attempt its writer was looking at. A later one never gets it unasked.
public struct TaskChatDraft: Equatable, Sendable {
    public enum Standing: Equatable, Sendable {
        /// Its attempt is working, or nothing is written yet.
        case ready
        /// Another attempt works now.
        case moved
        /// None does.
        case ended
        /// The chat doesn't show the attempt that works now yet, so nothing goes to it.
        case waiting
    }

    public private(set) var text = ""
    public private(set) var run: Int?

    public init() {}

    public init(text: String, run: Int) {
        self.text = text
        self.run = text.isEmpty ? nil : run
    }

    /// `seen`: the attempt on screen. The first letter picks it, and nothing typed later changes it.
    public mutating func write(_ next: String, seen: Int?) {
        if text.isEmpty { run = seen }
        text = next
        if next.isEmpty { run = nil }
    }

    /// The writer chose the attempt that works now.
    public mutating func move(to next: Int) { if !text.isEmpty { run = next } }

    /// `live`: the attempt that takes messages now. `shown`: whether the chat on screen is that attempt's.
    public func standing(live: Int?, shown: Bool) -> Standing {
        if text.isEmpty { return .ready }
        guard let live else { return .ended }
        guard shown else { return .waiting }
        return run == live ? .ready : .moved
    }
}

/// The chat's fixed words. Whose words something is comes only from what the server proved (`from`), never from a name.
public enum TaskChatWords {
    /// Nil when they need no name: the reader's own typed words, and a task's `request` sent with the reader's sign-in.
    /// `spoken` says it for those too.
    public static func sender(from: String, by: String?, mine: Bool, request: Bool = false) -> String? {
        switch from {
        case "sent" where request && mine: nil
        case "person": mine ? nil : by ?? "Someone"
        case "lead": "Lead"
        case "agent": "Agent"
        case "outside": by.map { "\($0), from outside Toolroll" } ?? "From outside Toolroll"
        // Also any word a later server adds: never "You".
        default: mine ? "Sent with your sign-in" : by.map { "Sent with \($0)'s sign-in" } ?? "Sender not recorded"
        }
    }

    /// Whose words, always said: for VoiceOver, and on touch and hold where no name shows.
    public static func spoken(from: String, by: String?, mine: Bool, request: Bool = false) -> String {
        sender(from: from, by: by, mine: mine, request: request) ?? (from == "person" ? "You" : "Request, sent with your sign-in")
    }

    /// The choice itself. Only a tap on a paired phone proves who chose.
    public static func chose(_ choice: String, from: String, by: String, mine: Bool) -> String {
        if from == "person" { return "\(mine ? "You" : by) chose: \(choice)" }
        return "Chosen with \(mine ? "your" : "\(by)'s") sign-in: \(choice)"
    }

    public static func liveNotice(_ detail: String?) -> String? {
        guard let detail else { return nil }
        let prefixes = ["Worker offline", "Review worker offline", "Waiting", "Blocked", "Paused", "Quiet", "No recent activity"]
        return prefixes.contains(where: detail.hasPrefix) ? detail : nil
    }

    public static func started(agent: String, role: String, model: String?) -> String {
        let does = switch role {
        case "planner": "is planning"
        case "reviewer": "is reviewing"
        case "scout": "is looking into it"
        case "repair": "is fixing the checks"
        default: "is building"
        }
        return "\(agent) \(does)" + (model.map { " with \($0)" } ?? "")
    }

    /// The same line once the run is no longer the live one.
    public static func ran(agent: String, role: String, model: String?) -> String {
        let did = switch role {
        case "planner": "planned"
        case "reviewer": "reviewed"
        case "scout": "looked into it"
        case "repair": "worked on the checks"
        default: "worked on this"
        }
        return "\(agent) \(did)" + (model.map { " with \($0)" } ?? "")
    }

    public static func ended(_ outcome: String) -> String {
        switch outcome {
        case "built": "Finished"
        case "failed", "refused": "Didn't finish"
        case "parked": "Paused with a question"
        case "no-change": "Finished with no changes"
        case "interrupted": "Stopped"
        default: "Ended"
        }
    }

    public static func gone(_ reason: String, computer: String?) -> String {
        switch reason {
        case "expired": "The detailed steps are no longer kept."
        case "elsewhere": "The detailed steps are on \(computer ?? "another computer")."
        case "limit": "The log reached its size limit. Later steps aren't shown."
        default: "The detailed steps couldn't be read."
        }
    }

    public static func plan(change: String, status: String) -> String {
        let name = switch change {
        case "initial": "Plan"
        case "operator-edit": "Changed plan"
        default: "The agent's changed plan"
        }
        return status == "applied" ? name : "\(name), not used"
    }
}

/// The answers after which nothing of a task may stay on screen or be kept: it isn't there for this person any more, or this
/// iPhone's access ended.
public enum TaskChatAccess {
    public static func isGone(_ code: String?) -> Bool { code == "not_found" || code == "standing_revoked" }
}
