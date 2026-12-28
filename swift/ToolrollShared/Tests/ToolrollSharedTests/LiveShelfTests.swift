import XCTest
@testable import ToolrollShared

final class LiveShelfTests: XCTestCase {
    typealias Lane = LiveShelfModel.Lane

    func testAttentionAndCountsFollowTheSnapshot() throws {
        for seen: Bool? in [nil, false, true] {
            let waiting = try XCTUnwrap(Lane(thread: .task("plan"), run: 4, title: "Ship", project: "Shop", seen: seen))
            let duplicate = try XCTUnwrap(Lane(thread: .task("plan"), title: "Ship", project: "Shop"))
            let live = try XCTUnwrap(Lane(thread: .task("a"), title: "Build", project: "App", state: "working",
                                          signalAt: "2026-11-01T11:02:00.123Z"))
            let model = LiveShelfModel([live, waiting], waiting: [duplicate])
            XCTAssertEqual(model.summary, "1 live · 1 project")
            let only = LiveShelfModel([waiting])
            XCTAssertEqual(only.summary, "1 waiting")
            XCTAssertFalse(only.hasLive)
            XCTAssertEqual(model.needsYou, seen != true)
            XCTAssertEqual(model.spokenSummary.contains("needs you"), seen != true)
            XCTAssertEqual(model.projects.first?.id, seen == true ? "App" : "Shop")
            let shop = try XCTUnwrap(model.projects.first { $0.id == "Shop" })
            XCTAssertEqual(shop.detail, seen == true ? "Caught up" : "Needs you")
            XCTAssertEqual(shop.count, "1 waiting")
            XCTAssertEqual(shop.lanes.map(\.thread), [.task("plan")])
        }
    }

    func testLanesStaySelectedUntilTheyFinish() throws {
        let name = String(repeating: "Customer support and orders ", count: 8)
        let recent = try XCTUnwrap(Lane(thread: .task("b"), run: 2, title: "Tests", project: name, state: "working",
                                        now: "Checking", steps: [.init("Read", "done"), .init("Test", "active"), .init("Send", "todo")],
                                        startedAt: "2026-11-01T11:01:00Z", signalAt: "2026-11-01T11:02:00.001Z"))
        let other = try XCTUnwrap(Lane(thread: .task("a"), run: 1, title: "Build", project: name, state: "working", now: "Reading logs"))
        let unknown = try XCTUnwrap(Lane(thread: .task("c"), title: "Read", project: nil, state: "paused"))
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
    }

    func testOnlyLiveProjectsCountTowardTheSummary() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let model = LiveShelfModel.demo(start: now)
        XCTAssertEqual(model.summary, "3 live · 2 projects")
        XCTAssertEqual(model.projects.map(\.id), ["agent-clubhouse", "toolroll", "cadence"])
        let first = model.projects[1].lane(nil)
        XCTAssertEqual(first.progress, "4/6 steps")
        XCTAssertEqual(first.elapsed(at: now), "4:02")
    }

    func testEndedAndIdleLanesNeverStartAClock() throws {
        let finished = ["done", "parked", "stopped", "failed", "unknown"].compactMap {
            Lane(thread: .task("a"), title: "Build", project: nil, state: $0)
        }
        XCTAssertTrue(LiveShelfModel(finished).projects.isEmpty)
        XCTAssertNil(Lane(thread: .task("a"), title: "Build", project: nil, state: "working", endedAt: "2026-11-01T10:00:00Z"))
        for state in ["paused", "needs-you", "working"] {
            let lane = try XCTUnwrap(Lane(thread: .task("a"), title: "Build", project: nil, state: state,
                                          steps: [.init("Read", state == "working" ? "todo" : "active")],
                                          startedAt: "2026-11-01T11:01:00.000Z"))
            XCTAssertNil(lane.runningSince)
            XCTAssertEqual(lane.progress, "0/1 step")
        }
    }
}
