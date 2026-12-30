import Observation
import SwiftUI
import XCTest
@testable import ToolrollShared
import ToolrollSharedUI

final class LiveShelfTests: XCTestCase {
    typealias Lane = LiveShelfModel.Lane

    /// The frame around the app is measured on SwiftUI's drawing thread. This stops compiling if it needs the main one again.
    func testTheAppsFrameNeedsNoMainThread() async {
        await Task.detached { _ = EmptyView().liveShelfBounds() }.value
    }

    func testAttentionAndCountsFollowTheSnapshot() throws {
        for seen: Bool? in [nil, false, true] {
            let waiting = try XCTUnwrap(Lane(thread: .task("plan"), run: 4, title: "Ship", project: "/workspace/Shop", seen: seen, quiet: true, now: "Review the plan"))
            let duplicate = try XCTUnwrap(Lane(thread: .task("plan"), title: "Ship", project: "Shop"))
            let live = try XCTUnwrap(Lane(thread: .task("a"), title: "Build", project: "App", state: "working",
                                          signalAt: "2026-11-01T11:02:00.123Z"))
            let next = try XCTUnwrap(Lane(thread: live.thread, run: 7, task: "revision", title: "Build", project: "App", state: "working"))
            XCTAssertEqual(LiveShelfModel([live, next, next, waiting]).agents, [next, live])
            let model = LiveShelfModel([live, waiting], fallback: [duplicate])
            XCTAssertEqual(model.summary, "1 live · 1 needs you")
            let only = LiveShelfModel([waiting])
            XCTAssertEqual(only.summary, "1 needs you")
            XCTAssertFalse(only.hasLive)
            XCTAssertTrue(model.needsYou)
            XCTAssertEqual(model.projects.first?.id, "App")
            let shop = try XCTUnwrap(model.projects.first { $0.id == "Shop" })
            XCTAssertEqual(shop.detail, seen == true ? "Review the plan" : "Needs you")
            XCTAssertEqual(shop.count, "1 waiting")
            let mixed = LiveShelfModel([waiting, duplicate] + LiveShelfModel.sample.projects[0].lanes + [
                try XCTUnwrap(Lane(thread: .task("q"), title: "Review", project: "toolroll"))
            ])
            XCTAssertEqual(mixed.projects.first?.count, "2 live · 1 waiting")
            XCTAssertEqual(mixed.projects.last?.lanes.count, 1)
            XCTAssertEqual(shop.lanes.map(\.thread), [.task("plan")])
        }
    }

    func testLanesStaySelectedUntilTheyFinish() throws {
        let name = String(repeating: "Customer support and orders ", count: 8)
        let recent = try XCTUnwrap(Lane(thread: .task("b"), run: 2, title: "Tests", project: name, state: "working",
                                        now: "Checking", steps: [.init("Read", "done"), .init("Test", "active"), .init("Send", "todo")],
                                        startedAt: "2026-11-01T10:00:00Z", activeStepAt: "2026-11-01T11:01:00Z", signalAt: "2026-11-01T11:02:00.001Z"))
        let other = try XCTUnwrap(Lane(thread: .task("a"), run: 1, title: "Build", project: name, state: "working", now: "Reading logs"))
        let unknown = try XCTUnwrap(Lane(thread: .task("c"), title: "Read", project: nil, state: "working"))
        let alpha = try XCTUnwrap(Lane(thread: .task("d"), title: "Check", project: "Alpha", state: "working"))
        let model = LiveShelfModel([unknown, recent, alpha, other])
        XCTAssertEqual(model, LiveShelfModel([other, alpha, recent, unknown]))
        XCTAssertEqual(model.projects.map(\.name), [name.trimmingCharacters(in: .whitespaces), "Alpha", "Unknown project"])
        let project = try XCTUnwrap(model.projects.first)
        XCTAssertEqual(project.detail, "Test")
        XCTAssertEqual(project.count, "2 live")
        XCTAssertEqual(recent.progress, "1/3 steps")
        XCTAssertEqual(recent.activeIndex, 1)
        let time = try Date("2026-11-01T11:02:02Z", strategy: .iso8601)
        XCTAssertEqual(recent.elapsed(at: time), "1:02")
        XCTAssertNil(other.elapsed(at: time))
        XCTAssertNil(other.progress)
        var selection = LiveShelfModel.Selection()
        selection.expanded = true
        selection.project = project.id
        selection.lane = other.id
        selection.reconcile(model)
        XCTAssertEqual(selection.lane, other.id)
        selection.reconcile(LiveShelfModel([recent]))
        XCTAssertEqual(selection.lane, recent.id)
        selection.reconcile(LiveShelfModel([alpha]))
        XCTAssertNil(selection.project)
        XCTAssertTrue(selection.expanded)
        selection.back()
        XCTAssertFalse(selection.expanded)
        let single = LiveShelfModel([other])
        XCTAssertEqual(single.summary, "1 live · 1 project")
        XCTAssertEqual(single.projects.first?.detail, "Reading logs")
        // One thread: its own name leads, with the project and step under it. Several: the project leads.
        XCTAssertEqual(single.projects.first?.heading, other.title)
        XCTAssertEqual(single.projects.first?.subheading, "\(other.project) · Reading logs")
        XCTAssertEqual(project.lanes.count, 2)
        XCTAssertEqual(project.heading, project.name)
        XCTAssertEqual(project.subheading, project.detail)
    }

