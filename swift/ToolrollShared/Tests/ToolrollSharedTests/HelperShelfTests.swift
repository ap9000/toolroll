import XCTest
import ToolrollShared

final class HelperShelfTests: XCTestCase {
    func testOnlyAConfirmedSuccessCountsAsFinished() {
        let records: [LiveRecord] = [
            .init(kind: .child, stream: 1, desc: "Review the changes"),
            .init(kind: .child, stream: 2, desc: "Check the app"),
            .init(kind: .step, stepId: "c2s1", stepKind: "read", target: "README", stream: 2),
            .init(kind: .say, text: ["Checking the keyboard"], stream: 1)
        ]
        XCTAssertTrue(HelperShelf([], live: true).helpers.isEmpty)
        let shelf = HelperShelf(records, live: true)
        XCTAssertEqual(shelf.summary, "2 helpers working")
        XCTAssertEqual(shelf.latest, "Checking the keyboard")
        let first = records + [.init(kind: .end, ok: true, stream: 1)]
        XCTAssertEqual(HelperShelf(first, live: true).summary, "1 helper working")
        XCTAssertEqual(HelperShelf(first, live: false).summary, "1 helper stopped")
        for (ok, label) in [(true as Bool?, "2 helpers finished"), (false, "1 helper failed"), (nil, "1 helper stopped")] {
            let result = HelperShelf(first + [.init(kind: .end, ok: ok, stream: 2)], live: true)
            XCTAssertEqual(result.summary, label)
            XCTAssertEqual(result.latest, ok == false ? "Check the app" : nil)
            XCTAssertFalse(result.helpers.flatMap(\.rows).contains { $0.status == .working })
        }
        let tail = HelperShelf.tail(first + records.suffix(1), limit: 4) { $0.kind == .child || $0.kind == .end }
        XCTAssertEqual(tail.count, 4)
        XCTAssertEqual(HelperShelf(tail, live: true).helpers.map(\.status), [.finished, .working])
        let detail = HelperShelf.Selection.steps(2)
        XCTAssertFalse(HelperShelf.Selection.folded.expanded(compact: false))
        XCTAssertFalse(detail.expanded(compact: true))
        XCTAssertTrue(detail.expanded(compact: false))
    }

    func testFoldingKeepsFailuresAndNeverReplaysHiddenOutput() {
        var input: [LiveRecord] = [.init(kind: .open), .init(kind: .start)]
        for (i, target) in [nil, "[hidden]", "command", ""].enumerated() {
            input.append(.init(kind: .step, at: "\(i)", stepId: "\(i)", stepKind: ["command", "bash", "shell", "command"][i],
                               target: target, once: i == 3))
            if i != 3 { input.append(.init(kind: .done, stepId: "\(i)", ok: i != 1, out: ["private"])) }
        }
        input += [
                  .init(kind: .say, text: ["Reading the tests"]),
                  .init(kind: .step, stepId: "e", stepKind: "command", target: "swift test"),
                  .init(kind: .done, stepId: "e", ok: true, out: ["Passed"])]
        let rows = WatchActivity.rows(input.map { WatchEntry($0) }, live: true)
        XCTAssertEqual(rows[1].latestAt, "3")
        XCTAssertEqual(rows.map(\.text), ["Session started", "Ran 4 commands · 1 failed", "Reading the tests", "command: swift test"])
        XCTAssertEqual(rows.flatMap(\.lines), ["Passed"])
    }

    func testRollingWindowsKeepRowIdentityAndOnlyRebuildOnStreamChanges() {
        var mainBuilds = 0, helperBuilds = 0
        let main = WatchCache<WatchEntry, [WatchActivity]> { entries, live in
            mainBuilds += 1
            return WatchActivity.rows(entries, live: live)
        }
        let shelf = WatchCache<WatchEntry, HelperShelf> { entries, live in
            helperBuilds += 1
            return HelperShelf(entries: entries, live: live)
        }
        var primary = [WatchEntry](), children = [WatchEntry]()
        var draft = ""
        for i in 0..<1000 {
            if i.isMultiple(of: 4) {
                primary.append(WatchEntry(.init(kind: .say, text: ["Line \(i)"])))
            } else {
                let record = i == 1 ? LiveRecord(kind: .child, stream: 1, desc: "  ")
                    : LiveRecord(kind: .step, stepId: "\(i)", stepKind: "read", once: true, stream: 1)
                WatchEntry.appendHelper(record, to: &children, limit: 500)
            }
            _ = main.value(primary, live: true)
            if !children.isEmpty { _ = shelf.value(children, live: true) }
            if i % 20 == 19 {
                draft.append("a")
                _ = main.value(primary, live: true)
                _ = shelf.value(children, live: true)
            }
        }
        let helper = shelf.value(children, live: true).helpers.first
        XCTAssertEqual(children.count, 500)
        XCTAssertEqual(helper?.title, "Helper #1")
        XCTAssertEqual(helper?.rows.map(\.id), children.dropFirst().map(\.id))
        XCTAssertTrue(helper?.rows.allSatisfy { $0.status == nil } == true)
        XCTAssertEqual(draft.count, 50)
        XCTAssertEqual(mainBuilds, 250)
        XCTAssertEqual(helperBuilds, 750)
        XCTAssertEqual(shelf.value(children, live: false).summary, "1 helper stopped")
        XCTAssertEqual(helperBuilds, 751)
    }
}
