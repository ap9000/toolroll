import Foundation

/// The words Siri, Shortcuts, widgets and the Live Activity say about a glance. Pure, so they're tested here.
public enum CompanionGlanceWords {
    /// Past this, an answer says how old it is.
    public static let freshFor: TimeInterval = 5 * 60

    /// "2 need you" / "Nothing needs you".
    public static func needsHeadline(_ count: Int) -> String {
        switch count {
        case 0: return "Nothing needs you"
        case 1: return "1 needs you"
        default: return "\(count) need you"
        }
    }

    /// "1 running" / "3+ running" / "Nothing running".
    public static func runningHeadline(_ count: Int, more: Bool) -> String {
        count == 0 && !more ? "Nothing running" : "\(count)\(more ? "+" : "") running"
    }

    /// "as of 12 minutes ago", or nil while fresh.
    public static func age(of glance: CompanionGlance, now: Date) -> String? {
        let seconds = now.timeIntervalSince(glance.savedAt)
        guard seconds >= freshFor else { return nil }
        let minutes = Int(seconds / 60)
        if minutes < 60 { return "as of \(minutes) minutes ago" }
        let hours = minutes / 60
        if hours < 24 { return hours == 1 ? "as of an hour ago" : "as of \(hours) hours ago" }
        let days = hours / 24
        return days == 1 ? "as of yesterday" : "as of \(days) days ago"
    }

    /// What "What needs me?" answers.
    public static func needsAnswer(_ glance: CompanionGlance?, now: Date) -> String {
        guard let glance else { return notYet }
        let age = age(of: glance, now: now).map { " (\($0))" } ?? ""
        guard glance.needsCount > 0 else { return "Nothing needs you\(age)." }
        let lead = glance.needsCount == 1 ? "1 thing needs you" : "\(glance.needsCount) things need you"
        let named = glance.needs.compactMap(spoken)
        guard glance.showsTitles, !named.isEmpty else { return "\(lead)\(age). Open Toolroll to see what." }
        let more = glance.needsCount > named.count ? ", and \(glance.needsCount - named.count) more" : ""
        return "\(lead)\(age): \(list(named))\(more)."
    }

    /// What "What's running?" answers.
    public static func runningAnswer(_ glance: CompanionGlance?, now: Date) -> String {
        guard let glance else { return notYet }
        let age = age(of: glance, now: now).map { " (\($0))" } ?? ""
        guard glance.runningCount > 0 else {
            if let last = glance.lastResult, glance.showsTitles, let title = last.title {
                return "Nothing is running\(age). Last: \(title), \(last.status.lowercased())."
            }
            return "Nothing is running\(age)."
        }
        let count = "\(glance.runningCount)\(glance.runningMore ? " or more" : "")"
        let lead = glance.runningCount == 1 && !glance.runningMore ? "1 task is running" : "\(count) tasks are running"
        let named = glance.running.compactMap(\.title)
        guard glance.showsTitles, !named.isEmpty else { return "\(lead)\(age)." }
        return "\(lead)\(age): \(list(named))."
    }

    static let notYet = "Toolroll hasn't shown anything yet. Open the app once while your Mac can be reached."

    /// "Approve plan: Add retry" (titles on) or nil.
    static func spoken(_ item: CompanionGlance.Item) -> String? {
        guard let title = item.title else { return nil }
        return "\(title), \(item.status.lowercased())"
    }

    static func list(_ items: [String]) -> String {
        switch items.count {
        case 0: return ""
        case 1: return items[0]
        case 2: return "\(items[0]) and \(items[1])"
        default: return items.dropLast().joined(separator: "; ") + "; and " + items.last!
        }
    }

    /// The name a task shows in the Shortcuts picker: its title, or its state and a short id when titles are hidden.
    public static func entityName(_ item: CompanionGlance.Item) -> String {
        if let title = item.title { return title }
        let short = String((item.taskId ?? item.id).suffix(6))
        return "\(item.status) · \(short)"
    }
}

// MARK: - Live Activity content

/// What the Live Activity and Dynamic Island show: counts, the one task a tap opens, and (titles on) its title.
/// Codable and small, so the same shape can arrive later in an ActivityKit push payload.
public struct CompanionActivityContent: Codable, Hashable, Sendable {
    public var needsCount: Int
    public var runningCount: Int
    public var runningMore: Bool
    /// The task a tap opens (what needs you first, else what runs).
    public var topTaskId: String?
    /// The paired Mac that task is on (this iPhone's slot id), when the glance spans several.
    public var topMac: String?
    /// Nil when titles are hidden.
    public var topTitle: String?
    public var topStatus: String?
    public var topNeedsYou: Bool
    public var updatedAt: Date
    /// The workspace's name with titles on, "Your Mac" with them off. In the content (not the activity's fixed
    /// attributes) so turning titles off changes a running activity too.
    public var workspaceLabel: String

    public init(
        needsCount: Int, runningCount: Int, runningMore: Bool, topTaskId: String?, topTitle: String?, topStatus: String?,
        topNeedsYou: Bool, updatedAt: Date, workspaceLabel: String
    ) {
        self.needsCount = needsCount
        self.runningCount = runningCount
        self.runningMore = runningMore
        self.topTaskId = topTaskId
        self.topTitle = topTitle
        self.topStatus = topStatus
        self.topNeedsYou = topNeedsYou
        self.updatedAt = updatedAt
        self.workspaceLabel = workspaceLabel
    }

    public init(glance: CompanionGlance) {
        let top = glance.topTask
        let needsYou = top.map { item in glance.needs.contains { $0.id == item.id } } ?? false
        self.init(
            needsCount: glance.needsCount, runningCount: glance.runningCount, runningMore: glance.runningMore,
            topTaskId: top?.taskId, topTitle: glance.showsTitles ? top?.title : nil, topStatus: top?.status,
            topNeedsYou: needsYou, updatedAt: glance.savedAt,
            workspaceLabel: glance.showsTitles ? glance.workspaceLabel : CompanionGlance.genericLabel(macs: glance.macCount)
        )
        topMac = top?.mac
    }

    /// Worth a Live Activity: something runs or waits on a person.
    public var isActive: Bool { needsCount > 0 || runningCount > 0 || runningMore }

    /// The deep link a tap follows.
    public var route: CompanionSystemRoute {
        if let topTaskId {
            if let mac = CompanionTaskId.valid(topMac) { return .macTask(mac: mac, task: topTaskId) }
            return .task(topTaskId)
        }
        return needsCount > 0 ? .needsYou : .running
    }
}

/// What to do with the Live Activity after a new glance.
public enum CompanionActivityPlan: Equatable, Sendable {
    case none
    case start(CompanionActivityContent)
    case update(CompanionActivityContent)
    case end

    /// `current` is what the running activity shows (nil when none runs). `canStart`: the app is in front and Live
    /// Activities are allowed (one can only be started then).
    public static func decide(
        current: CompanionActivityContent?, next: CompanionActivityContent?, enabled: Bool, canStart: Bool
    ) -> CompanionActivityPlan {
        guard enabled, let next, next.isActive else { return current == nil ? .none : .end }
        guard let current else { return canStart ? .start(next) : .none }
        return current == next ? .none : .update(next)
    }
}
