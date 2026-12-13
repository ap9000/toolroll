/// Server preview. The digest covers the settings, account and projects shown before confirmation.
public struct FastApprovals: Codable, Equatable, Sendable {
    public let on: Bool
    public let digest: String
    public let projects: [String]
    public let phones: Int
    public let problem: String?
    public let restore: String?

    public static let summary = "Unlock routine phone approvals for 1 hour. People and the lead can approve plans within saved settings. Toolroll approves releases only after all required checks pass."
    public static let exceptions = "Always confirm changes to people, roles, access or tokens, permanent deletion or archiving, computer viewing or control, and releases without passing checks."
}
