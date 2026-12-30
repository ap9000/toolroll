import Foundation

/// Where a system surface (a widget, the Live Activity, a control, Siri, Shortcuts) takes the person inside the app.
/// Every route only navigates: none approves, sends or changes anything, and each one lands behind the app's unlock
/// cover when that is on.
public enum CompanionSystemRoute: Equatable, Sendable {
    case alert(id: Int, scope: String)
    case taskAlert(task: String, id: Int, scope: String? = nil)
    case threads
    case direct(String)
    case needsYou
    case running
    case task(String)
    /// A task on one paired Mac (this iPhone's slot id for it): the app switches to that Mac first.
    case macTask(mac: String, task: String)
    /// The Lead tab. A draft only ever comes from an App Intent running in the app (never from a URL), and it still
    /// waits for a tap on Send.
    case lead(draft: String?)
    /// The Roadmap tab (with an optional pre-filled draft from AddToRoadmapIntent or the Share extension; never silent-submits).
    case roadmap(draft: CompanionRoadmapDraft?)
    /// A `toolroll://roadmap/draft` handoff from the Share extension: the app consumes the validated draft from its App Group.
    case roadmapPendingDraft
    /// One Roadmap item on the current Mac.
    case roadmapItem(String)
    /// One Roadmap item on a specific paired Mac.
    case macRoadmapItem(mac: String, item: String)
    /// Toolroll's own Update sheet for the current Mac (when only one Mac is paired).
    case updates
    /// Toolroll's own Update sheet scoped to a specific paired Mac.
    case macUpdates(mac: String)

    public static let scheme = "toolroll"

    /// The deep link for this route. A lead route's draft is never put in a URL.
    public var url: URL {
        var c = URLComponents()
        c.scheme = Self.scheme
        switch self {
        case .threads: c.host = "threads"
        case .direct(let id):
            c.host = "threads"
            if Self.validChat(id) { c.path = "/" + id }
        case .needsYou, .alert: c.host = "needs-you"
        case .running: c.host = "running"
        case .task(let id), .taskAlert(let id, _, _):
            c.host = "task"
            c.path = "/" + (CompanionTaskId.valid(id) ?? "")
        case .macTask(let mac, let task):
            c.host = "mac"
            c.path = "/" + (CompanionTaskId.valid(mac) ?? "") + "/task/" + (CompanionTaskId.valid(task) ?? "")
        case .lead: c.host = "lead"
        case .roadmap: c.host = "roadmap"
        case .roadmapPendingDraft:
            c.host = "roadmap"
            c.path = "/draft"
        case .roadmapItem(let id):
            c.host = "roadmap"
            c.path = "/item/" + (CompanionTaskId.valid(id) ?? "")
        case .macRoadmapItem(let mac, let item):
            c.host = "mac"
            c.path = "/" + (CompanionTaskId.valid(mac) ?? "") + "/roadmap/" + (CompanionTaskId.valid(item) ?? "")
        case .updates:
            c.host = "updates"
        case .macUpdates(let mac):
            c.host = "mac"
            c.path = "/" + (CompanionTaskId.valid(mac) ?? "") + "/updates"
        }
        return c.url!
    }

    /// The route for a `toolroll://` link, or nil. Strict: no query, credentials, port or fragment; a task link carries
    /// one safe id. A lead link never carries a draft (any app or web page can open a URL).
    static func validChat(_ id: String) -> Bool {
        id.utf8.count == 32 && id.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil
    }

