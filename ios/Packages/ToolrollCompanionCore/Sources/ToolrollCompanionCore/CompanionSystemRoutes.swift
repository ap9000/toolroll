import Foundation

/// Where a system surface (a widget, the Live Activity, a control, Siri, Shortcuts) takes the person inside the app.
/// Every route only navigates: none approves, sends or changes anything, and each one lands behind the app's unlock
/// cover when that is on.
public enum CompanionSystemRoute: Equatable, Sendable {
    case needsYou
    case running
    case task(String)
    /// The Lead tab. A draft only ever comes from an App Intent running in the app (never from a URL), and it still
    /// waits for a tap on Send.
    case lead(draft: String?)

    public static let scheme = "toolroll"

    /// The deep link for this route. A lead route's draft is never put in a URL.
    public var url: URL {
        var c = URLComponents()
        c.scheme = Self.scheme
        switch self {
        case .needsYou: c.host = "needs-you"
        case .running: c.host = "running"
        case .task(let id):
            c.host = "task"
            c.path = "/" + (CompanionTaskId.valid(id) ?? "")
        case .lead: c.host = "lead"
        }
        return c.url!
    }

    /// The route for a `toolroll://` link, or nil. Strict: no query, credentials, port or fragment; a task link carries
    /// one safe id. A lead link never carries a draft (any app or web page can open a URL).
    public init?(url: URL) {
        guard let c = URLComponents(url: url, resolvingAgainstBaseURL: false),
              c.scheme?.lowercased() == Self.scheme,
              c.user == nil, c.password == nil, c.port == nil, c.query == nil, c.fragment == nil,
              let host = c.host?.lowercased()
        else { return nil }
        let path = c.path
        switch host {
        case "needs-you" where path.isEmpty || path == "/": self = .needsYou
        case "running" where path.isEmpty || path == "/": self = .running
        case "lead" where path.isEmpty || path == "/": self = .lead(draft: nil)
        case "task":
            guard path.hasPrefix("/"), let id = CompanionTaskId.valid(String(path.dropFirst())) else { return nil }
            self = .task(id)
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
