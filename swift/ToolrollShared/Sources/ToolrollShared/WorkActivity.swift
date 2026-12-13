/// Activity spans projects, independent of the list's current search or project selection.
public struct WorkActivity: Identifiable, Sendable {
    public enum Section: String, CaseIterable, Sendable {
        case blocked = "Needs you"
        case working = "Working"
        case done = "Done"
    }

    public let id: String
    public let title: String
    public let project: String?
    public let tone: WorkTone
    public let section: Section

    public init?(task: String, title: String, project: String?, tone: WorkTone, waiting: Bool = false) {
        id = task
        self.title = title
        self.project = project
        self.tone = waiting && tone != .failed ? .needs : tone
        switch self.tone {
        case .needs, .failed: section = .blocked
        case .live: section = .working
        case .done: section = .done
        case .neutral: return nil
        }
    }
}