    public init?(url: URL) {
        guard let c = URLComponents(url: url, resolvingAgainstBaseURL: false),
              c.scheme?.lowercased() == Self.scheme,
              c.user == nil, c.password == nil, c.port == nil, c.query == nil, c.fragment == nil,
              let host = c.host?.lowercased()
        else { return nil }
        let path = c.path
        switch host {
        case "threads" where path.isEmpty || path == "/": self = .threads
        case "threads" where path.hasPrefix("/") && Self.validChat(String(path.dropFirst())): self = .direct(String(path.dropFirst()))
        case "needs-you" where path.isEmpty || path == "/": self = .needsYou
        case "running" where path.isEmpty || path == "/": self = .running
        case "lead" where path.isEmpty || path == "/": self = .lead(draft: nil)
        case "updates" where path.isEmpty || path == "/": self = .updates
        case "roadmap":
            if path.isEmpty || path == "/" {
                self = .roadmap(draft: nil)
            } else if path == "/draft" {
                self = .roadmapPendingDraft
            } else {
                let parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
                guard parts.count == 3, parts[0].isEmpty, parts[1] == "item",
                      let id = CompanionTaskId.valid(parts[2]) else { return nil }
                self = .roadmapItem(id)
            }
        case "task":
            guard path.hasPrefix("/"), let id = CompanionTaskId.valid(String(path.dropFirst())) else { return nil }
            self = .task(id)
        case "mac":
            // `/<mac>/task/<task>`, `/<mac>/roadmap/<item>`, or `/<mac>/updates`: every id one safe word.
            let parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
            if parts.count == 3, parts[0].isEmpty, parts[2] == "updates", let mac = CompanionTaskId.valid(parts[1]) {
                self = .macUpdates(mac: mac)
            } else if parts.count == 4, parts[0].isEmpty,
                      let mac = CompanionTaskId.valid(parts[1]), let id = CompanionTaskId.valid(parts[3]) {
                if parts[2] == "task" {
                    self = .macTask(mac: mac, task: id)
                } else if parts[2] == "roadmap" {
                    self = .macRoadmapItem(mac: mac, item: id)
                } else {
                    return nil
                }
            } else {
                return nil
            }
        default: return nil
        }
    }
}

/// What "Ask the lead …" may put in the composer. The same limits as a send (the Mac checks again on Send).
public enum CompanionLeadDraft {
    public static let maxCharacters = 2000

    public enum Problem: Error, Equatable, Sendable {
        case empty
        case tooLong(Int)
        case looksLikeSecret

        public var message: String {
            switch self {
            case .empty: return "Say what to ask the lead."
            case .tooLong(let count): return "That's \(count) characters; the lead takes up to \(maxCharacters)."
            case .looksLikeSecret: return "That looks like it contains a password or key, so it wasn't added."
            }
        }
    }

    /// The trimmed draft, or why it can't be used.
    public static func validate(_ text: String) -> Result<String, Problem> {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return .failure(.empty) }
        if trimmed.count > maxCharacters { return .failure(.tooLong(trimmed.count)) }
        if CompanionSecretRedactor.containsSecret(trimmed) { return .failure(.looksLikeSecret) }
        return .success(trimmed)
    }

    public enum Applied: Equatable, Sendable {
        /// The composer now holds this.
        case filled(String)
        /// It didn't fit with the unsent draft: kept aside for the person to review (never dropped, never replacing
        /// what they typed).
        case held(String)
    }

    /// What adding `incoming` to the composer does.
    public static func apply(existing: String, incoming: String) -> Applied {
        merged(existing: existing, incoming: incoming).map(Applied.filled) ?? .held(incoming)
    }

    /// `incoming` joined onto what the composer already holds (an unsent draft is never thrown away), or nil when the
    /// result would pass the limit.
    public static func merged(existing: String, incoming: String) -> String? {
        let current = existing.trimmingCharacters(in: .whitespacesAndNewlines)
        if current.isEmpty { return incoming }
        if current == incoming || current.hasSuffix(incoming) { return existing }
        let joined = current + "\n\n" + incoming
        return joined.count <= maxCharacters ? joined : nil
    }
}

public struct CompanionProtectedData: Sendable {
    public private(set) var available: Bool
    public init(available: Bool) { self.available = available }

    // Both foreground and unlock can report the same transition. Resume a live session only once.
    public mutating func changed(to value: Bool, live: Bool) -> Bool {
        guard available != value else { return false }
        available = value
        return value && live
    }
}

/// Routes waiting for the tabs (behind the unlock cover, or before the app is on screen). Bounded: when full, the
/// oldest navigation makes room; a new route is refused (and says so) only when every waiting one is a draft.
public struct CompanionRouteQueue: Equatable, Sendable {
    public static let limit = 8
    private(set) var items: [CompanionSystemRoute] = []

    private struct Tap: Equatable, Sendable {
        let id: Int
        enum Destination: Equatable, Sendable { case scoped(String), task(String, String?) }
        let destination: Destination
        let expires: ContinuousClock.Instant
        var switched = false
    }
    private var tap: Tap?

    public init() {}

    public var count: Int { items.count }
    public var isEmpty: Bool { items.isEmpty }
    public var last: CompanionSystemRoute? { items.last }
    public var draftCount: Int { items.filter(\.carriesDraft).count }

