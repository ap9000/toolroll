/// Only pair counts from the same server snapshot. A missing count isn't a zero.
public struct HomeChanges: Equatable, Sendable {
    public let added: Int
    public let removed: Int

    public init?(task: String, expectedRun: Int?, sourceTask: String, run: Int?, added: Int?, removed: Int?) {
        guard task == sourceTask, expectedRun == nil || expectedRun == run,
              let added, let removed, added >= 0, removed >= 0, added > 0 || removed > 0 else { return nil }
        self.added = added
        self.removed = removed
    }
}
