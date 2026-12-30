import Foundation
import Testing
@testable import ToolrollCompanionCore

@Suite("Checking the chats kept on the phone")
@MainActor
struct CompanionSavedChatSweepTests {
    /// Time that passes only when someone waits.
    private final class Time: @unchecked Sendable {
        private let lock = NSLock()
        private var at = ContinuousClock.now
        var now: ContinuousClock.Instant { lock.withLock { at } }
        func pass(_ time: Duration) { lock.withLock { at += time } }
    }

    /// A phone's kept chats and a Mac that says who may see them.
    @MainActor
    private final class World {
        var kept: [String]? = ["a", "b", "c"]
        var answers: [String: CompanionSavedChatSweep.Answer] = [:]
        var asked: [String] = []
        var removed: [String] = []
        var askedAt: [ContinuousClock.Instant] = []
        var onAsk: (String) -> Void = { _ in }
        let time = Time()
        lazy var sweep = CompanionSavedChatSweep(now: { [time] in time.now }, sleep: { [time] in try Task.checkCancellation(); time.pass($0); await Task.yield() })

        func connect(_ scope: String = "mac") async {
            sweep.connected(scope, .init(ids: { self.kept }, ask: { id in
                self.asked.append(id)
                self.askedAt.append(self.time.now)
                self.onAsk(id)
                return self.answers[id] ?? .allowed
            }, remove: { id in
                self.removed.append(id)
                self.kept?.removeAll { $0 == id }
            }))
            await sweep.settled()
        }

        /// What was asked since the last time.
        func news() -> [String] { defer { asked = [] }; return asked }
    }

    @Test("Chats that couldn't be read are checked once the phone is unlocked, on the same connection")
    func keyUnreadable() async {
        let world = World()
        let kept = world.kept
        world.kept = nil
        world.answers["b"] = .gone
        await world.connect()
        #expect(world.news().isEmpty)
        world.kept = kept
        world.sweep.unlocked()
        await world.sweep.settled()
        #expect(world.news() == ["a", "b", "c"] && world.removed == ["b"])
        // Nothing waits any more, so another unlock asks nothing.
        world.sweep.unlocked()
        await world.sweep.settled()
        #expect(world.news().isEmpty)
    }

    @Test("Having no chats is an answer, not a reason to wait for the key")
    func none() async {
        let world = World()
        world.kept = []
        await world.connect()
        world.kept = ["a"]
        world.sweep.unlocked()
        await world.sweep.settled()
        #expect(world.news().isEmpty)
        await world.connect()
        #expect(world.news() == ["a"])
    }

    @Test("A connection lost halfway leaves the rest for the next one, which then has a round of its own")
    func lostHalfway() async {
        let world = World()
        world.answers["c"] = .gone
        world.onAsk = { id in if id == "b" { world.sweep.disconnected() } }
        await world.connect()
        #expect(world.news() == ["a", "b"] && world.removed.isEmpty)
        world.onAsk = { _ in }
        await world.connect()
        // What the last one left, then everything that is still kept.
        #expect(world.news() == ["b", "c", "a", "b"] && world.removed == ["c"])
    }

    @Test("One unclear answer keeps only that chat open, and the others are done")
    func oneUnclear() async {
        let world = World()
        world.answers = ["a": .gone, "b": .unclear]
        await world.connect()
        #expect(world.news() == ["a", "b", "c"] && world.removed == ["a"])
        world.answers["b"] = .gone
        await world.connect()
        #expect(world.news() == ["b", "c"] && world.removed == ["a", "b"])
    }

    @Test("Access that ended while the phone was offline is noticed on the next connection")
    func removedWhileOffline() async {
        let world = World()
        await world.connect()
        #expect(world.news() == ["a", "b", "c"] && world.removed.isEmpty)
        world.sweep.disconnected()
        world.answers["b"] = .gone
        await world.connect()
        #expect(world.news() == ["a", "b", "c"] && world.removed == ["b"])
    }

    @Test("A connection that comes and goes waits between rounds, and still gets one")
    func minimumInterval() async throws {
        let world = World()
        await world.connect()
        let first = try #require(world.askedAt.first)
        for _ in 0..<5 {
            world.askedAt = []
            await world.connect()
        }
        let last = try #require(world.askedAt.first)
        #expect(last - first >= .seconds(5 * 120))
    }

    @Test("An answer that comes after the connection ended counts for nothing")
    func lateAnswer() async {
        let world = World()
        world.answers["a"] = .gone
        world.onAsk = { _ in world.sweep.disconnected() }
        await world.connect()
        #expect(world.news() == ["a"] && world.removed.isEmpty)
        world.onAsk = { _ in }
        await world.connect()
        #expect(world.news().first == "a" && world.removed == ["a"])
    }

    @Test("Each Mac has rounds of its own")
    func twoMacs() async {
        let world = World()
        await world.connect("studio")
        _ = world.news()
        await world.connect("mini")
        #expect(world.news() == ["a", "b", "c"])
    }
}
