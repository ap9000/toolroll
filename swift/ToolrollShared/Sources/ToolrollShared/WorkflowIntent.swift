import Foundation

/// A saved workflow in plain words, and what an iPhone may change without opening its steps (src/workflow-intent.ts).
public struct WorkflowIntent: Codable, Equatable, Sendable {
    public struct Step: Codable, Equatable, Identifiable, Sendable {
        public let id, title, name, does, symbol, color: String
    }
    public struct Option: Codable, Equatable, Identifiable, Sendable {
        public struct Value: Codable, Equatable, Identifiable, Sendable {
            public let id, label, says: String
        }
        public let id, label, kind: String
        public var value: String
        public let values: [Value]
        public var isToggle: Bool { kind == "toggle" }
        public var isOn: Bool { value == "on" }
        /// What this adds to the run: a switch says it even while it is off.
        public var says: String { values.first { $0.id == (isToggle ? "on" : value) }?.says ?? "" }
        var active: String? {
            isToggle ? (isOn ? label : nil) : values.first { $0.id == value }.map { label + ": " + $0.label }
        }
    }
    public struct When: Codable, Equatable, Sendable {
        public let label: String
        public let schedule: String?
        public let paused: Bool?
        public let pausable, editable: Bool
        public let said: String?
    }
    public struct Approval: Codable, Equatable, Sendable {
        public let merges, editable: Bool
        public let said: String?
        /// What runs on work nobody merged once merging is off. Turning it off then takes a passkey too.
        public let after: String?
        /// Merging off, in words that hold: with something after it, nothing waits for a person to merge.
        public var off: String { after == nil ? "Open PR & wait" : "Open PR, don’t merge" }
    }
    public let brief, stamp: String
    public let when: When
    public let approval: Approval?
    public var options: [Option]
    public let steps: [Step]

    /// One line for the closed Options section.
    public var summary: String {
        let active = options.compactMap(\.active)
        return active.isEmpty ? "None active" : "\(active.count) active · " + active.joined(separator: ", ")
    }
}

/// What a tap alone may do: flip an option, pause the schedule, or leave merging to a person again.
public struct WorkflowTap: Encodable, Equatable, Sendable {
    public let project, id, act: String
    public let revision: Int
    public let stamp, option, from, to: String?

    private init(_ edit: WorkflowEdit, act: String, stamp: String? = nil, option: String? = nil, from: String? = nil, to: String? = nil) {
        (project, id, revision, self.act) = (edit.project, edit.id, edit.revision, act)
        (self.stamp, self.option, self.from, self.to) = (stamp, option, from, to)
    }
    public static func flip(_ option: String, from: String, to: String, in edit: WorkflowEdit) -> Self { Self(edit, act: "option", option: option, from: from, to: to) }
    public static func pause(_ edit: WorkflowEdit) -> Self { Self(edit, act: "pause", stamp: edit.intent?.stamp ?? "") }
    public static func waitToMerge(_ edit: WorkflowEdit) -> Self { Self(edit, act: "wait-to-merge", stamp: edit.intent?.stamp ?? "") }
}

public struct WorkflowTapped: Decodable, Sendable {
    public let said: String
    public let revision: Int
    public let intent: WorkflowIntent?
    public init(said: String, revision: Int, intent: WorkflowIntent?) { (self.said, self.revision, self.intent) = (said, revision, intent) }
}

/// What takes a passkey: a schedule, merging without a person at the end, or no longer merging before steps that then run anyway.
public struct WorkflowPower: Codable, Equatable, Sendable {
    public let act: String
    public let schedule: String?
    public static let merge = Self(act: "merge", schedule: nil)
    public static let waitToMerge = Self(act: "wait-to-merge", schedule: nil)
    public static func schedule(_ text: String) -> Self { Self(act: "schedule", schedule: text) }
}

/// A clock a person can pick. The engine writes and reads the same text (src/flow-schedule.ts).
public struct WorkflowClock: Equatable, Sendable {
    public enum Days: Hashable, Sendable { case daily, weekdays, weekly }
    public var days: Days
    /// Sunday is 0.
    public var weekday: Int
    public var hour, minute: Int
    public var zone: String

    public init(days: Days, weekday: Int = 1, hour: Int, minute: Int, zone: String) {
        (self.days, self.weekday, self.hour, self.minute, self.zone) = (days, weekday, hour, minute, zone)
    }

    /// Nil for one with no clock, like every two hours.
    public init?(_ text: String) {
        guard let match = text.wholeMatch(of: /(daily|weekdays|weekly:([0-6])):([0-9]{2}):([0-9]{2})(?:@(.+))?/),
              let hour = Int(match.3), let minute = Int(match.4) else { return nil }
        self.init(days: match.1 == "daily" ? .daily : match.1 == "weekdays" ? .weekdays : .weekly,
                  weekday: match.2.flatMap { Int($0) } ?? 1, hour: hour, minute: minute, zone: match.5.map(String.init) ?? "UTC")
    }

    public static let weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
    private var two: (String, String) { (String(format: "%02d", hour), String(format: "%02d", minute)) }

    public var text: String {
        let day = switch days { case .daily: "daily"; case .weekdays: "weekdays"; case .weekly: "weekly:\(weekday)" }
        return "\(day):\(two.0):\(two.1)" + (zone == "UTC" ? "" : "@" + zone)
    }

    /// As the engine says it once it is saved.
    public var words: String {
        let day = switch days { case .daily: "day"; case .weekdays: "weekday"; case .weekly: Self.weekdayNames[weekday] }
        return "Every \(day) at \(hour):\(two.1)" + (zone == "UTC" ? " UTC" : "")
    }

    public func on(_ days: Days) -> Self { var clock = self; clock.days = days; return clock }
}

extension WorkflowTapped {
    /// The demo changes only what is on screen.
    public static func example(_ tap: WorkflowTap, _ edit: WorkflowEdit) -> Self {
        guard var intent = edit.intent else { return Self(said: "Saved (demo).", revision: tap.revision, intent: nil) }
        if let index = intent.options.firstIndex(where: { $0.id == tap.option }), let to = tap.to { intent.options[index].value = to }
        return Self(said: "Saved (demo).", revision: tap.revision, intent: intent)
    }
}
