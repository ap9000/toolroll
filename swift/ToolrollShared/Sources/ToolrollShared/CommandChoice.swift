public enum CommandChoice: String, CaseIterable, Sendable {
    case useDefault = "default", on, off

    public static let title = "Show agents' commands"
    public static let defaultWarning = "Commands and output can include secrets. Applies to new runs unless a project has its own setting."
    public static let stopped = "Toolroll turned off the default because someone else gained access. Projects keep their own choices."
    public static let shared = "Commands are off by default while others have access."
    public static let warning = "Commands and output can include secrets. Applies to new runs."

    public func label(defaultOn: Bool) -> String {
        switch self {
        case .useDefault: defaultOn ? "Use the default (on)" : "Use the default (off)"
        case .on: "On"
        case .off: "Off"
        }
    }

    public func shown(defaultOn: Bool) -> Bool {
        self == .useDefault ? defaultOn : self == .on
    }

    public enum Approval: Equatable, Sendable { case save, setPassword, confirm }

    public func approval(defaultOn: Bool, passwordSet: Bool?) -> Approval {
        guard shown(defaultOn: defaultOn) else { return .save }
        return passwordSet == false ? .setPassword : .confirm
    }
}
