import Foundation

/// Asks the Mac about every chat kept on this phone, so that one this account may no longer see goes without being opened.
///
/// Every connection gets a round of its own: access can end while the phone is offline. A chat leaves its round only once
/// the Mac has clearly said yes or no. What is left when the connection ends, or after an unclear answer, is asked first on
/// the next one. Rounds have some time between them, so a connection that comes and goes doesn't ask all over again.
@MainActor
public final class CompanionSavedChatSweep {
    public enum Answer: Sendable { case allowed, gone, unclear }

    /// What a round needs from the app.
    public struct Source {
        /// Nil while the phone's key or files can't be read. That is not the same as having none.
        public let ids: @MainActor () async -> [String]?
        public let ask: @MainActor (String) async -> Answer
        public let remove: @MainActor (String) -> Void

        public init(ids: @escaping @MainActor () async -> [String]?, ask: @escaping @MainActor (String) async -> Answer,
                    remove: @escaping @MainActor (String) -> Void) {
            self.ids = ids
            self.ask = ask
            self.remove = remove
        }
    }

    private let first: Duration
    private let every: Duration
    private let between: Duration
    private let now: @Sendable () -> ContinuousClock.Instant
    private let sleep: @Sendable (Duration) async throws -> Void

    /// The chats of an unfinished round that have no clear answer yet.
    private var left: [String: [String]] = [:]
    private var begun: [String: ContinuousClock.Instant] = [:]
    private var round: Task<Void, Never>?
    private var blocked: (scope: String, source: Source)?

    /// `first`: the page on screen is read before anything here. `every`: at least this long from one round to the next.
    public init(first: Duration = .seconds(10), every: Duration = .seconds(120), between: Duration = .seconds(1),
                now: @escaping @Sendable () -> ContinuousClock.Instant = { .now },
                sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.first = first
        self.every = every
        self.between = between
        self.now = now
        self.sleep = sleep
    }

    /// A connection to this pairing's Mac began.
    public func connected(_ scope: String, _ source: Source) {
        disconnected()
        round = Task { [weak self] in
            // What an earlier connection left comes first. It isn't a round of this connection's own.
            while await self?.run(scope, source) == true {}
        }
    }

    public func disconnected() {
        round?.cancel()
        round = nil
        blocked = nil
    }

    /// The phone was unlocked. Goes on only when a round stopped because nothing could be read.
    public func unlocked() {
        guard let blocked else { return }
        connected(blocked.scope, blocked.source)
    }

    public func forget(_ scope: String) {
        left[scope] = nil
        begun[scope] = nil
    }

    /// True when a round of this connection's own is still to come.
    private func run(_ scope: String, _ source: Source) async -> Bool {
        let wait = max(first, begun[scope].map { every - (now() - $0) } ?? first)
        try? await sleep(wait)
        guard !Task.isCancelled else { return false }
        let resumed = left[scope]
        if resumed == nil {
            let all = await source.ids()
            guard !Task.isCancelled else { return false }
            guard let all else {
                blocked = (scope, source)
                return false
            }
            left[scope] = all
        }
        begun[scope] = now()
        for (place, id) in (left[scope] ?? []).enumerated() {
            if place > 0 { try? await sleep(between) }
            guard !Task.isCancelled else { return false }
            let answer = await source.ask(id)
            guard !Task.isCancelled else { return false }
            guard answer != .unclear else { continue }
            if answer == .gone { source.remove(id) }
            left[scope]?.removeAll { $0 == id }
        }
        guard left[scope]?.isEmpty != false else { return false }
        left[scope] = nil
        return resumed != nil
    }

    /// For tests: once this connection has nothing more to ask.
    func settled() async { await round?.value }
}