    func testTheSummaryCountsLiveWorkAndWhatWaits() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let model = LiveShelfModel.demo(start: now)
        XCTAssertEqual(model.summary, "3 live · 1 needs you")
        XCTAssertEqual(model.projects.map(\.id), ["toolroll", "cadence", "agent-clubhouse"])
        let first = model.projects[0].lane(nil)
        XCTAssertEqual(first.progress, "4/6 steps")
        XCTAssertEqual(first.elapsed(at: now), "4:02")
    }

    func testOpenOrderOnlyChangesWithMembershipOrReopening() throws {
        let first = try XCTUnwrap(Lane(thread: .direct("a"), title: "A", project: "A", state: "working"))
        let next = try XCTUnwrap(Lane(thread: .direct("b"), title: "B", project: "B", state: "working"))
        let moved = try XCTUnwrap(Lane(thread: .direct("b"), title: "B", project: "B", state: "working",
                                       now: "Building", signalAt: "2026-11-01T11:02:00Z"))
        let ask = try XCTUnwrap(Lane(thread: .direct("c"), title: "C", project: "C"))
        var selection = LiveShelfModel.Selection()
        selection.expanded = true
        selection.reconcile(LiveShelfModel([first, next]))
        let refresh = LiveShelfModel([first, moved], fallback: [next])
        selection.reconcile(refresh)
        XCTAssertEqual(selection.projects(in: refresh).map(\.id), ["A", "B"])
        XCTAssertEqual(selection.projects(in: refresh).last?.detail, "Building")
        let joined = LiveShelfModel([first, moved], fallback: [ask])
        selection.reconcile(joined)
        XCTAssertEqual(selection.projects(in: joined).map(\.id), ["B", "A", "C"])
        XCTAssertTrue(joined.needsYou)
        selection.back()
        selection.expanded = true
        selection.reconcile(refresh)
        XCTAssertEqual(selection.projects(in: refresh).map(\.id), ["B", "A"])
    }

    func testTheShelfStartsClosedAndOnlyThePersonOpensIt() throws {
        let lane = try XCTUnwrap(Lane(thread: .direct("a"), title: "A", project: "A", state: "working"))
        let more = try XCTUnwrap(Lane(thread: .direct("b"), title: "B", project: "B", state: "working"))
        let ask = try XCTUnwrap(Lane(thread: .direct("c"), title: "C", project: "C"))
        let moments = [[], [lane], [lane, more], [lane, more, ask], [ask], [], [lane]].map { LiveShelfModel($0) }
        for open in [false, true] {
            var shelf = LiveShelfModel.Selection()
            XCTAssertFalse(shelf.expanded)
            shelf.expanded = open
            for moment in moments {
                shelf.reconcile(moment)
                XCTAssertEqual(shelf.expanded, open)
            }
        }
    }

    func testTheClosedRowSaysInWordsWhatWaits() throws {
        let live = try XCTUnwrap(Lane(thread: .direct("a"), title: "A", project: "A", state: "working"))
        let new = try ["b", "c"].map { try XCTUnwrap(Lane(thread: .direct($0), title: $0, project: "B")) }
        let seen = try XCTUnwrap(Lane(thread: .direct("d"), title: "D", project: "D", seen: true))
        for (lanes, words) in [([live], "1 live · 1 project"), ([live, new[0]], "1 live · 1 needs you"), ([live, seen] + new, "1 live · 3 need you"),
                               ([live, seen], "1 live · 1 needs you"), ([new[0]], "1 needs you"), ([seen], "1 needs you")] {
            XCTAssertEqual(LiveShelfModel(lanes).summary, words)
        }
    }

    func testTheLastChoiceIsKeptOnTheDevice() throws {
        let name = "shelf-" + UUID().uuidString, defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        XCTAssertFalse(ShelfMemory(defaults).open)
        for open in [true, false] {
            ShelfMemory(defaults).open = open
            XCTAssertEqual(ShelfMemory(try XCTUnwrap(UserDefaults(suiteName: name))).open, open)
        }
    }

    func testEndedAndIdleLanesNeverStartAClock() throws {
        let missing = try XCTUnwrap(Lane(thread: .task("a"), title: "Check", project: nil, state: "working",
                                         steps: [.init("Read", "active")], startedAt: "2026-11-01T11:01:00Z"))
        XCTAssertNil(missing.runningSince)
        let finished = ["paused", "done", "parked", "stopped", "failed", "unknown"].compactMap {
            Lane(thread: .task("a"), title: "Build", project: nil, state: $0)
        }
        XCTAssertTrue(LiveShelfModel(finished).projects.isEmpty)
        XCTAssertNil(Lane(thread: .task("a"), title: "Build", project: nil, state: "working", endedAt: "2026-11-01T10:00:00Z"))
        for state in ["needs-you", "working"] {
            let lane = try XCTUnwrap(Lane(thread: .task("a"), title: "Build", project: nil, state: state,
                                          steps: [.init("Read", state == "working" ? "todo" : "active")],
                                          startedAt: "2026-11-01T11:01:00.000Z"))
            XCTAssertNil(lane.runningSince)
            XCTAssertEqual(lane.progress, "0/1 step")
        }
    }
}

