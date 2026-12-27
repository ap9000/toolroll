import Foundation

/// The counts under "2 running" on the Lead's work card, as src/card-activity.ts writes them.
public struct CardCounts: Equatable, Sendable {
    public let failure: String
    public let detail: String

    init(failed: Int, running: Int, queued: Int, ready: Int?, unblocks: Bool, headline: Bool) {
        func some(_ count: Int, _ word: String) -> String? { count == 0 ? nil : "\(count) \(word)" }
        failure = some(failed, "failed") ?? ""
        // Work that can't start is waiting, never queued. The headline leaves that to the line that says what for.
        let rest = [headline ? nil : some(running, "running"),
                    ready.map { some($0, "ready to start") } ?? some(queued, "queued"),
                    headline && unblocks ? nil : some(queued - (ready ?? queued), "waiting")]
            .compactMap { $0 }.joined(separator: ", ")
        detail = (failure.isEmpty || rest.isEmpty ? "" : headline ? " · " : ", ") + rest
    }
}

public extension CardActivity {
    var counts: CardCounts {
        CardCounts(failed: failed, running: running, queued: queued, ready: ready, unblocks: unblock != nil, headline: true)
    }
}

public extension CardProject {
    var counts: CardCounts {
        CardCounts(failed: failed, running: running, queued: queued, ready: ready, unblocks: false, headline: false)
    }
}
