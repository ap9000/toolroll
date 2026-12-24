/// Project preference and its effective state can differ while automation is unavailable.
public struct TurboReleases: Codable, Equatable, Sendable {
    public let enabled: Bool
    public let canChange: Bool
    public let active: Bool
    public let note: String?

    public init(enabled: Bool, canChange: Bool, active: Bool, note: String? = nil) {
        self.enabled = enabled
        self.canChange = canChange
        self.active = active
        self.note = note
    }
}