@MainActor
private final class ShelfInputs: Observable {
    private let registrar = ObservationRegistrar()
    var draft = ""
    var lanes: [LiveShelfModel.Lane] {
        get { registrar.access(self, keyPath: \.lanes); return stored }
        set { registrar.withMutation(of: self, keyPath: \.lanes) { stored = newValue } }
    }
    private var stored: [LiveShelfModel.Lane] = []
}

extension LiveShelfTests {
    @MainActor
    func testTypingReusesTheSnapshotAndBurstsShareOneRead() async throws {
        let source = ShelfInputs()
        let feed = LiveShelfFeed()
        var builds = 0
        func model() -> LiveShelfModel {
            feed.model {
                builds += 1
                return LiveShelfModel(source.lanes)
            }
        }
        XCTAssertTrue(model().projects.isEmpty)
        for character in "Check the release" {
            source.draft.append(character)
            XCTAssertFalse(model().hasLive)
        }
        XCTAssertEqual(builds, 1)
        var reads = 0
        let read: @MainActor () async -> Void = {
            reads += 1
            source.lanes = LiveShelfModel.sample.projects[0].lanes
        }
        let first = feed.request(read)
        for _ in 0..<12 { feed.request(pushed: true, read) }
        await first.value
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(model().summary, "2 live · 1 project")
        XCTAssertEqual(builds, 2)
        await feed.request {
            reads += 1
            if reads == 2 {
                for _ in 0..<12 { feed.request(pushed: true, read) }
            }
        }.value
        XCTAssertEqual(reads, 3)
        XCTAssertEqual(feed.builds, 2)
        var usage: [Bool] = []
        await feed.fleet { include in
            usage.append(include)
            if !include {
                feed.fleet(usage: true) { _ in XCTFail("Foreground reads should join") }
                feed.fleet(pushed: true) { _ in XCTFail("The action should share the trailing read") }
            }
        }.value
        XCTAssertEqual(usage, [false, true])
    }
}
