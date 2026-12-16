/// What an agent is doing, as its face shows it.
public enum ThreadStatus: String, Sendable {
    case asking, working, fine, stuck, waiting, unknown
}