    /// False when it was refused (the queue holds only drafts).
    @discardableResult
    public mutating func push(_ route: CompanionSystemRoute, now: ContinuousClock.Instant = .now) -> Bool {
        switch route {
        case .alert(let id, let scope):
            tap = Tap(id: id, destination: .scoped(scope), expires: now + .seconds(30))
            return true
        case .taskAlert(let task, let id, let scope):
            tap = Tap(id: id, destination: .task(task, scope), expires: now + .seconds(30))
            return true
        default: cancelAlert()
        }
        if items.count >= Self.limit {
            guard let index = items.firstIndex(where: { !$0.carriesDraft }) else { return false }
            items.remove(at: index)
        }
        items.append(route)
        return true
    }

    public enum AlertAction: Equatable, Sendable {
        case task(String, Int), ambiguous(String, Int), open(Int), switchMac(String), unavailable, discard
    }

    public func alertAction(active: Bool, unlocked: Bool, protectedData: Bool, connected: Bool,
                            demo: Bool, macs: [PairedMac], activeMac: String?, now: ContinuousClock.Instant = .now) -> AlertAction? {
        guard let tap else { return nil }
        guard now < tap.expires else { return .discard }
        guard active && unlocked && protectedData else { return nil }
        let scope: String
        let destination: AlertAction
        switch tap.destination {
        case .task(let task, nil):
            guard !demo else { return .discard }
            guard macs.count == 1, let mac = macs.first else { return .ambiguous(task, tap.id) }
            if mac.id != activeMac { return tap.switched ? .discard : .switchMac(mac.id) }
            return connected ? .task(task, tap.id) : nil
        case .task(let task, let value?):
            scope = value
            destination = .task(task, tap.id)
        case .scoped(let value):
            scope = value
            destination = .open(tap.id)
        }
        func matches(_ device: String) -> Bool {
            CompanionPushWithdrawal.scope(device: device, id: tap.id) == scope
        }
        if demo { return matches("demo") ? destination : .discard }
        guard let mac = macs.first(where: { matches($0.record.deviceId) }) else { return .unavailable }
        if mac.id != activeMac { return tap.switched ? .discard : .switchMac(mac.id) }
        return connected ? destination : nil
    }

    public var hasAlert: Bool { tap != nil }
    public mutating func markAlertSwitched() { tap?.switched = true }
    public mutating func cancelAlert() { tap = nil }

    public mutating func takeAll(_ accept: (CompanionSystemRoute) -> Bool) -> [CompanionSystemRoute] {
        let taken = items.filter(accept)
        items.removeAll(where: accept)
        return taken
    }
}

extension CompanionSystemRoute {
    var carriesDraft: Bool {
        switch self {
        case .lead(let draft): return draft != nil
        case .roadmap(let draft): return draft != nil
        case .roadmapPendingDraft: return true
        default: return false
        }
    }
}

/// "Ask the lead" text that didn't fit with the unsent draft, waiting for the person to choose. Bounded; overflow is
/// refused, never silently dropped.
public struct CompanionHeldDrafts: Equatable, Sendable {
    public static let limit = 8

    /// A held draft and the pairing it was chosen for (always one, even with a single Mac paired).
    public struct Entry: Equatable, Sendable {
        public let text: String
        public let mac: String
        public init(text: String, mac: String) { self.text = text; self.mac = mac }
    }

    /// Where Replace puts a held draft: the composer on screen, or its own Mac's (switch to it first), or nowhere when
    /// that pairing is gone. Never another Mac's.
    public enum ReplaceTarget: Equatable, Sendable {
        case here
        case switchTo(String)
        case gone
    }

    private(set) var items: [Entry] = []

    public init() {}

    public var count: Int { items.count }
    public var first: String? { items.first?.text }
    public var firstEntry: Entry? { items.first }
    public var isEmpty: Bool { items.isEmpty }

    /// False when full (the caller says the text wasn't kept).
    public mutating func add(_ text: String, mac: String) -> Bool {
        guard items.count < Self.limit else { return false }
        items.append(Entry(text: text, mac: mac))
        return true
    }

    @discardableResult
    public mutating func removeFirst() -> String? {
        items.isEmpty ? nil : items.removeFirst().text
    }

    public static func replaceTarget(_ entry: Entry, onScreen: String?, paired: Set<String>) -> ReplaceTarget {
        guard paired.contains(entry.mac) else { return .gone }
        return entry.mac == onScreen ? .here : .switchTo(entry.mac)
    }

    /// Whether one more draft can be taken now: room in the queue and in the held list (every waiting draft could end
    /// up held). "Ask the lead" refuses up front, and says so, when this is false.
    public static func acceptsDraft(queue: CompanionRouteQueue, held: CompanionHeldDrafts) -> Bool {
        queue.draftCount < CompanionRouteQueue.limit && queue.draftCount + held.count < limit
    }
}
