import Foundation
import Testing
@testable import ToolrollCompanionCore

private func result(_ report: String) throws -> PhoneTaskResult {
    let head = #"{"version":1,"task":"t-scout","deliverable":"report","run":7,"summary":"Two rounding sites disagree.","report":"#
    let json = head + report + #","handoff":null,"screenshots":[],"checks":null}"#
    return try JSONDecoder().decode(PhoneTaskResult.self, from: Data(json.utf8))
}

@Test("task.result's report body reaches the Report card trimmed, as written")
func reportBodyDecodes() throws {
    let read = try result(#"{"ok":true,"title":"Where the drift lives","summary":"Two rounding sites disagree.","document":"\n# Drift\n\nThe footer sums raw rows.\n\n","truncated":false,"items":[],"followUps":[],"shots":[]}"#)
    #expect(read.reportBody == "# Drift\n\nThe footer sums raw rows.")
    #expect(read.report?.truncated == false)
}

@Test("No report body for an empty or blank document, a damaged report, or one that only repeats the title or summary")
func reportBodyOmitted() throws {
    #expect(try result(#"{"ok":true,"summary":"S","document":"","items":[],"followUps":[],"shots":[]}"#).reportBody == nil)
    #expect(try result(#"{"ok":true,"summary":"S","document":"  \n\t\n ","items":[],"followUps":[],"shots":[]}"#).reportBody == nil)
    #expect(try result(#"{"ok":true,"summary":"S","items":[],"followUps":[],"shots":[]}"#).reportBody == nil)
    #expect(try result(##"{"ok":false,"document":"# Drift\n\nReal words.","problem":"it is damaged","items":[],"followUps":[],"shots":[]}"##).reportBody == nil)
    #expect(try result(#"{"ok":true,"summary":"Two rounding sites disagree.","document":"Two rounding sites\ndisagree.\n","items":[],"followUps":[],"shots":[]}"#).reportBody == nil)
    #expect(try result(##"{"ok":true,"title":"Where the drift lives","document":"# Where the drift lives","items":[],"followUps":[],"shots":[]}"##).reportBody == nil)
    #expect(try result(#"{"ok":true,"summary":"Drift.","document":"Drift.\n\nThe footer sums raw rows.","items":[],"followUps":[],"shots":[]}"#).reportBody == "Drift.\n\nThe footer sums raw rows.")
}

@Test("ReportBodyPreview clips long bodies cleanly without trailing blank lines")
func reportBodyPreviewClips() {
    let short = ReportBodyPreview("Line 1\nLine 2")
    #expect(!short.clipped)
    #expect(short.text == "Line 1\nLine 2")

    let gappy = ReportBodyPreview((1...14).map { "Line \($0)" }.joined(separator: "\n\n"))
    #expect(gappy.clipped)
    #expect(!gappy.text.hasSuffix("\n"))
}

private func build(_ handoff: String, summary: String? = nil) throws -> PhoneTaskResult {
    let summaryJSON = summary.map { String(decoding: try! JSONEncoder().encode($0), as: UTF8.self) } ?? "null"
    let json = #"{"version":1,"task":"t-build","deliverable":"code","run":9,"summary":"# + summaryJSON + #","report":null,"handoff":"# + handoff + #","screenshots":[{"artifact":4,"caption":"Before and after","path":"shots/a.png","mime":"image/png","size":1024}],"checks":null}"#
    return try JSONDecoder().decode(PhoneTaskResult.self, from: Data(json.utf8))
}

@Test("A build handoff shows Changed and Verification before Risks and Not done, deduplicates conclusion vs summary, and decodes alongside proof screenshots")
func handoffAndWrittenSummaryRules() throws {
    let full = #"{"conclusion":"Limits apply per account.","changes":["Moved the limiter key to the account","  Kept old limits  "],"verification":["npm test: 42 passed"],"followUps":[],"decisions":[],"assumptions":[],"notDone":["Admin screen still per address"],"risks":["Shared accounts hit limits sooner"]}"#

    let handoffOnly = try build(full, summary: nil)
    #expect(handoffOnly.handoffLists.map(\.label) == ["Changed", "Verification", "Risks", "Not done"])
    #expect(handoffOnly.handoffLists.map(\.secondary) == [false, false, true, true])
    #expect(handoffOnly.handoffConclusionShown == "Limits apply per account.")
    #expect(handoffOnly.screenshots.count == 1)
    #expect(handoffOnly.screenshots[0].caption == "Before and after")
    #expect(handoffOnly.hasWrittenResult)

    let note = "Check the garden sign."
    let notesOnly = try build(#"{"conclusion":"","changes":[],"verification":[],"followUps":["\#(note)"],"decisions":[],"assumptions":[],"notDone":[],"risks":[]}"#)
    #expect(notesOnly.hasWrittenResult)
    #expect(notesOnly.handoffLists.map(\.lines) == [[note]])
    #expect(notesOnly.handoffLists.first?.secondary == true)

    for (risks, title) in [
        ("[]", "More from the agent"),
        (#"["  ","\n\t"]"#, "More from the agent"),
        (#"["  ","Limits may apply."]"#, "Risks and notes"),
    ] {
        let value = try build(#"{"conclusion":"","changes":[],"verification":[],"followUps":["Check the sign."],"decisions":[],"assumptions":[],"notDone":["Translation"],"risks":\#(risks)}"#)
        #expect(PhoneTaskResult.handoffDisclosureTitle(for: value.handoffLists.filter(\.secondary)) == title)
    }

    let copied = try build(full, summary: "Limits apply\nper account.")
    #expect(copied.writtenSummary == "Limits apply\nper account.")
    #expect(copied.handoffConclusionShown == nil)

    let distinct = try build(full, summary: "Per-account limits are live behind the flag.")
    #expect(distinct.writtenSummary == "Per-account limits are live behind the flag.")
    #expect(distinct.handoffConclusionShown == "Limits apply per account.")

    let empty = try build("null", summary: "  ")
    #expect(!empty.hasWrittenResult)
}

@Test("A task's chat is kept to open again, never in a snapshot, and goes with the task and the session")
@MainActor
func taskChatIsKeptOutOfSnapshots() throws {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let page = SavedTaskChat(chat: TaskChat(TaskConversation(task: "fix", root: "fix", items: [.agent(key: "a", at: "2026-12-20T10:00:00.000Z", run: 4, text: "Private customer notes")])),
                             place: .init(id: "a", top: 12, height: 40))
    let live = CompanionObservedStore()
    live.noteOpened("fix", at: now)
    live.taskBox("fix").chat = page
    let snapshot = live.exportSnapshot(
        machineId: "mac", deviceId: "phone", savedAt: now, workspaceLabel: "Studio",
        consoleUrl: nil, update: nil, updateSeenAt: nil
    )
    #expect(!String(decoding: try JSONEncoder().encode(snapshot), as: UTF8.self).contains("Private customer notes"))
    #expect(live.taskBox("fix").chat == page)

    // Only the tasks opened last keep one.
    for index in 1...CompanionSnapshot.maxTasks { live.noteOpened("t\(index)", at: now.addingTimeInterval(Double(index))) }
    #expect(live.taskBox("fix").chat == nil)

    // Signing out, another Mac and a refused pairing all reset the store.
    let box = live.taskBox("t1")
    box.chat = page
    live.reset()
    #expect(box.chat == nil && live.taskBox("t1").chat == nil)
}

@Test("Offline task snapshots neither store private result text nor present a partial handoff as loaded")
@MainActor
func offlineTaskOmitsResult() throws {
    let handoff = try build("null", summary: "Private customer notes")
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let live = CompanionObservedStore()
    live.noteOpened(handoff.task, at: now)
    _ = live.taskBox(handoff.task).setResult(Loadable(value: handoff, phase: .loaded))
    let snapshot = live.exportSnapshot(
        machineId: "mac", deviceId: "phone", savedAt: now, workspaceLabel: "Studio",
        consoleUrl: nil, update: nil, updateSeenAt: nil
    )
    let data = try JSONEncoder().encode(snapshot)
    #expect(!String(decoding: data, as: UTF8.self).contains("Private customer notes"))
    let restored = CompanionObservedStore()
    restored.restore(from: try JSONDecoder().decode(CompanionSnapshot.self, from: data))
    #expect(snapshot.tasks[handoff.task]?.openedAt == now)
    #expect(restored.taskBox(handoff.task).result.value == nil)
    #expect(restored.taskBox(handoff.task).result.phase != .loaded)
}
